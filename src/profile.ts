/**
 * A profile: one server and, once signed in, one sign-in's tokens.
 *
 * Each profile is its own file under the config directory, created with mode 0600 and replaced atomically. Its
 * tokens are never printed; commands report only whether they are present and when they end.
 */
import { readdirSync, statSync } from "node:fs";
import { errorCode, readIfExists, writeFileAtomic } from "./files.js";
import { type Env, NAME, profilePath, profilesDir } from "./paths.js";

export const DEFAULT_SERVER = "https://onetray.app";

/**
 * Which sign-in a set of tokens belongs to: the server it was made on and the token id the device login issued.
 * A refresh rotates the tokens (a new credential generation) but keeps the lineage; only a new login starts another.
 */
export interface Lineage {
  server: string;
  token_id: string;
}

export interface SignIn {
  access_token: string;
  refresh_token: string;
  token_type: string;
  scope: string;
  token_id: string;
  /** When the access token ends (ISO 8601). */
  expires_at: string;
  /** When the refresh token ends if unused (ISO 8601). */
  refresh_expires_at: string;
  user: { id: string; email: string };
  label: string;
  signed_in_at: string;
  /** Recorded at login and carried through every refresh. */
  lineage: Lineage;
}

export interface Profile {
  server: string;
  signin: SignIn | null;
}

/** The same credential generation: the same sign-in, not yet rotated since. */
export function sameSignIn(left: SignIn | null | undefined, right: SignIn | null | undefined): boolean {
  if (!left || !right) return left === right;
  return left.token_id === right.token_id && left.refresh_token === right.refresh_token;
}

/** The same sign-in, in this generation or a rotation of it; a new login on the same profile is not. */
export function sameLineage(left: Lineage, right: Lineage): boolean {
  return left.server === right.server && left.token_id === right.token_id;
}

/** The server's OAuth-shaped token response, from the device login or a refresh. */
export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  refresh_token_expires_in: number;
  scope: string;
  token_id: string;
  user: { id: string; email: string };
}

export class ProfileError extends Error {}

export function checkProfileName(name: string): string {
  if (!NAME.test(name)) {
    throw new ProfileError(`profile name "${name}" must be 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit`);
  }
  return name;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A server URL as stored: https (or http to this machine, for development), no trailing slash, query or fragment. */
export function normalizeServer(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProfileError(`server "${raw}" is not a URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new ProfileError(`server "${raw}" must use https (http is accepted only for localhost)`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ProfileError(`server "${raw}" must not carry credentials, a query or a fragment`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** A sign-in from a token response: a new login's lineage, or for a refresh the lineage of the sign-in it rotates. */
export function signInFrom(tokens: TokenResponse, label: string, now: number, lineage: Lineage, signedInAt?: string): SignIn {
  return {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    token_type: tokens.token_type,
    scope: tokens.scope,
    token_id: tokens.token_id,
    expires_at: new Date(now + tokens.expires_in * 1000).toISOString(),
    refresh_expires_at: new Date(now + tokens.refresh_token_expires_in * 1000).toISOString(),
    user: { id: tokens.user.id, email: tokens.user.email },
    label,
    signed_in_at: signedInAt ?? new Date(now).toISOString(),
    lineage: { server: lineage.server, token_id: lineage.token_id },
  };
}

function isLineage(v: unknown): v is Lineage {
  if (!v || typeof v !== "object") return false;
  const l = v as Record<string, unknown>;
  return typeof l.server === "string" && typeof l.token_id === "string";
}

/** A saved sign-in's required fields; `lineage` may be missing from a file written before it was recorded. */
function isSignIn(v: unknown): v is Omit<SignIn, "lineage"> & { lineage?: unknown } {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  const user = s.user as Record<string, unknown> | undefined;
  return (
    typeof s.access_token === "string" &&
    typeof s.refresh_token === "string" &&
    typeof s.expires_at === "string" &&
    typeof s.refresh_expires_at === "string" &&
    !!user &&
    typeof user.id === "string" &&
    typeof user.email === "string"
  );
}

/** Group or other permission bits on a file that should be private to its owner, or 0. */
export function looseMode(path: string): number {
  if (process.platform === "win32") return 0;
  return statSync(path).mode & 0o077;
}

export class ProfileStore {
  readonly path: string;

  constructor(
    readonly env: Env,
    readonly name: string,
  ) {
    checkProfileName(name);
    this.path = profilePath(env, name);
  }

  /** The profile, or null when it was never saved. Refuses a file others can read, as ssh does. */
  read(): Profile | null {
    const text = readIfExists(this.path);
    if (text === null) return null;
    const loose = looseMode(this.path);
    if (loose) {
      throw new ProfileError(`${this.path} is readable or writable by other users (mode ${loose.toString(8)}); run: chmod 600 ${this.path}`);
    }
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new ProfileError(`${this.path} is not valid JSON`);
    }
    const o = (v ?? {}) as Record<string, unknown>;
    if (typeof o.server !== "string") throw new ProfileError(`${this.path} has no server`);
    if (!isSignIn(o.signin)) return { server: o.server, signin: null };
    const s = o.signin;
    // A file written before lineage was recorded derives it the same way login records it: from the profile's
    // server and the sign-in's token id, which a refresh keeps. The next write of the profile saves it.
    const lineage = isLineage(s.lineage) ? s.lineage : { server: o.server, token_id: typeof s.token_id === "string" ? s.token_id : "" };
    return { server: o.server, signin: { ...s, lineage: { server: lineage.server, token_id: lineage.token_id } } };
  }

  write(profile: Profile): void {
    writeFileAtomic(this.path, `${JSON.stringify(profile, null, 2)}\n`, 0o600);
  }
}

/** The names of every saved profile, sorted. */
export function listProfiles(env: Env): string[] {
  let names: string[];
  try {
    names = readdirSync(profilesDir(env));
  } catch (e) {
    if (errorCode(e) === "ENOENT") return [];
    throw e;
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .map((n) => n.slice(0, -".json".length))
    .filter((n) => NAME.test(n))
    .sort();
}
