/**
 * An in-memory stand-in for onetray's `/cli/v1` API, following its "Command-line sign-ins" contract: device
 * login, rotating refresh tokens with replay revocation, the cursor stream with `next`/`has_more`/`kept_after`
 * and the 410 on a gap, acknowledgements, whoami and logout. It listens on 127.0.0.1 only.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface User {
  id: string;
  email: string;
}

interface SignIn {
  id: string;
  user: User;
  label: string;
  createdAt: string;
  revoked: boolean;
}

interface Device {
  code: string;
  userCode: string;
  label: string;
  state: "pending" | "approved" | "denied" | "expired" | "collected";
  user?: User;
  pendingPolls: number;
}

interface Line {
  seq: number;
  user: string;
  streamed: boolean;
  event: { seq: number; event: string; via: string | null; at: string; item: Record<string, unknown> };
}

export interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  auth: string | null;
}

type Json = Record<string, unknown>;

const token = (prefix: string) => `${prefix}${randomBytes(32).toString("base64url")}`;

export class FakeServer {
  url = "";
  private server: Server;
  users = new Map<string, User>();
  private devices = new Map<string, Device>();
  private access = new Map<string, { signin: SignIn; expiresAt: number }>();
  private refresh = new Map<string, { signin: SignIn; consumed: boolean }>();
  signins = new Map<string, SignIn>();
  private lines: Line[] = [];
  private seq = 0;
  consumers = new Map<string, Map<string, { acked_through: number; last_seen_at: string }>>();
  calls: Call[] = [];
  /** Lifetimes in seconds of newly issued tokens. */
  accessTtl = 3600;
  refreshTtl = 2592000;
  /** Ledger id the stream is trimmed through (410 before it). */
  keptAfter = 0;
  /** Who approves device logins on their own, after this many pending polls; null leaves them pending. */
  autoApprove: { user: User; pendingPolls: number; slowDown?: boolean; deny?: boolean } | null = null;
  /** Answers to send instead of the real one, consumed in order, for matching paths. */
  inject: { path: string; status: number; body: Json; headers?: Record<string, string> }[] = [];

  constructor() {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e) }));
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  addUser(id: string, email: string): User {
    const u = { id, email };
    this.users.set(id, u);
    return u;
  }

  /** A streamed ledger line for `user`; returns its seq. */
  addEvent(user: User, item: Json = {}, event = "received", via: string | null = null): number {
    const seq = ++this.seq;
    const itemId = String(item.id ?? `item-${seq}`);
    this.lines.push({
      seq,
      user: user.id,
      streamed: true,
      event: {
        seq,
        event,
        via,
        at: new Date().toISOString(),
        item: {
          id: itemId,
          source: "basecamp",
          kind: "mention",
          kind_label: "mentioned you",
          author_name: "Pat Example",
          author_email: "pat@example.com",
          title: `Title ${seq}`,
          text: `Text ${seq}`,
          text_is_excerpt: false,
          url: `https://example.com/items/${itemId}`,
          container_name: "Project",
          created_at: "2026-12-15T10:00:00Z",
          state: "open",
          ...item,
        },
      },
    });
    return seq;
  }

  /** A ledger line that is not an event (a user's own verb, or a muted arrival). */
  addSilentLine(user: User): number {
    const seq = ++this.seq;
    this.lines.push({ seq, user: user.id, streamed: false, event: { seq, event: "done", via: "tray", at: "", item: {} } });
    return seq;
  }

  head(user: string): number {
    return this.lines.filter((l) => l.user === user).reduce((m, l) => Math.max(m, l.seq), 0);
  }

  /** Make every access token expire now (the next bearer request answers 401). */
  expireAccessTokens(): void {
    for (const v of this.access.values()) v.expiresAt = 0;
  }

  revokeAll(): void {
    for (const s of this.signins.values()) s.revoked = true;
  }

  callsTo(path: string): Call[] {
    return this.calls.filter((c) => c.path.split("?")[0] === path);
  }

  private issue(signin: SignIn): Json {
    const accessToken = token("ot_");
    const refreshToken = token("otr_");
    this.access.set(accessToken, { signin, expiresAt: Date.now() + this.accessTtl * 1000 });
    this.refresh.set(refreshToken, { signin, consumed: false });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.accessTtl,
      refresh_token: refreshToken,
      refresh_token_expires_in: this.refreshTtl,
      scope: "read",
      token_id: signin.id,
      user: { id: signin.user.id, email: signin.user.email },
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Json | null = null;
    if (raw) {
      try {
        body = JSON.parse(raw) as Json;
      } catch {
        body = null;
      }
    }
    const auth = req.headers.authorization ?? null;
    this.calls.push({ method: req.method ?? "", path: `${url.pathname}${url.search}`, body, auth });
    const send = (status: number, data: Json, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(data));
    };

    const injected = this.inject.findIndex((i) => i.path === url.pathname);
    if (injected >= 0) {
      const i = this.inject.splice(injected, 1)[0]!;
      return send(i.status, i.body, i.headers);
    }
    if (req.method === "POST" && !(req.headers["content-type"] ?? "").includes("application/json")) {
      return send(415, { error: "content-type must be application/json" });
    }
    const b = body ?? {};

    if (req.method === "POST" && url.pathname === "/cli/v1/device") {
      const code = token("");
      const userCode = "KQJM-TZPB";
      const d: Device = { code, userCode, label: String(b.label ?? ""), state: "pending", pendingPolls: 0 };
      if (this.autoApprove) d.pendingPolls = this.autoApprove.pendingPolls;
      this.devices.set(code, d);
      return send(200, { device_code: code, user_code: userCode, verification_uri: `${this.url}/device`, expires_in: 600, interval: 5 });
    }
    if (req.method === "POST" && url.pathname === "/cli/v1/device/token") {
      const d = this.devices.get(String(b.device_code ?? ""));
      if (!d || d.state === "collected") return send(400, { error: "invalid_grant" });
      if (d.state === "pending" && this.autoApprove) {
        if (this.autoApprove.slowDown) {
          this.autoApprove.slowDown = false;
          return send(400, { error: "slow_down" });
        }
        if (d.pendingPolls > 0) d.pendingPolls--;
        else if (this.autoApprove.deny) d.state = "denied";
        else {
          d.state = "approved";
          d.user = this.autoApprove.user;
        }
      }
      if (d.state === "pending") return send(400, { error: "authorization_pending" });
      if (d.state === "denied") return send(400, { error: "access_denied" });
      if (d.state === "expired") return send(400, { error: "expired_token" });
      d.state = "collected";
      const signin: SignIn = { id: `tok-${this.signins.size + 1}`, user: d.user!, label: d.label, createdAt: new Date().toISOString(), revoked: false };
      this.signins.set(signin.id, signin);
      return send(200, this.issue(signin));
    }
    if (req.method === "POST" && url.pathname === "/cli/v1/token") {
      if (b.grant_type !== "refresh_token") return send(400, { error: "unsupported_grant_type" });
      const r = this.refresh.get(String(b.refresh_token ?? ""));
      if (!r || r.signin.revoked) return send(400, { error: "invalid_grant", error_description: "the refresh token is unknown, expired or revoked; sign in again" });
      if (r.consumed) {
        r.signin.revoked = true;
        return send(400, { error: "invalid_grant", error_description: "that refresh token was already used, so this sign-in is revoked; sign in again" });
      }
      r.consumed = true;
      return send(200, this.issue(r.signin));
    }

    const m = /^Bearer\s+(\S+)$/i.exec(auth ?? "");
    const a = m ? this.access.get(m[1]!) : undefined;
    const unauthorized = (d: string) =>
      send(401, { error: "invalid_token", error_description: d }, { "www-authenticate": `Bearer realm="onetray", error="invalid_token"` });
    if (!a || a.signin.revoked) return unauthorized("the access token is missing, unknown or revoked; refresh it, or sign in again");
    if (a.expiresAt <= Date.now()) return unauthorized("the access token expired; refresh it");
    const user = a.signin.user;
    const consumers = this.consumers.get(user.id) ?? new Map();
    this.consumers.set(user.id, consumers);

    if (req.method === "GET" && url.pathname === "/cli/v1/whoami") {
      return send(200, {
        user,
        token: { id: a.signin.id, label: a.signin.label, scopes: ["read"], created_at: a.signin.createdAt, expires_at: new Date(a.expiresAt).toISOString() },
        head: this.head(user.id),
        consumers: [...consumers.entries()].map(([name, c]) => ({
          name,
          ...c,
          waiting: this.lines.filter((l) => l.user === user.id && l.streamed && l.seq > c.acked_through).length,
        })),
      });
    }
    if (req.method === "GET" && url.pathname === "/cli/v1/events") {
      const afterRaw = url.searchParams.get("after");
      if (afterRaw === null) return send(400, { error: "after is required" });
      const after = Number(afterRaw);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const head = this.head(user.id);
      if (after < this.keptAfter) return send(410, { error: "this cursor is older than the stream keeps; resume after kept_after, accepting the gap", kept_after: this.keptAfter, head });
      if (after > head) return send(400, { error: "after is beyond this stream's newest event; use a cursor this stream returned" });
      const rows = this.lines.filter((l) => l.user === user.id && l.streamed && l.seq > after && l.seq <= head).slice(0, limit + 1);
      const hasMore = rows.length > limit;
      const events = rows.slice(0, limit).map((l) => l.event);
      return send(200, { events, head, next: hasMore ? events[events.length - 1]!.seq : head, has_more: hasMore, kept_after: this.keptAfter });
    }
    if (req.method === "POST" && url.pathname === "/cli/v1/ack") {
      const name = String(b.consumer ?? "");
      const through = Number(b.through);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return send(400, { error: "bad consumer" });
      if (through > this.head(user.id)) return send(400, { error: "through is beyond this stream's newest event" });
      const prev = consumers.get(name);
      const c = { acked_through: Math.max(prev?.acked_through ?? 0, through), last_seen_at: new Date().toISOString() };
      consumers.set(name, c);
      return send(200, { ok: true, consumer: { name, ...c } });
    }
    if (req.method === "POST" && url.pathname === "/cli/v1/logout") {
      a.signin.revoked = true;
      return send(200, { ok: true });
    }
    return send(404, { error: "not found" });
  }
}
