#!/usr/bin/env node
/** The `onetray` executable: wires the process (argv, streams, signals) to `main`. */
import { hostname } from "node:os";
import type { Writable } from "node:stream";
import { main } from "./cli.js";

const stop = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    // The first signal stops follow after the current read; a second one exits at once.
    if (stop.signal.aborted) process.exit(130);
    stop.abort();
  });
}

function writeAccepted(stream: Writable, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      stream.off("error", failed);
      if (error) reject(error);
      else resolve();
    };
    const failed = (error: Error) => done(error);
    stream.once("error", failed);
    try {
      stream.write(text, done);
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

const code = await main(process.argv.slice(2), {
  env: process.env,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  deliver: (s) => writeAccepted(process.stdout, s),
  hostname: hostname(),
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    }),
  signal: stop.signal,
});
process.exitCode = code;
