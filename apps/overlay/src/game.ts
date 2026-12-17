import { GAME_LINK_PORT, GAME_LINK_VERSION, type GameActionInfo, GameLinkToOverlay, type GameParams, type GameStatus, type ReleaseReason, parseMessage } from "@crowdcue/protocol";
import { OPEN, type SocketFactory, type SocketLike } from "./socket.js";

export type GameResult = { ok: true } | { ok: false; reason: Extract<ReleaseReason, "game_offline" | "game_unauthenticated" | "game_not_found" | "game_busy" | "game_error">; detail?: string };

/** What the overlay core needs from a game; `GameClient` is the real thing. */
export interface GameLike {
  status(): GameStatus;
  /** Asks the game to run an action for a tap. Resolves when the game says it happened, or why not. */
  run(id: string, action: string, params: GameParams | undefined, tap: { effect: string; viewer?: string }, timeoutMs: number): Promise<GameResult>;
  /** Whether an effect uses a game: the reason to connect at all. */
  need(on: boolean): void;
}

/** A wrong or missing key won't fix itself, but the game might restart with another: try again now and then. */
const RETRY_AUTH_MS = 30_000;

/**
 * Crowdcue Game Link, the overlay's side: connects to a game (or a mod) on this machine, says hello
 * with the key the game gave the streamer, and asks it to run actions. See @crowdcue/game-link.
 */
export class GameClient implements GameLike {
  private ws: SocketLike | null = null;
  private state: GameStatus["state"] = "disconnected";
  private game: string | undefined;
  private actions: GameActionInfo[] | undefined;
  private wanted = false;
  private started = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, { resolve: (r: GameResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private lastStatus = "";
  /** Why the overlay isn't signed in, for the setup hint. */
  hint: "key_needed" | "wrong_key" | "unsupported" | null = null;

  constructor(
    private readonly d: {
      url?: string;
      key?: string;
      socket: SocketFactory;
      onStatus: (s: GameStatus) => void;
    },
  ) {}

  get url(): string {
    return this.d.url ?? `ws://127.0.0.1:${GAME_LINK_PORT}`;
  }

  status(): GameStatus {
    return { state: this.state, ...(this.game ? { game: this.game } : {}), ...(this.actions ? { actions: this.actions } : {}) };
  }

  private publish(): void {
    const s = this.status();
    const key = JSON.stringify(s) + this.hint;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.d.onStatus(s);
  }

  private set(state: GameStatus["state"]): void {
    this.state = state;
    if (state !== "ready") {
      this.game = undefined;
      this.actions = undefined;
    } else this.hint = null;
    this.publish();
  }

  /** Ready to connect; it does once an effect uses a game. */
  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.wanted) this.connect();
  }

  stop(): void {
    this.started = false;
    this.disconnect();
  }

  need(on: boolean): void {
    this.wanted = on;
    if (!this.started) return;
    if (!on) return this.disconnect();
    if (!this.ws && !this.reconnectTimer) this.connect();
  }

  private disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    this.failPending("the game disconnected");
    this.set("disconnected");
  }

  private failPending(detail: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, reason: "game_offline", detail });
    }
    this.pending.clear();
  }

  private connect(): void {
    if (!this.started || !this.wanted) return;
    this.reconnectTimer = null;
    if (this.state !== "unauthenticated") this.set("connecting");
    let ws: SocketLike;
    try {
      ws = this.d.socket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws === ws) ws.send(JSON.stringify({ type: "hello", v: GAME_LINK_VERSION, client: "Crowdcue overlay", ...(this.d.key ? { key: this.d.key } : {}) }));
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      const msg = parseMessage(GameLinkToOverlay, String(ev.data));
      if (!msg) return;
      switch (msg.type) {
        case "welcome":
          this.attempt = 0;
          this.game = msg.game;
          this.actions = msg.actions;
          this.set("ready");
          break;
        case "denied":
          this.hint = msg.reason === "version" ? "unsupported" : this.d.key ? "wrong_key" : "key_needed";
          this.set("unauthenticated");
          break;
        case "actions":
          if (this.state !== "ready") return;
          this.actions = msg.actions;
          this.publish();
          break;
        case "result": {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          const detail = msg.detail ? { detail: msg.detail } : {};
          p.resolve(msg.ok ? { ok: true } : { ok: false, reason: msg.reason === "busy" ? "game_busy" : msg.reason === "not_found" ? "game_not_found" : "game_error", ...detail });
          break;
        }
      }
    };
    ws.onerror = () => undefined;
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.failPending("the game disconnected");
      if (this.state === "unauthenticated") return this.scheduleReconnect(RETRY_AUTH_MS);
      this.set("disconnected");
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(waitMs?: number): void {
    if (!this.started || !this.wanted) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const wait = waitMs ?? Math.min(5000, 1000 * 2 ** Math.min(this.attempt++, 3));
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }

  async run(id: string, action: string, params: GameParams | undefined, tap: { effect: string; viewer?: string }, timeoutMs: number): Promise<GameResult> {
    const ws = this.ws;
    if (this.state === "unauthenticated") return { ok: false, reason: "game_unauthenticated", detail: this.hint === "unsupported" ? "the game speaks another Game Link version" : "the game refused the overlay's key" };
    if (this.state !== "ready" || !ws || ws.readyState !== OPEN) return { ok: false, reason: "game_offline", detail: `no game at ${this.url}` };
    if (this.actions && !this.actions.some((a) => a.id === action)) return { ok: false, reason: "game_not_found", detail: `the game doesn't offer "${action}" right now` };
    return new Promise<GameResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, reason: "game_error", detail: `the game didn't answer within ${Math.round(timeoutMs / 100) / 10} s` });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      ws.send(JSON.stringify({ type: "run", id, action, ...(params ? { params } : {}), effect: tap.effect.slice(0, 40), ...(tap.viewer ? { viewer: tap.viewer.slice(0, 40) } : {}), timeoutMs }));
    });
  }
}
