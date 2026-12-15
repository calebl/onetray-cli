/**
 * The local cursor: the `seq` of the last event a consumer's sink accepted, for the server and user it was read as.
 *
 * It is saved after each delivery by atomic replacement (temporary file, flush, rename), so a crash leaves either
 * the old or the new value and replays at most the one event in flight. A cursor saved for another server or
 * user is ignored.
 */
import { readIfExists, writeFileAtomic } from "./files.js";

export interface Cursor {
  server: string;
  user: string;
  seq: number;
  saved_at: string;
}

export function readCursor(path: string): Cursor | null {
  const text = readIfExists(path);
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as Partial<Cursor>;
    if (typeof v.server === "string" && v.server.length > 0 && typeof v.user === "string" && Number.isSafeInteger(v.seq) && (v.seq as number) >= 0) {
      return { server: v.server, user: v.user, seq: v.seq as number, saved_at: String(v.saved_at ?? "") };
    }
  } catch {
    // fall through
  }
  throw new Error(`${path} is not a cursor file; remove it, or start with --from <seq|head>`);
}

export function writeCursor(path: string, server: string, user: string, seq: number, now: number): void {
  const cursor: Cursor = { server, user, seq, saved_at: new Date(now).toISOString() };
  writeFileAtomic(path, `${JSON.stringify(cursor)}\n`, 0o600);
}
