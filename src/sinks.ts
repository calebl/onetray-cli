/**
 * Where `follow` delivers events: the terminal, or a JSON Lines file.
 *
 * `deliver` returns only once the sink holds the event; the cursor is saved after that, so a crash in between
 * replays the event. The file sink skips an exact event already at the end, so a replay never doubles a line.
 */
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { StreamEvent } from "./api.js";
import { ensureDir, errorCode } from "./files.js";
import { formatEvent } from "./format.js";

export interface Sink {
  describe(): string;
  deliver(ev: StreamEvent): Promise<void>;
  close(): void;
}

export class TerminalSink implements Sink {
  constructor(private readonly out: (s: string) => Promise<void>) {}
  describe(): string {
    return "the terminal";
  }
  async deliver(ev: StreamEvent): Promise<void> {
    await this.out(formatEvent(ev));
  }
  close(): void {}
}

const TAIL_BYTES = 1 << 20;

function writeAll(fd: number, data: string): void {
  const buf = Buffer.from(data, "utf8");
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
}

/** The last bytes of an open file. */
function tail(fd: number, size: number): Buffer {
  const len = Math.min(size, TAIL_BYTES);
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, size - len + got);
    if (n === 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

export class JsonlSink implements Sink {
  private fd: number | null = null;
  private lastEvent: unknown;

  constructor(
    readonly path: string,
    private readonly dryRun: boolean,
    private readonly log: (s: string) => void,
  ) {
    this.open();
  }

  describe(): string {
    return this.path;
  }

  private open(): void {
    if (!this.dryRun) ensureDir(dirname(this.path));
    let fd: number;
    try {
      fd = openSync(this.path, this.dryRun ? "r" : "a+", 0o600);
    } catch (e) {
      if (this.dryRun && errorCode(e) === "ENOENT") return;
      throw e;
    }
    try {
      const stat = fstatSync(fd);
      const loose = process.platform === "win32" ? 0 : stat.mode & 0o077;
      if (loose) throw new Error(`${this.path} is readable or writable by other users (mode ${loose.toString(8)}); run: chmod 600 ${this.path}`);
      const size = stat.size;
      if (size > 0) {
        const chunk = tail(fd, size);
        let end = chunk.length;
        if (chunk[end - 1] !== 0x0a) {
          // A partial last line, from a crash mid-write: drop it, as it was never accepted.
          const cut = chunk.lastIndexOf(0x0a) + 1;
          if (cut === 0 && size > chunk.length) throw new Error(`${this.path}: the last line is longer than ${TAIL_BYTES} bytes`);
          this.log(`${this.path}: ${this.dryRun ? "would drop" : "dropping"} a partial last line (${end - cut} bytes)`);
          if (!this.dryRun) ftruncateSync(fd, size - (end - cut));
          end = cut;
        }
        const lines = chunk.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
        const lastLine = lines[lines.length - 1];
        if (lastLine) {
          try {
            this.lastEvent = JSON.parse(lastLine) as unknown;
          } catch {
            this.log(`${this.path}: the last line is not an event; replays will not be detected`);
          }
        }
      }
    } catch (e) {
      closeSync(fd);
      throw e;
    }
    if (this.dryRun) closeSync(fd);
    else this.fd = fd;
  }

  async deliver(ev: StreamEvent): Promise<void> {
    if (isDeepStrictEqual(ev, this.lastEvent)) {
      this.log(`#${ev.seq} is already in ${this.path}; skipped`);
      return;
    }
    if (this.dryRun || this.fd === null) {
      this.log(`[dry-run] would append #${ev.seq} to ${this.path}`);
      return;
    }
    writeAll(this.fd, `${JSON.stringify(ev)}\n`);
    fsyncSync(this.fd);
    this.lastEvent = ev;
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}
