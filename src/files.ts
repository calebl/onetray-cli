/**
 * Small file primitives: atomic replacement and a lock file.
 *
 * Node has no flock, so a lock is a file created all at once (written to a temporary name, then hard-linked into
 * place, which fails if the lock exists) naming the process that holds it. A lock whose holder is a process on
 * this host that no longer exists is stale and is taken over.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

export function errorCode(e: unknown): string | undefined {
  return e && typeof e === "object" && "code" in e ? String((e as { code: unknown }).code) : undefined;
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

function fsyncDir(path: string): void {
  try {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some platforms cannot open or sync a directory; the rename itself is still atomic.
  }
}

function tempName(path: string): string {
  return `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

/** Write `data` to a new file at `path` with `mode`, flushed to disk; fails if `path` exists. */
function writeNew(path: string, data: string, mode: number): void {
  const fd = openSync(path, "wx", mode);
  try {
    const bytes = Buffer.from(data, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written === 0) throw new Error(`could not finish writing ${path}`);
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replace `path` with `data` all at once: write a temporary file, flush it, rename it over, flush the directory. */
export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  ensureDir(dirname(path));
  const tmp = tempName(path);
  try {
    writeNew(tmp, data, mode);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  fsyncDir(dirname(path));
}

/** The file's text, or null when it does not exist. */
export function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return null;
    throw e;
  }
}

export interface LockHolder {
  pid: number;
  host: string;
  started: string;
  nonce: string;
}

export class LockHeld extends Error {
  constructor(
    readonly path: string,
    readonly holder: LockHolder | null,
  ) {
    super(
      holder
        ? `${path} is held by process ${holder.pid} on ${holder.host} since ${holder.started}`
        : `${path} is held by another process`,
    );
  }
}

export interface Lock {
  path: string;
  release(): void;
}

export function parseHolder(text: string | null): LockHolder | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<LockHolder>;
    if (typeof v.pid === "number" && typeof v.host === "string" && typeof v.nonce === "string") {
      return { pid: v.pid, host: v.host, started: String(v.started ?? ""), nonce: v.nonce };
    }
  } catch {
    // fall through
  }
  return null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errorCode(e) === "EPERM";
  }
}

/** Whether a lock with this holder may be taken over: its process is gone (on this host), or it is unreadable. */
export function isStale(holder: LockHolder | null, host: string): boolean {
  if (!holder) return true;
  return holder.host === host && !processAlive(holder.pid);
}

/** Take the lock at `path` now, or throw LockHeld. */
export function acquireLock(path: string, host: string): Lock {
  ensureDir(dirname(path));
  const me: LockHolder = { pid: process.pid, host, started: new Date().toISOString(), nonce: randomBytes(8).toString("hex") };
  const body = `${JSON.stringify(me)}\n`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const tmp = tempName(path);
    writeNew(tmp, body, 0o600);
    try {
      linkSync(tmp, path);
      return {
        path,
        release() {
          // Remove the lock only while it is still ours.
          if (parseHolder(readIfExists(path))?.nonce === me.nonce) rmSync(path, { force: true });
        },
      };
    } catch (e) {
      if (errorCode(e) !== "EEXIST") throw e;
    } finally {
      rmSync(tmp, { force: true });
    }
    const seen = readIfExists(path);
    if (seen === null) continue;
    const holder = parseHolder(seen);
    if (!isStale(holder, host)) throw new LockHeld(path, holder);
    const stale = tempName(path);
    try {
      renameSync(path, stale);
    } catch (e) {
      if (errorCode(e) === "ENOENT") continue;
      throw e;
    }
    const moved = readIfExists(stale);
    if (moved !== seen) {
      try {
        linkSync(stale, path);
      } catch (e) {
        if (errorCode(e) !== "EEXIST") throw e;
      } finally {
        rmSync(stale, { force: true });
      }
      const current = parseHolder(readIfExists(path));
      if (current && !isStale(current, host)) throw new LockHeld(path, current);
      continue;
    }
    rmSync(stale, { force: true });
  }
  throw new LockHeld(path, parseHolder(readIfExists(path)));
}

/** Take the lock at `path`, waiting up to `timeoutMs` for a live holder to release it. */
export async function waitForLock(path: string, host: string, timeoutMs: number): Promise<Lock> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return acquireLock(path, host);
    } catch (e) {
      if (!(e instanceof LockHeld) || Date.now() >= deadline) throw e;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
