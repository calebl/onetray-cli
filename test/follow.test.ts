/** follow: where it starts, the cursor and acknowledgements, paging, the gap, the lock, the file sink and dry-run. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readCursor, writeCursor } from "../src/cursor.js";
import { acquireLock } from "../src/files.js";
import { cursorPath, followLockPath } from "../src/paths.js";
import { FakeServer, type User } from "./fake-server.js";
import { HOST, login, run, type Sandbox, sandbox } from "./helpers.js";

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
const seqsIn = (out: string) => [...out.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));

describe("where follow starts", () => {
  it("starts from now on a first run, then delivers what arrives, saving and acknowledging the cursor", async () => {
    server.addEvent(ann);
    server.addEvent(ann);
    const first = await run(["follow", "--once"], box.env);
    assert.equal(first.code, 0, first.err);
    assert.equal(first.out, "");
    assert.match(first.err, /after #2 \(now; earlier items are not delivered\)/);
    assert.equal(readCursor(cursorFile())?.seq, 2);

    const s3 = server.addEvent(ann, { title: "Budget review", author_name: "Pat", kind_label: "mentioned you", container_name: "Ops" });
    const second = await run(["follow", "--once"], box.env);
    assert.equal(second.code, 0, second.err);
    assert.match(second.out, /^#3 2026-12-15T10:00:00Z \[basecamp\] Pat mentioned you in Ops\n {2}Budget review\n/);
    assert.deepEqual(seqsIn(second.out), [s3]);
    assert.equal(readCursor(cursorFile())?.seq, 3);
    assert.equal(server.consumers.get("u1")?.get(HOST)?.acked_through, 3);
    assert.equal(statSync(cursorFile()).mode & 0o777, 0o600);
  });

  it("resumes from the server's acknowledgement when there is no local cursor", async () => {
    for (let i = 0; i < 4; i++) server.addEvent(ann);
    server.consumers.set("u1", new Map([[HOST, { acked_through: 2, last_seen_at: "" }]]));
    const r = await run(["follow", "--once"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /server's acknowledgement/);
    assert.deepEqual(seqsIn(r.out), [3, 4]);
  });

  it("prefers the local cursor over the server's acknowledgement", async () => {
    for (let i = 0; i < 4; i++) server.addEvent(ann);
    server.consumers.set("u1", new Map([[HOST, { acked_through: 1, last_seen_at: "" }]]));
    writeCursor(cursorFile(), "u1", 3, Date.now());
    const r = await run(["follow", "--once"], box.env);
    assert.deepEqual(seqsIn(r.out), [4]);
  });

  it("ignores a cursor saved for another user", async () => {
    server.addEvent(ann);
    writeCursor(cursorFile(), "someone-else", 0, Date.now());
    const r = await run(["follow", "--once"], box.env);
    assert.match(r.err, /saved for another user/);
    assert.equal(r.out, "");
  });

  it("--from replaces the cursor, and --from head starts from now", async () => {
    for (let i = 0; i < 3; i++) server.addEvent(ann);
    writeCursor(cursorFile(), "u1", 3, Date.now());
    const r = await run(["follow", "--once", "--from", "1"], box.env);
    assert.deepEqual(seqsIn(r.out), [2, 3]);
    const h = await run(["follow", "--once", "--from", "head"], box.env);
    assert.equal(h.out, "");
    assert.equal(readCursor(cursorFile())?.seq, 3);
  });

  it("refuses a starting cursor past the head instead of saving it", async () => {
    server.addEvent(ann);
    const r = await run(["follow", "--once", "--from", "9"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /past the stream's newest event #1; start again with --from head/);
    assert.equal(existsSync(cursorFile()), false);
    writeCursor(cursorFile(), "u1", 7, Date.now());
    assert.match((await run(["follow", "--once"], box.env)).err, /#7 \(the saved cursor\) is past/);
  });

  it("keeps a separate cursor per consumer", async () => {
    server.addEvent(ann);
    await run(["follow", "--once", "--consumer", "laptop"], box.env);
    server.addEvent(ann);
    const r = await run(["follow", "--once", "--consumer", "laptop"], box.env);
    assert.deepEqual(seqsIn(r.out), [2]);
    assert.equal(readCursor(cursorFile("laptop"))?.seq, 2);
    assert.equal(existsSync(cursorFile()), false);
  });
});

describe("reading the stream", () => {
  it("pages through has_more in order, and moves past lines that are not events", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    for (let i = 0; i < 5; i++) server.addEvent(ann);
    server.addSilentLine(ann);
    server.addSilentLine(ann);
    const r = await run(["follow", "--once", "--limit", "2"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(seqsIn(r.out), [1, 2, 3, 4, 5]);
    assert.equal(server.callsTo("/cli/v1/events").length, 3);
    assert.equal(readCursor(cursorFile())?.seq, 7);
  });

  it("strips terminal control sequences from server text", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann, { title: "\u001b]0;pwned\u0007\u001b[31mred\u001b[0m", author_name: "Eve‮" });
    const r = await run(["follow", "--once"], box.env);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f‮]/.test(r.out), JSON.stringify(r.out));
    assert.match(r.out, /\]0;pwned \[31mred \[0m/);
  });

  it("stops on a gap, and resumes only from an explicit --from", async () => {
    for (let i = 0; i < 8; i++) server.addEvent(ann);
    writeCursor(cursorFile(), "u1", 2, Date.now());
    server.keptAfter = 5;
    const r = await run(["follow", "--once"], box.env);
    assert.equal(r.code, 4);
    assert.match(r.err, /FAILED: .*keeps those after #5.*--from 5/);
    assert.equal(r.out, "");
    assert.equal(readCursor(cursorFile())?.seq, 2);

    const again = await run(["follow", "--once"], box.env);
    assert.equal(again.code, 4);
    const resumed = await run(["follow", "--once", "--from", "5"], box.env);
    assert.equal(resumed.code, 0, resumed.err);
    assert.deepEqual(seqsIn(resumed.out), [6, 7, 8]);
  });

  it("refreshes mid-follow and stops with exit 3 once the sign-in is revoked", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    server.expireAccessTokens();
    const ok = await run(["follow", "--once"], box.env);
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual(seqsIn(ok.out), [1]);
    server.revokeAll();
    const r = await run(["follow", "--once"], box.env);
    assert.equal(r.code, 3);
  });

  it("reports a server error without moving the cursor", async () => {
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    server.inject.push({ path: "/cli/v1/events", status: 503, body: { error: "unavailable" } });
    const r = await run(["follow", "--once"], box.env);
    assert.equal(r.code, 1);
    assert.match(r.err, /server answered 503 unavailable; retrying/);
    assert.equal(readCursor(cursorFile())?.seq, 0);
  });

  it("keeps following until stopped, picking up new events", async () => {
    const stop = new AbortController();
    const running = run(["follow", "--interval", "1"], box.env, stop.signal);
    while (server.callsTo("/cli/v1/events").length < 1) await new Promise((r) => setTimeout(r, 20));
    const seq = server.addEvent(ann);
    while (server.callsTo("/cli/v1/events").length < 2) await new Promise((r) => setTimeout(r, 20));
    stop.abort();
    const r = await running;
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(seqsIn(r.out), [seq]);
    assert.equal(existsSync(followLockPath(box.env, "default", HOST)), false, "the lock was not released");
  });
});

describe("the lock", () => {
  it("refuses a second follow of the same consumer", async () => {
    const lock = acquireLock(followLockPath(box.env, "default", HOST), HOST);
    try {
      const r = await run(["follow", "--once"], box.env);
      assert.equal(r.code, 1);
      assert.match(r.err, /another follow is already reading consumer "testhost"/);
      const other = await run(["follow", "--once", "--consumer", "second"], box.env);
      assert.equal(other.code, 0, other.err);
    } finally {
      lock.release();
    }
  });

  it("takes over a lock left by a process that is gone", async () => {
    const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
    const path = followLockPath(box.env, "default", HOST);
    writeCursor(cursorFile(), "u1", 0, Date.now()); // makes the state directory
    writeFileSync(path, JSON.stringify({ pid: Number(gone), host: HOST, started: "", nonce: "old" }));
    const r = await run(["follow", "--once"], box.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(path), false);
  });
});

describe("--jsonl", () => {
  it("appends one event per line and never doubles a replayed event", async () => {
    const file = join(box.dir, "out", "events.jsonl");
    writeCursor(cursorFile(), "u1", 0, Date.now());
    server.addEvent(ann);
    server.addEvent(ann);
    const r = await run(["follow", "--once", "--jsonl", file], box.env);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "");
    const lines = () => readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as { seq: number; item: { id: string } });
    assert.deepEqual(lines().map((l) => l.seq), [1, 2]);
    assert.equal(lines()[0]!.item.id, "item-1");
    assert.equal(statSync(file).mode & 0o777, 0o600);

    // A crash after the append but before the cursor save: the cursor is behind the file.
    writeCursor(cursorFile(), "u1", 1, Date.now());
    server.addEvent(ann);
    const replay = await run(["follow", "--once", "--jsonl", file], box.env);
    assert.match(replay.err, /#2 is already in/);
    assert.deepEqual(lines().map((l) => l.seq), [1, 2, 3]);
  });

  it("drops a partial last line left by a crash mid-write", async () => {
    const file = join(box.dir, "events.jsonl");
    writeCursor(cursorFile(), "u1", 1, Date.now());
    server.addEvent(ann);
    server.addEvent(ann);
    writeFileSync(file, `${JSON.stringify({ seq: 1 })}\n{"seq":2,"ite`);
    const r = await run(["follow", "--once", "--jsonl", file], box.env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /dropping a partial last line/);
    const seqs = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => (JSON.parse(l) as { seq: number }).seq);
    assert.deepEqual(seqs, [1, 2]);
  });
});

describe("--dry-run", () => {
  it("reads and logs only: no cursor, acknowledgement, file or lock", async () => {
    server.addEvent(ann);
    const file = join(box.dir, "events.jsonl");
    const term = await run(["--dry-run", "follow", "--once", "--from", "0"], box.env);
    assert.equal(term.code, 0, term.err);
    assert.deepEqual(seqsIn(term.out), [1]);
    const sink = await run(["--dry-run", "follow", "--once", "--from", "0", "--jsonl", file], box.env);
    assert.equal(sink.code, 0, sink.err);
    assert.match(sink.err, /\[dry-run\] would append #1/);
    assert.equal(existsSync(cursorFile()), false);
    assert.equal(existsSync(file), false);
    assert.equal(server.callsTo("/cli/v1/ack").length, 0);
  });
});
