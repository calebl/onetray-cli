#!/usr/bin/env node
/** The `onetray` executable: wires the process (argv, streams, signals) to `main`. */
import { hostname } from "node:os";
import { main } from "./cli.js";

const stop = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    // The first signal stops follow after the current read; a second one exits at once.
    if (stop.signal.aborted) process.exit(130);
    stop.abort();
  });
}

const code = await main(process.argv.slice(2), {
  env: process.env,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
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
