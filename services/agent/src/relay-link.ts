import { randomUUID } from "node:crypto";
import { type AgentToRelay, type ChatPlatform, type HubCount, type KickChat, RelayToAgent, parseMessage } from "@crowdcue/protocol";
import type { Hex } from "@crowdcue/fiber-rpc";
import WebSocket from "ws";
import type { Logger } from "./log.js";
import { discard } from "./sockets.js";

/** Kept while the link is down and sent on reconnect: how taps and pledges ended. */
type Outcome = Extract<AgentToRelay, { type: "fired" | "released" | "pledge" }>;
const MAX_BUFFERED_OUTCOMES = 2000;
const SILENT_MS = 35_000;
/** A claim code the relay hasn't answered in this long is given up on. */
const CLAIM_WAIT_MS = 5000;
type ClaimResult = Extract<RelayToAgent, { type: "claim_result" }>["result"];
/** A chat reply the relay hasn't said it posted in this long counts as not posted. */
const REPLY_WAIT_MS = 15_000;
export type RelayChatMessage = Extract<RelayToAgent, { type: "chat_message" }>;

/**
 * The agent's outbound connection to the relay. It reconnects by itself. While it is down the
 * relay hands out nothing for this streamer; outcomes are kept and sent on reconnect, everything
 * else is rebuilt by `onUp`.
 */
export class RelayLink {
  private ws: WebSocket | null = null;
  private up = false;
  private stopped = true;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastSeen = 0;
  private readonly outcomes: Outcome[] = [];
  hubPubkey: string | null = null;
  hubP2pAddress: string | null = null;
  /** This streamer's pay page, as the relay names it. */
  payUrl: string | null = null;
  /** The key the relay signs H's goal counts with. */
  countKey: string | null = null;
  /** The hub operator's price of 1 CKB in dollars, from the relay's welcome: the studio shows "≈" figures with it. */
  ckbPrice: { usd: number; at: number } | null = null;
  private boot: string | null = null;
  private readonly claims = new Map<string, { resolve: (r: ClaimResult | null) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly replies = new Map<string, { resolve: (sent: boolean) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly d: {
      url: string;
      hello: () => Extract<AgentToRelay, { type: "hello" }>;
      log: Logger;
      /**
       * The relay accepted us. Send status and the pool from here. `relayRestarted` is true when the
       * relay process is not the one we last spoke to: it no longer knows which invoices it handed out.
       */
      onUp: (relayRestarted: boolean) => void;
      onDown?: () => void;
      onNeed: (effectId: string, count: number) => void;
      onHanded: (hash: Hex, viewer: string, viewerName?: string, message?: string, trackId?: string, namePlatform?: ChatPlatform) => void;
      onAbandoned: (hash: Hex) => void;
      onPledgeRequest?: (m: Extract<RelayToAgent, { type: "pledge_request" }>) => void;
      onGoalCount?: (count: HubCount, signature: string) => void;
      /** The operator's start-up grant to this node's wallet. */
      onGrant?: (grant: Omit<Extract<RelayToAgent, { type: "grant" }>, "type">) => void;
      /** How long a claim code waits for the relay's answer. */
      claimWaitMs?: number;
      /** How the streamer's Kick chat stands on the relay, which runs Kick's side. */
      onKick?: (state: KickChat) => void;
      /** A message from the streamer's Kick chat, passed on by the relay. */
      onChatMessage?: (m: RelayChatMessage) => void;
      /** How long a chat reply waits for the relay to say Kick posted it. */
      replyWaitMs?: number;
    },
  ) {}

  get connected(): boolean {
    return this.up;
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchdog = setInterval(() => {
      if (this.ws && this.up && Date.now() - this.lastSeen > SILENT_MS) {
        this.d.log.warn("relay link went silent; reconnecting");
        this.ws.terminate();
      }
    }, 5000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    discard(this.ws, "close");
    this.ws = null;
    this.up = false;
    this.dropClaims();
  }

  /**
   * Passes a claim code typed in chat to the relay. Null: the link is down, or the relay didn't
   * answer in time; the chatter is asked to try again.
   */
  claim(c: { platform: ChatPlatform; chatter: string; name: string; code: string }): Promise<ClaimResult | null> {
    if (!this.up) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.claims.delete(id);
        resolve(null);
      }, this.d.claimWaitMs ?? CLAIM_WAIT_MS);
      this.claims.set(id, { resolve, timer });
      if (!this.send({ type: "claim", id, ...c })) {
        clearTimeout(timer);
        this.claims.delete(id);
        resolve(null);
      }
    });
  }

  /** Asks the relay to post a reply in the streamer's Kick chat. False: the link is down, or Kick didn't post it in time. */
  chatReply(text: string, replyTo?: string): Promise<boolean> {
    if (!this.up) return Promise.resolve(false);
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.replies.delete(id);
        resolve(false);
      }, this.d.replyWaitMs ?? REPLY_WAIT_MS);
      this.replies.set(id, { resolve, timer });
      if (!this.send({ type: "chat_reply", id, platform: "kick", text: text.slice(0, 500), ...(replyTo ? { replyTo: replyTo.slice(0, 100) } : {}) })) {
        clearTimeout(timer);
        this.replies.delete(id);
        resolve(false);
      }
    });
  }

  private dropClaims(): void {
    for (const c of this.claims.values()) {
      clearTimeout(c.timer);
      c.resolve(null);
    }
    this.claims.clear();
    for (const r of this.replies.values()) {
      clearTimeout(r.timer);
      r.resolve(false);
    }
    this.replies.clear();
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.d.url);
    this.ws = ws;
    ws.on("open", () => ws.send(JSON.stringify(this.d.hello())));
    ws.on("message", (data) => {
      const msg = parseMessage(RelayToAgent, String(data));
      if (!msg) return;
      this.lastSeen = Date.now();
      switch (msg.type) {
        case "welcome":
          this.up = true;
          this.attempt = 0;
          this.hubPubkey = msg.hubPubkey;
          this.hubP2pAddress = msg.hubP2pAddress ?? null;
          this.payUrl = msg.payUrl ?? null;
          this.countKey = msg.countKey ?? null;
          this.ckbPrice = msg.ckbPrice ?? null;
          this.d.log.info("relay link up", { hubPubkey: msg.hubPubkey });
          for (const o of this.outcomes.splice(0)) ws.send(JSON.stringify(o));
          {
            const restarted = this.boot !== null && this.boot !== msg.boot;
            this.boot = msg.boot;
            this.d.onUp(restarted);
          }
          break;
        case "need":
          this.d.onNeed(msg.effectId, msg.count);
          break;
        case "handed":
          this.d.onHanded(msg.hash as Hex, msg.viewer, msg.viewerName, msg.message, msg.trackId, msg.namePlatform);
          break;
        case "abandoned":
          this.d.onAbandoned(msg.hash as Hex);
          break;
        case "pledge_request":
          this.d.onPledgeRequest?.(msg);
          break;
        case "grant":
          this.d.onGrant?.({ amount: msg.amount, txHash: msg.txHash, state: msg.state });
          break;
        case "goal_count":
          this.d.onGoalCount?.(msg.count, msg.signature);
          break;
        case "claim_result": {
          const c = this.claims.get(msg.id);
          if (c) {
            clearTimeout(c.timer);
            this.claims.delete(msg.id);
            c.resolve(msg.result);
          }
          break;
        }
        case "kick":
          this.d.onKick?.(msg);
          break;
        case "chat_message":
          this.d.onChatMessage?.(msg);
          break;
        case "chat_sent": {
          const r = this.replies.get(msg.id);
          if (r) {
            clearTimeout(r.timer);
            this.replies.delete(msg.id);
            r.resolve(msg.sent);
          }
          break;
        }
        case "ping":
          ws.send(JSON.stringify({ type: "pong", t: msg.t } satisfies AgentToRelay));
          break;
        case "error":
          this.d.log.error("relay refused the agent", { message: msg.message });
          break;
      }
    });
    ws.on("error", () => undefined);
    ws.on("close", () => {
      if (this.ws === ws) this.ws = null;
      const wasUp = this.up;
      this.up = false;
      this.dropClaims();
      if (wasUp) {
        this.d.log.warn("relay link down");
        this.d.onDown?.();
      }
      if (this.stopped) return;
      const waitMs = Math.min(10_000, 500 * 2 ** Math.min(this.attempt++, 5));
      this.timer = setTimeout(() => this.connect(), waitMs);
    });
  }

  /** Sends now if the link is up. Outcomes are kept for the next reconnect; anything else is dropped. */
  send(msg: AgentToRelay): boolean {
    if (this.up && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    if (msg.type === "fired" || msg.type === "released" || (msg.type === "pledge" && msg.state !== "held")) {
      this.outcomes.push(msg);
      if (this.outcomes.length > MAX_BUFFERED_OUTCOMES) this.outcomes.shift();
    }
    return false;
  }
}
