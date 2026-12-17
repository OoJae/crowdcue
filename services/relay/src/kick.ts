import { createHash, randomBytes, verify as verifySignature } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { KickChat } from "@crowdcue/protocol";
import { z } from "zod";
import type { RelayConfig } from "./config.js";
import type { Logger } from "./log.js";
import type { KickAccountRecord, RelayStore } from "./store.js";

type KickConfig = NonNullable<RelayConfig["kick"]>;
export type KickView = Omit<KickChat, "type">;
export const KICK_UNAVAILABLE: KickView = { state: "unavailable", account: null, authorize: null, problem: null };

/** Read the streamer's name, post in their chat, subscribe to their chat's events. */
export const KICK_SCOPES = "user:read chat:write events:subscribe";
const CHAT_EVENT = "chat.message.sent";
/** How long the link to Kick's page is good for. */
const AUTHORIZE_MS = 10 * 60_000;
/** A token this close to running out is refreshed before use. Kick's last two hours. */
const REFRESH_BEFORE_MS = 5 * 60_000;
/** A webhook older than this is dropped: a command that late isn't worth answering, and no replay can be older. */
const WEBHOOK_MAX_AGE_MS = 10 * 60_000;
/** Kick's public key may rotate: on a signature that doesn't check out it is fetched again, at most this often. */
const KEY_REFETCH_MS = 60_000;
export const MAX_WEBHOOK_BYTES = 64 * 1024;

const TokenResponse = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), expires_in: z.number().positive(), scope: z.string().optional() });
const UsersResponse = z.object({ data: z.array(z.object({ user_id: z.number().int(), name: z.string().min(1).max(100) })).min(1) });
const SubscribeResponse = z.object({ data: z.array(z.object({ subscription_id: z.string().nullish(), name: z.string().optional(), error: z.string().nullish() })) });
const SubscriptionsResponse = z.object({ data: z.array(z.object({ id: z.string().min(1), event: z.string().optional(), broadcaster_user_id: z.number().int().optional() })) });
const ChatResponse = z.object({ data: z.object({ is_sent: z.boolean() }) });
const PublicKeyResponse = z.object({ data: z.object({ public_key: z.string().min(1) }) });
const ChatMessageSent = z.object({
  message_id: z.string().min(1).max(100),
  broadcaster: z.object({ user_id: z.number().int() }),
  sender: z.object({ user_id: z.number().int(), username: z.string().min(1).max(100) }),
  content: z.string(),
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROBLEMS = {
  denied: "You said no on Kick's page",
  expired: "The link ran out: connect again",
  rejected: "Kick didn't accept the sign-in: connect again",
  scopes: "Crowdcue's Kick access can't read and answer chat: connect again",
  signedOut: "Kick signed Crowdcue out: connect again",
  moved: "That Kick account was connected to another stream: connect again",
  subscribe: "Kick hasn't let Crowdcue read your chat yet; trying again every minute",
  unreachable: "Kick didn't answer: connect again",
};

/** The page the streamer lands on after Kick's. */
export interface KickPage {
  status: number;
  title: string;
  text: string;
}

interface Pending {
  slug: string;
  verifier: string;
  url: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

type TokenResult = { kind: "ok"; tokens: z.infer<typeof TokenResponse> } | { kind: "refused" } | { kind: "down" };

/**
 * The operator's Kick app, run by the relay on behalf of each streamer who connects Kick.
 *
 * Kick delivers chat by webhook, one public address per app, which a streamer's own node doesn't
 * have; so the relay holds the app, takes each streamer through Kick's sign-in (OAuth with PKCE),
 * keeps their Kick token, checks every webhook's signature, and passes chat from the streamer's
 * own channel to their agent. The agent decides every reply, as it does on Twitch and YouTube, and
 * the relay posts it in the streamer's chat as the streamer. It checks each subscription hourly and
 * makes it again if Kick dropped it (Kick drops one whose deliveries fail for a day).
 */
export class KickApp {
  /** OAuth state -> the authorization it belongs to. */
  private readonly pending = new Map<string, Pending>();
  private readonly connecting = new Set<string>();
  private readonly problems = new Map<string, string>();
  private readonly refreshing = new Map<string, Promise<KickAccountRecord | null>>();
  /** Webhook message ids seen lately, oldest first: Kick may deliver one twice. */
  private readonly seen = new Map<string, number>();
  private readonly checkedAt = new Map<string, number>();
  private readonly orphansLogged = new Set<number>();
  private key: { pem: string; at: number } | null = null;
  private keyTriedAt = 0;
  private keyFetch: Promise<string | null> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private readonly fetch: typeof fetch;
  readonly counters = { messages: 0, badSignatures: 0, stale: 0, duplicates: 0, orphans: 0, replies: 0, repliesFailed: 0, resubscribed: 0 };

  constructor(
    private readonly d: {
      config: KickConfig;
      /** `<publicUrl>/kick/callback`, as registered with Kick. */
      redirectUri: () => string;
      store: RelayStore;
      log: Logger;
      /** What a streamer's studio shows about Kick changed. */
      tell: (slug: string, view: KickView) => void;
      /** A message from this streamer's own Kick chat. */
      deliver: (slug: string, m: { id: string; chatter: string; name: string; text: string }) => void;
      fetch?: typeof fetch;
      now?: () => number;
    },
  ) {
    this.fetch = d.fetch ?? fetch;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private get authBase(): string {
    return this.d.config.authUrl.replace(/\/+$/, "");
  }

  private get apiBase(): string {
    return this.d.config.apiUrl.replace(/\/+$/, "");
  }

  start(): void {
    this.timer ??= setInterval(() => void this.check(), this.d.config.retryMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }

  // ---- What the studio shows ---------------------------------------------------------------------

  view(slug: string): KickView {
    const account = this.d.store.kickAccount(slug);
    if (this.connecting.has(slug)) return { state: "connecting", account: account?.name ?? null, authorize: null, problem: null };
    const auth = this.pendingFor(slug);
    if (auth) return { state: "authorizing", account: account?.name ?? null, authorize: { url: auth.url, expiresAt: auth.expiresAt }, problem: null };
    if (account) return account.subscriptionId ? { state: "listening", account: account.name, authorize: null, problem: null } : { state: "error", account: account.name, authorize: null, problem: PROBLEMS.subscribe };
    // A link still on file here has run out (its timer just hasn't dropped it yet).
    const ranOut = [...this.pending.values()].some((p) => p.slug === slug);
    return { state: "off", account: null, authorize: null, problem: ranOut ? PROBLEMS.expired : (this.problems.get(slug) ?? null) };
  }

  private tell(slug: string): void {
    this.d.tell(slug, this.view(slug));
  }

  private pendingFor(slug: string): Pending | null {
    const now = this.now();
    for (const p of this.pending.values()) if (p.slug === slug && p.expiresAt > now) return p;
    return null;
  }

  private dropPending(slug: string): void {
    for (const [state, p] of this.pending)
      if (p.slug === slug) {
        clearTimeout(p.timer);
        this.pending.delete(state);
      }
  }

  // ---- Connecting: Kick's sign-in ----------------------------------------------------------------

  /** The streamer pressed Connect: a fresh link to Kick's page, good for 10 minutes. */
  connect(slug: string): KickView {
    this.dropPending(slug);
    this.problems.delete(slug);
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: this.d.config.clientId, redirect_uri: this.d.redirectUri(), scope: KICK_SCOPES, state, code_challenge: challenge, code_challenge_method: "S256" });
    const expiresAt = this.now() + AUTHORIZE_MS;
    const timer = setTimeout(() => {
      if (!this.pending.delete(state)) return;
      if (!this.d.store.kickAccount(slug)) this.problems.set(slug, PROBLEMS.expired);
      this.tell(slug);
    }, AUTHORIZE_MS);
    timer.unref?.();
    this.pending.set(state, { slug, verifier, url: `${this.authBase}/oauth/authorize?${q}`, expiresAt, timer });
    this.tell(slug);
    return this.view(slug);
  }

  /** Kick sent the streamer back (GET /kick/callback). */
  async callback(q: URLSearchParams): Promise<KickPage> {
    const state = q.get("state") ?? "";
    const p = this.pending.get(state);
    if (!p || p.expiresAt <= this.now()) return { status: 400, title: "That link ran out", text: "Press Connect for Kick in your studio, then use the new link." };
    this.pending.delete(state);
    clearTimeout(p.timer);
    const slug = p.slug;
    const ended = (problem: string, page: KickPage): KickPage => {
      if (!this.d.store.kickAccount(slug)) this.problems.set(slug, problem);
      this.tell(slug);
      return page;
    };
    const error = q.get("error");
    if (error) return ended(error === "access_denied" ? PROBLEMS.denied : PROBLEMS.rejected, { status: 200, title: "Kick wasn't connected", text: "Nothing changed. You can close this tab." });
    const code = q.get("code");
    if (!code) return ended(PROBLEMS.rejected, { status: 400, title: "Kick wasn't connected", text: "Kick sent no sign-in. Press Connect for Kick in your studio to try again." });

    this.connecting.add(slug);
    this.tell(slug);
    try {
      const r = await this.tokenRequest({ grant_type: "authorization_code", client_id: this.d.config.clientId, client_secret: this.d.config.clientSecret, redirect_uri: this.d.redirectUri(), code_verifier: p.verifier, code });
      if (r.kind !== "ok" || !r.tokens.refresh_token) return ended(r.kind === "down" ? PROBLEMS.unreachable : PROBLEMS.rejected, { status: 502, title: "Kick wasn't connected", text: "Kick didn't accept the sign-in. Press Connect for Kick in your studio to try again." });
      const t = r.tokens;
      const refreshToken: string = r.tokens.refresh_token;
      // Space-separated, as OAuth says; commas or pluses are taken too, in case Kick formats it otherwise.
      const granted = new Set((t.scope ?? KICK_SCOPES).split(/[\s,+]+/));
      if (!KICK_SCOPES.split(" ").every((s) => granted.has(s))) {
        await this.revoke(t.access_token, t.refresh_token);
        return ended(PROBLEMS.scopes, { status: 200, title: "Kick wasn't connected", text: "Crowdcue needs to read and answer your chat. Press Connect for Kick in your studio and allow all of it." });
      }
      const me = await this.request(t.access_token, "GET", "/users");
      const user = me && me.status === 200 ? UsersResponse.safeParse(me.json) : null;
      if (!user?.success) {
        await this.revoke(t.access_token, t.refresh_token);
        return ended(PROBLEMS.unreachable, { status: 502, title: "Kick wasn't connected", text: "Kick didn't say whose account it is. Press Connect for Kick in your studio to try again." });
      }
      const { user_id: userId, name } = user.data.data[0]!;
      const old = this.d.store.kickAccount(slug);
      let subscriptionId = old?.userId === userId ? old.subscriptionId : null;
      // One Kick channel answers to one stream here: the one it was connected to last, by someone signed in to it.
      const other = this.d.store.kickSlugOf(userId);
      if (other && other !== slug) {
        const moved = this.d.store.kickAccount(other)!;
        this.d.store.setKickAccount(other, null);
        this.problems.set(other, PROBLEMS.moved);
        this.tell(other);
        this.d.log.info("a Kick account moved to another streamer", { from: other, to: slug });
        // Its subscription carries over: the same channel, the same app.
        subscriptionId ??= moved.subscriptionId;
      }
      if (old && old.userId !== userId) await this.release(old);
      this.d.store.setKickAccount(slug, { userId, name, access: t.access_token, refresh: refreshToken, expiresAt: this.now() + t.expires_in * 1000, subscriptionId, at: this.now() });
      this.problems.delete(slug);
      this.connecting.delete(slug);
      await this.ensureSubscribed(slug);
      this.d.log.info("a streamer connected Kick", { slug, subscribed: !!this.d.store.kickAccount(slug)?.subscriptionId });
      return { status: 200, title: "Kick is connected", text: `Crowdcue answers !cue in ${name}'s chat. You can close this tab.` };
    } catch (e) {
      this.d.log.warn("connecting Kick failed", { slug, error: e instanceof Error ? e.message : String(e) });
      return ended(PROBLEMS.unreachable, { status: 502, title: "Kick wasn't connected", text: "Kick didn't answer. Press Connect for Kick in your studio to try again." });
    } finally {
      this.connecting.delete(slug);
      this.tell(slug);
    }
  }

  /** Forgets the streamer's Kick account, and gives its subscription and tokens back to Kick. */
  async disconnect(slug: string): Promise<KickView> {
    this.dropPending(slug);
    this.problems.delete(slug);
    const a = this.d.store.kickAccount(slug);
    if (a) {
      this.d.store.setKickAccount(slug, null);
      this.tell(slug);
      await this.release(a);
      this.d.log.info("a streamer disconnected Kick", { slug });
    }
    this.tell(slug);
    return this.view(slug);
  }

  // ---- Kick's webhook ----------------------------------------------------------------------------

  /**
   * One delivery from Kick (POST /kick/webhook), answered with an HTTP status. Only a delivery
   * Kick signed is read; one that is late, seen before, or not chat is accepted and dropped, so Kick
   * doesn't retry it.
   */
  async webhook(headers: IncomingHttpHeaders, raw: Buffer): Promise<number> {
    const h = (k: string) => {
      const v = headers[k];
      return typeof v === "string" && v.length <= 200 ? v : undefined;
    };
    const id = h("kick-event-message-id");
    const ts = h("kick-event-message-timestamp");
    const sig = headers["kick-event-signature"];
    const type = h("kick-event-type");
    if (!id || !ts || typeof sig !== "string" || sig.length > 2048 || !type) return 400;
    if (!(await this.verified(Buffer.concat([Buffer.from(`${id}.${ts}.`), raw]), sig))) {
      this.counters.badSignatures++;
      return 403;
    }
    const at = Date.parse(ts);
    const now = this.now();
    if (!Number.isFinite(at) || Math.abs(now - at) > WEBHOOK_MAX_AGE_MS) {
      this.counters.stale++;
      return 200;
    }
    for (const [k, t] of this.seen) {
      if (now - t <= WEBHOOK_MAX_AGE_MS && this.seen.size <= 20_000) break;
      this.seen.delete(k);
    }
    if (this.seen.has(id)) {
      this.counters.duplicates++;
      return 200;
    }
    this.seen.set(id, now);
    if (type !== CHAT_EVENT || h("kick-event-version") !== "1") return 200;
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return 400;
    }
    const m = ChatMessageSent.safeParse(body);
    if (!m.success) {
      this.d.log.warn("Kick sent a chat message the relay doesn't understand", { issues: m.error.issues.length });
      return 200;
    }
    const slug = this.d.store.kickSlugOf(m.data.broadcaster.user_id);
    if (!slug) {
      // A subscription left over from an account that is gone: nobody here reads that channel.
      this.counters.orphans++;
      if (!this.orphansLogged.has(m.data.broadcaster.user_id) && this.orphansLogged.size < 1000) {
        this.orphansLogged.add(m.data.broadcaster.user_id);
        this.d.log.warn("Kick sent chat from a channel no streamer here has connected");
      }
      return 200;
    }
    this.counters.messages++;
    this.d.deliver(slug, { id: m.data.message_id, chatter: String(m.data.sender.user_id), name: m.data.sender.username, text: m.data.content.slice(0, 500) });
    return 200;
  }

  private async verified(data: Buffer, signature: string): Promise<boolean> {
    const check = (pem: string): boolean => {
      try {
        return verifySignature("sha256", data, pem, Buffer.from(signature, "base64"));
      } catch {
        return false;
      }
    };
    const pem = this.key?.pem ?? (await this.publicKey());
    if (pem && check(pem)) return true;
    // Perhaps Kick rotated its key: fetch it again, but not on every bad request.
    if (this.now() - this.keyTriedAt < KEY_REFETCH_MS) return false;
    const fresh = await this.publicKey();
    return !!fresh && fresh !== pem && check(fresh);
  }

  private publicKey(): Promise<string | null> {
    this.keyFetch ??= (async () => {
      this.keyTriedAt = this.now();
      try {
        const res = await this.fetch(`${this.apiBase}/public-key`, { signal: AbortSignal.timeout(10_000) });
        const parsed = PublicKeyResponse.safeParse(await res.json());
        if (!res.ok || !parsed.success) return this.key?.pem ?? null;
        this.key = { pem: parsed.data.data.public_key, at: this.now() };
        return this.key.pem;
      } catch {
        return this.key?.pem ?? null;
      }
    })().finally(() => {
      this.keyFetch = null;
    });
    return this.keyFetch;
  }

  // ---- Posting in chat ---------------------------------------------------------------------------

  /** Posts in the streamer's Kick chat as the streamer, answering `replyTo` if Kick can. */
  async send(slug: string, text: string, replyTo?: string): Promise<boolean> {
    const a = this.d.store.kickAccount(slug);
    if (!a) return false;
    const r = await this.asStreamer(slug, "POST", "/chat", { type: "user", content: text.slice(0, 500), broadcaster_user_id: a.userId, ...(replyTo && UUID.test(replyTo) ? { reply_to_message_id: replyTo } : {}) });
    const parsed = r && r.status >= 200 && r.status < 300 ? ChatResponse.safeParse(r.json) : null;
    const sent = !!parsed?.success && parsed.data.data.is_sent;
    if (sent) this.counters.replies++;
    else {
      this.counters.repliesFailed++;
      this.d.log.warn("Kick didn't post a chat reply", { slug, status: r?.status ?? null });
    }
    return sent;
  }

  // ---- Keeping subscriptions alive ---------------------------------------------------------------

  /** Checks every connected account's subscription that is due: hourly, or every minute while it is missing. */
  async check(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const [slug, a] of this.d.store.kickAccounts()) {
        const due = !a.subscriptionId || this.now() - (this.checkedAt.get(slug) ?? 0) >= this.d.config.checkMs;
        if (due) await this.ensureSubscribed(slug).catch((e) => this.d.log.warn("couldn't check a Kick chat subscription", { slug, error: e instanceof Error ? e.message : String(e) }));
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Makes sure Kick sends this streamer's chat here: exactly one subscription, made again if Kick dropped it. */
  private async ensureSubscribed(slug: string): Promise<void> {
    const before = this.d.store.kickAccount(slug);
    if (!before) return;
    const list = await this.asStreamer(slug, "GET", "/events/subscriptions");
    const parsed = list && list.status === 200 ? SubscriptionsResponse.safeParse(list.json) : null;
    if (!parsed?.success) return; // Kick didn't answer: keep what is known, and ask again next time.
    const a = this.d.store.kickAccount(slug);
    if (!a) return;
    const ours = parsed.data.data.filter((s) => (s.event ?? CHAT_EVENT) === CHAT_EVENT && (s.broadcaster_user_id ?? a.userId) === a.userId);
    const keep = ours.find((s) => s.id === a.subscriptionId) ?? ours[0] ?? null;
    // More than one would deliver every message more than once.
    for (const extra of ours) if (extra !== keep) await this.asStreamer(slug, "DELETE", `/events/subscriptions?id=${encodeURIComponent(extra.id)}`);
    let id = keep?.id ?? null;
    if (!id) {
      const r = await this.asStreamer(slug, "POST", "/events/subscriptions", { broadcaster_user_id: a.userId, events: [{ name: CHAT_EVENT, version: 1 }], method: "webhook" });
      const made = r && r.status >= 200 && r.status < 300 ? SubscribeResponse.safeParse(r.json) : null;
      id = (made?.success && made.data.data.find((s) => s.subscription_id && !s.error)?.subscription_id) || null;
      if (id) {
        if (a.subscriptionId) this.counters.resubscribed++;
        this.d.log.info(a.subscriptionId ? "Kick had dropped a chat subscription; made it again" : "subscribed to a streamer's Kick chat", { slug });
      } else this.d.log.warn("Kick refused a chat subscription", { slug, status: r?.status ?? null, error: made?.success ? (made.data.data[0]?.error ?? null) : null });
    }
    this.checkedAt.set(slug, this.now());
    const now = this.d.store.kickAccount(slug);
    if (now && now.subscriptionId !== id) {
      this.d.store.setKickAccount(slug, { ...now, subscriptionId: id });
      this.tell(slug);
    }
  }

  // ---- Talking to Kick ---------------------------------------------------------------------------

  private async request(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown } | null> {
    try {
      const res = await this.fetch(`${this.apiBase}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, json };
    } catch {
      return null;
    }
  }

  /** Calls Kick's API as the streamer, refreshing their token first if it is about to run out, and once more if Kick says it is no good. */
  private async asStreamer(slug: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown } | null> {
    let a = await this.fresh(slug, false);
    if (!a) return null;
    let r = await this.request(a.access, method, path, body);
    if (r?.status === 401) {
      a = await this.fresh(slug, true);
      if (!a) return null;
      r = await this.request(a.access, method, path, body);
    }
    return r;
  }

  private async fresh(slug: string, force: boolean): Promise<KickAccountRecord | null> {
    const a = this.d.store.kickAccount(slug);
    if (!a) return null;
    if (!force && a.expiresAt - this.now() > REFRESH_BEFORE_MS) return a;
    let p = this.refreshing.get(slug);
    if (!p) {
      p = this.refresh(slug, a).finally(() => this.refreshing.delete(slug));
      this.refreshing.set(slug, p);
    }
    return p;
  }

  private async refresh(slug: string, a: KickAccountRecord): Promise<KickAccountRecord | null> {
    const r = await this.tokenRequest({ grant_type: "refresh_token", client_id: this.d.config.clientId, client_secret: this.d.config.clientSecret, refresh_token: a.refresh });
    const cur = this.d.store.kickAccount(slug);
    // Disconnected, or connected again, while Kick was asked: the newer record stands.
    if (!cur || cur.refresh !== a.refresh) return cur;
    if (r.kind === "ok") {
      const next: KickAccountRecord = { ...cur, access: r.tokens.access_token, refresh: r.tokens.refresh_token ?? cur.refresh, expiresAt: this.now() + r.tokens.expires_in * 1000 };
      this.d.store.setKickAccount(slug, next);
      return next;
    }
    if (r.kind === "refused") {
      // The refresh token is no good any more: only the streamer can connect again.
      this.d.store.setKickAccount(slug, null);
      this.problems.set(slug, PROBLEMS.signedOut);
      this.d.log.warn("Kick signed a streamer out", { slug });
      this.tell(slug);
      return null;
    }
    // Kick didn't answer: the old token is used while it lasts.
    return cur.expiresAt > this.now() ? cur : null;
  }

  private async tokenRequest(form: Record<string, string>): Promise<TokenResult> {
    try {
      const res = await this.fetch(`${this.authBase}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 400 || res.status === 401) return { kind: "refused" };
      const parsed = TokenResponse.safeParse(await res.json().catch(() => null));
      return res.ok && parsed.success ? { kind: "ok", tokens: parsed.data } : { kind: "down" };
    } catch {
      return { kind: "down" };
    }
  }

  private async revoke(access: string, refresh?: string): Promise<void> {
    const one = (token: string, hint: string) =>
      this.fetch(`${this.authBase}/oauth/revoke?${new URLSearchParams({ token, token_hint_type: hint })}`, { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (refresh) await one(refresh, "refresh_token");
    await one(access, "access_token");
  }

  /** Ends a dropped account's subscription and gives its tokens back, as far as Kick answers. */
  private async release(a: KickAccountRecord): Promise<void> {
    let access = a.access;
    if (a.subscriptionId) {
      const path = `/events/subscriptions?id=${encodeURIComponent(a.subscriptionId)}`;
      const r = await this.request(access, "DELETE", path);
      if (r?.status === 401) {
        // The subscription would keep delivering a channel nobody reads: refresh just to end it.
        const t = await this.tokenRequest({ grant_type: "refresh_token", client_id: this.d.config.clientId, client_secret: this.d.config.clientSecret, refresh_token: a.refresh });
        if (t.kind === "ok") {
          access = t.tokens.access_token;
          await this.request(access, "DELETE", path);
          await this.revoke(access, t.tokens.refresh_token ?? a.refresh);
          return;
        }
      }
    }
    await this.revoke(access, a.refresh);
  }

  stats() {
    const accounts = this.d.store.kickAccounts();
    return { accounts: accounts.length, listening: accounts.filter(([, a]) => a.subscriptionId).length, ...this.counters };
  }
}

/** The page shown after Kick's: plain, nothing loaded, the sign-in code in the URL never sent on. */
export function kickPageHtml(page: KickPage): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(page.title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1d1d1f}h1{font-size:1.4rem}</style></head><body><h1>${esc(page.title)}</h1><p>${esc(page.text)}</p></body></html>`;
}

export const KICK_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
