import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type AgentToOverlay, type Effect, type FireMessage, type GoalView, OverlayToAgent, PROTOCOL_VERSION, type GameStatus, type ObsStatus, type MusicStatus, type ReleaseReason, type SpeechStatus, type StreamerbotStatus, type VtsStatus, parseMessage } from "@crowdcue/protocol";
import type { Hex } from "@crowdcue/fiber-rpc";
import { type WebSocket, WebSocketServer } from "ws";
import type { Logger } from "./log.js";
import type { OverlayPort, OverlayState } from "./ports.js";

const HELLO_TIMEOUT_MS = 5000;
const PING_MS = 10_000;
const SILENT_MS = 30_000;

export function sameSecret(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

/**
 * The agent's end of the overlay connection. The OBS browser source dials in; one overlay is
 * active at a time, and a newer connection replaces the older one (OBS reloads sources often).
 */
export class OverlayHub implements OverlayPort {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  private active: { ws: WebSocket; onAir: boolean | null; vts: VtsStatus | null; obs: ObsStatus | null; speech: SpeechStatus | null; music: MusicStatus | null; game: GameStatus | null; streamerbot: StreamerbotStatus | null; lastSeen: number; inObs: boolean; hidden: boolean } | null = null;
  private readonly timer: ReturnType<typeof setInterval>;
  private payUrl: string | null;

  constructor(
    private readonly d: {
      token: string;
      streamer: { slug: string; name: string };
      effects: Effect[];
      /** How the overlay shows amounts. */
      units?: { symbol: string; decimals: number };
      /** Where viewers pay, for the overlay's QR code. Known later when it comes from the relay. */
      payUrl?: string | null;
      log: Logger;
      onAck: (id: Hex) => void;
      onNack: (id: Hex, reason: ReleaseReason, detail?: string) => void;
      /** A message that fired has been read out. */
      onEnded?: (id: Hex) => void;
      /** The overlay connected, went away, or reported a new status. */
      onChange: () => void;
      /** Goals to show a newly connected overlay. */
      goals?: () => GoalView[];
    },
  ) {
    this.timer = setInterval(() => this.heartbeat(), PING_MS);
    this.payUrl = d.payUrl ?? null;
  }

  /** The streamer edited their effects: the overlay on air gets a fresh welcome with them. */
  setEffects(effects: Effect[]): void {
    this.d.effects = effects;
    if (this.active) this.welcome(this.active.ws);
  }

  /** The pay page changed or became known: the overlay on air gets a fresh welcome with it. */
  setPayUrl(url: string | null): void {
    if (url === this.payUrl) return;
    this.payUrl = url;
    if (this.active) this.welcome(this.active.ws);
  }

  private welcome(ws: WebSocket): void {
    this.send(ws, { type: "welcome", v: PROTOCOL_VERSION, streamer: this.d.streamer as never, effects: this.d.effects, ...(this.payUrl ? { payUrl: this.payUrl } : {}), ...(this.d.units ? { units: this.d.units } : {}) });
    for (const goal of this.d.goals?.() ?? []) this.send(ws, { type: "goal", goal });
  }

  /** A goal changed: the overlay on air redraws it. */
  goal(view: GoalView): void {
    if (this.active) this.send(this.active.ws, { type: "goal", goal: view });
  }

  /** Call from the HTTP server's "upgrade" event for the overlay path. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
  }

  private accept(ws: WebSocket): void {
    const helloTimer = setTimeout(() => ws.close(4001, "hello timeout"), HELLO_TIMEOUT_MS);
    let authed = false;
    ws.on("message", (data) => {
      const msg = parseMessage(OverlayToAgent, String(data));
      if (!msg) return;
      if (!authed) {
        if (msg.type !== "hello" || !sameSecret(msg.token, this.d.token)) {
          this.send(ws, { type: "error", message: "bad token" });
          ws.close(4003, "bad token");
          return;
        }
        authed = true;
        clearTimeout(helloTimer);
        const old = this.active;
        this.active = { ws, onAir: null, vts: null, obs: null, speech: null, music: null, game: null, streamerbot: null, lastSeen: Date.now(), inObs: msg.inObs, hidden: false };
        if (old) {
          this.send(old.ws, { type: "replaced" });
          old.ws.close(4000, "replaced");
        }
        this.welcome(ws);
        this.d.log.info("overlay connected", { inObs: msg.inObs, replaced: !!old });
        this.d.onChange();
        return;
      }
      if (this.active?.ws !== ws) return; // a replaced overlay must not answer for the stream
      this.active.lastSeen = Date.now();
      switch (msg.type) {
        case "status":
          this.active.onAir = msg.onAir;
          // In OBS a source off air is said by onAir; hidden is only for a page in a browser.
          this.active.hidden = !this.active.inObs && msg.hidden === true;
          this.active.vts = msg.vts;
          this.active.obs = msg.obs ?? null;
          this.active.speech = msg.speech ?? null;
          this.active.music = msg.music ?? null;
          this.active.game = msg.game ?? null;
          this.active.streamerbot = msg.streamerbot ?? null;
          this.d.onChange();
          break;
        case "ack":
          this.d.onAck(msg.id as Hex);
          break;
        case "nack":
          this.d.onNack(msg.id as Hex, msg.reason, msg.detail);
          break;
        case "ended":
          this.d.onEnded?.(msg.id as Hex);
          break;
        default:
          break;
      }
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (this.active?.ws === ws) {
        this.active = null;
        this.d.log.info("overlay disconnected");
        this.d.onChange();
      }
    });
    ws.on("error", () => undefined);
  }

  private send(ws: WebSocket, msg: AgentToOverlay): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  private heartbeat(): void {
    const a = this.active;
    if (!a) return;
    if (Date.now() - a.lastSeen > SILENT_MS) {
      this.d.log.warn("overlay went silent; dropping it");
      a.ws.terminate();
      return;
    }
    this.send(a.ws, { type: "ping", t: Date.now() });
  }

  state(): OverlayState {
    const a = this.active;
    return a ? { connected: true, onAir: a.onAir, hidden: a.hidden, vts: a.vts, obs: a.obs, speech: a.speech, music: a.music, game: a.game, streamerbot: a.streamerbot } : { connected: false, onAir: null, vts: null, obs: null, speech: null, music: null, game: null, streamerbot: null };
  }

  fire(msg: FireMessage): boolean {
    return this.active ? this.send(this.active.ws, msg) : false;
  }

  close(): void {
    clearInterval(this.timer);
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
  }
}
