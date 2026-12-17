import { CHAT_COMMAND, type ChatPlatform, cleanChatName } from "@crowdcue/protocol";
import type { Logger } from "../log.js";

export type ClaimResult = "linked" | "unknown_code" | "too_many";

/** One message from the streamer's own chat, as a platform adapter hands it on. */
export interface HeardMessage {
  platform: ChatPlatform;
  /** The platform's id for the message, for replying to it. */
  id: string;
  /** The platform's id for the chatter: what a link remembers. */
  chatter: string;
  /** The chatter's display name. */
  name: string;
  text: string;
}

/** Sends a reply in the chat a message came from. False if the platform didn't post it. */
export type Reply = (text: string, to: HeardMessage) => Promise<boolean>;

/**
 * What the bot says, in one place so the wording rules hold everywhere: it speaks only when asked,
 * names the person it answers, never names another platform, and never uses betting words.
 */
export const LINES = {
  link: (name: string, url: string) => `@${name} tap for effects on stream, charged only if they fire: ${url}`,
  linked: (name: string) => `@${name} you're linked: your taps now show as ${name}.`,
  unknown: (name: string) => `@${name} that code didn't work. Get a new one on the page you got it from.`,
  tooMany: (name: string) => `@${name} too many codes that didn't work. Try again in 10 minutes.`,
  offline: (name: string) => `@${name} names can't be linked right now. Try again in a minute.`,
};

/** `!cue` alone, or `!cue` and one word (a claim code, checked by the relay). Anything else isn't for the bot. */
export function parseCommand(text: string): { kind: "link" } | { kind: "claim"; code: string } | null {
  const m = new RegExp(`^\\s*${CHAT_COMMAND}(?:\\s+(\\S{1,32}))?\\s*$`, "i").exec(text);
  if (!m) return null;
  return m[1] ? { kind: "claim", code: m[1] } : { kind: "link" };
}

/** Replies go out one at a time with a gap between them, per platform; a backlog past `max` is dropped. */
class ReplyQueue {
  private readonly jobs: Array<() => Promise<unknown>> = [];
  private running = false;

  constructor(
    private readonly gapMs: number,
    private readonly max: number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  push(job: () => Promise<unknown>): boolean {
    if (this.jobs.length >= this.max) return false;
    this.jobs.push(job);
    if (!this.running) void this.run();
    return true;
  }

  private async run(): Promise<void> {
    this.running = true;
    while (this.jobs.length) {
      await this.jobs.shift()!().catch(() => undefined);
      if (this.jobs.length) await this.sleep(this.gapMs);
    }
    this.running = false;
  }
}

/**
 * The chat bot's brain, the same for every platform. It answers `!cue` with the pay page's link,
 * and `!cue CODE` by passing the code to the relay, which links the chatter's name to the viewer
 * who asked for the code. Each chatter gets at most one answer per cooldown, except a successful
 * link, which is always answered.
 */
export class ChatBot {
  private readonly answered = new Map<string, number>();
  private readonly queues = new Map<ChatPlatform, ReplyQueue>();

  constructor(
    private readonly d: {
      payUrl: () => string | null;
      /** Passes a code to the relay. Null: the relay couldn't be asked. */
      claim: (c: { platform: ChatPlatform; chatter: string; name: string; code: string }) => Promise<ClaimResult | null>;
      log: Logger;
      now?: () => number;
      /** One answer per chatter per this long. */
      cooldownMs?: number;
      /** Between two replies on one platform. Twitch allows a non-moderator one message a second per channel. */
      gapMs?: number;
      /** Replies waiting per platform before more are dropped. */
      maxQueued?: number;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** A message from the streamer's own channel. Resolves once its reply, if any, is queued. */
  async hear(m: HeardMessage, reply: Reply): Promise<void> {
    const cmd = parseCommand(m.text);
    if (!cmd) return;
    // YouTube display names are handles that start with @.
    const name = cleanChatName(m.name.replace(/^@+/, ""));
    if (!name) return;
    const who = `${m.platform}:${m.chatter}`;
    if (cmd.kind === "link") {
      const url = this.d.payUrl();
      if (!url || this.cooling(who)) return;
      return this.say(m, reply, who, LINES.link(name, url));
    }
    const result = await this.d.claim({ platform: m.platform, chatter: m.chatter, name, code: cmd.code });
    this.d.log.info("chat claim", { platform: m.platform, result: result ?? "relay_unreachable" });
    if (result !== "linked" && this.cooling(who)) return;
    const text = result === "linked" ? LINES.linked(name) : result === "unknown_code" ? LINES.unknown(name) : result === "too_many" ? LINES.tooMany(name) : LINES.offline(name);
    this.say(m, reply, who, text);
  }

  private cooling(who: string): boolean {
    const last = this.answered.get(who);
    return last !== undefined && this.now() - last < (this.d.cooldownMs ?? 30_000);
  }

  private say(m: HeardMessage, reply: Reply, who: string, text: string): void {
    this.answered.set(who, this.now());
    if (this.answered.size > 5000) for (const [k, t] of this.answered) if (this.now() - t >= (this.d.cooldownMs ?? 30_000)) this.answered.delete(k);
    let q = this.queues.get(m.platform);
    if (!q) this.queues.set(m.platform, (q = new ReplyQueue(this.d.gapMs ?? 1100, this.d.maxQueued ?? 20, this.d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))));
    const queued = q.push(async () => {
      const sent = await reply(text, m).catch(() => false);
      if (!sent) this.d.log.warn("chat reply not sent", { platform: m.platform });
    });
    if (!queued) this.d.log.warn("chat replies backed up; one dropped", { platform: m.platform });
  }
}
