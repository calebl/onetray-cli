import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import type { Env } from "../src/paths.js";
import { type Profile, ProfileStore } from "../src/profile.js";
import type { FakeServer, User } from "./fake-server.js";

export const HOST = "testhost";

export interface Sandbox {
  dir: string;
  env: Env;
  cleanup(): void;
}

/** A private HOME, config and state directory for one test. */
export function sandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "onetray-cli-test-"));
  const env: Env = { HOME: dir, ONETRAY_CONFIG_DIR: join(dir, "config"), ONETRAY_STATE_DIR: join(dir, "state") };
  return { dir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface Result {
  code: number;
  out: string;
  err: string;
}

/** A clock whose sleeps return at once and move its time forward, so a test can wait out a device code. */
export function virtualClock(): { now(): number; sleep(ms: number): Promise<void> } {
  let t = Date.now();
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

/** Run the CLI in-process. Sleeps (device-login polling) return at once; `clock` also makes them pass time. */
export async function run(
  args: string[],
  env: Env,
  signal?: AbortSignal,
  deliver?: (s: string) => Promise<void>,
  clock?: { now(): number; sleep(ms: number): Promise<void> },
): Promise<Result> {
  let out = "";
  let err = "";
  const code = await main(args, {
    env,
    out: (s) => (out += s),
    err: (s) => (err += s),
    deliver: deliver ?? (async (s) => void (out += s)),
    hostname: HOST,
    now: clock?.now ?? (() => Date.now()),
    sleep: clock?.sleep ?? (async () => {}),
    signal: signal ?? new AbortController().signal,
  });
  return { code, out, err };
}

/** Sign `profile` in to `server` as `user` through the device login. */
export async function login(server: FakeServer, env: Env, user: User, profile = "default"): Promise<Result> {
  server.autoApprove = { user, pendingPolls: 1 };
  const r = await run(["-P", profile, "login", "--server", server.url], env);
  server.autoApprove = null;
  if (r.code !== 0) throw new Error(`login failed: ${r.err}`);
  return r;
}

export function readProfile(env: Env, profile = "default"): Profile {
  const p = new ProfileStore(env, profile).read();
  if (!p) throw new Error(`no profile ${profile}`);
  return p;
}

export function writeProfile(env: Env, p: Profile, profile = "default"): void {
  new ProfileStore(env, profile).write(p);
}

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}
