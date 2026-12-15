/** doctor, usage, and small helpers. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { defaultConsumer } from "../src/cli.js";
import { writeCursor } from "../src/cursor.js";
import { acquireLock } from "../src/files.js";
import { clean, formatEvent } from "../src/format.js";
import { cursorPath, configDir, followLockPath, profileStateDir, refreshLockPath, stateDir } from "../src/paths.js";
import { normalizeServer } from "../src/profile.js";
import { FakeServer, type User } from "./fake-server.js";
import { login, readProfile, run, type Sandbox, sandbox } from "./helpers.js";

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

describe("doctor", () => {
  it("passes for a signed-in profile and reports tokens by presence only", async () => {
    await login(server, box.env, ann);
    writeCursor(cursorPath(box.env, "default", "testhost"), server.url, "u1", 0, Date.now());
    const r = await run(["doctor"], box.env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^ok +profile file .*mode 0600$/m);
    assert.match(r.out, /^ok +access token +present; ends /m);
    assert.match(r.out, /^ok +cursor +testhost: after #0/m);
    assert.match(r.out, /^ok +server reply +signed in as ann@example\.com/m);
    const s = readProfile(box.env).signin!;
    assert.ok(!r.out.includes(s.access_token) && !r.out.includes(s.refresh_token));
  });

  it("fails for a profile that is not set up", async () => {
    const r = await run(["doctor"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.out, /^fail profile .*does not exist; run "onetray -P default login"/m);
  });

  it("does not create state while checking an untouched profile in dry-run", async () => {
    const state = profileStateDir(box.env, "default");
    const r = await run(["--dry-run", "doctor"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.out, /state directory .*not tested \(dry run\)/);
    assert.equal(existsSync(state), false);
  });

  it("reports live and stale refresh locks", async () => {
    await login(server, box.env, ann);
    const path = refreshLockPath(box.env, "default");
    const lock = acquireLock(path, "testhost");
    try {
      const live = await run(["doctor"], box.env);
      assert.match(live.out, /^ok +refresh lock +held by process/m);
    } finally {
      lock.release();
    }

    const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
    writeFileSync(path, JSON.stringify({ pid: Number(gone), host: "testhost", started: "", nonce: "old" }));
    const stale = await run(["doctor"], box.env);
    assert.match(stale.out, new RegExp(`^warn +refresh lock +.*remove ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m"));
  });

  it("reports a consumer named refresh as a follow lock", async () => {
    await login(server, box.env, ann);
    const lock = acquireLock(followLockPath(box.env, "default", "refresh"), "testhost");
    try {
      const r = await run(["doctor"], box.env);
      assert.match(r.out, /^ok +follow lock +refresh: held by process/m);
    } finally {
      lock.release();
    }
  });

  it("fails when the server no longer accepts the sign-in", async () => {
    await login(server, box.env, ann);
    server.revokeAll();
    const r = await run(["doctor"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.out, /^fail server reply .*login"$/m);
  });
});

describe("usage", () => {
  it("prints help, the version, and usage errors with exit 2", async () => {
    assert.match((await run([], box.env)).out, /^onetray \d+\.\d+\.\d+: follow your onetray tray/);
    assert.match((await run(["--version"], box.env)).out, /^\d+\.\d+\.\d+\n$/);
    const bad = await run(["follow", "--server", "x"], box.env);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /--server is not an option of "follow"/);
    assert.equal((await run(["frobnicate"], box.env)).code, 2);
    assert.equal((await run(["toString"], box.env)).code, 2);
    for (const [command, option] of [
      ["follow", "--once"],
      ["whoami", "--json"],
    ] as const) {
      const unsupported = await run([command, option], box.env);
      assert.equal(unsupported.code, 2);
      assert.match(unsupported.err, new RegExp(option));
      assert.match(unsupported.err, /Run "onetray help" for usage/);
    }
    assert.equal((await run(["follow", "--from", "yesterday"], box.env)).code, 2);
  });
});

describe("helpers", () => {
  it("derives a valid consumer name from the host name", () => {
    assert.equal(defaultConsumer("laptop.local"), "laptop.local");
    assert.equal(defaultConsumer("-my host!"), "my-host-");
    assert.equal(defaultConsumer("..."), "terminal");
    assert.equal(defaultConsumer("x".repeat(80)).length, 64);
  });

  it("normalizes server URLs", () => {
    assert.equal(normalizeServer("https://onetray.app/"), "https://onetray.app");
    assert.equal(normalizeServer("http://localhost:8787"), "http://localhost:8787");
    assert.throws(() => normalizeServer("https://u:p@onetray.app"));
    assert.throws(() => normalizeServer("ftp://onetray.app"));
  });

  it("follows the XDG base directories", () => {
    assert.equal(configDir({ HOME: "/h" }), "/h/.config/onetray");
    assert.equal(configDir({ HOME: "/h", XDG_CONFIG_HOME: "/x" }), "/x/onetray");
    assert.equal(configDir({ HOME: "/h", XDG_CONFIG_HOME: "relative" }), "/h/.config/onetray");
    assert.equal(stateDir({ HOME: "/h" }), "/h/.local/state/onetray");
    assert.equal(stateDir({ HOME: "/h", XDG_STATE_HOME: "/s" }), "/s/onetray");
    assert.notEqual(followLockPath({ HOME: "/h" }, "default", "refresh"), refreshLockPath({ HOME: "/h" }, "default"));
  });

  it("cleans text for one terminal line", () => {
    assert.equal(clean("a\n\tb\u001b[2Jc"), "a b [2Jc");
    assert.equal(clean("abcdef", 4), "abc…");
    assert.equal(clean(null), "");
  });

  it("does not use inherited event-note properties", () => {
    const rendered = formatEvent({
      seq: 1,
      event: "toString",
      via: null,
      at: "2026-01-01T00:00:00Z",
      item: {
        id: "item-1",
        source: "test",
        kind: "mention",
        kind_label: null,
        author_name: null,
        author_email: null,
        title: null,
        text: null,
        text_is_excerpt: false,
        url: null,
        container_name: null,
        created_at: "2026-01-01T00:00:00Z",
      },
    });
    assert.equal(rendered, "#1 2026-01-01T00:00:00Z [test] someone mention\n");
  });
});
