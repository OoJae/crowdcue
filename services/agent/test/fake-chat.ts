import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";

async function readJson(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  return (req.headers["content-type"] ?? "").includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/**
 * Twitch as the agent sees it: the device flow and token endpoints (id.twitch.tv), Helix's
 * EventSub subscriptions and chat messages, and the EventSub WebSocket, with Twitch's message
 * shapes and error bodies.
 */
export class FakeTwitch {
  readonly broadcaster = { id: "1001", login: "streamer" };
  /** The streamer typed the device code on Twitch's page. */
  approved = false;
  denied = false;
  private n = 0;
  /** Tokens Twitch would accept now. */
  readonly access = new Set<string>();
  readonly refresh = new Set<string>();
  accessLifeS = 14_400;
  readonly subscriptions: Array<{ session: string; condition: unknown; type: string }> = [];
  readonly sent: Array<{ message: string; reply_parent_message_id?: string; broadcaster_id: string; sender_id: string }> = [];
  readonly revoked: string[] = [];
  readonly refreshes: string[] = [];
  /** The next subscription attempts answer with this status. */
  subscribeStatus: number[] = [];
  /** Sends answer is_sent false with this reason. */
  dropReason: string | null = null;
  readonly sockets: Array<{ ws: WebSocket; session: string; url: string }> = [];
  private server = createServer((req, res) => void this.http(req, res));
  private wss = new WebSocketServer({ noServer: true });
  base = "";

  async start(): Promise<this> {
    this.server.on("upgrade", (req, socket, head) => this.wss.handleUpgrade(req, socket, head, (ws) => this.socket(ws, req.url ?? "/ws")));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.ws.terminate();
    this.wss.close();
    await new Promise((r) => this.server.close(r));
  }

  get urls() {
    return { twitchAuth: `${this.base}/oauth2`, twitchApi: `${this.base}/helix`, twitchEventSub: `${this.base.replace("http", "ws")}/ws` };
  }

  /** A token pair, as Twitch would hand out. */
  issue(): { access_token: string; refresh_token: string; expires_in: number } {
    const n = ++this.n;
    this.access.add(`at-${n}`);
    this.refresh.add(`rt-${n}`);
    return { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: this.accessLifeS };
  }

  private bearer(req: IncomingMessage): string | null {
    const h = req.headers.authorization ?? "";
    const t = h.replace(/^(Bearer|OAuth) /, "");
    return this.access.has(t) ? t : null;
  }

  private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];
    const body = req.method === "POST" ? await readJson(req) : {};
    if (path === "/oauth2/device") return send(res, 200, { device_code: "dev-code", user_code: "ABCDEFGH", verification_uri: "https://www.twitch.tv/activate?device-code=ABCDEFGH", expires_in: 1800, interval: 1 });
    if (path === "/oauth2/token") {
      if (body.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        if (this.denied) return send(res, 400, { status: 400, message: "access_denied" });
        if (!this.approved) return send(res, 400, { status: 400, message: "authorization_pending" });
        return send(res, 200, { ...this.issue(), scope: ["user:read:chat", "user:write:chat"], token_type: "bearer" });
      }
      if (body.grant_type === "refresh_token") {
        this.refreshes.push(body.refresh_token);
        if (!this.refresh.delete(body.refresh_token)) return send(res, 400, { status: 400, message: "Invalid refresh token" });
        return send(res, 200, { ...this.issue(), scope: ["user:read:chat", "user:write:chat"], token_type: "bearer" });
      }
    }
    if (path === "/oauth2/validate") {
      if (!this.bearer(req)) return send(res, 401, { status: 401, message: "invalid access token" });
      return send(res, 200, { client_id: "client", login: this.broadcaster.login, user_id: this.broadcaster.id, scopes: ["user:read:chat", "user:write:chat"], expires_in: 3600 });
    }
    if (path === "/oauth2/revoke") {
      this.revoked.push(body.token);
      this.access.delete(body.token);
      return send(res, 200, {});
    }
    if (path === "/helix/eventsub/subscriptions") {
      const forced = this.subscribeStatus.shift();
      if (forced) return send(res, forced, { error: "forced", status: forced, message: "forced" });
      if (!this.bearer(req)) return send(res, 401, { error: "Unauthorized", status: 401, message: "Invalid OAuth token" });
      if (req.headers["client-id"] !== "client") return send(res, 401, { error: "Unauthorized", status: 401, message: "Client ID and OAuth token do not match" });
      this.subscriptions.push({ session: body.transport.session_id, condition: body.condition, type: body.type });
      return send(res, 202, { data: [{ id: `sub-${this.subscriptions.length}`, status: "enabled", type: body.type }] });
    }
    if (path === "/helix/chat/messages") {
      if (!this.bearer(req)) return send(res, 401, { error: "Unauthorized", status: 401, message: "Invalid OAuth token" });
      this.sent.push(body);
      if (this.dropReason) return send(res, 200, { data: [{ message_id: "", is_sent: false, drop_reason: { code: this.dropReason, message: "dropped" } }] });
      return send(res, 200, { data: [{ message_id: `m-${this.sent.length}`, is_sent: true }] });
    }
    send(res, 404, { error: "Not Found", status: 404 });
  }

  private socket(ws: WebSocket, url: string): void {
    const session = `session-${this.sockets.length + 1}`;
    this.sockets.push({ ws, session, url });
    ws.send(JSON.stringify(this.frame("session_welcome", { session: { id: session, status: "connected", keepalive_timeout_seconds: this.keepaliveS, reconnect_url: null } })));
  }

  keepaliveS = 10;
  private msgN = 0;

  frame(type: string, payload: unknown, subscriptionType?: string, id?: string) {
    return { metadata: { message_id: id ?? `msg-${++this.msgN}`, message_type: type, message_timestamp: new Date().toISOString(), ...(subscriptionType ? { subscription_type: subscriptionType, subscription_version: "1" } : {}) }, payload };
  }

  /** The socket the agent subscribed on last. */
  live(): WebSocket {
    const sub = this.subscriptions.at(-1);
    const s = this.sockets.find((x) => x.session === sub?.session && x.ws.readyState === x.ws.OPEN) ?? this.sockets.filter((x) => x.ws.readyState === x.ws.OPEN).at(-1);
    if (!s) throw new Error("no open socket");
    return s.ws;
  }

  /** Someone types in the streamer's chat. */
  chat(text: string, from: { id: string; name: string } = { id: "2002", name: "Ann" }, extra: Record<string, unknown> = {}, messageId?: string, on?: WebSocket): void {
    const event = {
      broadcaster_user_id: this.broadcaster.id,
      broadcaster_user_login: this.broadcaster.login,
      chatter_user_id: from.id,
      chatter_user_login: from.name.toLowerCase(),
      chatter_user_name: from.name,
      message_id: `chat-${++this.msgN}`,
      message: { text, fragments: [{ type: "text", text }] },
      message_type: "text",
      source_broadcaster_user_id: null,
      ...extra,
    };
    (on ?? this.live()).send(JSON.stringify(this.frame("notification", { subscription: { type: "channel.chat.message", version: "1" }, event }, "channel.chat.message", messageId)));
  }

  /** Twitch moves the session: the agent should open the new URL and drop the old socket after its welcome. */
  moveSession(): void {
    this.live().send(JSON.stringify(this.frame("session_reconnect", { session: { id: "old", status: "reconnecting", reconnect_url: `${this.urls.twitchEventSub}?moved=${this.sockets.length}` } })));
  }

  revoke(status: string): void {
    this.live().send(JSON.stringify(this.frame("revocation", { subscription: { type: "channel.chat.message", version: "1", status } })));
  }
}

/** Google's device flow and token endpoints, and the YouTube Data API calls the agent makes. */
export class FakeYouTube {
  approved = false;
  private n = 0;
  readonly access = new Set<string>();
  readonly refresh = new Set<string>();
  accessLifeS = 3600;
  /** The streamer's broadcasts, as liveBroadcasts.list returns them. */
  broadcasts: Array<{ id: string; snippet: { liveChatId?: string; title: string }; status: { lifeCycleStatus: string } }> = [];
  /** Chat messages so far, per live chat; pages are read from `pageToken` on. */
  readonly chats = new Map<string, Array<{ id: string; text: string; channelId: string; displayName: string; type?: string }>>();
  ended = new Set<string>();
  offline = new Set<string>();
  quotaExceeded = false;
  pollingIntervalMillis = 1;
  readonly calls: string[] = [];
  readonly inserted: Array<{ liveChatId: string; text: string }> = [];
  readonly revoked: string[] = [];
  private server = createServer((req, res) => void this.http(req, res));
  base = "";

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise((r) => this.server.close(r));
  }

  get urls() {
    return { googleAuth: `${this.base}/oauth`, youtubeApi: `${this.base}/youtube/v3` };
  }

  issue(): { access_token: string; refresh_token: string; expires_in: number } {
    const n = ++this.n;
    this.access.add(`ya-${n}`);
    this.refresh.add(`yr-${n}`);
    return { access_token: `ya-${n}`, refresh_token: `yr-${n}`, expires_in: this.accessLifeS };
  }

  say(liveChatId: string, text: string, from = { channelId: "UCann", displayName: "@ann" }, type = "textMessageEvent"): void {
    const list = this.chats.get(liveChatId) ?? [];
    list.push({ id: `yt-${list.length + 1}`, text, ...from, type });
    this.chats.set(liveChatId, list);
  }

  private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.base);
    const path = url.pathname;
    const body = req.method === "POST" ? await readJson(req) : {};
    this.calls.push(`${req.method} ${path.replace("/youtube/v3/", "")}`);
    const err = (status: number, reason: string) => send(res, status, { error: { code: status, message: reason, errors: [{ reason, domain: "youtube.liveChat" }] } });
    if (path === "/oauth/device/code") return send(res, 200, { device_code: "g-dev", user_code: "GQVQ-JKEC", verification_url: "https://www.google.com/device", expires_in: 1800, interval: 1 });
    if (path === "/oauth/token") {
      if (body.client_secret !== "secret") return send(res, 401, { error: "invalid_client" });
      if (body.grant_type === "urn:ietf:params:oauth:grant-type:device_code") return this.approved ? send(res, 200, { ...this.issue(), scope: "https://www.googleapis.com/auth/youtube", token_type: "Bearer" }) : send(res, 428, { error: "authorization_pending" });
      if (body.grant_type === "refresh_token") {
        if (!this.refresh.has(body.refresh_token)) return send(res, 400, { error: "invalid_grant" });
        const n = ++this.n;
        this.access.add(`ya-${n}`);
        return send(res, 200, { access_token: `ya-${n}`, expires_in: this.accessLifeS, token_type: "Bearer" });
      }
    }
    if (path === "/oauth/revoke") {
      this.revoked.push(body.token);
      return send(res, 200, {});
    }
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!this.access.has(token)) return err(401, "authError");
    if (this.quotaExceeded) return err(403, "quotaExceeded");
    if (path === "/youtube/v3/channels") return send(res, 200, { items: [{ id: "UCstreamer", snippet: { title: "Streamer" } }] });
    if (path === "/youtube/v3/liveBroadcasts") {
      if (url.searchParams.get("mine") !== "true") return err(400, "incompatibleParameters");
      return send(res, 200, { items: this.broadcasts });
    }
    if (path === "/youtube/v3/liveChat/messages" && req.method === "GET") {
      const id = url.searchParams.get("liveChatId") ?? "";
      if (this.ended.has(id)) return err(403, "liveChatEnded");
      const list = this.chats.get(id) ?? [];
      const from = Number(url.searchParams.get("pageToken") ?? "0");
      const items = list.slice(from).map((m) => ({ id: m.id, snippet: { type: m.type ?? "textMessageEvent", liveChatId: id, displayMessage: m.text, textMessageDetails: { messageText: m.text } }, authorDetails: { channelId: m.channelId, displayName: m.displayName, isChatOwner: m.channelId === "UCstreamer" } }));
      return send(res, 200, { items, nextPageToken: String(list.length), pollingIntervalMillis: this.pollingIntervalMillis, ...(this.offline.has(id) ? { offlineAt: new Date().toISOString() } : {}) });
    }
    if (path === "/youtube/v3/liveChat/messages" && req.method === "POST") {
      this.inserted.push({ liveChatId: body.snippet.liveChatId, text: body.snippet.textMessageDetails.messageText });
      this.say(body.snippet.liveChatId, body.snippet.textMessageDetails.messageText, { channelId: "UCstreamer", displayName: "@streamer" });
      return send(res, 200, { id: "inserted" });
    }
    send(res, 404, { error: { code: 404, message: "not found" } });
  }
}
