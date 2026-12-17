/**
 * Crowdcue Game Link, the game's side. A game (or a mod for one) listens on this machine; the
 * streamer's Crowdcue overlay connects and asks it to run actions when viewers' taps fire. The
 * viewer is charged only when the game says the action happened, so an action the game can't do
 * right now (a menu is open, a boss is already out) costs the viewer nothing.
 *
 *   const link = new GameLink({
 *     game: "Slime Garden",
 *     key: process.env.CROWDCUE_GAME_KEY,
 *     actions: {
 *       "spawn-slime": { name: "Spawn a slime", run: () => world.spawnSlime() },
 *       "rain": { name: "Make it rain", run: () => { if (world.raining) throw new GameBusy("already raining"); world.startRain(); } },
 *     },
 *   });
 *   await link.start(); // ws://127.0.0.1:7400
 *
 * The wire protocol is `GameLinkToGame` and `GameLinkToOverlay` in @crowdcue/protocol: JSON over a
 * WebSocket, so a game in any language can speak it.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { GAME_LINK_PORT, GAME_LINK_VERSION, type GameActionInfo, GameLinkToGame, type GameLinkToOverlay, type GameParams } from "@crowdcue/protocol";
import { type WebSocket, WebSocketServer } from "ws";

export type { GameParams };

/** Throw this from an action when the game can't do it right now: the viewer isn't charged and is told the game is busy. */
export class GameBusy extends Error {}

export interface GameAction {
  /** What the streamer sees when they pick actions for effects. */
  name?: string;
  /**
   * Does the action. Return (or resolve) once it has happened in the game: the viewer is charged
   * then. Throw `GameBusy` when it can't happen right now, or any other error when it failed.
   */
  run(params: GameParams, tap: { id: string; effect: string; viewer?: string }): void | Promise<void>;
}

export interface GameLinkOptions {
  /** The game's name, shown to the streamer. */
  game: string;
  actions: Record<string, GameAction>;
  /** Default 7400. 0 picks a free port. */
  port?: number;
  /** Default 127.0.0.1: only this machine can connect. */
  host?: string;
  /**
   * The secret the overlay must say hello with (the streamer pastes it into the overlay's URL).
   * Without one, any web page open on this machine could run actions for free.
   */
  key?: string | null;
  log?: (msg: string) => void;
}

/** Results are remembered for this many taps, so a tap asked twice is answered the same and run once. */
const REMEMBER = 2000;
/** An overlay that hasn't said hello within this long is disconnected. */
const HELLO_WITHIN_MS = 5000;

type Result = Extract<GameLinkToOverlay, { type: "result" }>;

export class GameLink {
  private wss: WebSocketServer | null = null;
  private readonly ready = new Set<WebSocket>();
  private readonly off = new Set<string>();
  private readonly results = new Map<string, Promise<Result>>();
  /** Every run, in order: for a game's own log and for tests. */
  readonly runs: Array<{ id: string; action: string; params: GameParams; effect: string; viewer?: string; ok: boolean; reason?: string }> = [];

  constructor(private readonly o: GameLinkOptions) {
    for (const id of Object.keys(o.actions)) if (!/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(id)) throw new Error(`game action id "${id}": use lowercase letters, digits, _, . and - (at most 40)`);
  }

  /** A new random key, to give the streamer once and keep. */
  static newKey(): string {
    return randomBytes(18).toString("base64url");
  }

  async start(): Promise<{ port: number }> {
    const wss = new WebSocketServer({ host: this.o.host ?? "127.0.0.1", port: this.o.port ?? GAME_LINK_PORT, maxPayload: 64 * 1024 });
    await new Promise<void>((resolve, reject) => {
      wss.once("listening", resolve);
      wss.once("error", reject);
    });
    this.wss = wss;
    wss.on("connection", (ws) => this.accept(ws));
    const port = (wss.address() as AddressInfo).port;
    this.o.log?.(`Crowdcue Game Link: ${this.o.game} listening on ws://${this.o.host ?? "127.0.0.1"}:${port}`);
    return { port };
  }

  async close(): Promise<void> {
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    await new Promise<void>((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve()));
    this.wss = null;
    this.ready.clear();
  }

  /** How many overlays are connected and signed in. */
  get connected(): number {
    return this.ready.size;
  }

  /**
   * Offers an action, or stops offering it (a menu opened, a level without that thing). Connected
   * overlays are told at once, so viewers see the effect greyed out instead of paying in vain.
   */
  setAvailable(action: string, available: boolean): void {
    if (!(action in this.o.actions)) throw new Error(`no action "${action}"`);
    if (available === !this.off.has(action)) return;
    if (available) this.off.delete(action);
    else this.off.add(action);
    const msg: GameLinkToOverlay = { type: "actions", actions: this.offered() };
    for (const ws of this.ready) send(ws, msg);
  }

  private offered(): GameActionInfo[] {
    return Object.entries(this.o.actions)
      .filter(([id]) => !this.off.has(id))
      .map(([id, a]) => ({ id, ...(a.name ? { name: a.name.slice(0, 60) } : {}) }));
  }

  private accept(ws: WebSocket): void {
    const helloTimer = setTimeout(() => ws.close(4000, "say hello first"), HELLO_WITHIN_MS);
    ws.on("close", () => {
      clearTimeout(helloTimer);
      this.ready.delete(ws);
    });
    ws.on("error", () => undefined);
    ws.on("message", (raw) => {
      let msg: GameLinkToGame;
      try {
        msg = GameLinkToGame.parse(JSON.parse(String(raw)));
      } catch {
        // A hello in a version this game doesn't speak: say so, so the overlay can tell the streamer.
        try {
          const any = JSON.parse(String(raw)) as { type?: unknown; v?: unknown };
          if (any.type === "hello" && any.v !== GAME_LINK_VERSION) {
            send(ws, { type: "denied", reason: "version", detail: `this game speaks Game Link v${GAME_LINK_VERSION}` });
            return void ws.close(4002, "version");
          }
        } catch {
          /* not JSON */
        }
        return void ws.close(4003, "bad message");
      }
      if (msg.type === "hello") {
        clearTimeout(helloTimer);
        if (!this.keyOk(msg.key)) {
          this.o.log?.("Game Link: an overlay said hello with a wrong key");
          send(ws, { type: "denied", reason: "bad_key", detail: "the overlay's Game Link key doesn't match this game's" });
          return void ws.close(4001, "bad key");
        }
        this.ready.add(ws);
        send(ws, { type: "welcome", v: GAME_LINK_VERSION, game: this.o.game.slice(0, 60), actions: this.offered() });
        return;
      }
      if (!this.ready.has(ws)) return void ws.close(4004, "say hello first");
      void this.run(msg).then((r) => send(ws, r));
    });
  }

  private keyOk(given: string | undefined): boolean {
    const want = this.o.key;
    if (!want) return true;
    if (!given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(want);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Runs a tap's action once; the same id asked again gets the same answer. */
  private run(msg: Extract<GameLinkToGame, { type: "run" }>): Promise<Result> {
    const known = this.results.get(msg.id);
    if (known) return known;
    const done = this.runOnce(msg);
    this.results.set(msg.id, done);
    if (this.results.size > REMEMBER) this.results.delete(this.results.keys().next().value!);
    return done;
  }

  private async runOnce(msg: Extract<GameLinkToGame, { type: "run" }>): Promise<Result> {
    const action = this.o.actions[msg.action];
    const params = msg.params ?? {};
    const record = (r: Result) => {
      this.runs.push({ id: msg.id, action: msg.action, params, effect: msg.effect, ...(msg.viewer ? { viewer: msg.viewer } : {}), ok: r.ok, ...(r.reason ? { reason: r.reason } : {}) });
      return r;
    };
    if (!action) return record({ type: "result", id: msg.id, ok: false, reason: "not_found", detail: `this game has no action "${msg.action}"` });
    if (this.off.has(msg.action)) return record({ type: "result", id: msg.id, ok: false, reason: "not_found", detail: `"${msg.action}" isn't on offer right now` });
    try {
      await action.run(params, { id: msg.id, effect: msg.effect, ...(msg.viewer ? { viewer: msg.viewer } : {}) });
      return record({ type: "result", id: msg.id, ok: true });
    } catch (e) {
      const detail = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      return record({ type: "result", id: msg.id, ok: false, reason: e instanceof GameBusy ? "busy" : "error", ...(detail ? { detail } : {}) });
    }
  }
}

function send(ws: WebSocket, msg: GameLinkToOverlay): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}
