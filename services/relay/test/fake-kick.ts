import { type KeyObject, createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";

type User = { user_id: number; name: string };
const ULID_CHARS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulid = () => Array.from(randomBytes(26), (b) => ULID_CHARS[b % 32]).join("");

/**
 * Kick as the relay meets it, on one local port: its OAuth server (id.kick.com: authorize with
 * PKCE, token, revoke), its public API (api.kick.com/public/v1: users, event subscriptions, chat,
 * public key), and its webhook deliveries, signed with an RSA key the way Kick signs them.
 */
export class FakeKick {
  url = "";
  readonly clientId = "kick-client-id";
  readonly clientSecret = "kick-client-secret";
  /** Who signs in on Kick's page. */
  user: User = { user_id: 4242, name: "NovaOnKick" };
  /** What the person on Kick's page does. */
  decision: "approve" | "deny" = "approve";
  /** Scopes Kick says it granted; null: the ones asked for. */
  grantScope: string | null = null;
  /** The relay's webhook. */
  webhookUrl = "";
  expiresIn = 7200;
  failRefresh = false;
  refuseSubscribe = false;
  chatSent = true;
  publicKeyFetches = 0;
  /** "METHOD /path" of every request, in order. */
  calls: string[] = [];
  readonly tokens = new Map<string, { user: User; scope: string; expired: boolean }>();
  readonly refreshes = new Map<string, { user: User; scope: string }>();
  readonly subscriptions = new Map<string, { broadcaster_user_id: number; event: string }>();
  readonly posted: Array<{ type: string; content: string; broadcaster_user_id: number; reply_to_message_id?: string; token: string }> = [];
  readonly revoked: string[] = [];
  private keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  private readonly codes = new Map<string, { challenge: string; redirectUri: string; scope: string; user: User }>();
  private server!: Server;

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const a = this.server.address();
    this.url = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Kick's key is replaced (deliveries are signed with the new one; the public-key endpoint serves it). */
  rotateKey(): void {
    this.keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  }

  /** Every access token runs out now. */
  expireTokens(): void {
    for (const t of this.tokens.values()) t.expired = true;
  }

  /** Kick drops the subscriptions, as after a day of failed deliveries. */
  dropSubscriptions(): void {
    this.subscriptions.clear();
  }

  /** Adds a subscription made elsewhere (for duplicates). */
  addSubscription(broadcaster: number): string {
    const id = `sub_${randomUUID()}`;
    this.subscriptions.set(id, { broadcaster_user_id: broadcaster, event: "chat.message.sent" });
    return id;
  }

  /**
   * Opens a link to Kick's authorize page, as the streamer's browser would, and follows Kick's
   * redirect back to the relay. Returns the relay's page.
   */
  async authorize(link: string): Promise<{ status: number; html: string; headers: Headers }> {
    const kick = await fetch(link, { redirect: "manual" });
    const back = kick.headers.get("location");
    if (!back) throw new Error(`Kick's page answered ${kick.status} without a redirect`);
    const res = await fetch(back);
    return { status: res.status, html: await res.text(), headers: res.headers };
  }

  /** A chat.message.sent delivery as Kick would sign and send it, not yet sent. */
  delivery(
    text: string,
    o: { sender?: { user_id: number; username: string }; broadcaster?: number; messageId?: string; chatMessageId?: string; timestamp?: string; type?: string; version?: string; tamper?: boolean; signWith?: KeyObject } = {},
  ): { headers: Record<string, string>; body: string; chatMessageId: string } {
    const chatMessageId = o.chatMessageId ?? randomUUID();
    const broadcaster = o.broadcaster ?? this.user.user_id;
    const sender = o.sender ?? { user_id: 77, username: "Ann" };
    const body = JSON.stringify({
      message_id: chatMessageId,
      replies_to: null,
      broadcaster: { is_anonymous: false, user_id: broadcaster, username: this.user.name, is_verified: false, profile_picture: "", channel_slug: this.user.name.toLowerCase(), identity: null },
      sender: { is_anonymous: false, user_id: sender.user_id, username: sender.username, is_verified: false, profile_picture: "", channel_slug: sender.username.toLowerCase(), identity: { username_color: "#1475E1", badges: [] } },
      content: text,
      emotes: [],
      created_at: new Date().toISOString(),
    });
    const id = o.messageId ?? ulid();
    const ts = o.timestamp ?? new Date().toISOString();
    const signed = o.tamper ? `${body} ` : body;
    const signature = sign("sha256", Buffer.from(`${id}.${ts}.${signed}`), o.signWith ?? this.keys.privateKey).toString("base64");
    const sub = [...this.subscriptions].find(([, s]) => s.broadcaster_user_id === broadcaster)?.[0] ?? "sub_none";
    return {
      headers: {
        "content-type": "application/json",
        "Kick-Event-Message-Id": id,
        "Kick-Event-Subscription-Id": sub,
        "Kick-Event-Signature": signature,
        "Kick-Event-Message-Timestamp": ts,
        "Kick-Event-Type": o.type ?? "chat.message.sent",
        "Kick-Event-Version": o.version ?? "1",
      },
      body,
      chatMessageId,
    };
  }

  /**
   * Someone types in the broadcaster's chat: Kick delivers it to the webhook if it has a
   * subscription for that channel. Returns the webhook's status, or 0 if nothing was delivered.
   */
  async chat(text: string, o: Parameters<FakeKick["delivery"]>[1] & { always?: boolean } = {}): Promise<number> {
    const broadcaster = o.broadcaster ?? this.user.user_id;
    if (!o.always && ![...this.subscriptions.values()].some((s) => s.broadcaster_user_id === broadcaster)) return 0;
    const d = this.delivery(text, o);
    return (await fetch(this.webhookUrl, { method: "POST", headers: d.headers, body: d.body })).status;
  }

  private issue(user: User, scope: string) {
    const access = `kat_${randomBytes(12).toString("hex")}`;
    const refresh = `krt_${randomBytes(12).toString("hex")}`;
    this.tokens.set(access, { user, scope, expired: false });
    this.refreshes.set(refresh, { user, scope });
    return { access_token: access, token_type: "Bearer", expires_in: this.expiresIn, refresh_token: refresh, scope };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", this.url);
    this.calls.push(`${req.method} ${u.pathname}`);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && u.pathname === "/oauth/authorize") {
      const q = u.searchParams;
      const redirect = q.get("redirect_uri");
      if (q.get("response_type") !== "code" || q.get("client_id") !== this.clientId || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") || !redirect) return json(400, { error: "invalid_request" });
      const back = new URL(redirect);
      back.searchParams.set("state", q.get("state") ?? "");
      if (this.decision === "deny") back.searchParams.set("error", "access_denied");
      else {
        const code = randomBytes(16).toString("hex");
        this.codes.set(code, { challenge: q.get("code_challenge")!, redirectUri: redirect, scope: this.grantScope ?? q.get("scope") ?? "", user: this.user });
        back.searchParams.set("code", code);
      }
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (req.method === "POST" && u.pathname === "/oauth/token") {
      const f = new URLSearchParams(raw);
      if (f.get("client_id") !== this.clientId || f.get("client_secret") !== this.clientSecret) return json(401, { error: "invalid_client" });
      if (f.get("grant_type") === "authorization_code") {
        const c = this.codes.get(f.get("code") ?? "");
        this.codes.delete(f.get("code") ?? "");
        const verifier = f.get("code_verifier") ?? "";
        if (!c || c.redirectUri !== f.get("redirect_uri") || createHash("sha256").update(verifier).digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant" });
        return json(200, this.issue(c.user, c.scope));
      }
      if (f.get("grant_type") === "refresh_token") {
        const r = this.refreshes.get(f.get("refresh_token") ?? "");
        if (!r || this.failRefresh) return json(400, { error: "invalid_grant" });
        this.refreshes.delete(f.get("refresh_token")!);
        return json(200, this.issue(r.user, r.scope));
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (req.method === "POST" && u.pathname === "/oauth/revoke") {
      const token = u.searchParams.get("token") ?? "";
      this.revoked.push(token);
      this.tokens.delete(token);
      this.refreshes.delete(token);
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method === "GET" && u.pathname === "/public/v1/public-key") {
      this.publicKeyFetches++;
      return json(200, { data: { public_key: this.keys.publicKey.export({ type: "spki", format: "pem" }).toString() } });
    }

    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const who = this.tokens.get(token);
    if (!who || who.expired) return json(401, { message: "Unauthorized" });
    if (req.method === "GET" && u.pathname === "/public/v1/users") return json(200, { data: [{ user_id: who.user.user_id, name: who.user.name, email: "", profile_picture: "" }], message: "OK" });
    if (u.pathname === "/public/v1/events/subscriptions") {
      if (req.method === "GET")
        return json(200, {
          data: [...this.subscriptions].filter(([, s]) => s.broadcaster_user_id === who.user.user_id).map(([id, s]) => ({ id, app_id: "app", broadcaster_user_id: s.broadcaster_user_id, event: s.event, method: "webhook", version: 1, created_at: "", updated_at: "" })),
          message: "OK",
        });
      if (req.method === "POST") {
        const b = JSON.parse(raw) as { events: Array<{ name: string; version: number }>; method: string; broadcaster_user_id?: number };
        if (b.broadcaster_user_id !== undefined && b.broadcaster_user_id !== who.user.user_id) return json(403, { message: "Forbidden" });
        if (!who.scope.split(" ").includes("events:subscribe")) return json(403, { message: "missing scope" });
        return json(200, {
          data: b.events.map((e) => {
            if (this.refuseSubscribe) return { name: e.name, version: e.version, subscription_id: null, error: "webhook not set up" };
            const id = this.addSubscription(who.user.user_id);
            this.subscriptions.get(id)!.event = e.name;
            return { name: e.name, version: e.version, subscription_id: id, error: null };
          }),
          message: "OK",
        });
      }
      if (req.method === "DELETE") {
        for (const id of u.searchParams.getAll("id")) if (this.subscriptions.get(id)?.broadcaster_user_id === who.user.user_id) this.subscriptions.delete(id);
        res.writeHead(204);
        res.end();
        return;
      }
    }
    if (req.method === "POST" && u.pathname === "/public/v1/chat") {
      const b = JSON.parse(raw) as { type: string; content: string; broadcaster_user_id: number; reply_to_message_id?: string };
      if (!who.scope.split(" ").includes("chat:write")) return json(403, { message: "missing scope" });
      this.posted.push({ ...b, token });
      return json(200, { data: { is_sent: this.chatSent, message_id: randomUUID() }, message: "OK" });
    }
    json(404, { message: "Not found" });
  }
}
