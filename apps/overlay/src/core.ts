import { type AgentToOverlay, AgentToOverlay as AgentToOverlaySchema, type ComboStep, type Effect, type FireMessage, type GoalView, type ObsStep, type OverlayToAgent, PROTOCOL_VERSION, type VtsStatus, parseMessage } from "@crowdcue/protocol";
import type { GameLike } from "./game.js";
import type { ObsLike } from "./obs.js";
import { OPEN, type SocketFactory, type SocketLike } from "./socket.js";
import type { PlayerLike } from "./music.js";
import { type SpeechLike, captionMs } from "./speech.js";
import type { StreamerbotLike } from "./streamerbot.js";
import type { TriggerResult, VtsLike } from "./vts.js";

export type Connection = "connecting" | "live" | "offline" | "replaced" | "refused";

export interface OverlayUi {
  /** The link to the streamer's agent changed. */
  connection(state: Connection): void;
  /** `payUrl`: where viewers pay, for the QR code. A later welcome may bring it. */
  welcome(info: { streamer: { slug: string; name: string }; effects: Effect[]; payUrl?: string; units?: { symbol: string; decimals: number } }): void;
  /** An effect fired: show its alert. */
  alert(fire: FireMessage): void;
  /** A goal or vote started, changed or ended. */
  goal?(goal: GoalView): void;
  /** A viewer's message (overlay.tts): show it as a caption until `ends` resolves. */
  caption?(fire: FireMessage, text: string, ends: Promise<void>): void;
  /** A requested song (overlay.track) is playing: show what it is until `ends` resolves. */
  nowPlaying?(fire: FireMessage, track: NonNullable<FireMessage["track"]>, ends: Promise<void>): void;
}

type Answer = Extract<OverlayToAgent, { type: "ack" | "nack" }>;
const REMEMBER = 500;
const SILENT_MS = 30_000;
/** Leave the agent this long to receive the answer before its own timer runs out. */
const ANSWER_MARGIN_MS = 750;

/**
 * The overlay's logic, without a DOM: keeps the link to the cue agent, reports whether the source
 * is on air and what VTube Studio is doing, and turns each `fire` into exactly one answer.
 *
 * "Fired" must be true: the overlay acks only after VTube Studio accepted the hotkey (or, for an
 * alert-only effect, after the alert was put on screen). Anything else is a nack, and the viewer
 * is not charged.
 */
export class OverlayCore {
  private ws: SocketLike | null = null;
  private stopped = true;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastSeen = 0;
  private welcomed = false;
  private replaced = false;
  private onAir: boolean | null;
  /** Outside OBS, whether the page is hidden (a background tab): it can't play effects then. */
  private hidden = false;
  private lastStatus = "";
  /** The agent's clock minus this one, from its pings: goal deadlines are in the agent's time. */
  private skewMs = 0;
  /** Whether any of the streamer's effects uses OBS: only then is OBS's state reported. */
  private usesObs = false;
  /** Whether any effect reads messages: only then is what the browser can say reported. */
  private usesSpeech = false;
  /** Whether any effect plays requested songs: only then is whether the browser may play reported. */
  private usesMusic = false;
  /** Whether any effect runs a game action: only then is the game connected to and reported. */
  private usesGame = false;
  /** Whether any effect runs a Streamer.bot action: only then is Streamer.bot connected to and reported. */
  private usesStreamerbot = false;
  /** id -> the answer already given, or null while the effect is being fired. */
  private readonly answers = new Map<string, Answer | null>();
  readonly counters = { fired: 0, refused: 0, duplicates: 0 };

  constructor(
    private readonly d: {
      agentUrl: string;
      token: string;
      socket: SocketFactory;
      vts: VtsLike;
      /** obs-websocket; without it, OBS steps are refused as offline. */
      obs?: ObsLike;
      /** Text-to-speech; without it, messages can only be shown as captions. */
      speech?: SpeechLike;
      /** Plays requested songs; with `musicUrl`, where a song's file is (the agent serves it). */
      player?: PlayerLike;
      musicUrl?: (effectId: string, trackId: string) => string;
      /** A game on this machine, through Crowdcue Game Link; without it, game actions are refused as offline. */
      game?: GameLike;
      /** Streamer.bot's WebSocket server; without it, Streamer.bot actions are refused as offline. */
      streamerbot?: StreamerbotLike;
      ui: OverlayUi;
      inObs: boolean;
      onAir: boolean | null;
      userAgent?: string;
      now?: () => number;
    },
  ) {
    this.onAir = d.onAir;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The agent's clock, as best this overlay knows it. */
  agentNow(): number {
    return this.now() + this.skewMs;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.replaced = false;
    this.connect();
    this.watchdog = setInterval(() => {
      if (this.ws && this.welcomed && this.now() - this.lastSeen > SILENT_MS) this.ws.close();
    }, 5000);
  }

  stop(): void {
    this.stopped = true;
    this.d.speech?.cancel();
    this.d.player?.stop();
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
  }

  /** OBS says the source went on or off air. A source that comes back on air takes the connection back. */
  setOnAir(onAir: boolean | null): void {
    this.onAir = onAir;
    if (this.replaced && onAir === true && !this.stopped) {
      this.replaced = false;
      this.connect();
      return;
    }
    this.pushStatus();
  }

  /** The page was hidden or shown (outside OBS: a background tab, a minimized window). */
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.pushStatus();
  }

  /** VTube Studio's state changed. */
  vtsChanged(): void {
    this.pushStatus();
  }

  /** OBS's state changed. */
  obsChanged(): void {
    this.pushStatus();
  }

  /** What the browser can say changed (its voices loaded). */
  speechChanged(): void {
    this.pushStatus();
  }

  /** Whether the browser may play songs changed (it wants a click, or got one). */
  musicChanged(): void {
    this.pushStatus();
  }

  /** The game's state, or the actions it offers, changed. */
  gameChanged(): void {
    this.pushStatus();
  }

  /** Streamer.bot's state, or its actions, changed. */
  streamerbotChanged(): void {
    this.pushStatus();
  }

  private send(msg: OverlayToAgent): boolean {
    if (this.ws?.readyState !== OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private pushStatus(force = false): void {
    if (!this.welcomed) return;
    const vts: VtsStatus = this.d.vts.status();
    const msg: OverlayToAgent = {
      type: "status",
      vts,
      ...(this.usesObs ? { obs: this.d.obs?.status() ?? { state: "disconnected" as const } } : {}),
      ...(this.usesSpeech ? { speech: this.d.speech?.status() ?? { available: false } } : {}),
      ...(this.usesMusic ? { music: this.d.player && this.d.musicUrl ? this.d.player.status() : { available: false } } : {}),
      ...(this.usesGame ? { game: this.d.game?.status() ?? { state: "disconnected" as const } } : {}),
      ...(this.usesStreamerbot ? { streamerbot: this.d.streamerbot?.status() ?? { state: "disconnected" as const } } : {}),
      onAir: this.onAir,
      ...(this.hidden ? { hidden: true } : {}),
    };
    const key = JSON.stringify(msg);
    if (!force && key === this.lastStatus) return;
    if (this.send(msg)) this.lastStatus = key;
  }

  private connect(): void {
    if (this.stopped || this.replaced) return;
    this.d.ui.connection("connecting");
    let ws: SocketLike;
    try {
      ws = this.d.socket(this.d.agentUrl);
    } catch {
      this.retry();
      return;
    }
    this.ws = ws;
    this.welcomed = false;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "hello", v: PROTOCOL_VERSION, token: this.d.token, inObs: this.d.inObs, ...(this.d.userAgent ? { userAgent: this.d.userAgent.slice(0, 300) } : {}) } satisfies OverlayToAgent));
    };
    ws.onmessage = (ev) => this.onMessage(ws, String(ev.data));
    ws.onerror = () => undefined;
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.welcomed = false;
      if (ev?.code === 4000 || this.replaced) {
        this.replaced = true;
        this.d.ui.connection("replaced");
        return;
      }
      if (ev?.code === 4003) {
        // Wrong token: retrying fast won't help, but the streamer may fix the URL and the agent may restart.
        this.d.ui.connection("refused");
        this.retry(15_000);
        return;
      }
      this.d.ui.connection("offline");
      this.retry();
    };
  }

  private retry(waitMs?: number): void {
    if (this.stopped || this.replaced) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), waitMs ?? Math.min(5000, 500 * 2 ** Math.min(this.attempt++, 4)));
  }

  private onMessage(ws: SocketLike, raw: string): void {
    if (this.ws !== ws) return;
    this.lastSeen = this.now();
    const msg: AgentToOverlay | null = parseMessage(AgentToOverlaySchema, raw);
    if (!msg) {
      // A fire this overlay can't read (a newer effect kind, say) still gets an answer, so the viewer is released at once.
      try {
        const loose = JSON.parse(raw) as { type?: unknown; id?: unknown };
        if (loose.type === "fire" && typeof loose.id === "string" && /^0x[0-9a-f]{64}$/.test(loose.id)) this.answer({ type: "nack", id: loose.id, reason: "unknown_target" });
      } catch {
        // not JSON: ignore
      }
      return;
    }
    switch (msg.type) {
      case "welcome": {
        this.welcomed = true;
        // Only the lists these effects use are read from VTube Studio, and OBS is connected to only if an effect uses it.
        const steps = msg.effects.flatMap((e) => (e.target.kind === "combo" ? e.target.steps : [e.target]));
        this.d.vts.need({ expressions: steps.some((t) => t.kind === "vts.expression"), items: steps.some((t) => t.kind === "vts.item"), presets: steps.some((t) => t.kind === "vts.postprocessing"), parameters: steps.some((t) => t.kind === "vts.parameter") });
        const obsSteps = steps.filter((t): t is ObsStep => t.kind.startsWith("obs."));
        this.usesObs = obsSteps.length > 0;
        this.d.obs?.need(obsSteps);
        this.usesSpeech = msg.effects.some((e) => e.target.kind === "overlay.tts");
        this.usesMusic = msg.effects.some((e) => e.target.kind === "overlay.track");
        this.usesGame = msg.effects.some((e) => e.target.kind === "game.action");
        this.d.game?.need(this.usesGame);
        this.usesStreamerbot = msg.effects.some((e) => e.target.kind === "streamerbot.action");
        this.d.streamerbot?.need(this.usesStreamerbot);
        this.attempt = 0;
        this.d.ui.connection("live");
        this.d.ui.welcome({ streamer: msg.streamer, effects: msg.effects, ...(msg.payUrl ? { payUrl: msg.payUrl } : {}), ...(msg.units ? { units: msg.units } : {}) });
        this.pushStatus(true);
        break;
      }
      case "fire":
        void this.fire(msg);
        break;
      case "replaced":
        this.replaced = true;
        this.d.speech?.cancel();
        this.d.player?.stop();
        break;
      case "ping":
        this.skewMs = msg.t - this.now();
        this.send({ type: "pong", t: msg.t });
        break;
      case "goal":
        this.d.ui.goal?.(msg.goal);
        break;
      case "error":
        break;
    }
  }

  private answer(a: Answer): void {
    this.answers.set(a.id, a);
    if (this.answers.size > REMEMBER) this.answers.delete(this.answers.keys().next().value as string);
    if (a.type === "ack") this.counters.fired++;
    else this.counters.refused++;
    this.send(a);
  }

  private async fire(msg: FireMessage): Promise<void> {
    if (this.answers.has(msg.id)) {
      // Asked twice: never fire twice. Repeat the answer if there is one yet.
      this.counters.duplicates++;
      const given = this.answers.get(msg.id);
      if (given) this.send(given);
      return;
    }
    this.answers.set(msg.id, null);
    if (this.replaced) return this.answer({ type: "nack", id: msg.id, reason: "overlay_error", detail: "another overlay took over" });
    const started = this.now();
    const budget = Math.min(4000, Math.max(250, msg.ttlMs - ANSWER_MARGIN_MS));
    try {
      switch (msg.target.kind) {
        case "overlay.alert":
          if (msg.alert === false) return this.answer({ type: "nack", id: msg.id, reason: "unknown_target", detail: "an alert effect with its alert turned off" });
          break;
        case "overlay.tts":
          return this.read(msg, msg.target, budget, started);
        case "overlay.track":
          // A song's file comes over the network: it gets the whole of the agent's wait to start, not 4 s.
          return this.play(msg, msg.target, Math.max(250, msg.ttlMs - ANSWER_MARGIN_MS), started);
        case "game.action": {
          // The game answers once the action has happened in it; a game that can't do it now costs the viewer nothing.
          const r = this.d.game ? await this.d.game.run(msg.id, msg.target.action, msg.target.params, { effect: msg.name, ...(msg.viewerName ? { viewer: msg.viewerName } : {}) }, budget) : ({ ok: false, reason: "game_offline", detail: "this overlay has no game link" } as const);
          if (!r.ok) return this.answer({ type: "nack", id: msg.id, reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) });
          break;
        }
        case "streamerbot.action": {
          // Fired once Streamer.bot accepts the request; one that doesn't have the action, or has it turned off, is never asked.
          const r = this.d.streamerbot ? await this.d.streamerbot.run(msg.target.action, msg.target.args, { effect: msg.name, ...(msg.viewerName ? { viewer: msg.viewerName } : {}) }, budget) : ({ ok: false, reason: "sb_offline", detail: "this overlay has no Streamer.bot connection" } as const);
          if (!r.ok) return this.answer({ type: "nack", id: msg.id, reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) });
          break;
        }
        case "combo": {
          // All at once. It fired if any step did; if none did, the first step's reason says why.
          const rs = await Promise.all(msg.target.steps.map((step) => this.step(step, budget)));
          const failed = rs.find((r) => !r.ok);
          if (!rs.some((r) => r.ok) && failed && !failed.ok) return this.answer({ type: "nack", id: msg.id, reason: failed.reason, ...(failed.detail ? { detail: failed.detail } : {}) });
          break;
        }
        default: {
          const r = await this.step(msg.target, budget);
          if (!r.ok) return this.answer({ type: "nack", id: msg.id, reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) });
          break;
        }
      }
      if (msg.alert !== false) this.d.ui.alert(msg);
      this.answer({ type: "ack", id: msg.id, tookMs: Math.max(0, this.now() - started) });
    } catch (e) {
      this.answer({ type: "nack", id: msg.id, reason: "overlay_error", detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }

  /**
   * A viewer's message: read aloud with a caption, or the caption alone. Acked once speech has
   * started (or the caption is up); `ended` follows when it is over, so the agent sends the next.
   */
  private async read(msg: FireMessage, target: Extract<FireMessage["target"], { kind: "overlay.tts" }>, budget: number, started: number): Promise<void> {
    const text = msg.message?.trim();
    if (!text) return this.answer({ type: "nack", id: msg.id, reason: "tts_failed", detail: "the message has no text" });
    let ends: Promise<void>;
    if (target.speak) {
      if (!this.d.speech) return this.answer({ type: "nack", id: msg.id, reason: "tts_unavailable", detail: "this overlay has no speech" });
      const r = await this.d.speech.say(text, target, budget);
      if (!r.ok) return this.answer({ type: "nack", id: msg.id, reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) });
      ends = r.done;
    } else ends = new Promise((r) => setTimeout(r, captionMs(text)));
    this.d.ui.caption?.(msg, text, ends);
    if (msg.alert !== false) this.d.ui.alert(msg);
    this.answer({ type: "ack", id: msg.id, tookMs: Math.max(0, this.now() - started) });
    void ends.then(() => this.send({ type: "ended", id: msg.id }));
  }

  /**
   * A requested song: played from the agent, with what it is shown on screen. Acked once it is
   * playing; `ended` follows when it is over, so the agent sends the next.
   */
  private async play(msg: FireMessage, target: Extract<FireMessage["target"], { kind: "overlay.track" }>, budget: number, started: number): Promise<void> {
    const track = msg.track;
    if (!track) return this.answer({ type: "nack", id: msg.id, reason: "track_failed", detail: "the request names no song" });
    if (!this.d.player || !this.d.musicUrl) return this.answer({ type: "nack", id: msg.id, reason: "player_unavailable", detail: "this overlay has no player" });
    const r = await this.d.player.play(this.d.musicUrl(msg.effectId, track.id), target.volume, budget);
    if (!r.ok) return this.answer({ type: "nack", id: msg.id, reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) });
    this.d.ui.nowPlaying?.(msg, track, r.done);
    if (msg.alert !== false) this.d.ui.alert(msg);
    this.answer({ type: "ack", id: msg.id, tookMs: Math.max(0, this.now() - started) });
    void r.done.then(() => this.send({ type: "ended", id: msg.id }));
  }

  /** One step, by the app that does it. */
  private step(step: ComboStep, timeoutMs: number): Promise<TriggerResult> {
    if (step.kind.startsWith("obs.")) return this.d.obs ? this.d.obs.perform(step as ObsStep, timeoutMs) : Promise.resolve({ ok: false, reason: "obs_offline", detail: "this overlay has no OBS connection" });
    if (step.kind.startsWith("vts.")) return this.d.vts.perform(step as Exclude<ComboStep, ObsStep>, timeoutMs);
    return Promise.resolve({ ok: false, reason: "unknown_target" });
  }
}
