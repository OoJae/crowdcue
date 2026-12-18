import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { AgentToRelay, type ChatPlatform, type CkbPrice, type GoalRecord, PROTOCOL_VERSION, type RelayToAgent, parseMessage } from "@crowdcue/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import { tokenHash } from "./invites.js";
import type { Logger } from "./log.js";
import type { StreamerSession } from "./session.js";

const HELLO_TIMEOUT_MS = 5000;
const PING_MS = 10_000;
const SILENT_MS = 30_000;

export function sameSecret(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

/**
 * Where cue agents connect (`/agent`). An agent proves it is the streamer with the slug's token,
 * then feeds that streamer's session. One connection per streamer; a newer one replaces the older.
 */
export class AgentGate {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly live = new Map<string, { ws: WebSocket; lastSeen: number }>();
  private readonly timer: ReturnType<typeof setInterval>;
  /** Tells agents whether this is the relay process they last spoke to. */
  readonly boot = randomBytes(8).toString("hex");

  constructor(
    private readonly d: {
      /** Slug -> SHA-256 of its relay token (invites.ts tokenHash). Changes while the relay runs. */
      tokens: Map<string, string>;
      sessions: Map<string, StreamerSession>;
      hubPubkey: () => string;
      hubP2pAddress: () => string | undefined;
      /** A streamer's pay page, for the overlay's QR code. */
      payUrl?: (slug: string) => string;
      log: Logger;
      /** A streamer's agent connected and said which node it pays to. */
      onAttach?: (slug: string) => void;
      /** The key the relay signs goal counts with, for the agent's welcome. */
      countKey?: string;
      /** The operator's price of 1 CKB in dollars, for the studio's "≈" figures. */
      ckbPrice?: CkbPrice;
      /** A goal's time is up: count its pledges on H's side. */
      onGoalClose?: (slug: string, goalId: string) => void;
      /** S's signed record of a goal. */
      onGoalOutcome?: (slug: string, record: GoalRecord, signature: string) => void;
      /** A chatter typed a claim code in this streamer's chat (chat-links.ts). */
      onClaim?: (slug: string, claim: { code: string; platform: ChatPlatform; chatter: string; name: string }) => "linked" | "unknown_code" | "too_many";
      /** The streamer's agent asked about their Kick chat (kick.ts); `reply` answers that agent. */
      onKick?: (slug: string, msg: Extract<AgentToRelay, { type: "kick_connect" | "kick_disconnect" | "chat_reply" }>, reply: (m: RelayToAgent) => void) => void;
    },
  ) {
    this.timer = setInterval(() => this.heartbeat(), PING_MS);
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
  }

  private send(ws: WebSocket, msg: RelayToAgent): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  private accept(ws: WebSocket): void {
    const helloTimer = setTimeout(() => ws.close(4001, "hello timeout"), HELLO_TIMEOUT_MS);
    let slug: string | null = null;
    ws.on("message", (data) => {
      const msg = parseMessage(AgentToRelay, String(data));
      if (!msg) {
        if (slug) this.d.log.warn("agent sent a message the relay doesn't understand", { slug, bytes: String(data).length });
        else {
          this.send(ws, { type: "error", message: `expected hello, protocol version ${PROTOCOL_VERSION}` });
          ws.close(4002, "bad hello");
        }
        return;
      }
      if (!slug) {
        const known = msg.type === "hello" ? this.d.tokens.get(msg.slug) : undefined;
        // Compare even when the slug is unknown, so the answer takes the same time either way.
        const ok = msg.type === "hello" && sameSecret(tokenHash(msg.token), known ?? "\0unknown-slug") && known !== undefined;
        if (msg.type !== "hello" || !ok) {
          this.send(ws, { type: "error", message: "unknown streamer or wrong token" });
          ws.close(4003, "refused");
          return;
        }
        clearTimeout(helloTimer);
        slug = msg.slug;
        const old = this.live.get(slug);
        this.live.set(slug, { ws, lastSeen: Date.now() });
        if (old) old.ws.close(4000, "replaced");
        this.d.sessions.get(slug)!.attach(msg, (m) => this.send(ws, m));
        const hubP2pAddress = this.d.hubP2pAddress();
        const payUrl = this.d.payUrl?.(slug);
        this.send(ws, { type: "welcome", v: PROTOCOL_VERSION, hubPubkey: this.d.hubPubkey(), ...(hubP2pAddress ? { hubP2pAddress } : {}), boot: this.boot, ...(payUrl ? { payUrl } : {}), ...(this.d.countKey ? { countKey: this.d.countKey } : {}), ...(this.d.ckbPrice ? { ckbPrice: this.d.ckbPrice } : {}) });
        this.d.log.info("agent connected", { slug, nodePubkey: msg.nodePubkey, effects: msg.effects.length, replaced: !!old });
        this.d.onAttach?.(slug);
        return;
      }
      const conn = this.live.get(slug);
      if (conn?.ws !== ws) return; // replaced
      conn.lastSeen = Date.now();
      const session = this.d.sessions.get(slug)!;
      switch (msg.type) {
        case "effects":
          session.setEffects(msg.effects);
          this.d.log.info("the streamer changed their effects", { slug, effects: msg.effects.length });
          break;
        case "invoices":
          session.onInvoices(msg.effectId, msg.items);
          break;
        case "revoke":
          session.onRevoke(msg.hashes);
          break;
        case "status":
          session.onStatus(msg.paused, msg.unavailable);
          break;
        case "fired":
          session.onFired(msg.hash, msg.effectId, msg.at);
          break;
        case "released":
          session.onReleased(msg.hash, msg.reason);
          break;
        case "waiting":
          session.onWaiting(msg.hash, msg.stage, msg.until, msg.ahead);
          break;
        case "goal":
          session.goals?.onGoal(msg.goal);
          break;
        case "pledge_grant":
          session.goals?.onGrant(msg.reqId, { hash: msg.hash, invoice: msg.invoice, expiresAt: msg.expiresAt });
          break;
        case "pledge_refused":
          session.goals?.onRefused(msg.reqId, msg.reason);
          break;
        case "pledge":
          session.goals?.onPledge(msg.hash, msg.goalId, msg.state, msg.reason);
          break;
        case "goal_close":
          this.d.onGoalClose?.(slug, msg.goalId);
          break;
        case "goal_outcome":
          this.d.onGoalOutcome?.(slug, msg.record, msg.signature);
          break;
        case "chat":
          session.chatListening = msg.listening;
          break;
        case "claim": {
          const result = this.d.onClaim?.(slug, msg) ?? "unknown_code";
          this.d.log.info("a chatter typed a claim code", { slug, platform: msg.platform, result });
          this.send(ws, { type: "claim_result", id: msg.id, result });
          break;
        }
        case "kick_connect":
        case "kick_disconnect":
        case "chat_reply":
          if (this.d.onKick) this.d.onKick(slug, msg, (m) => this.send(ws, m));
          else if (msg.type === "chat_reply") this.send(ws, { type: "chat_sent", id: msg.id, sent: false });
          break;
        default:
          break; // pong, or a second hello
      }
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (slug && this.live.get(slug)?.ws === ws) {
        this.live.delete(slug);
        this.d.sessions.get(slug)!.detach();
        this.d.log.warn("agent disconnected", { slug });
      }
    });
    ws.on("error", () => undefined);
  }

  private heartbeat(): void {
    const now = Date.now();
    for (const [slug, conn] of this.live) {
      if (now - conn.lastSeen > SILENT_MS) {
        this.d.log.warn("agent went silent; dropping it", { slug });
        conn.ws.terminate();
        continue;
      }
      this.send(conn.ws, { type: "ping", t: now });
    }
  }

  /** Disconnects a streamer's agent (its invite was revoked). It can't connect again once its token is gone. */
  drop(slug: string): void {
    const conn = this.live.get(slug);
    if (conn) conn.ws.close(4004, "revoked");
  }

  close(): void {
    clearInterval(this.timer);
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
  }
}
