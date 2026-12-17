import type { Logger } from "../log.js";
import type { HeardMessage } from "./core.js";
import { type ChatAdapter, type ChatState, type ChatStore, type ChatView, type DeviceCode, pollDevice, refreshTokens, startDevice } from "./oauth.js";

/** The device flow allows `youtube` or `youtube.readonly`; posting replies needs the first. */
export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube";

export interface YouTubeUrls {
  auth: string;
  api: string;
}
export const YOUTUBE_URLS: YouTubeUrls = { auth: "https://oauth2.googleapis.com", api: "https://www.googleapis.com/youtube/v3" };

/** What each call costs of the Google project's daily units. */
const COST = { broadcasts: 1, channels: 1, messages: 5, insert: 20 } as const;
/** YouTube's longest chat message. */
const MAX_MESSAGE = 200;
/** Reasons that mean the chat being read is over: look for the next live stream. */
const CHAT_OVER = new Set(["liveChatEnded", "liveChatNotFound", "liveChatDisabled"]);
const OUT_OF_UNITS = new Set(["quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded"]);

type ApiResult = { body: any } | { error: true; status: number; reason: string };

/**
 * YouTube live chat through the Data API, signed in as the streamer with the device flow. There is
 * no push: the agent finds the live broadcast (only while the stream is on, so a node left running
 * all week spends nothing), then polls its chat no faster than YouTube says and no faster than
 * `minPollMs`. Every call is counted against `dailyUnits`, by Pacific day as Google counts them,
 * because the units are the Google project's and every node using it shares them.
 */
export class YouTubeChat implements ChatAdapter {
  readonly platform = "youtube" as const;
  private state: ChatState;
  private problem: string | null = null;
  private device: DeviceCode | null = null;
  private stopped = true;
  private authRun = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private liveChatId: string | null = null;
  private pageToken: string | null = null;
  /** The first page of a chat is history: skipped. */
  private first = true;
  private readonly urls: YouTubeUrls;
  private readonly day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" });

  constructor(
    private readonly d: {
      clientId?: string | undefined;
      clientSecret?: string | undefined;
      store: ChatStore;
      hear: (m: HeardMessage) => void;
      onChange: () => void;
      log: Logger;
      /** Whether the streamer is on air: only then is a live broadcast looked for. */
      active: () => boolean;
      fetch?: typeof fetch;
      urls?: Partial<YouTubeUrls>;
      now?: () => number;
      /** How often to look for a live broadcast while on air. */
      detectMs?: number;
      /** The fastest chat is read, whatever YouTube allows. */
      minPollMs?: number;
      /** Units this node may use a day. */
      dailyUnits?: number;
      /** After an error, or with the units used up, the next try. */
      retryMs?: number;
    },
  ) {
    this.state = this.configured ? "off" : "unavailable";
    this.urls = { ...YOUTUBE_URLS, ...d.urls };
  }

  private get configured(): boolean {
    return !!(this.d.clientId && this.d.clientSecret);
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

  /** Units used today, Pacific time. */
  unitsUsed(): number {
    return this.d.store.youtubeUnits(this.day.format(this.now()));
  }

  private canSpend(n: number): boolean {
    return this.unitsUsed() + n <= (this.d.dailyUnits ?? 4000);
  }

  private spend(n: number): void {
    const day = this.day.format(this.now());
    this.d.store.setYoutubeUnits(day, this.d.store.youtubeUnits(day) + n);
  }

  view(): ChatView {
    const dev = this.device;
    const device = dev ? { userCode: dev.userCode, verificationUri: dev.verificationUri, expiresAt: dev.expiresAt } : null;
    return { platform: "youtube", state: device ? "authorizing" : this.state, account: this.d.store.account("youtube")?.name ?? null, device, problem: this.problem };
  }

  private set(state: ChatState, problem: string | null = null): void {
    if (state === this.state && problem === this.problem) return;
    this.state = state;
    this.problem = problem;
    this.d.onChange();
  }

  start(): void {
    this.stopped = false;
    if (this.configured && this.d.store.account("youtube")) {
      this.set("waiting");
      this.schedule(0);
    }
  }

  stop(): void {
    this.stopped = true;
    this.authRun++;
    if (this.timer) clearTimeout(this.timer);
    if (this.authTimer) clearTimeout(this.authTimer);
    this.timer = this.authTimer = null;
  }

  private secrets(): Record<string, string> {
    return { client_id: this.d.clientId!, client_secret: this.d.clientSecret! };
  }

  async connect(): Promise<ChatView> {
    if (!this.configured) return this.view();
    const run = ++this.authRun;
    try {
      this.device = await startDevice(this.fetch, `${this.urls.auth}/device/code`, { client_id: this.d.clientId!, scope: YOUTUBE_SCOPE }, this.now());
    } catch (e) {
      this.d.log.warn("youtube sign-in didn't start", { error: e });
      this.set(this.state, "Google didn't answer: try again");
      return this.view();
    }
    this.problem = null;
    this.d.onChange();
    this.authLater(this.device.intervalMs, run);
    return this.view();
  }

  private authLater(ms: number, run: number): void {
    if (this.authTimer) clearTimeout(this.authTimer);
    this.authTimer = setTimeout(() => void this.pollAuth(run), ms);
  }

  private async pollAuth(run: number): Promise<void> {
    const dev = this.device;
    if (run !== this.authRun || this.stopped || !dev) return;
    if (this.now() >= dev.expiresAt) return this.authEnded("The code ran out: connect again");
    const r = await pollDevice(this.fetch, `${this.urls.auth}/token`, { ...this.secrets(), device_code: dev.deviceCode }, this.now()).catch(() => ({ wait: "pending" as const }));
    if (run !== this.authRun || this.stopped) return;
    if ("wait" in r) {
      if (r.wait === "slower") dev.intervalMs += 5000;
      return this.authLater(dev.intervalMs, run);
    }
    if ("failed" in r) return this.authEnded(r.failed === "denied" ? "You said no on Google's page" : r.failed === "expired" ? "The code ran out: connect again" : "Google refused the sign-in: try again");
    // Whose channel this is: the studio shows its title.
    const res = await this.fetch(`${this.urls.api}/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${r.tokens.access}` } }).catch(() => null);
    this.spend(COST.channels);
    const channel = res?.ok ? (((await res.json()) as { items?: Array<{ id: string; snippet?: { title?: string } }> }).items?.[0] ?? null) : null;
    if (run !== this.authRun || this.stopped) return;
    if (!channel) return this.authEnded("That Google account has no YouTube channel");
    if (!r.tokens.refresh) return this.authEnded("Google gave no lasting sign-in: try again");
    this.device = null;
    this.problem = null;
    this.d.store.setAccount("youtube", { ...r.tokens, id: channel.id, name: channel.snippet?.title ?? channel.id });
    this.d.log.info("youtube account connected", { account: channel.snippet?.title });
    this.liveChatId = null;
    this.set("waiting");
    this.schedule(0);
  }

  private authEnded(problem: string): void {
    this.device = null;
    this.problem = problem;
    this.d.onChange();
  }

  async disconnect(): Promise<ChatView> {
    this.authRun++;
    this.device = null;
    if (this.timer) clearTimeout(this.timer);
    const account = this.d.store.account("youtube");
    this.d.store.setAccount("youtube", null);
    this.liveChatId = null;
    this.set(this.configured ? "off" : "unavailable");
    if (account) {
      const body = new URLSearchParams({ token: account.refresh ?? account.access }).toString();
      await this.fetch(`${this.urls.auth}/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }).catch(() => undefined);
      this.d.log.info("youtube account disconnected", { account: account.name });
    }
    return this.view();
  }

  private async token(): Promise<string | null> {
    const a = this.d.store.account("youtube");
    if (!a) return null;
    return a.expiresAt - 120_000 > this.now() ? a.access : this.refresh();
  }

  private async refresh(): Promise<string | null> {
    const a = this.d.store.account("youtube");
    if (!a?.refresh || !this.configured) return null;
    const r = await refreshTokens(this.fetch, `${this.urls.auth}/token`, this.secrets(), a.refresh, this.now()).catch(() => null);
    if (r === null) return null;
    if (r === "signed_out") {
      this.d.log.warn("google signed the agent out");
      this.d.store.setAccount("youtube", null);
      this.liveChatId = null;
      this.set("off", "Google signed Crowdcue out: connect again");
      return null;
    }
    this.d.store.setAccount("youtube", { ...a, ...r });
    return r.access;
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    if (this.stopped || !this.d.store.account("youtube")) return;
    const retryMs = this.d.retryMs ?? 600_000;
    if (!this.liveChatId) {
      // Off air: nothing to read, nothing spent.
      if (!this.d.active()) {
        this.set("waiting");
        return this.schedule(this.d.detectMs ?? 60_000);
      }
      if (!this.canSpend(COST.broadcasts + COST.messages)) return this.outOfUnits(retryMs);
      const r = await this.api("GET", "liveBroadcasts?part=snippet,status&mine=true&maxResults=5", COST.broadcasts);
      if ("error" in r) return this.failed(r);
      const live = (r.body.items as Array<{ snippet?: { liveChatId?: string }; status?: { lifeCycleStatus?: string } }> | undefined)?.find((b) => b.status?.lifeCycleStatus === "live" && b.snippet?.liveChatId);
      if (!live) {
        this.set("waiting");
        return this.schedule(this.d.detectMs ?? 60_000);
      }
      this.liveChatId = live.snippet!.liveChatId!;
      this.pageToken = null;
      this.first = true;
      this.d.log.info("youtube live chat found");
    }
    if (!this.canSpend(COST.messages)) return this.outOfUnits(retryMs);
    const q = new URLSearchParams({ liveChatId: this.liveChatId, part: "snippet,authorDetails", maxResults: "2000" });
    if (this.pageToken) q.set("pageToken", this.pageToken);
    const r = await this.api("GET", `liveChat/messages?${q}`, COST.messages);
    if ("error" in r) return this.failed(r);
    const b = r.body as { items?: any[]; nextPageToken?: string; pollingIntervalMillis?: number; offlineAt?: string };
    this.set("listening");
    if (!this.first) for (const item of b.items ?? []) this.onItem(item);
    this.first = false;
    if (b.nextPageToken) this.pageToken = b.nextPageToken;
    if (b.offlineAt) {
      this.d.log.info("youtube live chat ended");
      this.liveChatId = null;
      this.set("waiting");
      return this.schedule(this.d.detectMs ?? 60_000);
    }
    this.schedule(Math.max(Number(b.pollingIntervalMillis) || 0, this.d.minPollMs ?? 10_000));
  }

  private outOfUnits(retryMs: number): void {
    this.set("quota", "YouTube's daily allowance is used up; chat is read again after midnight Pacific time");
    this.schedule(retryMs);
  }

  private failed(r: { status: number; reason: string }): void {
    if (r.reason === "signed_out") return;
    if (CHAT_OVER.has(r.reason)) {
      this.liveChatId = null;
      this.set("waiting");
      return this.schedule(this.d.detectMs ?? 60_000);
    }
    if (OUT_OF_UNITS.has(r.reason)) {
      // Google's count is the one that matters: take it as used up for today.
      this.spend(this.d.dailyUnits ?? 4000);
      return this.outOfUnits(this.d.retryMs ?? 600_000);
    }
    this.d.log.warn("youtube chat call failed", { status: r.status, reason: r.reason });
    this.set("error", "YouTube didn't answer; trying again");
    this.schedule(Math.min(this.d.retryMs ?? 600_000, 60_000));
  }

  private async api(method: "GET" | "POST", path: string, cost: number, body?: unknown, retried = false): Promise<ApiResult> {
    const token = await this.token();
    if (!token) return { error: true, status: 401, reason: this.d.store.account("youtube") ? "unreachable" : "signed_out" };
    this.spend(cost);
    const res = await this.fetch(`${this.urls.api}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(() => null);
    if (!res) return { error: true, status: 0, reason: "unreachable" };
    if (res.status === 401 && !retried) {
      if (await this.refresh()) return this.api(method, path, cost, body, true);
      return { error: true, status: 401, reason: this.d.store.account("youtube") ? "unreachable" : "signed_out" };
    }
    const b = (await res.json().catch(() => ({}))) as { error?: { errors?: Array<{ reason?: string }>; status?: string } };
    if (!res.ok) return { error: true, status: res.status, reason: b.error?.errors?.[0]?.reason ?? b.error?.status ?? "" };
    return { body: b };
  }

  private onItem(item: any): void {
    if (item?.snippet?.type !== "textMessageEvent" || typeof item.id !== "string") return;
    const author = item.authorDetails ?? {};
    if (typeof author.channelId !== "string") return;
    const text = item.snippet.textMessageDetails?.messageText ?? item.snippet.displayMessage ?? "";
    this.d.hear({ platform: "youtube", id: item.id, chatter: author.channelId, name: String(author.displayName ?? ""), text: String(text) });
  }

  async send(text: string): Promise<boolean> {
    const chat = this.liveChatId;
    if (!chat || !this.canSpend(COST.insert)) return false;
    const r = await this.api("POST", "liveChat/messages?part=snippet", COST.insert, { snippet: { liveChatId: chat, type: "textMessageEvent", textMessageDetails: { messageText: text.slice(0, MAX_MESSAGE) } } });
    if ("error" in r) this.d.log.warn("youtube reply not posted", { status: r.status, reason: r.reason });
    return !("error" in r);
  }
}
