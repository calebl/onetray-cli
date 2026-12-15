/**
 * Where `follow` delivers events: the terminal, or a JSON Lines file.
 *
 * `deliver` returns only once the sink holds the event; the cursor is saved after that, so a crash in between
 * replays the event. The file sink skips an event whose `seq` it already holds, so a replay never doubles a line.
 */
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { StreamEvent } from "./api.js";
import { ensureDir, errorCode } from "./files.js";
import { formatEvent } from "./format.js";

export interface Sink {
  describe(): string;
  deliver(ev: StreamEvent): void;
  close(): void;
}

export class TerminalSink implements Sink {
  constructor(private readonly out: (s: string) => void) {}
  describe(): string {
    return "the terminal";
  }
  deliver(ev: StreamEvent): void {
    this.out(formatEvent(ev));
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
  /** The highest `seq` the file already holds, or -1. */
  private last = -1;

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
      const size = fstatSync(fd).size;
      if (size > 0) {
        const chunk = tail(fd, size);
        let end = chunk.length;
        if (chunk[end - 1] !== 0x0a) {
          // A partial last line, from a crash mid-write: drop it, as it was never accepted.
          const cut = chunk.lastIndexOf(0x0a) + 1;
          if (cut === 0 && size > chunk.length) throw new Error(`${this.path}: the last line is longer than ${TAIL_BYTES} bytes`);
          this.log(`${this.path}: dropping a partial last line (${end - cut} bytes)`);
          if (!this.dryRun) ftruncateSync(fd, size - (end - cut));
          end = cut;
        }
        const lines = chunk.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
        const lastLine = lines[lines.length - 1];
        if (lastLine) {
          try {
            const seq = (JSON.parse(lastLine) as { seq?: unknown }).seq;
            if (Number.isSafeInteger(seq)) this.last = seq as number;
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

  deliver(ev: StreamEvent): void {
    if (ev.seq <= this.last) {
      this.log(`#${ev.seq} is already in ${this.path}; skipped`);
      return;
    }
    if (this.dryRun || this.fd === null) {
      this.log(`[dry-run] would append #${ev.seq} to ${this.path}`);
      return;
    }
    writeAll(this.fd, `${JSON.stringify(ev)}\n`);
    fsyncSync(this.fd);
    this.last = ev.seq;
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}
