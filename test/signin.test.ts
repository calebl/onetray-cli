/** Device login, profiles, token refresh and rotation, logout, and the token file's privacy. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "../src/api.js";
import { acquireLock } from "../src/files.js";
import { profilePath, refreshLockPath } from "../src/paths.js";
import { type Profile, ProfileStore } from "../src/profile.js";
import { FakeServer, type User } from "./fake-server.js";
import { HOST, login, readProfile, run, type Sandbox, sandbox, virtualClock, writeProfile } from "./helpers.js";

let server: FakeServer;
let box: Sandbox;
let ann: User;

beforeEach(async () => {
  server = await new FakeServer().start();
  box = sandbox();
  ann = server.addUser("u1", "ann@example.com");
});

afterEach(async () => {
  await server.stop();
  box.cleanup();
});

function secrets(): [string, string] {
  const s = readProfile(box.env).signin!;
  return [s.access_token, s.refresh_token];
}

async function untilCalled(path: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (server.callsTo(path).length === 0) {
    if (Date.now() >= deadline) throw new Error(`nothing reached ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** What another process's logout and new login on `profile` leave behind: the old sign-in revoked, a new one saved. */
async function replaceSignIn(user: User, profile = "default"): Promise<Profile> {
  server.signins.get(readProfile(box.env, profile).signin!.token_id)!.revoked = true;
  await login(server, box.env, user, "elsewhere");
  const newer = readProfile(box.env, "elsewhere");
  writeProfile(box.env, newer, profile);
  return newer;
}

describe("login", () => {
  it("signs in through the device login and saves the tokens privately", async () => {
    server.autoApprove = { user: ann, pendingPolls: 2, slowDown: true };
    const r = await run(["login", "--server", server.url], box.env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /open http:\/\/127\.0\.0\.1:\d+\/device and enter the code KQJM-TZPB/);
    assert.match(r.out, /Signed in as ann@example\.com/);

    const start = server.callsTo("/cli/v1/device")[0]!;
    assert.equal(start.body?.label, `${HOST} (onetray-cli, profile default)`);
    assert.equal(server.callsTo("/cli/v1/device/token").length, 4); // slow_down, 2 pending, issued

    const path = profilePath(box.env, "default");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const p = readProfile(box.env);
    assert.equal(p.server, server.url);
    assert.equal(p.signin?.user.email, "ann@example.com");
    assert.match(p.signin!.access_token, /^ot_/);
    assert.match(p.signin!.refresh_token, /^otr_/);
    for (const s of secrets()) assert.ok(!r.out.includes(s) && !r.err.includes(s), "a token was printed");
  });

  it("treats inherited device-status names as unknown server values", async () => {
    server.inject.push({ path: "/cli/v1/device/token", status: 400, body: { error: "toString" } });
    const r = await run(["login", "--server", server.url], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /login failed: toString/);
    assert.ok(!r.err.includes("function toString"));
  });

  it("does not start device login when the profile lock is stale", async () => {
    const path = refreshLockPath(box.env, "default");
    const lock = acquireLock(path, HOST);
    lock.release();
    const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
    writeFileSync(path, JSON.stringify({ pid: Number(gone), host: HOST, started: "", nonce: "old" }));
    const r = await run(["login", "--server", server.url], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /remove this lock file/);
    assert.equal(server.calls.length, 0);
  });

  it("rejects malformed device and token timing before saving", async () => {
    server.inject.push({
      path: "/cli/v1/device",
      status: 200,
      body: { device_code: "", user_code: "CODE", verification_uri: "http://example.test", expires_in: -1, interval: Number.POSITIVE_INFINITY },
    });
    const start = await run(["login", "--server", server.url], box.env);
    assert.equal(start.code, 1);
    assert.match(start.err, /device login response is missing or has invalid fields/);
    assert.equal(new ProfileStore(box.env, "default").read(), null);

    server.inject.push({
      path: "/cli/v1/device/token",
      status: 200,
      body: {
        access_token: "",
        refresh_token: "refresh",
        token_id: "token",
        expires_in: Number.MAX_SAFE_INTEGER,
        refresh_token_expires_in: 3600,
        user: { id: "u1", email: "ann@example.com" },
      },
    });
    const token = await run(["login", "--server", server.url], box.env);
    assert.equal(token.code, 1);
    assert.match(token.err, /token response is missing or has invalid fields/);
    assert.equal(new ProfileStore(box.env, "default").read(), null);
  });

  it("reports a denied login and saves nothing", async () => {
    server.autoApprove = { user: ann, pendingPolls: 0, deny: true };
    const r = await run(["login", "--server", server.url], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /denied/);
    assert.equal(new ProfileStore(box.env, "default").read(), null);
  });

  describe("ends a login that is never approved with what actually happened", () => {
    const failPolls = (n: number, status: number, body: Record<string, unknown>) => {
      for (let i = 0; i < n; i++) server.inject.push({ path: "/cli/v1/device/token", status, body });
    };

    it("says when the code's time ran out locally", async () => {
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: no approval arrived within the code's 10 minutes; run "onetray login"/);
      assert.doesNotMatch(r.err, /expired|server/);
      assert.equal(server.callsTo("/cli/v1/device/token").length, 119);
      assert.equal(new ProfileStore(box.env, "default").read(), null);
    });

    it("says when the server reports the code expired", async () => {
      failPolls(1, 400, { error: "expired_token" });
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: the server says the code expired before it was approved; run "onetray login"/);
      assert.equal(server.callsTo("/cli/v1/device/token").length, 1);
    });

    it("names the error returned by the last poll", async () => {
      failPolls(200, 500, { error: "internal_error" });
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: the last poll found the server answering 500 internal_error; no approval arrived within the code's 10 minutes/);
      assert.doesNotMatch(r.err, /expired/);
      assert.equal(r.err.match(/still waiting/g)?.length, 1, "the repeated error is reported once while waiting");
    });

    it("names the latest error without claiming it was continuous", async () => {
      for (let i = 0; i < 100; i++) {
        failPolls(1, 500, { error: "internal_error" });
        failPolls(1, 503, { error: "unavailable" });
      }
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: the last poll found the server answering 500 internal_error; no approval arrived within the code's 10 minutes/);
      assert.doesNotMatch(r.err, /kept|still answering/);
    });

    it("names a refusal returned by the last poll", async () => {
      failPolls(200, 429, { error: "rate_limited" });
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: the last poll found the server answering 429 rate_limited; no approval arrived within the code's 10 minutes/);
    });

    it("does not sleep or poll past the deadline after Retry-After", async () => {
      server.inject.push({
        path: "/cli/v1/device/token",
        status: 429,
        body: { error: "rate_limited" },
        headers: { "retry-after": "3600" },
      });
      failPolls(1, 500, { error: "polled_after_deadline" });
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: the last poll found the server answering 429 rate_limited; no approval arrived within the code's 10 minutes/);
      assert.doesNotMatch(r.err, /still answering|when the code/);
      assert.equal(server.callsTo("/cli/v1/device/token").length, 1);
    });

    it("says when the server could not be reached until the code ran out", async () => {
      const clock = virtualClock();
      const sleep = clock.sleep;
      let stopped = false;
      // Stop the server once the device login has started, so every poll fails to connect.
      clock.sleep = async (ms) => {
        if (!stopped) await server.stop();
        stopped = true;
        await sleep(ms);
      };
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, clock);
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: the last poll found the server unreachable \(could not reach http:\/\/127\.0\.0\.1:\d+: .+\); no approval arrived within the code's 10 minutes/);
    });

    it("mentions an earlier error when the server recovered but no approval came", async () => {
      failPolls(3, 503, { error: "unavailable" });
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(r.err, /login failed: no approval arrived within the code's 10 minutes \(earlier the server was answering 503 unavailable\)/);
    });

    it("mentions an earlier error when the server then reports the code expired", async () => {
      failPolls(2, 500, { error: "internal_error" });
      failPolls(1, 400, { error: "expired_token" });
      const r = await run(["login", "--server", server.url], box.env, undefined, undefined, virtualClock());
      assert.equal(r.code, 1);
      assert.match(
        r.err,
        /login failed: the server says the code expired before it was approved \(earlier the server was answering 500 internal_error\)/,
      );
    });
  });

  it("refuses plain http to another host before sending anything", async () => {
    const r = await run(["login", "--server", "http://example.com"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /must use https/);
  });

  it("lets only one concurrent login start a device flow", async () => {
    server.autoApprove = { user: ann, pendingPolls: 0 };
    const results = await Promise.all([
      run(["login", "--server", server.url], box.env),
      run(["login", "--server", server.url], box.env),
    ]);
    assert.deepEqual(results.map((r) => r.code).sort(), [0, 1]);
    assert.equal(server.callsTo("/cli/v1/device").length, 1);
    assert.equal(server.signins.size, 1);
  });

  it("refuses to sign in twice without logging out", async () => {
    await login(server, box.env, ann);
    const r = await run(["login"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /already signed in as ann@example\.com/);
  });

  it("cleans persisted server identity in login and logout output", async () => {
    const evil = server.addUser("u2", "Eve\u001b[31m\n@example.com");
    await login(server, box.env, evil);
    const again = await run(["login"], box.env);
    const logout = await run(["--dry-run", "logout"], box.env);
    for (const text of [again.err, logout.out]) {
      assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text), JSON.stringify(text));
      assert.match(text, /Eve \[31m @example\.com/);
    }
  });

  it("--dry-run sends nothing", async () => {
    const r = await run(["--dry-run", "login", "--server", server.url], box.env);
    assert.equal(r.code, 0);
    assert.match(r.out, /\[dry-run\] would start a device login/);
    assert.equal(server.calls.length, 0);
  });
});

describe("profiles", () => {
  it("keeps each profile's server and sign-in apart", async () => {
    const other = await new FakeServer().start();
    try {
      const bob = other.addUser("u2", "bob@example.com");
      await login(server, box.env, ann);
      await login(other, box.env, bob, "work");

      const a = await run(["whoami"], box.env);
      assert.equal(a.code, 0, a.err);
      assert.match(a.out, /server: +http:\/\/127\.0\.0\.1/);
      assert.match(a.out, /ann@example\.com/);
      const b = await run(["-P", "work", "whoami"], box.env);
      assert.match(b.out, /bob@example\.com/);
      assert.ok(b.out.includes(other.url));
      const viaEnv = await run(["whoami"], { ...box.env, ONETRAY_PROFILE: "work" });
      assert.match(viaEnv.out, /bob@example\.com/);

      const list = await run(["-P", "work", "profiles"], box.env);
      assert.match(list.out, /^ {2}default {2}http:\/\/127\.0\.0\.1:\d+ {2}signed in as ann@example\.com$/m);
      assert.match(list.out, /^\* work {2}http:\/\/127\.0\.0\.1:\d+ {2}signed in as bob@example\.com$/m);
    } finally {
      await other.stop();
    }
  });

  it("rejects a profile name that could leave the config directory", async () => {
    const r = await run(["-P", "../x", "whoami"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /profile name/);
  });

  it("says how to sign in when a profile has never been used", async () => {
    const r = await run(["-P", "nope", "whoami"], box.env);
    assert.equal(r.code, 3);
    assert.match(r.err, /not signed in; sign in again with "onetray -P nope login"/);
  });
});

describe("tokens", () => {
  it("refreshes shortly before the access token ends, and saves the rotated pair", async () => {
    await login(server, box.env, ann);
    const p = readProfile(box.env);
    writeProfile(box.env, { ...p, signin: { ...p.signin!, expires_at: new Date(Date.now() + 30_000).toISOString() } });
    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(server.callsTo("/cli/v1/token").length, 1);
    const after = readProfile(box.env).signin!;
    assert.notEqual(after.refresh_token, p.signin!.refresh_token);
    assert.ok(Date.parse(after.expires_at) > Date.now() + 3000_000);
    assert.equal(statSync(profilePath(box.env, "default")).mode & 0o777, 0o600);
  });

  it("refreshes once on a 401 invalid_token and retries", async () => {
    await login(server, box.env, ann);
    server.expireAccessTokens();
    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(
      server.calls.filter((c) => c.path !== "/cli/v1/device" && c.path !== "/cli/v1/device/token").map((c) => c.path),
      ["/cli/v1/whoami", "/cli/v1/token", "/cli/v1/whoami"],
    );
  });

  it("does not refresh or rewrite an expiring sign-in in dry-run", async () => {
    await login(server, box.env, ann);
    const p = readProfile(box.env);
    const expiring = { ...p, signin: { ...p.signin!, expires_at: new Date(Date.now() + 1000).toISOString() } };
    writeProfile(box.env, expiring);
    const before = readFileSync(profilePath(box.env, "default"), "utf8");
    const r = await run(["--dry-run", "whoami"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(server.callsTo("/cli/v1/token").length, 0);
    assert.equal(readFileSync(profilePath(box.env, "default"), "utf8"), before);
  });

  it("drops the tokens and asks to sign in again when the refresh is refused", async () => {
    await login(server, box.env, ann);
    server.revokeAll();
    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 3);
    assert.match(r.err, /sign in again/);
    assert.equal(readProfile(box.env).signin, null);
    assert.equal(readProfile(box.env).server, server.url);
  });

  it("refreshes from one process at a time, so concurrent clients never replay a refresh token", async () => {
    await login(server, box.env, ann);
    const p = readProfile(box.env);
    writeProfile(box.env, { ...p, signin: { ...p.signin!, expires_at: new Date(Date.now() - 1000).toISOString() } });
    const ctx = { env: box.env, hostname: HOST, userAgent: "test", now: () => Date.now() };
    const clients = [0, 1, 2].map(() => new Client(ctx, new ProfileStore(box.env, "default")));
    const results = await Promise.all(clients.map((c) => c.whoami()));
    assert.ok(results.every((w) => w.user.email === "ann@example.com"));
    assert.equal(server.callsTo("/cli/v1/token").length, 1);
    assert.ok([...server.signins.values()].every((s) => !s.revoked), "a replay revoked the sign-in");
  });

  it("rejects malformed whoami data before displaying it", async () => {
    await login(server, box.env, ann);
    server.inject.push({
      path: "/cli/v1/whoami",
      status: 200,
      body: {
        user: { id: "u1", email: "ann@example.com" },
        token: { id: "tok-1", label: "test", scopes: ["read"], created_at: "now", expires_at: "later" },
        head: 1,
        consumers: [{ name: "testhost", acked_through: 0, last_seen_at: "now", waiting: "one" }],
      },
    });
    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /whoami response is missing or has invalid fields/);
    assert.equal(r.out, "");
  });

  it("redacts tokens and terminal controls from server errors", async () => {
    await login(server, box.env, ann);
    const [access, refresh] = secrets();
    server.inject.push({
      path: "/cli/v1/whoami",
      status: 503,
      body: {
        error: `unavailable\u001b[31m ${access}`,
        error_description: `try ${refresh}\nagain`,
      },
    });
    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 1);
    assert.ok(!r.err.includes(access) && !r.err.includes(refresh));
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(r.err));
    assert.match(r.err, /\[REDACTED\]/);
  });

  it("drops refreshed tokens when the retried request is still unauthorized", async () => {
    await login(server, box.env, ann);
    const unauthorized = { error: "invalid_token", error_description: "the sign-in was revoked" };
    server.inject.push({ path: "/cli/v1/whoami", status: 401, body: unauthorized });
    server.inject.push({ path: "/cli/v1/whoami", status: 401, body: unauthorized });
    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 3);
    assert.equal(server.callsTo("/cli/v1/token").length, 1);
    assert.equal(readProfile(box.env).signin, null);
  });

  it("refuses a token file others can read", async () => {
    await login(server, box.env, ann);
    chmodSync(profilePath(box.env, "default"), 0o644);
    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /chmod 600/);
  });
});

describe("logout", () => {
  it("waits for refresh serialization before clearing credentials", async () => {
    await login(server, box.env, ann);
    const held = acquireLock(refreshLockPath(box.env, "default"), HOST);
    let settled = false;
    try {
      const running = run(["logout"], box.env).then((result) => {
        settled = true;
        return result;
      });
      const deadline = Date.now() + 3000;
      while (server.callsTo("/cli/v1/logout").length === 0) {
        if (Date.now() >= deadline) throw new Error("logout did not reach the server");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
      assert.equal(settled, false);
      assert.ok(readProfile(box.env).signin);
      held.release();
      const r = await running;
      assert.equal(r.code, 0, r.err);
      assert.equal(readProfile(box.env).signin, null);
    } finally {
      held.release();
    }
  });

  it("does not clear a newer sign-in completed while logout waits", async () => {
    await login(server, box.env, ann);
    const bob = server.addUser("u2", "bob@example.com");
    await login(server, box.env, bob, "work");
    const newer = readProfile(box.env, "work");
    const held = acquireLock(refreshLockPath(box.env, "default"), HOST);
    try {
      const running = run(["logout"], box.env);
      const deadline = Date.now() + 3000;
      while (server.callsTo("/cli/v1/logout").length === 0) {
        if (Date.now() >= deadline) throw new Error("logout did not reach the server");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      writeProfile(box.env, newer);
      held.release();
      const r = await running;
      assert.equal(r.code, 0, r.err);
      assert.equal(readProfile(box.env).signin?.user.email, "bob@example.com");
      assert.equal(readProfile(box.env).signin?.refresh_token, newer.signin?.refresh_token);
    } finally {
      held.release();
    }
  });

  it("revokes the sign-in on the server and removes the tokens", async () => {
    await login(server, box.env, ann);
    const r = await run(["logout"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Signed out ann@example\.com/);
    assert.ok([...server.signins.values()].every((s) => s.revoked));
    const text = readFileSync(profilePath(box.env, "default"), "utf8");
    assert.ok(!text.includes("ot_") && !text.includes("otr_"));
    assert.equal((await run(["logout"], box.env)).out, 'profile "default" is not signed in\n');
  });

  it("removes the tokens even when the server cannot be reached, and says so", async () => {
    await login(server, box.env, ann);
    await server.stop();
    const r = await run(["logout"], box.env);
    server = await new FakeServer().start(); // for afterEach
    assert.equal(r.code, 1);
    assert.match(r.err, /revoke it on the Accounts page/);
    assert.equal(readProfile(box.env).signin, null);
  });

  it("--dry-run keeps the sign-in", async () => {
    await login(server, box.env, ann);
    const r = await run(["--dry-run", "logout"], box.env);
    assert.equal(r.code, 0);
    assert.match(r.out, /\[dry-run\] would revoke/);
    assert.equal(server.callsTo("/cli/v1/logout").length, 0);
    assert.ok(readProfile(box.env).signin);
  });
});

describe("sign-in lineage", () => {
  it("does not retry a command with a sign-in made while it waited to refresh", async () => {
    await login(server, box.env, ann);
    server.expireAccessTokens();
    const held = acquireLock(refreshLockPath(box.env, "default"), HOST);
    try {
      const running = run(["whoami"], box.env);
      await untilCalled("/cli/v1/whoami");
      const newer = await replaceSignIn(ann);
      held.release();
      const r = await running;
      assert.equal(r.code, 3);
      assert.match(r.err, /profile "default" was signed out; sign in again with "onetray -P default login"/);
      assert.equal(server.callsTo("/cli/v1/whoami").length, 1);
      assert.equal(server.callsTo("/cli/v1/token").length, 0);
      assert.deepEqual(readProfile(box.env), newer);
    } finally {
      held.release();
    }
  });

  it("logout does not revoke or remove a sign-in made while it waited to refresh", async () => {
    await login(server, box.env, ann);
    server.expireAccessTokens();
    const held = acquireLock(refreshLockPath(box.env, "default"), HOST);
    try {
      const running = run(["logout"], box.env);
      await untilCalled("/cli/v1/logout");
      const newer = await replaceSignIn(ann);
      held.release();
      const r = await running;
      assert.equal(r.code, 0, r.err);
      assert.equal(server.callsTo("/cli/v1/logout").length, 1);
      assert.equal(server.callsTo("/cli/v1/token").length, 0);
      assert.equal(server.signins.get(newer.signin!.token_id)?.revoked, false);
      assert.deepEqual(readProfile(box.env), newer);
    } finally {
      held.release();
    }
  });

  it("logout removes its sign-in even after another process rotated it", async () => {
    await login(server, box.env, ann);
    const before = readProfile(box.env);
    // Another process, holding the refresh lock, has rotated the tokens on the server but not yet saved them.
    writeProfile(box.env, before, "rotator");
    const ctx = { env: box.env, hostname: HOST, userAgent: "test", now: () => Date.now() };
    await new Client(ctx, new ProfileStore(box.env, "rotator")).refresh(before.signin!.refresh_token);
    const rotated = readProfile(box.env, "rotator");
    assert.notEqual(rotated.signin!.refresh_token, before.signin!.refresh_token);
    const held = acquireLock(refreshLockPath(box.env, "default"), HOST);
    try {
      const running = run(["logout"], box.env);
      await untilCalled("/cli/v1/logout");
      writeProfile(box.env, rotated);
      held.release();
      const r = await running;
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Signed out ann@example\.com/);
      assert.equal(server.signins.get(before.signin!.token_id)?.revoked, true);
      assert.equal(readProfile(box.env).signin, null);
    } finally {
      held.release();
    }
  });

  it("loads a sign-in saved before lineage was recorded, and saves its lineage on the next refresh", async () => {
    await login(server, box.env, ann);
    const path = profilePath(box.env, "default");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    delete saved.signin.lineage;
    saved.signin.expires_at = new Date(Date.now() - 1000).toISOString();
    writeFileSync(path, `${JSON.stringify(saved, null, 2)}\n`);
    const lineage = { server: server.url, token_id: saved.signin.token_id };
    assert.deepEqual(readProfile(box.env).signin?.lineage, lineage);

    const r = await run(["whoami"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(server.callsTo("/cli/v1/token").length, 1);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).signin.lineage, lineage);

    const out = await run(["logout"], box.env);
    assert.equal(out.code, 0, out.err);
    assert.equal(readProfile(box.env).signin, null);
  });
});
