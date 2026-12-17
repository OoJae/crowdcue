import { join } from "node:path";
import type { ChatPlatform } from "@crowdcue/protocol";
import type { AgentConfig } from "../config.js";
import type { Logger } from "../log.js";
import type { KickChat as KickState } from "@crowdcue/protocol";
import { ChatBot, type ClaimResult, type HeardMessage } from "./core.js";
import { KickChat, type KickRelay } from "./kick.js";
import { type ChatAdapter, ChatStore, type ChatView } from "./oauth.js";
import { TwitchChat } from "./twitch.js";
import { YouTubeChat } from "./youtube.js";

export { ChatBot, LINES, parseCommand } from "./core.js";
export type { ChatView } from "./oauth.js";
export type { KickRelay } from "./kick.js";

/**
 * The streamer's chat bots: one adapter per platform, one brain for all. The relay is told whether
 * any chat is being read, so the pay page offers claim codes only when one can be used.
 */
export class Chat {
  readonly adapters: ChatAdapter[];
  private readonly bot: ChatBot;
  /** What the relay was last told; it assumes no chat until told otherwise. */
  private told = false;

  constructor(
    private readonly d: {
      config: AgentConfig["chat"];
      dataDir: string;
      log: Logger;
      payUrl: () => string | null;
      claim: (c: { platform: ChatPlatform; chatter: string; name: string; code: string }) => Promise<ClaimResult | null>;
      /** Whether any chat is read changed. */
      onListening: (listening: boolean) => void;
      /** Something the studio shows changed. */
      onChange?: () => void;
      /** The streamer is on air: YouTube looks for a live broadcast only then. */
      onAir: () => boolean;
      /** The link to the relay, which runs Kick's side (its webhook needs a public address). */
      relay: KickRelay;
      fetch?: typeof fetch;
      /** Twitch's and YouTube's timings, for tests. */
      timing?: { validateMs?: number; reconnectMs?: number; detectMs?: number; retryMs?: number; minPollMs?: number; gapMs?: number; cooldownMs?: number };
    },
  ) {
    const store = new ChatStore(join(d.dataDir, "chat.json"));
    this.store = store;
    const t = d.timing ?? {};
    this.bot = new ChatBot({ payUrl: d.payUrl, claim: d.claim, log: d.log, ...(t.gapMs !== undefined ? { gapMs: t.gapMs } : {}), ...(t.cooldownMs !== undefined ? { cooldownMs: t.cooldownMs } : {}) });
    const changed = () => this.changed();
    const opt = <T>(v: T | undefined, k: string) => (v === undefined ? {} : { [k]: v });
    const twitch = new TwitchChat({
      clientId: d.config.twitch?.clientId,
      store,
      hear: (m) => this.hear(m, twitch),
      onChange: changed,
      log: d.log,
      urls: { ...opt(d.config.urls.twitchAuth, "auth"), ...opt(d.config.urls.twitchApi, "api"), ...opt(d.config.urls.twitchEventSub, "eventSub") },
      ...opt(d.fetch, "fetch"),
      ...opt(t.validateMs, "validateMs"),
      ...opt(t.reconnectMs, "reconnectMs"),
    });
    const youtube = new YouTubeChat({
      clientId: d.config.youtube?.clientId,
      clientSecret: d.config.youtube?.clientSecret,
      store,
      hear: (m) => this.hear(m, youtube),
      onChange: changed,
      log: d.log,
      active: d.onAir,
      urls: { ...opt(d.config.urls.googleAuth, "auth"), ...opt(d.config.urls.youtubeApi, "api") },
      ...opt(d.config.youtube?.dailyUnits, "dailyUnits"),
      minPollMs: t.minPollMs ?? d.config.youtube?.minPollMs ?? 10_000,
      ...opt(d.fetch, "fetch"),
      ...opt(t.detectMs, "detectMs"),
      ...opt(t.retryMs, "retryMs"),
    });
    this.kick = new KickChat({ relay: d.relay, hear: (m) => this.hear(m, this.kick), onChange: changed, log: d.log });
    this.adapters = [twitch, youtube, this.kick];
  }

  readonly kick: KickChat;
  private readonly store: ChatStore;

  /**
   * The streamer streams to Twitch and other platforms at once. Twitch's Terms of Service (§11,
   * checked 17 Dec 2026) don't allow third-party services that bring other platforms' chat activity
   * onto a Twitch simulcast, so then only names linked from Twitch show on stream; everyone else
   * shows as "a viewer". Names still go to the studio and the fired log, which are off stream.
   */
  get simulcast(): boolean {
    return this.store.simulcast();
  }

  setSimulcast(on: boolean): void {
    this.store.setSimulcast(on);
    this.d.onChange?.();
  }

  /** Whether a chat name linked on `platform` may show on stream. Unknown platforms don't, on a simulcast. */
  nameOnStream(platform: ChatPlatform | undefined): boolean {
    return !this.simulcast || platform === "twitch";
  }

  /** The relay said how Kick stands. */
  onKick(state: KickState): void {
    this.kick.onState(state);
  }

  /** A message from the streamer's Kick chat, by way of the relay. */
  onKickMessage(m: { id: string; chatter: string; name: string; text: string }): void {
    this.kick.onMessage(m);
  }

  /** The relay link went down or came back: Kick is read only through it. */
  relayChanged(): void {
    this.kick.relayChanged();
  }

  /** Tells the relay whether chat is read, whatever it was told before (it just reconnected). */
  tellRelay(): void {
    this.told = this.listening;
    this.d.onListening(this.told);
  }

  private hear(m: HeardMessage, from: ChatAdapter): void {
    void this.bot.hear(m, (text, to) => from.send(text, to));
  }

  get listening(): boolean {
    return this.adapters.some((a) => a.listening);
  }

  start(): void {
    for (const a of this.adapters) a.start();
  }

  stop(): void {
    for (const a of this.adapters) a.stop();
  }

  view(): { listening: boolean; simulcast: boolean; platforms: ChatView[] } {
    return { listening: this.listening, simulcast: this.simulcast, platforms: this.adapters.map((a) => a.view()) };
  }

  private adapter(platform: string): ChatAdapter | null {
    return this.adapters.find((a) => a.platform === platform) ?? null;
  }

  async connect(platform: string): Promise<ChatView | null> {
    return (await this.adapter(platform)?.connect()) ?? null;
  }

  async disconnect(platform: string): Promise<ChatView | null> {
    return (await this.adapter(platform)?.disconnect()) ?? null;
  }

  private changed(): void {
    const now = this.listening;
    if (now !== this.told) {
      this.told = now;
      this.d.log.info(now ? "chat bot listening" : "chat bot not listening");
      this.d.onListening(now);
    }
    this.d.onChange?.();
  }
}
