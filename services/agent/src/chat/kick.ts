import type { KickChat as KickState } from "@crowdcue/protocol";
import type { Logger } from "../log.js";
import type { HeardMessage } from "./core.js";
import type { ChatAdapter, ChatView } from "./oauth.js";

/** What the Kick adapter needs of the agent's link to the relay. */
export interface KickRelay {
  readonly connected: boolean;
  send(msg: { type: "kick_connect" } | { type: "kick_disconnect" }): boolean;
  chatReply(text: string, replyTo?: string): Promise<boolean>;
}

type Known = Omit<KickState, "type">;
const UNAVAILABLE: Known = { state: "unavailable", account: null, authorize: null, problem: null };

/**
 * The streamer's Kick chat. Kick delivers chat by webhook to one public address per app, which
 * this node doesn't have, so the relay runs Kick's side: the sign-in, the streamer's Kick token,
 * the signed webhook, posting. This adapter hands the relay's chat messages to the bot and the
 * bot's replies back, so the bot decides on Kick exactly as it does on Twitch and YouTube.
 */
export class KickChat implements ChatAdapter {
  readonly platform = "kick" as const;
  /** As the relay last said; unavailable until it says anything (an older relay never will). */
  private known: Known = UNAVAILABLE;
  private waiters: Array<() => void> = [];

  constructor(
    private readonly d: {
      relay: KickRelay;
      hear: (m: HeardMessage) => void;
      onChange: () => void;
      log: Logger;
      /** How long Connect and Disconnect wait for the relay's answer before showing what is known. */
      waitMs?: number;
    },
  ) {}

  get listening(): boolean {
    return this.d.relay.connected && this.known.state === "listening";
  }

  view(): ChatView {
    const k = this.known;
    // The relay passes Kick's chat on; without it, nothing is read.
    const state = k.state === "listening" && !this.d.relay.connected ? "connecting" : k.state;
    return { platform: "kick", state, account: k.account, device: null, authorize: k.authorize, problem: k.problem };
  }

  /** The relay said how Kick stands. */
  onState(msg: KickState): void {
    const { type: _, ...known } = msg;
    const was = this.known.state;
    this.known = known;
    if (was !== known.state) this.d.log.info("kick chat", { state: known.state });
    for (const w of this.waiters.splice(0)) w();
    this.d.onChange();
  }

  /** A message from the streamer's own Kick chat, which the relay checked was Kick's. */
  onMessage(m: { id: string; chatter: string; name: string; text: string }): void {
    this.d.hear({ platform: "kick", id: m.id, chatter: m.chatter, name: m.name, text: m.text });
  }

  /** The relay link went down or came back. */
  relayChanged(): void {
    this.d.onChange();
  }

  start(): void {
    // The relay says how Kick stands each time the agent connects.
  }

  stop(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  connect(): Promise<ChatView> {
    return this.ask({ type: "kick_connect" });
  }

  disconnect(): Promise<ChatView> {
    return this.ask({ type: "kick_disconnect" });
  }

  send(text: string, to?: { id: string }): Promise<boolean> {
    return this.d.relay.chatReply(text, to?.id);
  }

  private async ask(msg: { type: "kick_connect" } | { type: "kick_disconnect" }): Promise<ChatView> {
    if (this.known.state === "unavailable") return this.view();
    let done!: () => void;
    const answered = new Promise<void>((resolve) => {
      const timer = setTimeout(() => done(), this.d.waitMs ?? 5000);
      done = () => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve();
      };
      this.waiters.push(done);
    });
    if (!this.d.relay.send(msg)) {
      done();
      return { ...this.view(), problem: "Crowdcue's relay isn't connected: try again in a minute" };
    }
    await answered;
    return this.view();
  }
}
