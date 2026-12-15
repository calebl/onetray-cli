/**
 * `follow`: pull the stream by cursor and deliver each event to one sink, in order.
 *
 *   lock the consumer (one follow per consumer at a time)
 *   cursor = --from, else the local cursor file, else the server's acknowledgement for this consumer,
 *            else the stream's head (history is not delivered)
 *   loop:
 *     read the events after the cursor
 *     for each event, in order: deliver it, then save cursor = seq (atomic replace)
 *     when the read reached the head, save cursor = next (lines that are not events are skipped)
 *     acknowledge the cursor to the server (best effort)
 *     read again at once while has_more, otherwise wait the interval
 *
 * A crash between delivery and the cursor save replays that one event; the file sink skips it. A failed
 * delivery stops before the cursor moves, so nothing is lost. A gap (410) is never crossed silently: follow
 * stops, and resumes only from an explicit `--from`.
 */
import { type Client, ApiError, NetworkError, StreamGap } from "./api.js";
import { readCursor, writeCursor } from "./cursor.js";
import { acquireLock, type Lock } from "./files.js";
import { cursorPath, type Env, followLockPath } from "./paths.js";
import type { Sink } from "./sinks.js";

export const EXIT_GAP = 4;

/** The starting cursor is beyond the stream's head (a mistyped --from, or a server that started over). */
export class CursorAhead extends Error {}

export interface FollowOptions {
  env: Env;
  hostname: string;
  profile: string;
  consumer: string;
  from: number | "head" | undefined;
  once: boolean;
  intervalMs: number;
  limit: number;
  dryRun: boolean;
  signal: AbortSignal;
  now(): number;
  /** Progress and problems, one line each (stderr). */
  log(line: string): void;
}

const MAX_BACKOFF_MS = 5 * 60_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Run follow until stopped (or, with `once`, until caught up). Returns the exit code. */
export async function follow(client: Client, sink: Sink, o: FollowOptions): Promise<number> {
  let lock: Lock | null = null;
  if (!o.dryRun) lock = acquireLock(followLockPath(o.env, o.profile, o.consumer), o.hostname);
  try {
    return await run(client, sink, o);
  } finally {
    lock?.release();
  }
}

async function run(client: Client, sink: Sink, o: FollowOptions): Promise<number> {
  const file = cursorPath(o.env, o.profile, o.consumer);
  const me = await client.whoami();
  const user = me.user.id;
  const consumer = me.consumers.find((c) => c.name === o.consumer);

  let cursor: number;
  let from: string;
  let fromFile = false;
  if (o.from !== undefined) {
    cursor = o.from === "head" ? me.head : o.from;
    from = o.from === "head" ? "now (--from head)" : `--from ${o.from}`;
  } else {
    const saved = readCursor(file);
    if (saved && saved.user !== user) o.log(`ignoring ${file}: it was saved for another user`);
    if (saved && saved.user === user) {
      cursor = saved.seq;
      from = "the saved cursor";
      fromFile = true;
    } else if (consumer) {
      cursor = consumer.acked_through;
      from = `the server's acknowledgement for consumer ${o.consumer}`;
    } else {
      cursor = me.head;
      from = "now; earlier items are not delivered";
    }
  }

  if (cursor > me.head) {
    throw new CursorAhead(`the cursor #${cursor} (${from}) is past the stream's newest event #${me.head}; start again with --from head, or --from <seq>`);
  }

  const save = (seq: number) => {
    if (!o.dryRun) writeCursor(file, user, seq, o.now());
  };
  // Pin a starting point that did not come from the file, so a restart resumes here rather than at a later head.
  if (!fromFile) save(cursor);

  o.log(`${o.dryRun ? "[dry-run] " : ""}following ${me.user.email} on ${client.server} into ${sink.describe()} as consumer ${o.consumer}, after #${cursor} (${from})`);

  let acked = consumer?.acked_through ?? -1;
  let failures = 0;
  let lastProblem = "";
  let ackProblem = "";
  while (!o.signal.aborted) {
    let page;
    try {
      page = await client.events(cursor, o.limit);
    } catch (e) {
      if (e instanceof StreamGap) {
        o.log(
          `FAILED: the stream no longer keeps events after #${cursor}; it keeps those after #${e.keptAfter} (head #${e.head}). ` +
            `Events in between are gone. To accept the gap, run follow again with --from ${e.keptAfter}`,
        );
        return EXIT_GAP;
      }
      const retryable = e instanceof NetworkError || (e instanceof ApiError && (e.status === 429 || e.status >= 500));
      if (!retryable) throw e;
      failures++;
      const wait = e instanceof ApiError && e.retryAfterSeconds ? e.retryAfterSeconds * 1000 : Math.min(o.intervalMs * 2 ** failures, MAX_BACKOFF_MS);
      const problem = (e as Error).message;
      if (problem !== lastProblem) o.log(`${problem}; retrying in ${Math.round(wait / 1000)} s`);
      lastProblem = problem;
      if (o.once) return 1;
      await sleep(wait, o.signal);
      continue;
    }
    if (failures) o.log("reading again");
    failures = 0;
    lastProblem = "";

    for (const ev of page.events) {
      sink.deliver(ev);
      cursor = ev.seq;
      save(cursor);
    }
    if (!page.has_more && page.next > cursor) {
      cursor = page.next;
      save(cursor);
    }
    if (!o.dryRun && cursor > acked) {
      try {
        await client.ack(o.consumer, cursor);
        acked = cursor;
        ackProblem = "";
      } catch (e) {
        if (!(e instanceof ApiError || e instanceof NetworkError)) throw e;
        if (e.message !== ackProblem) o.log(`could not acknowledge #${cursor} for consumer ${o.consumer}: ${e.message}`);
        ackProblem = e.message;
      }
    }
    if (page.has_more) continue;
    if (o.once) break;
    await sleep(o.intervalMs, o.signal);
  }
  return 0;
}
