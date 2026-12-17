import WebSocket from "ws";
import type { Logger } from "../log.js";
import { discard } from "../sockets.js";
import type { HeardMessage } from "./core.js";
import { type ChatAdapter, type ChatState, type ChatStore, type ChatView, type DeviceCode, pollDevice, refreshTokens, startDevice } from "./oauth.js";

/** Read chat and post in it, as the streamer. */
export const TWITCH_SCOPES = "user:read:chat user:write:chat";

export interface TwitchUrls {
  auth: string;
  api: string;
  eventSub: string;
}
export const TWITCH_URLS: TwitchUrls = { auth: "https://id.twitch.tv/oauth2", api: "https://api.twitch.tv/helix", eventSub: "wss://eventsub.wss.twitch.tv/ws" };

const SEEN_MAX = 500;

/**
 * Twitch chat through EventSub over a WebSocket, signed in as the streamer with the device flow.
 * Twitch's rules it follows: subscribe within 10 s of the welcome; treat silence past the keepalive
 * as a dead socket; on `session_reconnect` open the new URL and drop the old socket only once the new
 * one is welcomed (its subscriptions move with it); validate the token every hour; posting goes
 * through Helix's chat endpoint, which says whether the message was sent.
 */
export class TwitchChat implements ChatAdapter {
  readonly platform = "twitch" as const;
  private state: ChatState;
  private problem: string | null = null;
  private device: DeviceCode | null = null;
  /** The socket chat arrives on. */
  private ws: WebSocket | null = null;
  /** After a session_reconnect: the new socket, until it is welcomed. */
  private next: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private keepalive: ReturnType<typeof setTimeout> | null = null;
  private keepaliveMs = 15_000;
  private validator: ReturnType<typeof setInterval> | null = null;
  private readonly seen = new Set<string>();
  /** A newer connect, a disconnect or a stop ends an older device flow's polling. */
  private authRun = 0;
  private readonly urls: TwitchUrls;

  constructor(
    private readonly d: {
      clientId?: string | undefined;
      store: ChatStore;
      hear: (m: HeardMessage) => void;
      onChange: () => void;
      log: Logger;
      fetch?: typeof fetch;
      urls?: Partial<TwitchUrls>;
      now?: () => number;
      validateMs?: number;
      /** The first reconnect's wait; it doubles up to 30 s. */
      reconnectMs?: number;
    },
  ) {
    this.state = d.clientId ? "off" : "unavailable";
    this.urls = { ...TWITCH_URLS, ...d.urls };
  }

  private get fetch(): typeof fetch {
    return this.d.fetch ?? fetch;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  get listening(): boolean {
    return this.state === "listening";
  }

  view(): ChatView {
    // A sign-in under way shows its code; the account already connected, if any, keeps reading chat meanwhile.
    const dev = this.device;
    const device = dev ? { userCode: dev.userCode, verificationUri: dev.verificationUri, expiresAt: dev.expiresAt } : null;
    return { platform: "twitch", state: device ? "authorizing" : this.state, account: this.d.store.account("twitch")?.name ?? null, device, problem: this.problem };
  }

  private set(state: ChatState, problem: string | null = null): void {
    if (state === this.state && problem === this.problem) return;
    this.state = state;
    this.problem = problem;
    this.d.onChange();
  }

  start(): void {
    this.stopped = false;
    if (!this.d.clientId) return;
    if (this.d.store.account("twitch")) this.open();
    this.validator = setInterval(() => void this.validate(), this.d.validateMs ?? 3600_000);
  }

  stop(): void {
    this.stopped = true;
    this.authRun++;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.validator) clearInterval(this.validator);
    this.validator = null;
    this.closeSockets();
  }

  async connect(): Promise<ChatView> {
    const clientId = this.d.clientId;
    if (!clientId) return this.view();
    const run = ++this.authRun;
    try {
      this.device = await startDevice(this.fetch, `${this.urls.auth}/device`, { client_id: clientId, scopes: TWITCH_SCOPES }, this.now());
    } catch (e) {
      this.d.log.warn("twitch sign-in didn't start", { error: e });
      this.set(this.state, "Twitch didn't answer: try again");
      return this.view();
    }
    this.problem = null;
    this.d.onChange();
    this.later(this.device.intervalMs, () => void this.pollAuth(run));
    return this.view();
  }

  private async pollAuth(run: number): Promise<void> {
    const dev = this.device;
    if (run !== this.authRun || this.stopped || !dev || !this.d.clientId) return;
    if (this.now() >= dev.expiresAt) return this.authEnded("The code ran out: connect again");
    const r = await pollDevice(this.fetch, `${this.urls.auth}/token`, { client_id: this.d.clientId, scopes: TWITCH_SCOPES, device_code: dev.deviceCode }, this.now()).catch(() => ({ wait: "pending" as const }));
    if (run !== this.authRun || this.stopped) return;
    if ("wait" in r) {
      if (r.wait === "slower") dev.intervalMs += 5000;
      return this.later(dev.intervalMs, () => void this.pollAuth(run));
    }
    if ("failed" in r) return this.authEnded(r.failed === "denied" ? "You said no on Twitch's page" : r.failed === "expired" ? "The code ran out: connect again" : "Twitch refused the sign-in: try again");
    const who = await this.whoIs(r.tokens.access).catch(() => null);
    if (run !== this.authRun || this.stopped) return;
    if (!who) return this.authEnded("Twitch didn't say whose account that is: try again");
    this.device = null;
    this.problem = null;
    this.d.store.setAccount("twitch", { ...r.tokens, id: who.user_id, name: who.login });
    this.d.log.info("twitch account connected", { account: who.login });
    this.closeSockets();
    this.attempt = 0;
    this.open();
  }

  /** A sign-in that didn't finish: whatever was connected before stays. */
  private authEnded(problem: string): void {
    this.device = null;
    this.problem = problem;
    this.d.onChange();
  }

  async disconnect(): Promise<ChatView> {
    this.authRun++;
    this.device = null;
    const account = this.d.store.account("twitch");
    this.d.store.setAccount("twitch", null);
    this.closeSockets();
    this.set(this.d.clientId ? "off" : "unavailable");
    if (account && this.d.clientId) {
      const body = new URLSearchParams({ client_id: this.d.clientId, token: account.access }).toString();
      await this.fetch(`${this.urls.auth}/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }).catch(() => undefined);
      this.d.log.info("twitch account disconnected", { account: account.name });
    }
    return this.view();
  }

  private async whoIs(access: string): Promise<{ user_id: string; login: string }> {
    const res = await this.fetch(`${this.urls.auth}/validate`, { headers: { authorization: `OAuth ${access}` } });
    if (!res.ok) throw new Error(`validate ${res.status}`);
    return (await res.json()) as { user_id: string; login: string };
  }

  /** Twitch asks apps to check their tokens hourly; a revoked one means the streamer must connect again. */
  private async validate(): Promise<void> {
    const a = this.d.store.account("twitch");
    if (!a || this.stopped) return;
    const res = await this.fetch(`${this.urls.auth}/validate`, { headers: { authorization: `OAuth ${a.access}` } }).catch(() => null);
    if (res?.status === 401) await this.refresh();
  }

  /** A good access token, refreshed when it is close to running out. */
  private async token(): Promise<string | null> {
    const a = this.d.store.account("twitch");
    if (!a) return null;
    return a.expiresAt - 120_000 > this.now() ? a.access : this.refresh();
  }

  private async refresh(): Promise<string | null> {
    const a = this.d.store.account("twitch");
    if (!a || !this.d.clientId) return null;
    if (!a.refresh) return this.signedOut();
    const r = await refreshTokens(this.fetch, `${this.urls.auth}/token`, { client_id: this.d.clientId }, a.refresh, this.now()).catch(() => null);
    if (r === null) return null;
    if (r === "signed_out") return this.signedOut();
    this.d.store.setAccount("twitch", { ...a, ...r });
    return r.access;
  }

  private signedOut(): null {
    this.d.log.warn("twitch signed the agent out");
    this.d.store.setAccount("twitch", null);
    this.closeSockets();
    this.set("off", "Twitch signed Crowdcue out: connect again");
    return null;
  }

  private open(url = this.urls.eventSub, moving = false): void {
    if (this.stopped) return;
    const ws = new WebSocket(url);
    if (moving) {
      discard(this.next, "terminate");
      this.next = ws;
    } else {
      this.ws = ws;
      if (this.state !== "listening") this.set("connecting", this.problem);
    }
    ws.on("message", (data) => this.onFrame(ws, String(data)));
    ws.on("error", () => undefined);
    ws.on("close", () => this.onClose(ws));
  }

  private onClose(ws: WebSocket): void {
    if (ws === this.next) {
      // The socket Twitch moved us to didn't come up; the old one carries on until Twitch closes it.
      this.next = null;
      return;
    }
    if (ws !== this.ws) return;
    this.ws = null;
    if (this.keepalive) clearTimeout(this.keepalive);
    if (this.stopped || !this.d.store.account("twitch")) return;
    if (this.state === "listening") this.d.log.warn("twitch chat link down; reconnecting");
    if (this.state !== "error") this.set("connecting", this.state === "listening" ? null : this.problem);
    const waitMs = Math.min(30_000, (this.d.reconnectMs ?? 1000) * 2 ** Math.min(this.attempt++, 5));
    this.later(waitMs, () => {
      if (!this.ws && !this.stopped) this.open();
    });
  }

  private armKeepalive(): void {
    if (this.keepalive) clearTimeout(this.keepalive);
    const ws = this.ws;
    this.keepalive = setTimeout(() => {
      if (ws !== this.ws || !ws) return;
      this.d.log.warn("twitch chat went quiet; reconnecting");
      ws.terminate();
    }, this.keepaliveMs);
  }

  private onFrame(ws: WebSocket, raw: string): void {
    let msg: { metadata?: { message_id?: string; message_type?: string; subscription_type?: string }; payload?: any };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (ws === this.ws) this.armKeepalive();
    const id = msg.metadata?.message_id;
    if (id) {
      // Twitch may send a message twice.
      if (this.seen.has(id)) return;
      this.seen.add(id);
      if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value!);
    }
    const payload = msg.payload ?? {};
    switch (msg.metadata?.message_type) {
      case "session_welcome": {
        this.keepaliveMs = (Number(payload.session?.keepalive_timeout_seconds) || 10) * 1000 + 5000;
        if (ws === this.next) {
          const old = this.ws;
          this.ws = ws;
          this.next = null;
          discard(old, "close");
          this.armKeepalive();
          this.d.log.info("twitch moved chat to a new socket");
          return;
        }
        if (ws === this.ws) void this.subscribe(ws, String(payload.session?.id));
        return;
      }
      case "notification":
        if (msg.metadata?.subscription_type === "channel.chat.message") this.onChat(payload.event);
        return;
      case "session_reconnect":
        if (ws === this.ws && typeof payload.session?.reconnect_url === "string") this.open(payload.session.reconnect_url, true);
        return;
      case "revocation": {
        const status = String(payload.subscription?.status ?? "");
        this.d.log.warn("twitch revoked the chat subscription", { status });
        this.closeSockets();
        if (status === "authorization_revoked" || status === "user_removed") {
          this.d.store.setAccount("twitch", null);
          return this.set("off", "Twitch withdrew Crowdcue's access: connect again");
        }
        return this.set("error", "Twitch stopped sending chat: connect again");
      }
    }
  }

  private async subscribe(ws: WebSocket, sessionId: string, retried = false): Promise<void> {
    const token = await this.token();
    const a = this.d.store.account("twitch");
    if (!token || !a || ws !== this.ws) return;
    const res = await this.fetch(`${this.urls.api}/eventsub/subscriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "client-id": this.d.clientId!, "content-type": "application/json" },
      body: JSON.stringify({ type: "channel.chat.message", version: "1", condition: { broadcaster_user_id: a.id, user_id: a.id }, transport: { method: "websocket", session_id: sessionId } }),
    }).catch(() => null);
    if (ws !== this.ws) return;
    if (res && (res.status === 202 || res.status === 409)) {
      this.attempt = 0;
      this.d.log.info("twitch chat connected", { account: a.name });
      return this.set("listening");
    }
    if (res?.status === 401 && !retried) {
      if (await this.refresh()) return this.subscribe(ws, sessionId, true);
      return;
    }
    if (res?.status === 403) {
      this.closeSockets();
      return this.set("error", "Crowdcue's Twitch access can't read chat: connect again");
    }
    this.d.log.warn("twitch chat subscription failed", { status: res?.status ?? "unreachable" });
    ws.close();
  }

  private onChat(e: any): void {
    if (!e || typeof e.message_id !== "string" || typeof e.chatter_user_id !== "string") return;
    // Shared chat: messages from the other channels in the session aren't the streamer's own chat.
    if (e.source_broadcaster_user_id && e.source_broadcaster_user_id !== e.broadcaster_user_id) return;
    this.d.hear({ platform: "twitch", id: e.message_id, chatter: e.chatter_user_id, name: String(e.chatter_user_name ?? e.chatter_user_login ?? ""), text: String(e.message?.text ?? "") });
  }

  async send(text: string, to?: { id: string }): Promise<boolean> {
    const a = this.d.store.account("twitch");
    let token = await this.token();
    if (!a || !token) return false;
    const post = (t: string) =>
      this.fetch(`${this.urls.api}/chat/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${t}`, "client-id": this.d.clientId!, "content-type": "application/json" },
        body: JSON.stringify({ broadcaster_id: a.id, sender_id: a.id, message: text.slice(0, 500), ...(to ? { reply_parent_message_id: to.id } : {}) }),
      }).catch(() => null);
    let res = await post(token);
    if (res?.status === 401 && (token = await this.refresh())) res = await post(token);
    if (!res?.ok) return false;
    const sent = ((await res.json().catch(() => null)) as { data?: Array<{ is_sent?: boolean; drop_reason?: { code?: string } }> } | null)?.data?.[0];
    if (!sent?.is_sent) this.d.log.warn("twitch dropped a reply", { reason: sent?.drop_reason?.code ?? "unknown" });
    return !!sent?.is_sent;
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  private closeSockets(): void {
    if (this.keepalive) clearTimeout(this.keepalive);
    this.keepalive = null;
    discard(this.ws, "close");
    discard(this.next, "close");
    this.ws = null;
    this.next = null;
  }
}
