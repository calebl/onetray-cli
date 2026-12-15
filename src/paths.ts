/**
 * Where a profile's files live.
 *
 * Sign-ins (server URL and tokens) are configuration: `$XDG_CONFIG_HOME/onetray/profiles/<profile>.json`.
 * Cursors and locks are state: `$XDG_STATE_HOME/onetray/<profile>/`. `ONETRAY_CONFIG_DIR` and
 * `ONETRAY_STATE_DIR` replace the whole `onetray` directory of each.
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_PROFILE = "default";

/** Profile and consumer names: a letter or digit, then letters, digits, dots, dashes or underscores; 64 at most. */
export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function home(env: Env): string {
  return env.HOME || homedir();
}

/** An XDG base directory: the variable when it holds an absolute path (the spec says to ignore a relative one). */
function xdg(env: Env, variable: string, fallback: string[]): string {
  const value = env[variable];
  return value && isAbsolute(value) ? value : join(home(env), ...fallback);
}

export function configDir(env: Env): string {
  return env.ONETRAY_CONFIG_DIR || join(xdg(env, "XDG_CONFIG_HOME", [".config"]), "onetray");
}

export function stateDir(env: Env): string {
  return env.ONETRAY_STATE_DIR || join(xdg(env, "XDG_STATE_HOME", [".local", "state"]), "onetray");
}

export function profilesDir(env: Env): string {
  return join(configDir(env), "profiles");
}

export function profilePath(env: Env, profile: string): string {
  return join(profilesDir(env), `${profile}.json`);
}

export function profileStateDir(env: Env, profile: string): string {
  return join(stateDir(env), profile);
}

/** Held while a refresh token is exchanged, so only one process at a time rotates this profile's tokens. */
export function refreshLockPath(env: Env, profile: string): string {
  return join(profileStateDir(env, profile), "refresh.lock");
}

export function cursorPath(env: Env, profile: string, consumer: string): string {
  return join(profileStateDir(env, profile), `${consumer}.cursor`);
}

/** Held by `follow` for as long as it runs, so one stream at a time reads each consumer's cursor. */
export function followLockPath(env: Env, profile: string, consumer: string): string {
  return join(profileStateDir(env, profile), "follow-locks", `${consumer}.lock`);
}
