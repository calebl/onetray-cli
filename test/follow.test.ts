/** follow: where it starts, the cursor and acknowledgements, paging, the gap, the lock, the file sink and dry-run. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readCursor, writeCursor as writeCursorForServer } from "../src/cursor.js";
import { acquireLock } from "../src/files.js";
import { cursorPath, followLockPath } from "../src/paths.js";
import { FakeServer, type User } from "./fake-server.js";
import { HOST, login, readProfile, run, type Sandbox, sandbox, writeProfile } from "./helpers.js";

let server: FakeServer;
let box: Sandbox;
let ann: User;

beforeEach(async () => {
  server = await new FakeServer().start();
  box = sandbox();
  ann = server.addUser("u1", "ann@example.com");
  await login(server, box.env, ann);
});

afterEach(async () => {
  await server.stop();
  box.cleanup();
});

const cursorFile = (consumer = HOST) => cursorPath(box.env, "default", consumer);
const writeCursor = (path: string, user: string, seq: number, now: number) => writeCursorForServer(path, server.url, user, seq, now);
const seqsIn = (out: string) => [...out.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for follow");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function followUntil(args: string[], predicate: () => boolean) {
  const stop = new AbortController();
  const running = run(["follow", ...args], box.env, stop.signal);
  await waitFor(predicate);
  await new Promise((resolve) => setTimeout(resolve, 20));
  stop.abort();
  return running;
}

describe("where follow starts", () => {
  it("starts from now on a first run, then delivers what arrives, saving and acknowledging the cursor", async () => {
    server.addEvent(ann);
    server.addEvent(ann);
    const first = await followUntil([], () => readCursor(cursorFile())?.seq === 2);
    assert.equal(first.code, 0, first.err);
    assert.equal(first.out, "");
    assert.match(first.err, /after #2 \(now; earlier items are not delivered\)/);

    const s3 = server.addEvent(ann, { title: "Budget review", author_name: "Pat", kind_label: "mentioned you", container_name: "Ops" });
    const second = await followUntil([], () => readCursor(cursorFile())?.seq === 3);
    assert.equal(second.code, 0, second.err);
    assert.match(second.out, /^#3 2026-12-15T10:00:00Z \[basecamp\] Pat mentioned you in Ops\n {2}Budget review\n/);
    assert.deepEqual(seqsIn(second.out), [s3]);
    assert.equal(server.consumers.get("u1")?.get(HOST)?.acked_through, 3);
    assert.equal(statSync(cursorFile()).mode & 0o777, 0o600);
  });

  it("resumes from the server's acknowledgement when there is no local cursor", async () => {
    for (let i = 0; i < 4; i++) server.addEvent(ann);
    server.consumers.set("u1", new Map([[HOST, { acked_through: 2, last_seen_at: "" }]]));
    const r = await followUntil([], () => readCursor(cursorFile())?.seq === 4);
    assert.match(r.err, /server's acknowledgement/);
    assert.deepEqual(seqsIn(r.out), [3, 4]);
  });

  it("prefers the local cursor over the server's acknowledgement", async () => {
    for (let i = 0; i < 4; i++) server.addEvent(ann);
    server.consumers.set("u1", new Map([[HOST, { acked_through: 1, last_seen_at: "" }]]));
    writeCursor(cursorFile(), "u1", 3, Date.now());
    const r = await followUntil([], () => readCursor(cursorFile())?.seq === 4);
    assert.deepEqual(seqsIn(r.out), [4]);
  });

  it("ignores a cursor saved for another user", async () => {
    server.addEvent(ann);
    writeCursor(cursorFile(), "someone-else", 0, Date.now());
    const r = await followUntil([], () => server.callsTo("/cli/v1/events").length >= 1);
    assert.match(r.err, /saved for another server or user/);
    assert.equal(r.out, "");
  });

  it("ignores a same-user cursor saved for another server", async () => {
    const first = server;
    writeCursorForServer(cursorFile(), first.url, "u1", 1, Date.now());
    await run(["logout"], box.env);
    await first.stop();

    server = await new FakeServer().start();
    ann = server.addUser("u1", "ann@example.com");
    await login(server, box.env, ann);
    for (let i = 0; i < 3; i++) server.addEvent(ann);
    const r = await followUntil([], () => readCursor(cursorFile())?.server === server.url);
    assert.match(r.err, /saved for another server or user/);
    assert.equal(r.out, "");
    assert.equal(readCursor(cursorFile())?.seq, 3);
  });

  it("--from replaces the cursor, and --from head starts from now", async () => {
    for (let i = 0; i < 3; i++) server.addEvent(ann);
    writeCursor(cursorFile(), "u1", 3, Date.now());
    const r = await followUntil(["--from", "1"], () => readCursor(cursorFile())?.seq === 3);
    assert.deepEqual(seqsIn(r.out), [2, 3]);
    const h = await followUntil(["--from", "head"], () => server.callsTo("/cli/v1/events").length >= 2);
    assert.equal(h.out, "");
    assert.equal(readCursor(cursorFile())?.seq, 3);
  });

  it("refuses a starting cursor past the head instead of saving it", async () => {
    server.addEvent(ann);
    const r = await run(["follow", "--from", "9"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /past the stream's newest event #1; start again with --from head/);
    assert.equal(existsSync(cursorFile()), false);
    writeCursor(cursorFile(), "u1", 7, Date.now());
    assert.match((await run(["follow"], box.env)).err, /#7 \(the saved cursor\) is past/);
  });

  it("keeps a separate cursor per consumer", async () => {
    server.addEvent(ann);
    await followUntil(["--consumer", "laptop"], () => readCursor(cursorFile("laptop"))?.seq === 1);
    server.addEvent(ann);
    const r = await followUntil(["--consumer", "laptop"], () => readCursor(cursorFile("laptop"))?.seq === 2);
    assert.deepEqual(seqsIn(r.out), [2]);
    assert.equal(existsSync(cursorFile()), false);
  });
});

describe("reading the stream", () => {
  it("pages through has_more in order, and moves past lines that are not events", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    for (let i = 0; i < 55; i++) server.addEvent(ann);
    server.addSilentLine(ann);
    server.addSilentLine(ann);
    const r = await followUntil([], () => readCursor(cursorFile())?.seq === 57);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(seqsIn(r.out), Array.from({ length: 55 }, (_, i) => i + 1));
    assert.equal(server.callsTo("/cli/v1/events").length, 2);
  });

  it("rejects an out-of-order event page before delivering or advancing", async () => {
    writeCursor(cursorFile(), "u1", 1, Date.now());
    for (let i = 0; i < 3; i++) server.addEvent(ann);
    const event = (seq: number) => ({
      seq,
      event: "received",
      via: null,
      at: "2026-12-15T10:00:00Z",
      item: {
        id: `item-${seq}`,
        source: "basecamp",
        kind: "mention",
        kind_label: null,
        author_name: null,
        author_email: null,
        title: null,
        text: null,
        text_is_excerpt: false,
        url: null,
        container_name: null,
        created_at: "2026-12-15T10:00:00Z",
      },
    });
    server.inject.push({ path: "/cli/v1/events", status: 200, body: { events: [event(3), event(2)], head: 3, next: 3, has_more: false, kept_after: 0 } });
    const r = await run(["follow"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /events response is missing or has invalid fields/);
    assert.equal(r.out, "");
    assert.equal(readCursor(cursorFile())?.seq, 1);
  });

  it("does not advance or acknowledge when terminal delivery fails", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    const r = await run(["follow"], box.env, undefined, async () => {
      throw new Error("stdout pipe closed");
    });
    assert.equal(r.code, 1);
    assert.match(r.err, /stdout pipe closed/);
    assert.equal(readCursor(cursorFile())?.seq, 0);
    assert.equal(server.callsTo("/cli/v1/ack").length, 0);
  });

  it("strips terminal control sequences from server text and progress identity", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    ann.email = "ann\u001b[31m\n@example.com";
    server.addEvent(ann, { title: "\u001b]0;pwned\u0007\u001b[31mred\u001b[0m", author_name: "Eve‮" });
    const r = await followUntil([], () => readCursor(cursorFile())?.seq === 1);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f‮]/.test(r.out), JSON.stringify(r.out));
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(r.err), JSON.stringify(r.err));
    assert.match(r.out, /\]0;pwned \[31mred \[0m/);
    assert.match(r.err, /ann \[31m @example\.com/);
  });

  it("rejects a gap boundary that does not move forward", async () => {
    for (let i = 0; i < 10; i++) server.addEvent(ann);
    writeCursor(cursorFile(), "u1", 5, Date.now());
    server.inject.push({
      path: "/cli/v1/events",
      status: 410,
      body: { error: "gap", kept_after: 4, head: 10 },
    });
    const r = await run(["follow"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /stream gap response is missing or has invalid fields/);
    assert.equal(readCursor(cursorFile())?.seq, 5);
  });

  it("stops on a gap, and resumes only from an explicit --from", async () => {
    for (let i = 0; i < 8; i++) server.addEvent(ann);
    writeCursor(cursorFile(), "u1", 2, Date.now());
    server.keptAfter = 5;
    const r = await run(["follow"], box.env);
    assert.equal(r.code, 4);
    assert.match(r.err, /FAILED: .*keeps those after #5.*--from 5/);
    assert.equal(r.out, "");
    assert.equal(readCursor(cursorFile())?.seq, 2);

    const again = await run(["follow"], box.env);
    assert.equal(again.code, 4);
    const resumed = await followUntil(["--from", "5"], () => readCursor(cursorFile())?.seq === 8);
    assert.deepEqual(seqsIn(resumed.out), [6, 7, 8]);
  });

  it("refreshes mid-follow and stops with exit 3 once the sign-in is revoked", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    server.expireAccessTokens();
    const ok = await followUntil([], () => readCursor(cursorFile())?.seq === 1);
    assert.deepEqual(seqsIn(ok.out), [1]);
    server.revokeAll();
    const r = await run(["follow"], box.env);
    assert.equal(r.code, 3);
  });

  it("retries a server error without moving the cursor", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    server.inject.push({ path: "/cli/v1/events", status: 503, body: { error: "unavailable" } });
    const r = await followUntil([], () => server.callsTo("/cli/v1/events").length >= 1);
    assert.match(r.err, /server answered 503 unavailable; retrying/);
    assert.equal(readCursor(cursorFile())?.seq, 0);
  });

  it("keeps following until stopped, picking up new events", async () => {
    const stop = new AbortController();
    const running = run(["follow"], box.env, stop.signal);
    await waitFor(() => server.callsTo("/cli/v1/events").length >= 1);
    const seq = server.addEvent(ann);
    await new Promise((resolve) => setTimeout(resolve, 10_050));
    stop.abort();
    const r = await running;
    assert.deepEqual(seqsIn(r.out), [seq]);
    assert.equal(existsSync(followLockPath(box.env, "default", HOST)), false, "the lock was not released");
  });
});

describe("the lock", () => {
  it("keeps consumer refresh separate from token refresh", async () => {
    const profile = readProfile(box.env);
    writeProfile(box.env, { ...profile, signin: { ...profile.signin!, expires_at: new Date(Date.now() - 1000).toISOString() } });
    const r = await followUntil(["--consumer", "refresh"], () => server.callsTo("/cli/v1/token").length === 1 && server.callsTo("/cli/v1/events").length >= 1);
    assert.equal(r.code, 0, r.err);
  });

  it("refuses a second follow before opening or repairing its JSONL sink", async () => {
    const file = join(box.dir, "events.jsonl");
    const original = `${JSON.stringify({ seq: 1 })}\n{"seq":2`;
    writeFileSync(file, original, { mode: 0o600 });
    const lock = acquireLock(followLockPath(box.env, "default", HOST), HOST);
    try {
      const r = await run(["follow", "--jsonl", file], box.env);
      assert.equal(r.code, 1);
      assert.match(r.err, /another follow is already reading consumer "testhost"/);
      assert.equal(readFileSync(file, "utf8"), original);
      const other = await followUntil(["--consumer", "second"], () => server.callsTo("/cli/v1/events").length >= 1);
      assert.equal(other.code, 0, other.err);
    } finally {
      lock.release();
    }
  });

  it("refuses a stale lock until its named file is removed", async () => {
    const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
    const path = followLockPath(box.env, "default", HOST);
    writeCursor(cursorFile(), "u1", 0, Date.now());
    mkdirSync(dirname(path), { recursive: true });
    const stale = JSON.stringify({ pid: Number(gone), host: HOST, started: "", nonce: "old" });
    writeFileSync(path, stale);
    const refused = await run(["follow"], box.env);
    assert.equal(refused.code, 1);
    assert.match(refused.err, new RegExp(`remove this lock file`));
    assert.equal(readFileSync(path, "utf8"), stale);

    rmSync(path);
    const r = await followUntil([], () => server.callsTo("/cli/v1/events").length >= 1);
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(path), false);
  });
});

describe("--jsonl", () => {
  it("skips an exact replay when it is the last record", async () => {
    const file = join(box.dir, "out", "events.jsonl");
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    server.addEvent(ann);
    await followUntil(["--jsonl", file], () => readCursor(cursorFile())?.seq === 2);
    const lines = () => readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as { seq: number; item: { id: string } });
    assert.deepEqual(lines().map((l) => l.seq), [1, 2]);
    assert.equal(lines()[0]!.item.id, "item-1");
    assert.equal(statSync(file).mode & 0o777, 0o600);

    writeCursor(cursorFile(), "u1", 1, Date.now());
    server.addEvent(ann);
    const replay = await followUntil(["--jsonl", file], () => readCursor(cursorFile())?.seq === 3);
    assert.match(replay.err, /#2 is already in/);
    assert.deepEqual(lines().map((l) => l.seq), [1, 2, 3]);
  });

  it("refuses to append tray data to a file readable by other users", async () => {
    const file = join(box.dir, "events.jsonl");
    const original = `${JSON.stringify({ seq: 0 })}\n`;
    writeFileSync(file, original);
    chmodSync(file, 0o644);
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    const r = await run(["follow", "--jsonl", file], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /readable or writable by other users.*chmod 600/);
    assert.equal(readFileSync(file, "utf8"), original);
    assert.equal(readCursor(cursorFile())?.seq, 0);
    assert.equal(existsSync(followLockPath(box.env, "default", HOST)), false);
  });

  it("drops a partial last line left by a crash mid-write", async () => {
    const file = join(box.dir, "events.jsonl");
    writeCursor(cursorFile(), "u1", 1, Date.now());
    server.addEvent(ann);
    server.addEvent(ann);
    writeFileSync(file, `${JSON.stringify({ seq: 1 })}\n{"seq":2,"ite`, { mode: 0o600 });
    const r = await followUntil(["--jsonl", file], () => readCursor(cursorFile())?.seq === 2);
    assert.match(r.err, /dropping a partial last line/);
    const seqs = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => (JSON.parse(l) as { seq: number }).seq);
    assert.deepEqual(seqs, [1, 2]);
  });
});

describe("--dry-run", () => {
  it("reads and logs only: no cursor, acknowledgement, file or lock", async () => {
    server.addEvent(ann);
    const file = join(box.dir, "events.jsonl");
    const term = await followUntil(["--dry-run", "--from", "0"], () => server.callsTo("/cli/v1/events").length >= 1);
    assert.deepEqual(seqsIn(term.out), [1]);
    const sink = await followUntil(["--dry-run", "--from", "0", "--jsonl", file], () => server.callsTo("/cli/v1/events").length >= 2);
    assert.match(sink.err, /\[dry-run\] would append #1/);
    assert.equal(existsSync(cursorFile()), false);
    assert.equal(existsSync(file), false);
    assert.equal(server.callsTo("/cli/v1/ack").length, 0);
  });

  it("reports that a partial line would be dropped without changing it", async () => {
    const file = join(box.dir, "events.jsonl");
    const original = `${JSON.stringify({ seq: 1 })}\n{"seq":2`;
    writeFileSync(file, original, { mode: 0o600 });
    const r = await followUntil(["--dry-run", "--from", "0", "--jsonl", file], () => server.callsTo("/cli/v1/events").length >= 1);
    assert.match(r.err, /would drop a partial last line/);
    assert.equal(readFileSync(file, "utf8"), original);
  });
});
