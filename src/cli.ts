/**
 * The `onetray` command: argument parsing and the commands. `main` takes its environment, output and clock as
 * arguments so tests can run it in-process against a fake server.
 */
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ApiError, Client, type Context, NetworkError, SignInRequired, pollDevice, startDevice } from "./api.js";
import { readCursor } from "./cursor.js";
import { acquireLock, ensureDir, errorCode, isStale, type Lock, LockHeld, parseHolder, readIfExists, waitForLock, writeFileAtomic } from "./files.js";
import { CursorAhead, follow } from "./follow.js";
import { clean } from "./format.js";
import { DEFAULT_PROFILE, type Env, NAME, configDir, followLockPath, profileStateDir, refreshLockPath } from "./paths.js";
import { DEFAULT_SERVER, ProfileError, ProfileStore, checkProfileName, listProfiles, looseMode, normalizeServer, sameLineage, signInFrom } from "./profile.js";
import { JsonlSink, type Sink, TerminalSink } from "./sinks.js";
import { VERSION } from "./version.js";

export const EXIT_USAGE = 2;
export const EXIT_SIGN_IN = 3;
const SIGNIN_LOCK_WAIT_MS = 30_000;

export interface Io {
  env: Env;
  out(s: string): void;
  err(s: string): void;
  deliver(s: string): Promise<void>;
  hostname: string;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Aborted to stop `follow` (SIGINT or SIGTERM). */
  signal: AbortSignal;
}

class UsageError extends Error {}

const GLOBAL_OPTIONS = {
  profile: { type: "string", short: "P" },
  "dry-run": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
} as const;

const COMMAND_OPTIONS = {
  login: { server: { type: "string" }, label: { type: "string" } },
  logout: {},
  whoami: {},
  follow: {
    jsonl: { type: "string" },
    consumer: { type: "string" },
    from: { type: "string" },
  },
  doctor: {},
  profiles: {},
  help: {},
} as const;

type Command = keyof typeof COMMAND_OPTIONS;

const HELP = `onetray ${VERSION}: follow your onetray tray from a terminal

Usage: onetray [-P <profile>] [--dry-run] <command> [options]

Commands:
  login      Sign in with a device code approved on the website
               --server <url>   server to sign in to (default ${DEFAULT_SERVER}, or the profile's)
               --label <text>   how this sign-in is listed on Accounts (default: host and profile)
  logout     Revoke this sign-in on the server and remove its tokens
  whoami     Show who this profile is signed in as, the stream head and consumers
  follow     Print new tray items as they arrive, catching up from the saved cursor
               --jsonl <file>   append each event as one JSON line to a private file instead
               --consumer <n>   consumer name for the cursor and acknowledgements (default: host name)
               --from <seq|head>  start after this event (or from now), overriding the saved cursor
  doctor     Check this profile's files, tokens and server
  profiles   List saved profiles

Global options:
  -P, --profile <name>  profile to use (default: $ONETRAY_PROFILE or "${DEFAULT_PROFILE}")
      --dry-run         read and log only: no cursor saves, acknowledgements, file writes or revocation
  -h, --help            show this help
  -V, --version         show the version

Exit codes: 0 ok, 1 error, 2 usage, 3 sign in again, 4 the stream has a gap (see follow --from)
`;

function parse(argv: string[]) {
  const options = { ...GLOBAL_OPTIONS };
  for (const opts of Object.values(COMMAND_OPTIONS)) Object.assign(options, opts);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const [name, ...rest] = parsed.positionals;
  const command = (name ?? "help") as Command;
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) throw new UsageError(`unknown command "${name}"`);
  if (rest.length && command !== "help") throw new UsageError(`unexpected argument "${rest[0]}"`);
  const allowed = new Set<string>([...Object.keys(GLOBAL_OPTIONS), ...Object.keys(COMMAND_OPTIONS[command])]);
  for (const t of parsed.tokens ?? []) {
    if (t.kind === "option" && !allowed.has(t.name)) throw new UsageError(`${t.rawName} is not an option of "${command}"`);
  }
  return { command, values: parsed.values as Record<string, string | boolean | undefined> };
}

function str(v: string | boolean | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** A consumer name from the host name: invalid characters become dashes, and it starts with a letter or digit. */
export function defaultConsumer(hostname: string): string {
  const name = hostname
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64);
  return name || "terminal";
}

function context(io: Io): Context {
  return { env: io.env, hostname: io.hostname, userAgent: `onetray-cli/${VERSION}`, now: io.now };
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ---- commands -----------------------------------------------------------------------------------

async function login(io: Io, profile: string, values: Record<string, string | boolean | undefined>, dryRun: boolean): Promise<number> {
  const store = new ProfileStore(io.env, profile);
  const existing = store.read();
  if (existing?.signin) {
    io.err(`profile "${profile}" is already signed in as ${clean(existing.signin.user.email)} on ${existing.server}; run "onetray -P ${profile} logout" first\n`);
    return 1;
  }
  const requestedServer = str(values.server);
  const label = clean(str(values.label) ?? `${io.hostname} (onetray-cli, profile ${profile})`, 120);
  if (dryRun) {
    const server = normalizeServer(requestedServer ?? existing?.server ?? DEFAULT_SERVER);
    io.out(`[dry-run] would start a device login on ${server} for profile "${profile}", labelled "${label}"; nothing was sent\n`);
    return 0;
  }

  const lock = await waitForLock(refreshLockPath(io.env, profile), io.hostname, SIGNIN_LOCK_WAIT_MS);
  try {
    const current = store.read();
    if (current?.signin) {
      io.err(`profile "${profile}" is already signed in as ${clean(current.signin.user.email)} on ${current.server}; run "onetray -P ${profile} logout" first\n`);
      return 1;
    }
    const server = normalizeServer(requestedServer ?? current?.server ?? DEFAULT_SERVER);
    const ctx = context(io);
    const start = await startDevice(ctx, server, label);
    io.out(`To sign in, open ${clean(start.verification_uri)} and enter the code ${clean(start.user_code)}\n`);
    const minutes = Math.round(start.expires_in / 60);
    io.out(`Waiting for approval (the code works for ${minutes} minutes)...\n`);
    let interval = start.interval * 1000;
    const deadline = io.now() + start.expires_in * 1000;
    let lastProblem = "";
    // The last poll error: `failing` while polls still fail, `seen` once any has. Each ending names it.
    let failing: ApiError | NetworkError | undefined;
    let seen: ApiError | NetworkError | undefined;
    const answer = (e: ApiError | NetworkError) =>
      e instanceof ApiError ? `answering ${e.status}${e.code ? ` ${clean(e.code)}` : ""}` : `unreachable (${e.message})`;
    const failed = (reason: string) => {
      io.err(`login failed: ${reason}; run "onetray login" to try again\n`);
      return 1;
    };
    while (true) {
      const remaining = deadline - io.now();
      if (remaining <= 0) break;
      await io.sleep(Math.min(interval, remaining), io.signal);
      if (io.signal.aborted) return 130;
      if (io.now() >= deadline) break;
      let poll;
      try {
        poll = await pollDevice(ctx, server, start.device_code);
      } catch (e) {
        if (!(e instanceof NetworkError || (e instanceof ApiError && (e.status === 429 || e.status >= 500)))) throw e;
        if (e.message !== lastProblem) io.err(`${e.message}; still waiting\n`);
        lastProblem = e.message;
        failing = seen = e;
        if (e instanceof ApiError && e.retryAfterSeconds) interval = Math.max(interval, e.retryAfterSeconds * 1000);
        continue;
      }
      failing = undefined;
      if (poll.status === "issued" && "tokens" in poll) {
        store.write({ server, signin: signInFrom(poll.tokens, label, io.now(), { server, token_id: poll.tokens.token_id }) });
        io.out(`Signed in as ${clean(poll.tokens.user.email)} on ${server} (profile "${profile}")\n`);
        return 0;
      }
      if (poll.status === "authorization_pending") continue;
      if (poll.status === "slow_down") {
        interval += 5000;
        continue;
      }
      const earlier = seen ? ` (earlier the server was ${answer(seen)})` : "";
      const why: Record<string, string> = {
        access_denied: "the sign-in was denied",
        expired_token: `the server says the code expired before it was approved${earlier}`,
        invalid_grant: "the server no longer knows this login",
      };
      return failed(Object.hasOwn(why, poll.status) ? why[poll.status]! : clean(poll.status));
    }
    if (failing) return failed(`the last poll found the server ${answer(failing)}; no approval arrived within the code's ${minutes} minutes`);
    if (seen) return failed(`no approval arrived within the code's ${minutes} minutes (earlier the server was ${answer(seen)})`);
    return failed(`no approval arrived within the code's ${minutes} minutes`);
  } finally {
    lock.release();
  }
}

async function logout(io: Io, profile: string, dryRun: boolean): Promise<number> {
  const store = new ProfileStore(io.env, profile);
  const existing = store.read();
  if (!existing?.signin) {
    io.out(`profile "${profile}" is not signed in\n`);
    return 0;
  }
  const who = `${clean(existing.signin.user.email)} on ${existing.server}`;
  if (dryRun) {
    io.out(`[dry-run] would revoke the sign-in "${clean(existing.signin.label)}" (${who}) and remove its tokens\n`);
    return 0;
  }
  let problem = "";
  const client = new Client(context(io), store);
  try {
    await client.logout();
  } catch (e) {
    if (e instanceof SignInRequired) {
      // Already revoked, ended or replaced by a new login: there is nothing of this sign-in left to revoke.
    } else if (e instanceof ApiError || e instanceof NetworkError) {
      problem = e.message;
    } else {
      throw e;
    }
  }
  // Revoking ends the whole sign-in, so whichever rotation of it is saved now goes; a new login made meanwhile stays.
  const lock = await waitForLock(refreshLockPath(io.env, profile), io.hostname, SIGNIN_LOCK_WAIT_MS);
  try {
    const current = store.read();
    if (current?.signin && sameLineage(current.signin.lineage, client.lineage)) store.write({ server: current.server, signin: null });
  } finally {
    lock.release();
  }
  if (problem) {
    io.err(`removed the tokens from this machine, but could not revoke the sign-in on the server (${problem}); revoke it on the Accounts page\n`);
    return 1;
  }
  io.out(`Signed out ${who} (profile "${profile}")\n`);
  return 0;
}

async function whoami(io: Io, profile: string, dryRun: boolean): Promise<number> {
  const store = new ProfileStore(io.env, profile);
  const client = new Client(context(io), store, dryRun);
  const me = await client.whoami();
  const s = client.signin;
  const lines = [
    `profile:        ${profile}`,
    `server:         ${client.server}`,
    `user:           ${clean(me.user.email)} (${clean(me.user.id)})`,
    `sign-in:        ${clean(me.token.label)} (${clean(me.token.id)}), made ${clean(me.token.created_at)}`,
    `access token:   ends ${clean(me.token.expires_at)}, refreshed automatically`,
    `refresh token:  ends ${s.refresh_expires_at} if unused`,
    `stream head:    #${me.head}`,
  ];
  if (!me.consumers.length) lines.push("consumers:      none yet");
  for (const [i, c] of me.consumers.entries()) {
    lines.push(`${i ? "                " : "consumers:      "}${clean(c.name)}: through #${c.acked_through}, ${c.waiting} waiting, seen ${clean(c.last_seen_at)}`);
  }
  io.out(`${lines.join("\n")}\n`);
  return 0;
}

async function runFollow(io: Io, profile: string, values: Record<string, string | boolean | undefined>, dryRun: boolean): Promise<number> {
  const consumer = str(values.consumer) ?? defaultConsumer(io.hostname);
  if (!NAME.test(consumer)) throw new UsageError("--consumer must be 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit");
  const rawFrom = str(values.from);
  let from: number | "head" | undefined;
  if (rawFrom !== undefined) {
    if (rawFrom === "head") from = "head";
    else if (/^\d{1,15}$/.test(rawFrom)) from = Number(rawFrom);
    else throw new UsageError('--from must be an event number or "head"');
  }
  const log = (line: string) => io.err(`${iso(io.now())} ${line}\n`);

  const client = new Client(context(io), new ProfileStore(io.env, profile), dryRun);
  const jsonl = str(values.jsonl);
  let lock: Lock | null = null;
  let sink: Sink | null = null;
  try {
    if (!dryRun) lock = acquireLock(followLockPath(io.env, profile, consumer), io.hostname);
    sink = jsonl ? new JsonlSink(jsonl, dryRun, log) : new TerminalSink(io.deliver);
    return await follow(client, sink, {
      env: io.env,
      profile,
      consumer,
      from,
      dryRun,
      signal: io.signal,
      now: io.now,
      log,
    });
  } catch (e) {
    if (e instanceof LockHeld) {
      if (e.stale) io.err(`cannot follow consumer "${consumer}" of profile "${profile}": ${e.message}\n`);
      else io.err(`another follow is already reading consumer "${consumer}" of profile "${profile}" (${e.message}); use --consumer <name> for a second stream\n`);
      return 1;
    }
    throw e;
  } finally {
    sink?.close();
    lock?.release();
  }
}

type Check = { status: "ok" | "warn" | "fail"; name: string; detail: string };

async function doctor(io: Io, profile: string, dryRun: boolean): Promise<number> {
  const checks: Check[] = [];
  const add = (status: Check["status"], name: string, detail: string) => checks.push({ status, name, detail });

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  add(major > 22 || (major === 22 && minor >= 12) ? "ok" : "fail", "node", `${process.versions.node} (22.12 or newer is needed)`);

  const store = new ProfileStore(io.env, profile);
  let signedIn = false;
  if (readIfExists(store.path) === null) {
    add("fail", "profile", `${store.path} does not exist; run "onetray -P ${profile} login"`);
  } else {
    const loose = looseMode(store.path);
    add(loose ? "fail" : "ok", "profile file", `${store.path}${loose ? `: readable by others (mode ${loose.toString(8)}); run chmod 600 on it` : ", mode 0600"}`);
    try {
      const p = store.read();
      if (p) {
        try {
          normalizeServer(p.server);
          add("ok", "server", p.server);
        } catch (e) {
          add("fail", "server", (e as Error).message);
        }
        if (!p.signin) {
          add("fail", "sign-in", `not signed in; run "onetray -P ${profile} login"`);
        } else {
          signedIn = true;
          const now = io.now();
          const access = Date.parse(p.signin.expires_at);
          const refresh = Date.parse(p.signin.refresh_expires_at);
          add("ok", "access token", `present; ${access > now ? "ends" : "ended"} ${p.signin.expires_at}${access > now ? "" : " (refreshed on next use)"}`);
          add(refresh > now ? "ok" : "fail", "refresh token", `present; ${refresh > now ? "ends" : "ended"} ${p.signin.refresh_expires_at} if unused`);
        }
      }
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      if (!loose) add("fail", "profile file", e.message);
    }
  }

  const state = profileStateDir(io.env, profile);
  if (dryRun) {
    add("warn", "state directory", `${state}, writable check not tested (dry run)`);
  } else {
    try {
      ensureDir(state);
      const probe = join(state, `.doctor-${process.pid}`);
      writeFileAtomic(probe, "ok\n");
      rmSync(probe, { force: true });
      add("ok", "state directory", `${state}, writable`);
    } catch (e) {
      add("fail", "state directory", `${state}: ${(e as Error).message}`);
    }
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(state);
  } catch (e) {
    if (errorCode(e) !== "ENOENT") throw e;
  }
  for (const f of entries.filter((n) => n.endsWith(".cursor")).sort()) {
    try {
      const c = readCursor(join(state, f));
      add("ok", "cursor", `${f.slice(0, -".cursor".length)}: after #${c?.seq}, saved ${c?.saved_at}`);
    } catch (e) {
      add("fail", "cursor", (e as Error).message);
    }
  }
  const refreshPath = refreshLockPath(io.env, profile);
  const refreshHolderText = readIfExists(refreshPath);
  if (refreshHolderText !== null) {
    const holder = parseHolder(refreshHolderText);
    if (isStale(holder, io.hostname)) add("warn", "refresh lock", `left by a process that is gone; remove ${refreshPath} before refreshing again`);
    else add("ok", "refresh lock", `held by process ${holder?.pid} on ${holder?.host} since ${holder?.started}`);
  }

  const followLocks = join(state, "follow-locks");
  let lockEntries: string[] = [];
  try {
    lockEntries = readdirSync(followLocks);
  } catch (e) {
    if (errorCode(e) !== "ENOENT") throw e;
  }
  for (const f of lockEntries.filter((n) => n.endsWith(".lock")).sort()) {
    const holder = parseHolder(readIfExists(join(followLocks, f)));
    const name = f.slice(0, -".lock".length);
    if (isStale(holder, io.hostname)) add("warn", "follow lock", `${name}: left by a process that is gone; remove ${join(followLocks, f)} before following again`);
    else add("ok", "follow lock", `${name}: held by process ${holder?.pid} on ${holder?.host} since ${holder?.started}`);
  }

  if (signedIn) {
    try {
      const me = await new Client(context(io), store, dryRun || refreshHolderText !== null).whoami();
      add("ok", "server reply", `signed in as ${clean(me.user.email)}; stream head #${me.head}; ${me.consumers.length} consumer(s)`);
    } catch (e) {
      if (!(e instanceof SignInRequired || e instanceof ApiError || e instanceof NetworkError)) throw e;
      add("fail", "server reply", e instanceof SignInRequired ? `${e.message}; run "onetray -P ${profile} login"` : e.message);
    }
  }

  const width = Math.max(...checks.map((c) => c.name.length));
  for (const c of checks) io.out(`${c.status.padEnd(4)} ${c.name.padEnd(width)}  ${c.detail}\n`);
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

function profiles(io: Io, current: string): number {
  const names = listProfiles(io.env);
  if (!names.length) {
    io.out(`no profiles yet in ${configDir(io.env)}; run "onetray login" to make "${DEFAULT_PROFILE}"\n`);
    return 0;
  }
  for (const name of names) {
    let detail: string;
    try {
      const p = new ProfileStore(io.env, name).read();
      detail = p ? `${p.server}  ${p.signin ? `signed in as ${clean(p.signin.user.email)}` : "signed out"}` : "missing";
    } catch (e) {
      detail = (e as Error).message;
    }
    io.out(`${name === current ? "*" : " "} ${name}  ${detail}\n`);
  }
  return 0;
}

// ---- entry --------------------------------------------------------------------------------------

export async function main(argv: string[], io: Io): Promise<number> {
  let profile = DEFAULT_PROFILE;
  try {
    const { command, values } = parse(argv);
    if (values.version) {
      io.out(`${VERSION}\n`);
      return 0;
    }
    if (values.help || command === "help") {
      io.out(HELP);
      return 0;
    }
    profile = checkProfileName(str(values.profile) ?? (io.env.ONETRAY_PROFILE || DEFAULT_PROFILE));
    const dryRun = values["dry-run"] === true;
    switch (command) {
      case "login":
        return await login(io, profile, values, dryRun);
      case "logout":
        return await logout(io, profile, dryRun);
      case "whoami":
        return await whoami(io, profile, dryRun);
      case "follow":
        return await runFollow(io, profile, values, dryRun);
      case "doctor":
        return await doctor(io, profile, dryRun);
      case "profiles":
        return profiles(io, profile);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`onetray: ${e.message}\nRun "onetray help" for usage.\n`);
      return EXIT_USAGE;
    }
    if (e instanceof SignInRequired) {
      io.err(`onetray: ${e.message}; sign in again with "onetray -P ${profile} login"\n`);
      return EXIT_SIGN_IN;
    }
    if (e instanceof ProfileError || e instanceof ApiError || e instanceof NetworkError || e instanceof LockHeld || e instanceof CursorAhead) {
      io.err(`onetray: ${e.message}\n`);
      return 1;
    }
    io.err(`onetray: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  return 0;
}
