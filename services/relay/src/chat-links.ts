import { randomInt } from "node:crypto";
import { CHAT_COMMAND, CLAIM_ALPHABET, type ChatPlatform, type LinkCode, type LinkStatus, cleanChatName, normaliseClaimCode } from "@crowdcue/protocol";
import type { RelayStore } from "./store.js";

const ALPHABET = CLAIM_ALPHABET;
/** How long a code is good for. */
export const CODE_MS = 10 * 60_000;
/** A chatter who types this many wrong codes in WRONG_WINDOW_MS is refused for the rest of the window. */
const MAX_WRONG = 5;
const WRONG_WINDOW_MS = 10 * 60_000;
/** Codes one viewer may be given in an hour, over all streamers. */
const MAX_CODES_PER_HOUR = 12;
export { CHAT_COMMAND, cleanChatName };

export const normaliseCode = normaliseClaimCode;

export type ClaimResult = "linked" | "unknown_code" | "too_many";

/**
 * Claim codes: how a viewer proves which chat account is theirs, so their taps can carry their chat
 * name. The pay page asks for a code (signed in, so the relay knows the viewer); the viewer types
 * `!cue CODE` in the streamer's chat; the streamer's chat bot passes on the code with the chatter's
 * platform id and name; the code, once used, links the two for that streamer.
 *
 * Codes live in memory only (they last minutes). Links are kept in the relay's store.
 */
export class ChatLinks {
  private readonly codes = new Map<string, { slug: string; args: string; expiresAt: number }>();
  private readonly byViewer = new Map<string, string>();
  private readonly wrong = new Map<string, number[]>();
  private readonly issued = new Map<string, number[]>();

  constructor(private readonly d: { store: RelayStore; now?: () => number }) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private prune(now: number): void {
    for (const [key, c] of this.codes) {
      if (c.expiresAt > now) continue;
      this.codes.delete(key);
      if (this.byViewer.get(`${c.slug}:${c.args}`) === key) this.byViewer.delete(`${c.slug}:${c.args}`);
    }
  }

  private view(slug: string, args: string, now: number): LinkCode | null {
    const key = this.byViewer.get(`${slug}:${args}`);
    const c = key ? this.codes.get(key) : undefined;
    if (!key || !c || c.expiresAt <= now) return null;
    const code = key.slice(slug.length + 1);
    return { code, command: `${CHAT_COMMAND} ${code}`, expiresAt: c.expiresAt };
  }

  /** This viewer's code for this streamer: the outstanding one, or a new one. Null when they've asked for too many lately. */
  code(slug: string, args: string): LinkCode | null {
    const now = this.now();
    this.prune(now);
    const outstanding = this.view(slug, args, now);
    if (outstanding) return outstanding;
    const times = (this.issued.get(args) ?? []).filter((t) => now - t < 3_600_000);
    if (times.length >= MAX_CODES_PER_HOUR) return null;
    let code: string;
    do code = Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    while (this.codes.has(`${slug}:${code}`));
    this.codes.set(`${slug}:${code}`, { slug, args, expiresAt: now + CODE_MS });
    this.byViewer.set(`${slug}:${args}`, `${slug}:${code}`);
    this.issued.set(args, [...times, now]);
    return { code, command: `${CHAT_COMMAND} ${code}`, expiresAt: now + CODE_MS };
  }

  status(slug: string, args: string): LinkStatus {
    const now = this.now();
    this.prune(now);
    const link = this.d.store.chatLink(slug, args);
    return { linked: link ? { name: link.name, platform: link.platform, at: link.at } : null, code: this.view(slug, args, now) };
  }

  /** Unlinks this viewer's chat name for this streamer, and drops their code. */
  forget(slug: string, args: string): LinkStatus {
    const key = this.byViewer.get(`${slug}:${args}`);
    if (key) this.codes.delete(key);
    this.byViewer.delete(`${slug}:${args}`);
    this.d.store.setChatLink(slug, args, null);
    return this.status(slug, args);
  }

  /** A chatter typed `code` in this streamer's chat. */
  redeem(slug: string, rawCode: string, platform: ChatPlatform, chatter: string, rawName: string): ClaimResult {
    const now = this.now();
    this.prune(now);
    const who = `${slug}:${platform}:${chatter}`;
    const misses = (this.wrong.get(who) ?? []).filter((t) => now - t < WRONG_WINDOW_MS);
    if (misses.length >= MAX_WRONG) return "too_many";
    const code = normaliseCode(rawCode);
    const entry = code ? this.codes.get(`${slug}:${code}`) : undefined;
    const name = cleanChatName(rawName);
    if (!code || !entry || entry.expiresAt <= now || !name) {
      this.wrong.set(who, [...misses, now]);
      return "unknown_code";
    }
    this.codes.delete(`${slug}:${code}`);
    this.byViewer.delete(`${slug}:${entry.args}`);
    this.wrong.delete(who);
    this.d.store.setChatLink(slug, entry.args, { name, platform, chatter, at: now });
    return "linked";
  }

  /** The chat name this viewer's taps carry for this streamer, if they linked one. */
  nameOf(slug: string, args: string): string | null {
    return this.d.store.chatLink(slug, args)?.name ?? null;
  }

  /** The viewer's chat name for this streamer, and the platform they linked it on. */
  linkOf(slug: string, args: string): { name: string; platform: ChatPlatform } | null {
    const r = this.d.store.chatLink(slug, args);
    return r ? { name: r.name, platform: r.platform } : null;
  }
}
