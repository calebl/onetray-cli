/**
 * The onetray command-line API (`/cli/v1`), as described in the server's "Command-line sign-ins" contract.
 *
 * The device login and the refresh exchange need no token. Everything else sends the access token as a bearer
 * token. The access token is refreshed shortly before it ends and once on a 401 `invalid_token`. A refresh
 * rotates the refresh token and the server treats a reused one as a replay that revokes the whole sign-in, so
 * refreshes take a per-profile lock and re-read the profile first: a process that finds the tokens already
 * rotated by another one adopts them instead of spending its stale refresh token.
 */
import { waitForLock } from "./files.js";
import { type Env, refreshLockPath } from "./paths.js";
import { type Lineage, type Profile, type ProfileStore, type SignIn, type TokenResponse, sameLineage, sameSignIn, signInFrom } from "./profile.js";

export interface Context {
  env: Env;
  hostname: string;
  userAgent: string;
  now(): number;
}

/** Refresh this long before the access token ends. */
export const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const REFRESH_LOCK_WAIT_MS = 30_000;

type Json = Record<string, unknown>;

interface Reply {
  status: number;
  body: Json;
  headers: Headers;
}

export class NetworkError extends Error {}

/** An error answer from the server, with its OAuth-style `error` code and description when given. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly description: string | undefined,
    readonly body: Json,
    readonly retryAfterSeconds: number | undefined,
  ) {
    super(`server answered ${status}${code ? ` ${code}` : ""}${description ? `: ${description}` : ""}`);
  }
}

/** The sign-in is missing, revoked or past refreshing: the user must run `onetray login` again. */
export class SignInRequired extends Error {}

/** 410: the cursor is older than the stream keeps. Resuming after `keptAfter` accepts the gap. */
export class StreamGap extends Error {
  constructor(
    readonly keptAfter: number,
    readonly head: number,
    description: string,
  ) {
    super(description);
  }
}

function errorOf(r: Reply): ApiError {
  const code = typeof r.body.error === "string" ? r.body.error : undefined;
  const description = typeof r.body.error_description === "string" ? r.body.error_description : undefined;
  const retry = Number(r.headers.get("retry-after"));
  return new ApiError(r.status, code, description, r.body, Number.isFinite(retry) && retry > 0 ? retry : undefined);
}

function remoteText(value: string, secrets: readonly string[]): string {
  let text = value;
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function call(
  ctx: Context,
  server: string,
  method: "GET" | "POST",
  path: string,
  opts: { body?: Json; token?: string; secrets?: readonly string[] } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": ctx.userAgent };
  if (opts.body) headers["content-type"] = "application/json";
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method,
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    const cause = e instanceof Error ? ((e.cause as Error | undefined)?.message ?? e.message) : String(e);
    throw new NetworkError(`could not reach ${server}: ${cause}`);
  }
  const text = await res.text().catch(() => "");
  const secrets = opts.secrets ?? (opts.token ? [opts.token] : []);
  if (res.status >= 300 && res.status < 400) {
    // /cli must not sit behind a login page; a redirect here usually means it does.
    const location = remoteText(res.headers.get("location") ?? "elsewhere", secrets);
    throw new ApiError(res.status, "redirect", `${server}${path} redirected to ${location}; is /cli behind a login page?`, {}, undefined);
  }
  let body: Json = {};
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) body = v as Json;
  } catch {
    if (res.status >= 400) body = { error_description: text.slice(0, 200) };
  }
  if (typeof body.error === "string") body.error = remoteText(body.error, secrets);
  if (typeof body.error_description === "string") body.error_description = remoteText(body.error_description, secrets);
  return { status: res.status, body, headers: res.headers };
}

function nonemptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function lifetimeSeconds(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= 8_000_000_000_000;
}

function intervalSeconds(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= 2_147_483;
}

function isTokenResponse(v: Json): v is Json & TokenResponse {
  const user = v.user as Json | undefined;
  return (
    nonemptyString(v.access_token) &&
    nonemptyString(v.refresh_token) &&
    nonemptyString(v.token_id) &&
    lifetimeSeconds(v.expires_in) &&
    lifetimeSeconds(v.refresh_token_expires_in) &&
    !!user &&
    nonemptyString(user.id) &&
    nonemptyString(user.email)
  );
}

function tokenResponse(r: Reply): TokenResponse {
  if (!isTokenResponse(r.body)) throw new ApiError(r.status, "bad_response", "the token response is missing or has invalid fields", r.body, undefined);
  return {
    access_token: r.body.access_token,
    token_type: typeof r.body.token_type === "string" ? r.body.token_type : "Bearer",
    expires_in: r.body.expires_in,
    refresh_token: r.body.refresh_token,
    refresh_token_expires_in: r.body.refresh_token_expires_in,
    scope: typeof r.body.scope === "string" ? r.body.scope : "",
    token_id: typeof r.body.token_id === "string" ? r.body.token_id : "",
    user: { id: r.body.user.id, email: r.body.user.email },
  };
}

// ---- device login -------------------------------------------------------------------------------

export interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export async function startDevice(ctx: Context, server: string, label: string): Promise<DeviceStart> {
  const r = await call(ctx, server, "POST", "/cli/v1/device", { body: { label } });
  if (r.status !== 200) throw errorOf(r);
  const b = r.body;
  if (
    !nonemptyString(b.device_code) ||
    !nonemptyString(b.user_code) ||
    !nonemptyString(b.verification_uri) ||
    !lifetimeSeconds(b.expires_in) ||
    !intervalSeconds(b.interval)
  ) {
    throw new ApiError(r.status, "bad_response", "the device login response is missing or has invalid fields", b, undefined);
  }
  return {
    device_code: b.device_code,
    user_code: b.user_code,
    verification_uri: b.verification_uri,
    expires_in: b.expires_in,
    interval: b.interval,
  };
}

export type DevicePoll = { status: "issued"; tokens: TokenResponse } | { status: string; description?: string };

/** One poll of the device login: `issued`, or the server's error code (`authorization_pending`, `slow_down`, ...). */
export async function pollDevice(ctx: Context, server: string, deviceCode: string): Promise<DevicePoll> {
  const r = await call(ctx, server, "POST", "/cli/v1/device/token", { body: { device_code: deviceCode } });
  if (r.status === 200) return { status: "issued", tokens: tokenResponse(r) };
  if (r.status === 400 && typeof r.body.error === "string") {
    return { status: r.body.error, description: typeof r.body.error_description === "string" ? r.body.error_description : undefined };
  }
  throw errorOf(r);
}

// ---- the signed-in client -----------------------------------------------------------------------

export interface StreamItem {
  id: string;
  source: string;
  kind: string;
  kind_label: string | null;
  author_name: string | null;
  author_email: string | null;
  title: string | null;
  text: string | null;
  text_is_excerpt: boolean;
  url: string | null;
  container_name: string | null;
  created_at: string;
  [field: string]: unknown;
}

export interface StreamEvent {
  seq: number;
  event: string;
  via: string | null;
  at: string;
  item: StreamItem;
}

export interface EventsPage {
  events: StreamEvent[];
  head: number;
  next: number;
  has_more: boolean;
  kept_after: number;
}

export interface ConsumerStatus {
  name: string;
  acked_through: number;
  last_seen_at: string;
  waiting: number;
}

export interface Whoami {
  user: { id: string; email: string };
  token: { id: string; label: string; scopes: string[]; created_at: string; expires_at: string };
  head: number;
  consumers: ConsumerStatus[];
}

function nonnegativeInteger(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

function object(v: unknown): v is Json {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function stringOrNull(v: unknown): v is string | null {
  return typeof v === "string" || v === null;
}

function isStreamEvent(v: unknown): v is StreamEvent {
  if (!object(v) || !object(v.item)) return false;
  const item = v.item;
  return (
    nonnegativeInteger(v.seq) &&
    typeof v.event === "string" &&
    stringOrNull(v.via) &&
    typeof v.at === "string" &&
    typeof item.id === "string" &&
    typeof item.source === "string" &&
    typeof item.kind === "string" &&
    stringOrNull(item.kind_label) &&
    stringOrNull(item.author_name) &&
    stringOrNull(item.author_email) &&
    stringOrNull(item.title) &&
    stringOrNull(item.text) &&
    typeof item.text_is_excerpt === "boolean" &&
    stringOrNull(item.url) &&
    stringOrNull(item.container_name) &&
    typeof item.created_at === "string"
  );
}

function eventsPage(v: Json, after: number): EventsPage | null {
  if (
    !Array.isArray(v.events) ||
    !v.events.every(isStreamEvent) ||
    !nonnegativeInteger(v.head) ||
    !nonnegativeInteger(v.next) ||
    !nonnegativeInteger(v.kept_after) ||
    typeof v.has_more !== "boolean" ||
    v.kept_after > after ||
    after > v.next ||
    v.next > v.head
  ) {
    return null;
  }
  let previous = after;
  for (const event of v.events) {
    if (event.seq <= previous || event.seq > v.next) return null;
    previous = event.seq;
  }
  if (v.has_more) {
    if (v.events.length === 0 || v.next !== previous || v.next >= v.head) return null;
  } else if (v.next !== v.head) {
    return null;
  }
  return v as unknown as EventsPage;
}

function isWhoami(v: Json): v is Json & Whoami {
  if (!object(v.user) || !object(v.token) || !Array.isArray(v.consumers) || !nonnegativeInteger(v.head)) return false;
  const head = v.head;
  return (
    typeof v.user.id === "string" &&
    typeof v.user.email === "string" &&
    typeof v.token.id === "string" &&
    typeof v.token.label === "string" &&
    Array.isArray(v.token.scopes) &&
    v.token.scopes.every((scope: unknown) => typeof scope === "string") &&
    typeof v.token.created_at === "string" &&
    typeof v.token.expires_at === "string" &&
    v.consumers.every(
      (consumer: unknown) =>
        object(consumer) &&
        typeof consumer.name === "string" &&
        nonnegativeInteger(consumer.acked_through) &&
        consumer.acked_through <= head &&
        typeof consumer.last_seen_at === "string" &&
        nonnegativeInteger(consumer.waiting),
    )
  );
}

export class Client {
  private profile: Profile;
  /** The sign-in this client was made for. It follows that sign-in's rotations but never a later login. */
  readonly lineage: Lineage;

  constructor(
    readonly ctx: Context,
    readonly store: ProfileStore,
    private readonly readOnly = false,
  ) {
    const profile = store.read();
    if (!profile?.signin) throw new SignInRequired(`profile "${store.name}" is not signed in`);
    this.profile = profile;
    this.lineage = profile.signin.lineage;
  }

  /**
   * Adopt `profile` when it holds this client's sign-in, perhaps rotated by another process. Without one, or with
   * a sign-in made by a later login, this client's sign-in has ended and its operation must not go on with another.
   */
  private adopt(profile: Profile | null): SignIn {
    if (!profile?.signin || !sameLineage(profile.signin.lineage, this.lineage)) {
      throw new SignInRequired(`profile "${this.store.name}" was signed out`);
    }
    this.profile = profile;
    return profile.signin;
  }

  private ours(profile: Profile | null): profile is Profile & { signin: SignIn } {
    return !!profile?.signin && sameLineage(profile.signin.lineage, this.lineage);
  }

  get server(): string {
    return this.profile.server;
  }

  get signin(): SignIn {
    if (!this.profile.signin) throw new SignInRequired(`profile "${this.store.name}" is not signed in`);
    return this.profile.signin;
  }

  /** The current sign-in, refreshed first when its access token ends within a minute. */
  private async fresh(): Promise<SignIn> {
    const s = this.signin;
    if (this.readOnly || Date.parse(s.expires_at) - this.ctx.now() > REFRESH_SKEW_MS) return s;
    return this.refresh(s.refresh_token);
  }

  /**
   * Exchange `stale` (the refresh token this process last saw) for new tokens. Under the profile's refresh lock,
   * a profile whose refresh token already changed was rotated by another process, and its tokens are adopted,
   * but only within this client's sign-in: after a logout and a new login on the profile, this throws
   * SignInRequired rather than carrying on with the new sign-in.
   */
  async refresh(stale: string): Promise<SignIn> {
    const lock = await waitForLock(refreshLockPath(this.ctx.env, this.store.name), this.ctx.hostname, REFRESH_LOCK_WAIT_MS);
    try {
      const current = this.adopt(this.store.read());
      if (current.refresh_token !== stale) return current;
      const r = await call(this.ctx, this.server, "POST", "/cli/v1/token", {
        body: { grant_type: "refresh_token", refresh_token: stale },
        secrets: [current.access_token, current.refresh_token],
      });
      if (r.status === 200) {
        const latest = this.store.read();
        if (!latest?.signin || !sameSignIn(latest.signin, current)) return this.adopt(latest);
        const signin = signInFrom(tokenResponse(r), current.label, this.ctx.now(), current.lineage, current.signed_in_at);
        this.profile = { ...latest, signin };
        this.store.write(this.profile);
        return signin;
      }
      if (r.status === 400 && r.body.error === "invalid_grant") {
        const latest = this.store.read();
        if (this.ours(latest)) {
          this.profile = { server: latest.server, signin: null };
          this.store.write(this.profile);
        }
        const why = typeof r.body.error_description === "string" ? r.body.error_description : "the refresh token was refused";
        throw new SignInRequired(why);
      }
      throw errorOf(r);
    } finally {
      lock.release();
    }
  }

  private async clearIfCurrent(target: SignIn): Promise<void> {
    const lock = await waitForLock(refreshLockPath(this.ctx.env, this.store.name), this.ctx.hostname, REFRESH_LOCK_WAIT_MS);
    try {
      const current = this.store.read();
      if (current?.signin && sameSignIn(current.signin, target)) {
        this.profile = { server: current.server, signin: null };
        this.store.write(this.profile);
      } else if (this.ours(current)) {
        this.profile = current;
      }
    } finally {
      lock.release();
    }
  }

  /** A request with the access token; one 401 refreshes and retries, a second means signing in again. */
  private async authed(method: "GET" | "POST", path: string, body?: Json): Promise<Reply> {
    let s = await this.fresh();
    let r = await call(this.ctx, this.server, method, path, {
      body,
      token: s.access_token,
      secrets: [s.access_token, s.refresh_token],
    });
    if (r.status === 401) {
      if (this.readOnly) {
        const why = typeof r.body.error_description === "string" ? r.body.error_description : "the access token was refused";
        throw new SignInRequired(why);
      }
      s = await this.refresh(s.refresh_token);
      r = await call(this.ctx, this.server, method, path, {
        body,
        token: s.access_token,
        secrets: [s.access_token, s.refresh_token],
      });
      if (r.status === 401) {
        await this.clearIfCurrent(s);
        const why = typeof r.body.error_description === "string" ? r.body.error_description : "the access token was refused";
        throw new SignInRequired(why);
      }
    }
    return r;
  }

  async whoami(): Promise<Whoami> {
    const r = await this.authed("GET", "/cli/v1/whoami");
    if (r.status !== 200) throw errorOf(r);
    if (!isWhoami(r.body)) throw new ApiError(r.status, "bad_response", "the whoami response is missing or has invalid fields", r.body, undefined);
    return r.body;
  }

  /** Events after `after`; throws StreamGap on a 410. */
  async events(after: number, limit: number): Promise<EventsPage> {
    const r = await this.authed("GET", `/cli/v1/events?after=${after}&limit=${limit}`);
    if (r.status === 410) {
      const desc = typeof r.body.error === "string" ? r.body.error : "this cursor is older than the stream keeps";
      if (!nonnegativeInteger(r.body.kept_after) || !nonnegativeInteger(r.body.head) || after >= r.body.kept_after || r.body.kept_after > r.body.head) {
        throw new ApiError(r.status, "bad_response", "the stream gap response is missing or has invalid fields", r.body, undefined);
      }
      throw new StreamGap(r.body.kept_after, r.body.head, desc);
    }
    if (r.status !== 200) throw errorOf(r);
    const page = eventsPage(r.body, after);
    if (!page) throw new ApiError(r.status, "bad_response", "the events response is missing or has invalid fields", r.body, undefined);
    return page;
  }

  async ack(consumer: string, through: number): Promise<void> {
    const r = await this.authed("POST", "/cli/v1/ack", { consumer, through });
    if (r.status !== 200) throw errorOf(r);
  }

  /** Revoke this sign-in on the server. */
  async logout(): Promise<void> {
    const r = await this.authed("POST", "/cli/v1/logout", {});
    if (r.status !== 200) throw errorOf(r);
  }
}
