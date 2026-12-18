import { randomBytes } from "node:crypto";
import { invoiceTerminal, liveTlcs, type Channel, type Hex } from "@crowdcue/fiber-rpc";
import { type AgentToRelay, type ChatPlatform, type ComboStep, type Effect, type FireMessage, type GameStatus, type Line, type ObsStatus, type ObsStep, type PauseReason, type PublicTrack, type ReleaseReason, type StreamerbotStatus, type VtsStatus, type VtsStep, lineOf, lineSettings, obsKey, playingCapMs, readingCapMs } from "@crowdcue/protocol";
import type { AgentConfig } from "./config.js";
import type { Logger } from "./log.js";
import type { FnnPort, OverlayPort } from "./ports.js";
import { effectPreimage } from "./preimage.js";
import type { Tap, TapStore } from "./taps.js";

export type Outcome = Extract<AgentToRelay, { type: "fired" | "released" | "waiting" }>;

/** How a studio "Fire test" went: fired (and how long the overlay took to say so), or why not. */
export type TestResult = { ok: true; ms: number } | { ok: false; reason: ReleaseReason; detail?: string };

/** What a test of a read-aloud effect reads. */
export const TEST_MESSAGE = "This is a test from your Crowdcue studio.";

/** A paid message or song request waiting for the streamer's approve or skip. */
export interface ReviewItem {
  hash: Hex;
  effectId: string;
  effectName: string;
  /** voice: a message to read out; music: a song to play. */
  line: Line;
  /** voice: the viewer's message. */
  message?: string;
  /** music: the song. */
  track?: PublicTrack;
  /** When its money arrived, and when it is released if nobody approves it. */
  receivedAt: number;
  until: number;
  /** The viewer's id (their node's key), and the chat name they linked, if any. Show the name, never the id. */
  viewer?: string;
  viewerName?: string;
}

export { playingCapMs, readingCapMs };

const MESSAGE_DEFAULTS: AgentConfig["messages"] = { blocked: [], maxWaiting: 20 };
const MUSIC_DEFAULTS: AgentConfig["music"] = { maxWaiting: 10 };
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Settle and cancel are retried on anything that isn't a final answer from fnn. */
const RETRY_MS = [250, 500, 1000, 2000, 4000, 8000, 15_000, 30_000];
const MAX_ATTEMPTS = 40; // about 17 minutes; after that the next start's reconciliation finishes the job

/**
 * Decides what happens to each paid tap. The one rule: money is taken only after the overlay says
 * the effect fired.
 *
 *   money held on S  ->  checks  ->  fire on overlay  ->  ack   ->  settle_invoice  (charged)
 *                           |               |
 *                           |               +-----------> nack / no answer -> cancel_invoice (released)
 *                           +-> overlay offline, cooldown, too busy, ending  -> cancel_invoice (released)
 */
export class Engine {
  private effects: Map<string, Effect>;
  /** Studio test fires on the overlay, by their made-up id. No money is held for them. */
  private readonly tests = new Map<Hex, { resolve: (r: TestResult) => void; timer: ReturnType<typeof setTimeout>; sentAt: number }>();
  /** Paid taps waiting for a fire slot, oldest first, with when their money arrived. */
  private readonly queue: Array<{ hash: Hex; receivedAt: number }> = [];
  private readonly firing = new Map<Hex, { timer: ReturnType<typeof setTimeout>; sentAt: number }>();
  /** Per effect: when it can fire again, and which tap started the cooldown. */
  private readonly cooling = new Map<string, { until: number; by: Hex }>();
  /** Per VTube Studio hotkey: when it was last sent. */
  private readonly lastSent = new Map<string, number>();
  private readonly work = new Set<Promise<void>>();
  private readonly unknownSeen = new Set<Hex>();
  private readonly sleeps = new Set<() => void>();
  private tokens: number;
  private refilledAt: number;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private draining = false;
  /** The streamer ended the stream (drain, but the agent keeps running until they go live again). */
  private streamEnded = false;
  private stopped = false;
  private settling = 0;

  constructor(
    private readonly d: {
      fnn: FnnPort;
      taps: TapStore;
      seed: Uint8Array;
      config: Pick<AgentConfig, "effects" | "limits"> & Partial<Pick<AgentConfig, "messages" | "music">>;
      overlay: OverlayPort;
      log: Logger;
      /** Called once per paid tap when it reaches its end. */
      report: (o: Outcome) => void;
      /** Held money that belongs to someone else (a goal's pledge): reconciliation leaves it alone. */
      isForeign?: (hash: Hex) => boolean;
      /** The review list changed: a message or request arrived for review, or left it. */
      onReview?: () => void;
      /**
       * Whether a chat name linked on `platform` may show on stream (undefined: the relay didn't say).
       * A streamer who simulcasts to Twitch shows only Twitch names (Twitch Terms of Service §11).
       * Left out, every linked name shows.
       */
      nameOnStream?: (platform: ChatPlatform | undefined) => boolean;
      now?: () => number;
    },
  ) {
    this.effects = new Map(d.config.effects.map((e) => [e.id, e]));
    this.tokens = this.capacity;
    this.refilledAt = this.now();
    const words = this.messages.blocked.map((w) => escapeRegExp(w.normalize("NFC")).replace(/\s+/g, "\\s+"));
    this.blocked = words.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join("|")})(?![\\p{L}\\p{N}])`, "iu") : null;
  }

  // ---- Lines: messages read out (voice) and songs played (music) ---------------------------------
  /** Paid messages and requests waiting for the streamer's approve or skip. */
  private readonly reviewing = new Map<Hex, { line: Line; receivedAt: number; until: number; timer: ReturnType<typeof setTimeout> }>();
  /**
   * Per line: what is cleared to go, oldest first, each with the timer that releases it if its turn
   * doesn't come in time; and the one being read or played (sent to the overlay, or fired and not
   * ended yet). One at a time in each line.
   */
  private readonly lines: Record<Line, { waiting: Array<{ hash: Hex; timer: ReturnType<typeof setTimeout> }>; current: { hash: Hex; timer: ReturnType<typeof setTimeout> | null } | null }> = {
    voice: { waiting: [], current: null },
    music: { waiting: [], current: null },
  };
  private readonly blocked: RegExp | null;

  private get messages(): AgentConfig["messages"] {
    return this.d.config.messages ?? MESSAGE_DEFAULTS;
  }
  private get music(): AgentConfig["music"] {
    return this.d.config.music ?? MUSIC_DEFAULTS;
  }
  private maxWaiting(line: Line): number {
    return line === "voice" ? this.messages.maxWaiting : this.music.maxWaiting;
  }
  /** Everything a line holds money for: in review, waiting for its turn, and the current one. */
  private lineCount(line: Line): number {
    let n = this.lines[line].waiting.length + (this.lines[line].current ? 1 : 0);
    for (const r of this.reviewing.values()) if (r.line === line) n++;
    return n;
  }
  private waitingCount(): number {
    return this.lines.voice.waiting.length + this.lines.music.waiting.length;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }
  private get limits() {
    return this.d.config.limits;
  }
  private get capacity(): number {
    return Math.max(1, Math.floor(this.limits.firesPerSecond));
  }

  // ---- State others can read --------------------------------------------------------------------

  /** Taps that hold money right now: queued, firing, settling, or messages and requests waiting for review or their turn. */
  inFlight(): number {
    return this.queue.length + this.firing.size + this.settling + this.reviewing.size + this.waitingCount();
  }

  /**
   * Why one effect can't fire right now because of VTube Studio or OBS, or null. A combo is blocked
   * only if every step is: one step that runs is something visible on stream.
   */
  private appBlock(effect: Effect): ReleaseReason | null {
    if (effect.target.kind === "overlay.alert") return null;
    // Read aloud needs a browser that can speak; a caption-only message needs nothing more than the overlay.
    if (effect.target.kind === "overlay.tts") return effect.target.speak && !this.d.overlay.state().speech?.available ? "tts_unavailable" : null;
    // A song needs a browser that may play sound (a browser tab waits for a click).
    if (effect.target.kind === "overlay.track") return this.d.overlay.state().music?.available ? null : "player_unavailable";
    // A game action needs the game signed in, and offering that action right now.
    if (effect.target.kind === "game.action") return this.gameBlock(effect.target.action, this.d.overlay.state().game);
    // A Streamer.bot action needs Streamer.bot reachable, and that action there and turned on.
    if (effect.target.kind === "streamerbot.action") return this.streamerbotBlock(effect.target.action, this.d.overlay.state().streamerbot ?? null);
    const steps: ComboStep[] = effect.target.kind === "combo" ? effect.target.steps : [effect.target];
    const { vts, obs } = this.d.overlay.state();
    const blocks = steps.map((t) => (t.kind.startsWith("obs.") ? this.obsBlock(t as ObsStep, obs) : this.vtsBlock(t as VtsStep, vts)));
    return blocks.every((b) => b !== null) ? blocks[0]! : null;
  }

  private vtsBlock(t: VtsStep, vts: VtsStatus | null): ReleaseReason | null {
    if (!vts || vts.state === "disconnected" || vts.state === "connecting") return "vts_offline";
    if (vts.state === "unauthenticated") return "vts_unauthenticated";
    if (vts.modelLoaded === false) return "vts_no_model";
    return this.stepBlock(t, vts);
  }

  private gameBlock(action: string, game: GameStatus | null): ReleaseReason | null {
    if (!game || game.state === "disconnected" || game.state === "connecting") return "game_offline";
    if (game.state === "unauthenticated") return "game_unauthenticated";
    return game.actions && !game.actions.some((a) => a.id === action) ? "game_not_found" : null;
  }

  private streamerbotBlock(action: string, sb: StreamerbotStatus | null): ReleaseReason | null {
    if (!sb || sb.state === "disconnected" || sb.state === "connecting") return "sb_offline";
    if (sb.state === "unauthenticated") return "sb_unauthenticated";
    return sb.actions && !sb.actions.some((a) => a.enabled && a.name === action) ? "sb_not_found" : null;
  }

  /** The overlay checks the OBS steps against OBS and names the ones it doesn't have. */
  private obsBlock(t: ObsStep, obs: ObsStatus | null): ReleaseReason | null {
    if (!obs || obs.state === "disconnected" || obs.state === "connecting") return "obs_offline";
    if (obs.state === "unauthenticated") return "obs_unauthenticated";
    return obs.missing?.includes(obsKey(t)) ? "obs_not_found" : null;
  }

  /** The overlay lists what VTube Studio has; a step that needs something not on its list can't run. */
  private stepBlock(t: VtsStep, vts: VtsStatus): ReleaseReason | null {
    const has = (list: string[] | undefined, want: string) => !list || list.some((x) => x.toLowerCase() === want.toLowerCase());
    switch (t.kind) {
      case "vts.hotkey": {
        if (!vts.hotkeys) return null;
        const name = t.hotkeyName?.toLowerCase();
        const found = vts.hotkeys.some((h) => (t.hotkeyId !== undefined && h.id === t.hotkeyId) || (name !== undefined && h.name.toLowerCase() === name));
        return found ? null : "vts_hotkey_not_found";
      }
      case "vts.expression":
        return has(vts.expressions, t.expressionFile) ? null : "vts_not_found";
      case "vts.item":
        return has(vts.items, t.fileName) ? null : "vts_not_found";
      case "vts.postprocessing":
        return has(vts.presets, t.preset) ? null : "vts_not_found";
      case "vts.parameter":
        return t.moves.every((m) => has(vts.parameters, m.id)) ? null : "vts_not_found";
      case "vts.tint":
        return null;
    }
  }

  /** What the relay should tell viewers: `paused` stops everything, `unavailable` greys single effects. */
  status(): { paused: PauseReason | null; unavailable: string[] } {
    const o = this.d.overlay.state();
    const blocked = [...this.effects.values()].map((e) => ({ id: e.id, why: this.appBlock(e) })).filter((b) => b.why !== null);
    const unavailable = blocked.map((b) => b.id);
    let paused: PauseReason | null = null;
    if (this.draining) paused = this.streamEnded && !this.busy() ? "ended" : "draining";
    else if (!o.connected) paused = "no_overlay";
    else if (this.limits.requireOnAir && (o.onAir === false || o.hidden === true)) paused = "off_air";
    else if (unavailable.length === this.effects.size) {
      // Nothing can run: say which app is the reason, when it is one app.
      const apps = new Set(blocked.map((b) => b.why!.split("_")[0]));
      paused = apps.size === 1 && apps.has("vts") ? "vts_unavailable" : apps.size === 1 && apps.has("obs") ? "obs_unavailable" : "effects_unavailable";
    }
    return { paused, unavailable: paused ? [] : unavailable };
  }

  /** Why a tap can't fire, or null. `queued` skips the checks that were already made when its money arrived. */
  private gate(effect: Effect | undefined, queued = false): ReleaseReason | null {
    if (this.draining) return "draining";
    if (!effect) return "effect_removed";
    const o = this.d.overlay.state();
    if (!o.connected) return "no_overlay";
    if (this.limits.requireOnAir && (o.onAir === false || o.hidden === true)) return "off_air";
    const app = this.appBlock(effect);
    if (app) return app;
    if (queued) return null;
    const cool = this.cooling.get(effect.id);
    if (cool && cool.until > this.now()) return "cooldown";
    if (this.inFlight() >= this.limits.maxInFlight) return "busy";
    const line = lineOf(effect);
    if (line && this.lineCount(line) >= this.maxWaiting(line)) return "busy";
    return null;
  }

  // ---- Events -----------------------------------------------------------------------------------

  /** Money for `hash` is held on S. Called by the watcher, from push or sweep; duplicates are fine. */
  received(hash: Hex): void {
    if (this.stopped) return;
    const tap = this.d.taps.get(hash);
    if (!tap) {
      if (this.unknownSeen.has(hash)) return;
      this.unknownSeen.add(hash);
      this.d.log.warn("money arrived for an invoice the agent doesn't know; releasing it", { hash });
      this.track(this.cancel(hash, "unknown_invoice", null, false));
      return;
    }
    if (tap.state !== "pooled" && tap.state !== "handed") return;
    this.d.taps.move(hash, "received");
    const effect = this.effects.get(tap.effectId);
    const reason = this.gate(effect);
    if (reason || !effect) return this.release(hash, reason ?? "unknown_invoice");
    const now = this.now();
    if (effect.cooldownMs > 0) this.cooling.set(effect.id, { until: now + effect.cooldownMs, by: hash });
    const line = lineOf(effect);
    if (line) return this.lineArrived(hash, effect, line);
    this.queue.push({ hash, receivedAt: now });
    this.pump();
  }

  /**
   * Money for a message or song request is held. A message's text, and a request's song, came with
   * `handed`; without them there is nothing to read or play. A blocked word releases a message
   * before the streamer ever sees it. Then it waits for review, or for its turn.
   */
  private lineArrived(hash: Hex, effect: Effect, line: Line): void {
    const tap = this.d.taps.get(hash);
    if (line === "voice") {
      const text = tap?.message;
      if (!text) return this.release(hash, "no_message");
      if (this.blocked?.test(text.normalize("NFC"))) return this.release(hash, "blocked");
    } else if (!this.trackOf(effect, tap?.trackId)) return this.release(hash, "unknown_track");
    const settings = lineSettings(effect) ?? { review: false, reviewMs: 0, turnMs: 600_000 };
    if (!settings.review) return this.cleared(hash, line, settings.turnMs);
    const receivedAt = this.now();
    const until = receivedAt + settings.reviewMs;
    const timer = setTimeout(() => this.reviewTimedOut(hash), settings.reviewMs);
    this.reviewing.set(hash, { line, receivedAt, until, timer });
    this.d.report({ type: "waiting", hash, effectId: effect.id, stage: "review", until });
    this.d.onReview?.();
  }

  /** The song a request names, from the effect's list, without its file. */
  private trackOf(effect: Effect | undefined, trackId: string | undefined): PublicTrack | undefined {
    const t = trackId ? effect?.request?.tracks.find((x) => x.id === trackId) : undefined;
    if (!t) return undefined;
    const { file: _file, ...shown } = t;
    return shown;
  }

  /** Messages and requests waiting for the streamer's approve or skip, oldest first. */
  reviewList(): ReviewItem[] {
    const out: ReviewItem[] = [];
    for (const [hash, r] of this.reviewing) {
      const tap = this.d.taps.get(hash);
      if (!tap) continue;
      const effect = this.effects.get(tap.effectId);
      const track = r.line === "music" ? this.trackOf(effect, tap.trackId) : undefined;
      out.push({
        hash,
        effectId: tap.effectId,
        effectName: effect?.name ?? tap.effectId,
        line: r.line,
        ...(r.line === "voice" ? { message: tap.message ?? "" } : {}),
        ...(track ? { track } : {}),
        receivedAt: r.receivedAt,
        until: r.until,
        ...(tap.viewer ? { viewer: tap.viewer } : {}),
        ...(tap.viewerName ? { viewerName: tap.viewerName } : {}),
      });
    }
    return out.sort((a, b) => a.receivedAt - b.receivedAt);
  }

  /** The streamer approved a message or request: it goes when its turn comes. False if it isn't waiting for review. */
  approve(hash: Hex): boolean {
    const r = this.reviewing.get(hash);
    if (!r) return false;
    clearTimeout(r.timer);
    this.reviewing.delete(hash);
    this.d.onReview?.();
    const effect = this.effects.get(this.d.taps.get(hash)?.effectId ?? "");
    this.cleared(hash, r.line, (effect && lineSettings(effect)?.turnMs) || 600_000);
    return true;
  }

  /** The streamer skipped a message or request: released, the viewer is not charged. False if it isn't waiting for review. */
  skip(hash: Hex): boolean {
    const r = this.reviewing.get(hash);
    if (!r) return false;
    clearTimeout(r.timer);
    this.reviewing.delete(hash);
    this.d.onReview?.();
    this.release(hash, "skipped");
    return true;
  }

  private reviewTimedOut(hash: Hex): void {
    if (!this.reviewing.delete(hash)) return;
    this.d.onReview?.();
    this.release(hash, "review_timeout");
  }

  /** Cleared to go: it joins its line, and is released if its turn doesn't come within `turnMs`. */
  private cleared(hash: Hex, line: Line, turnMs: number): void {
    const timer = setTimeout(() => this.turnTimedOut(hash, line), turnMs);
    this.lines[line].waiting.push({ hash, timer });
    this.tellPlaces(line);
    this.next(line);
  }

  private turnTimedOut(hash: Hex, line: Line): void {
    const l = this.lines[line];
    const i = l.waiting.findIndex((w) => w.hash === hash);
    if (i < 0) return;
    l.waiting.splice(i, 1);
    if (this.d.taps.get(hash)?.state === "received") this.release(hash, "turn_timeout");
    this.tellPlaces(line);
  }

  /** Tells each one waiting in a line how many are ahead of it. */
  private tellPlaces(line: Line): void {
    const l = this.lines[line];
    l.waiting.forEach(({ hash }, i) => {
      const tap = this.d.taps.get(hash);
      if (tap) this.d.report({ type: "waiting", hash, effectId: tap.effectId, stage: "queue", ahead: i + (l.current ? 1 : 0) });
    });
  }

  /** Sends the next in a line to the overlay, once nothing in that line is being read or played. */
  private next(line: Line): void {
    const l = this.lines[line];
    if (this.stopped || l.current) return;
    for (let w = l.waiting.shift(); w; w = l.waiting.shift()) {
      clearTimeout(w.timer);
      if (this.d.taps.get(w.hash)?.state !== "received") continue;
      l.current = { hash: w.hash, timer: null };
      this.tellPlaces(line);
      // Through the same queue and checks as any effect, timed from now.
      this.queue.push({ hash: w.hash, receivedAt: this.now() });
      this.pump();
      return;
    }
  }

  /** The line `hash` is the current one of, if any. */
  private lineWith(hash: Hex): Line | null {
    if (this.lines.voice.current?.hash === hash) return "voice";
    if (this.lines.music.current?.hash === hash) return "music";
    return null;
  }

  /** The overlay says a message has been read out (or its caption is gone), or a song is over. */
  ended(hash: Hex): void {
    const line = this.lineWith(hash);
    if (!line) return;
    const cur = this.lines[line].current!;
    if (cur.timer) clearTimeout(cur.timer);
    this.lines[line].current = null;
    this.next(line);
  }

  /** The overlay says the effect fired. */
  ack(hash: Hex): void {
    if (this.testAnswered(hash, { ok: true, ms: 0 })) return;
    const f = this.firing.get(hash);
    if (!f) {
      const tap = this.d.taps.get(hash);
      if (tap?.state === "released") this.d.log.warn("late ack: the effect fired after its tap was released, so the viewer was not charged", { hash, reason: tap.reason });
      return;
    }
    clearTimeout(f.timer);
    this.firing.delete(hash);
    const tap = this.d.taps.move(hash, "acked");
    // A message holds the speaker, and a song the player, until the overlay says it ended, or for as long as it could take.
    const line = this.lineWith(hash);
    if (line) {
      const cap = line === "voice" ? readingCapMs(tap.message ?? "") : playingCapMs(this.trackOf(this.effects.get(tap.effectId), tap.trackId));
      this.lines[line].current!.timer = setTimeout(() => this.ended(hash), cap);
    }
    this.track(this.settle(hash, f.sentAt));
  }

  /** The overlay says the effect did not fire. */
  nack(hash: Hex, reason: ReleaseReason, detail?: string): void {
    if (this.testAnswered(hash, { ok: false, reason, ...(detail ? { detail } : {}) })) return;
    const f = this.firing.get(hash);
    if (!f) return;
    clearTimeout(f.timer);
    this.firing.delete(hash);
    if (detail) this.d.log.info("overlay refused an effect", { hash, reason, detail });
    this.release(hash, reason);
  }

  /** The overlay's state changed; queued taps may now be able to fire, or must be released. */
  overlayChanged(): void {
    this.pump();
  }

  // ---- Firing -----------------------------------------------------------------------------------

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.refilledAt) / 1000) * this.limits.firesPerSecond);
    this.refilledAt = now;
  }

  /** Fires of the same hotkey are spaced out (a combo by its first hotkey); other effects have no such limit. */
  private spacingKey(effect: Effect): string | null {
    const t = effect.target.kind === "combo" ? effect.target.steps.find((x) => x.kind === "vts.hotkey") : effect.target;
    if (!t || t.kind !== "vts.hotkey") return null;
    return t.hotkeyId ?? `name:${(t.hotkeyName ?? "").toLowerCase()}`;
  }

  private pump(): void {
    if (this.stopped) return;
    this.refill();
    let i = 0;
    /** When the first tap that is only waiting for its hotkey's gap can go. */
    let gapEndsAt = Number.POSITIVE_INFINITY;
    while (i < this.queue.length && this.tokens >= 1) {
      const { hash, receivedAt } = this.queue[i]!;
      const tap = this.d.taps.get(hash);
      if (!tap || tap.state !== "received") {
        this.queue.splice(i, 1);
        continue;
      }
      const effect = this.effects.get(tap.effectId);
      const now = this.now();
      // A tap that waited half the ack budget for a slot is released rather than fired late.
      const reason = now - receivedAt > this.limits.ackTimeoutMs / 2 ? "busy" : this.gate(effect, true);
      if (reason || !effect) {
        this.queue.splice(i, 1);
        this.release(hash, reason ?? "unknown_invoice");
        continue;
      }
      const key = this.spacingKey(effect);
      const clearAt = key === null ? 0 : (this.lastSent.get(key) ?? Number.NEGATIVE_INFINITY) + this.limits.sameHotkeyGapMs;
      if (clearAt > now) {
        // Leave it queued and look at the next tap: another hotkey doesn't have to wait for this one.
        gapEndsAt = Math.min(gapEndsAt, clearAt);
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      const named = tap.viewerName && (this.d.nameOnStream?.(tap.viewerPlatform) ?? true);
      const msg = this.fireMessage(effect, hash, { ...(named ? { viewerName: tap.viewerName } : {}), ...(tap.message ? { message: tap.message } : {}), ...(tap.trackId ? { trackId: tap.trackId } : {}) }, now);
      // Record "firing" before sending: the answer can come back before fire() returns.
      this.tokens -= 1;
      this.d.taps.move(hash, "firing");
      const timer = setTimeout(() => this.ackTimedOut(hash), this.limits.ackTimeoutMs);
      this.firing.set(hash, { timer, sentAt: now });
      if (!this.d.overlay.fire(msg)) {
        clearTimeout(timer);
        this.firing.delete(hash);
        this.tokens += 1;
        this.release(hash, "no_overlay");
      } else if (key !== null) this.lastSent.set(key, now);
    }
    if (this.queue.length && !this.pumpTimer) {
      const forToken = Math.ceil(((1 - this.tokens) / this.limits.firesPerSecond) * 1000);
      const forGap = gapEndsAt - this.now();
      const waitMs = Math.max(5, this.tokens >= 1 && Number.isFinite(forGap) ? forGap : forToken);
      this.pumpTimer = setTimeout(() => {
        this.pumpTimer = null;
        this.pump();
      }, waitMs);
    }
  }

  private ackTimedOut(hash: Hex): void {
    if (!this.firing.delete(hash)) return;
    this.release(hash, "ack_timeout");
  }

  // ---- Money ------------------------------------------------------------------------------------

  private track(p: Promise<void>): void {
    this.work.add(p);
    void p.finally(() => this.work.delete(p));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.sleeps.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.sleeps.add(done);
    });
  }

  /** Not charged. Records the decision first, then cancels the invoice so the held money goes back. */
  private release(hash: Hex, reason: ReleaseReason): void {
    const tap = this.d.taps.move(hash, "released", { reason });
    if (this.cooling.get(tap.effectId)?.by === hash) this.cooling.delete(tap.effectId);
    if (this.lineWith(hash)) this.ended(hash);
    this.track(this.cancel(hash, reason, tap.effectId, true));
  }

  private async cancel(hash: Hex, reason: ReleaseReason, effectId: string | null, retry: boolean): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.d.fnn.cancelInvoice(hash);
        break;
      } catch (e) {
        const terminal = invoiceTerminal(e);
        if (terminal === "already_cancelled" || terminal === "expired" || terminal === "not_received") break;
        if (terminal === "already_settled" || terminal === "has_preimage") {
          this.d.log.anomaly("charged_not_fired", { hash, reason, fnn: terminal });
          break;
        }
        if (!retry || this.stopped || attempt >= MAX_ATTEMPTS) {
          if (retry) this.d.log.error("cancel_invoice kept failing; the next start will release it", { hash, error: e });
          return;
        }
        this.d.log.warn("cancel_invoice failed; retrying", { hash, attempt, error: e });
        await this.sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!);
      }
    }
    if (effectId) this.d.report({ type: "released", hash, effectId, reason });
  }

  /** Charged: the overlay acked. Retries until fnn gives a final answer. */
  private async settle(hash: Hex, sentAt: number): Promise<void> {
    const tap = this.d.taps.get(hash);
    if (!tap) return;
    this.settling++;
    try {
      const preimage = effectPreimage(this.d.seed, tap.id);
      for (let attempt = 0; ; attempt++) {
        try {
          await this.d.fnn.settleInvoice(hash, preimage);
          break;
        } catch (e) {
          const terminal = invoiceTerminal(e);
          if (terminal === "already_settled") break;
          if (terminal) {
            // The effect fired, but the held money is already gone (cancelled or expired). The viewer keeps it.
            this.d.log.anomaly("fired_not_charged", { hash, fnn: terminal });
            this.d.taps.move(hash, "released", { reason: "settle_failed" });
            this.d.report({ type: "released", hash, effectId: tap.effectId, reason: "settle_failed" });
            return;
          }
          if (this.stopped || attempt >= MAX_ATTEMPTS) {
            this.d.log.error("settle_invoice kept failing; the next start will settle it", { hash, error: e });
            return;
          }
          this.d.log.warn("settle_invoice failed; retrying", { hash, attempt, error: e });
          await this.sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!);
        }
      }
      this.d.taps.move(hash, "settled");
      this.d.report({ type: "fired", hash, effectId: tap.effectId, at: sentAt });
    } finally {
      this.settling--;
    }
  }

  // ---- Start and stop ---------------------------------------------------------------------------

  /**
   * Runs once at start, before any invoice is issued. fnn has no list_invoices, so held money is
   * found from the inbound TLCs on S's channels.
   *  - a tap whose ack was recorded is settled, if a TLC is still there to settle;
   *  - everything else that holds money is released: the agent can't know whether it fired.
   *
   * A TLC can go while the agent is down: near its expiry fnn fails it back, and leaves the invoice
   * `Received` with nothing behind it (spike 11c). fnn would still accept settle_invoice for it,
   * which would record a charge S never got, so taps without a TLC are checked with fnn first.
   */
  async reconcile(): Promise<{ liveTlcs: number; settled: number; released: number; unknown: number }> {
    const out = { liveTlcs: 0, settled: 0, released: 0, unknown: 0 };
    const { live, claimable } = inboundTlcs(await this.d.fnn.listChannels({ include_closed: true }), this.now());
    out.liveTlcs = live.size;

    for (const tap of this.d.taps.inState("acked")) {
      if (live.has(tap.hash) || claimable.has(tap.hash)) {
        out.settled++;
        this.track(this.settle(tap.hash, tap.at));
      } else {
        const r = await this.ackedWithoutTlc(tap);
        if (r) out[r]++;
      }
    }
    for (const tap of this.d.taps.inState("received", "firing")) {
      out.released++;
      this.release(tap.hash, "restart");
    }
    for (const tap of this.d.taps.inState("handed")) {
      // Paid while the agent was down, and the TLC already gone. Cancel it so fnn's invoice ends too.
      if (live.has(tap.hash) || (await this.invoiceStatus(tap.hash)) !== "Received") continue;
      out.released++;
      this.d.taps.move(tap.hash, "received");
      this.release(tap.hash, "restart");
    }
    for (const hash of live) {
      const tap = this.d.taps.get(hash);
      if (!tap && this.d.isForeign?.(hash)) continue; // a pledge: the goal book owns it
      if (!tap) {
        out.unknown++;
        this.unknownSeen.add(hash);
        this.track(this.cancel(hash, "unknown_invoice", null, false));
      } else if (tap.state === "pooled" || tap.state === "handed") {
        // Paid while the agent was down.
        out.released++;
        this.d.taps.move(hash, "received");
        this.release(hash, "restart");
      } else if (tap.state === "released" || tap.state === "dropped") {
        // The decision was recorded but the cancel may not have reached fnn before the stop.
        this.track(this.cancel(hash, tap.reason ?? "restart", null, true));
      }
    }
    await this.idle();
    return out;
  }

  /**
   * An acked tap with no TLC left to settle. Either settle_invoice went through before the stop
   * and only the record was lost (the invoice is Paid), or the money went back to the viewer while
   * the agent was down.
   */
  private async ackedWithoutTlc(tap: Tap): Promise<"settled" | "released" | null> {
    const status = await this.invoiceStatus(tap.hash);
    if (status === null) return null; // looked at again on the next start
    if (status === "Paid") {
      this.d.taps.move(tap.hash, "settled");
      this.d.report({ type: "fired", hash: tap.hash, effectId: tap.effectId, at: tap.at });
      return "settled";
    }
    this.d.log.anomaly("fired_not_charged", { hash: tap.hash, fnn: status, tlc: "gone" });
    this.d.taps.move(tap.hash, "released", { reason: "settle_failed" });
    this.d.report({ type: "released", hash: tap.hash, effectId: tap.effectId, reason: "settle_failed" });
    if (status === "Received") this.track(this.cancel(tap.hash, "settle_failed", null, false));
    return "released";
  }

  private async invoiceStatus(hash: Hex): Promise<string | null> {
    try {
      return (await this.d.fnn.getInvoice(hash)).status;
    } catch (e) {
      this.d.log.error("get_invoice failed at start; the next start will look again", { hash, error: e });
      return null;
    }
  }

  /** Stops taking taps: queued ones are released, firing ones get their answer or time out. Resolves when nothing holds money. */
  async drain(): Promise<void> {
    this.draining = true;
    for (const [hash, r] of [...this.reviewing]) {
      clearTimeout(r.timer);
      this.reviewing.delete(hash);
      this.release(hash, "draining");
    }
    if (this.reviewing.size === 0) this.d.onReview?.();
    for (const l of Object.values(this.lines))
      for (const { hash, timer } of l.waiting.splice(0)) {
        clearTimeout(timer);
        if (this.d.taps.get(hash)?.state === "received") this.release(hash, "draining");
      }
    for (const { hash } of this.queue.splice(0)) if (this.d.taps.get(hash)?.state === "received") this.release(hash, "draining");
    await this.idle();
  }

  /** Resolves when nothing is queued, firing, or being settled or cancelled. */
  async idle(): Promise<void> {
    for (;;) {
      if (this.work.size) await Promise.allSettled([...this.work]);
      else if (this.busy()) await new Promise((r) => setTimeout(r, 20));
      else return;
    }
  }

  /** Is a tap still holding money here: queued, firing, waiting for review or its turn, or being settled or cancelled? */
  private busy(): boolean {
    return this.work.size > 0 || this.queue.length > 0 || this.firing.size > 0 || this.reviewing.size > 0 || this.waitingCount() > 0;
  }

  /**
   * "End stream": takes no more taps, and releases the ones not yet firing, as `drain` does; but the
   * agent keeps running (fire tests, the studio, cash-out) until `goLive`. Resolves once nothing holds money.
   */
  end(): Promise<void> {
    this.streamEnded = true;
    return this.drain();
  }

  /** Takes taps again after `end`. */
  goLive(): void {
    this.streamEnded = false;
    this.draining = false;
  }

  /** live; ending (ended, but a tap still holds money); or ended. */
  phase(): "live" | "ending" | "ended" {
    return !this.streamEnded ? "live" : this.busy() ? "ending" : "ended";
  }

  /** What the overlay is sent to fire `effect` for one tap (or a test). */
  private fireMessage(effect: Effect, id: Hex, extra: { viewerName?: string; message?: string; trackId?: string }, now: number): FireMessage {
    const track = effect.target.kind === "overlay.track" ? this.trackOf(effect, extra.trackId) : undefined;
    return {
      type: "fire",
      id,
      effectId: effect.id,
      name: effect.name,
      ...(effect.emoji ? { emoji: effect.emoji } : {}),
      target: effect.target,
      alert: effect.alert === false ? false : { ...(effect.alert.text ? { text: effect.alert.text } : {}), durationMs: effect.alert.durationMs },
      ...(extra.viewerName ? { viewerName: extra.viewerName } : {}),
      ...(effect.target.kind === "overlay.tts" && extra.message ? { message: extra.message } : {}),
      ...(track ? { track } : {}),
      deadline: now + this.limits.ackTimeoutMs,
      ttlMs: this.limits.ackTimeoutMs,
    };
  }

  // ---- The studio -------------------------------------------------------------------------------

  /**
   * The streamer edited their effects. Taps already paid go on; one whose effect is gone is
   * released (`effect_removed`) when it would fire. Queued taps fire as the effect is now.
   */
  setEffects(effects: Effect[]): void {
    this.effects = new Map(effects.map((e) => [e.id, e]));
    for (const id of [...this.cooling.keys()]) if (!this.effects.has(id)) this.cooling.delete(id);
    this.pump();
  }

  /**
   * The studio's "Fire test": runs one effect on the overlay, as a paid tap would, with no money
   * involved and nothing logged as a tap. One test at a time; a read-aloud or song test waits for
   * its line like any message, and takes the line while it runs so nothing talks over it.
   */
  testFire(effectId: string): Promise<TestResult> {
    const effect = this.effects.get(effectId);
    if (!effect) return Promise.resolve({ ok: false, reason: "effect_removed" });
    if (!this.d.overlay.state().connected) return Promise.resolve({ ok: false, reason: "no_overlay" });
    const app = this.appBlock(effect);
    if (app) return Promise.resolve({ ok: false, reason: app });
    const line = lineOf(effect);
    if (this.tests.size || (line && this.lines[line].current)) return Promise.resolve({ ok: false, reason: "busy" });
    const id = `0x${randomBytes(32).toString("hex")}` as Hex;
    const now = this.now();
    const msg = this.fireMessage(effect, id, { viewerName: "Studio test", message: TEST_MESSAGE, ...(effect.request?.tracks[0] ? { trackId: effect.request.tracks[0].id } : {}) }, now);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.testAnswered(id, { ok: false, reason: "ack_timeout" }), this.limits.ackTimeoutMs);
      this.tests.set(id, { resolve, timer, sentAt: now });
      if (line) this.lines[line].current = { hash: id, timer: null };
      if (!this.d.overlay.fire(msg)) return void this.testAnswered(id, { ok: false, reason: "no_overlay" });
      const key = this.spacingKey(effect);
      if (key !== null) this.lastSent.set(key, now);
    });
  }

  /** The overlay answered a test (or it timed out). False if `id` isn't a test. */
  private testAnswered(id: Hex, r: TestResult): boolean {
    const t = this.tests.get(id);
    if (!t) return false;
    clearTimeout(t.timer);
    this.tests.delete(id);
    const line = this.lineWith(id);
    if (line && r.ok) {
      // Read or playing: the line stays taken until the overlay says it ended, or for as long as it could take.
      const effect = [...this.effects.values()].find((e) => lineOf(e) === line);
      const cap = line === "voice" ? readingCapMs(TEST_MESSAGE) : playingCapMs(effect?.request?.tracks[0]);
      this.lines[line].current!.timer = setTimeout(() => this.ended(id), cap);
    } else if (line) {
      this.lines[line].current = null;
      this.next(line);
    }
    t.resolve(r.ok ? { ok: true, ms: this.now() - t.sentAt } : r);
    return true;
  }

  /** Cancels timers and retry waits. Taps still held are released by the next start. */
  stop(): void {
    this.stopped = true;
    for (const id of [...this.tests.keys()]) this.testAnswered(id, { ok: false, reason: "draining" });
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    for (const f of this.firing.values()) clearTimeout(f.timer);
    for (const r of this.reviewing.values()) clearTimeout(r.timer);
    for (const l of Object.values(this.lines)) {
      for (const w of l.waiting) clearTimeout(w.timer);
      if (l.current?.timer) clearTimeout(l.current.timer);
    }
    for (const wake of [...this.sleeps]) wake();
  }

  stats() {
    return {
      queued: this.queue.length,
      firing: this.firing.size,
      settling: this.settling,
      draining: this.draining,
      reviewing: this.reviewing.size,
      toRead: this.lines.voice.waiting.length,
      speaking: this.lines.voice.current !== null,
      toPlay: this.lines.music.waiting.length,
      playing: this.lines.music.current !== null,
    };
  }
}

/**
 * S's inbound TLCs: `live` on open channels, and `claimable` on force-closed channels before their
 * expiry. fnn's watchtower can still claim those on chain once settle_invoice gives it the preimage.
 */
function inboundTlcs(channels: Channel[], now: number): { live: Set<Hex>; claimable: Set<Hex> } {
  const live = new Set<Hex>();
  const claimable = new Set<Hex>();
  for (const c of channels) {
    const closed = c.state.state_name === "Closed";
    for (const t of liveTlcs(c)) {
      if (!("Inbound" in t.status)) continue;
      if (!closed) live.add(t.payment_hash);
      else if (Number(BigInt(t.expiry)) > now) claimable.add(t.payment_hash);
    }
  }
  return { live, claimable };
}
