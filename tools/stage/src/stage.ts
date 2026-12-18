/**
 * The stage: a streamer's OBS and VTube Studio, played on a server.
 *
 * It runs the overlay's own logic (OverlayCore, the code inside the OBS browser source) against the
 * stand-in VTube Studio and OBS from the tests, and connects to the streamer's node with the
 * overlay's token, like the page in OBS. So a viewer's tap is held, fired here, and settled only
 * once this overlay confirms it, exactly as on a real stream. What the stand-ins were asked to do
 * is kept as state and events, for the public page to draw.
 */
import { type ObsAction, MockObs } from "@crowdcue/mock-obs";
import { MockVts, type Triggered, type VtsAction } from "@crowdcue/mock-vts";
import { type Connection, OverlayCore } from "@crowdcue/overlay/core";
import { ObsClient } from "@crowdcue/overlay/obs";
import type { SocketFactory, SocketLike } from "@crowdcue/overlay/socket";
import { VtsClient } from "@crowdcue/overlay/vts";
import type { Effect, FireMessage, GoalView } from "@crowdcue/protocol";
import WebSocket from "ws";

/** A tap as the stage saw it end: fired (and so charged) or not charged. */
export interface Tap {
  /** The payment hash. */
  id: string;
  effectId: string;
  name: string;
  emoji?: string;
  viewerName?: string;
  at: number;
  outcome: "fired" | "not_charged";
  reason?: string;
}

export interface StageState {
  connection: Connection;
  streamer: { slug: string; name: string } | null;
  payUrl: string | null;
  units: { symbol: string; decimals: number };
  /** What viewers see in the catalogue (the targets stay here). */
  effects: Array<{ id: string; name: string; emoji?: string; description?: string; price: string; cooldownMs: number }>;
  avatar: { hat: boolean; blush: boolean; expressions: string[]; tint: string | null; look: string | null };
  obs: { shake: boolean; red: boolean; confetti: boolean };
  /** The open goal, and the one that ended last. */
  goals: GoalView[];
  /** Newest first. */
  taps: Tap[];
  counts: { fired: number; notCharged: number; since: number };
  /** Set while the stand-in VTube Studio will refuse the next hotkey. */
  refuseNext: { until: number } | null;
  /** When the stage starts goals itself: the wait after one ends before the next starts, for the page's countdown. */
  goalGapMs: number | null;
  /** Test bots pledge to each goal, to this share of its target (tools/loadgen stage-bots.ts): the page says so. */
  bots: { count: number; fillTo: number } | null;
}

export interface Pose {
  angleX: number;
  angleY: number;
  angleZ: number;
  posX: number;
  posY: number;
}
const POSE_PARAMS: Record<string, keyof Pose> = { FaceAngleX: "angleX", FaceAngleY: "angleY", FaceAngleZ: "angleZ", FacePositionX: "posX", FacePositionY: "posY" };

export type StageEvent =
  | { type: "state"; state: StageState }
  | { type: "hotkey"; name: string }
  | { type: "item"; phase: "load" | "move" | "unload"; instanceID: string; fileName?: string; x?: number; y?: number; seconds?: number }
  /** Where VTube Studio's injected parameters have Cue now: face angles in degrees, position in VTube Studio's units. */
  | { type: "pose"; pose: Pose }
  | { type: "obs"; action: ObsAction }
  | { type: "tap"; tap: Tap };

export interface StageOptions {
  agentUrl: string;
  overlayToken: string;
  /** Where viewers pay, if the agent doesn't say. */
  payUrl?: string;
  /** How long a refusal stays armed if no hotkey tap comes. */
  refuseForMs?: number;
  /** The goal loop's wait between goals, shown on the page as "next goal in m:ss". */
  goalGapMs?: number;
  /**
   * When another overlay takes the streamer's node (the newest one wins), the stage stands aside
   * this long, then connects again: it is the node's overlay, and a test's is temporary.
   */
  reclaimMs?: number;
  now?: () => number;
  /** Test bots pledge to each goal (see StageState.bots). */
  bots?: { count: number; fillTo: number };
}

const KEEP_TAPS = 30;
/** VTube Studio's "the hotkey queue is full": the next hotkey tap ends not charged. */
const REFUSAL = 200;

export class Stage {
  readonly vts: MockVts;
  readonly obs: MockObs;
  private core: OverlayCore | null = null;
  private vtsClient: VtsClient | null = null;
  private obsClient: ObsClient | null = null;
  private readonly listeners = new Set<(e: StageEvent) => void>();
  private readonly fires = new Map<string, FireMessage>();
  private readonly seen = new Set<string>();
  private refuseTimer: ReturnType<typeof setTimeout> | null = null;
  private reclaimTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly undo = new Map<string, string>();
  private readonly pose: Pose = { angleX: 0, angleY: 0, angleZ: 0, posX: 0, posY: 0 };
  private readonly now: () => number;
  readonly state: StageState;

  constructor(private readonly o: StageOptions) {
    this.now = o.now ?? Date.now;
    this.vts = new MockVts({ port: 0, modelName: "Cue" });
    this.obs = new MockObs({ port: 0 });
    this.state = {
      connection: "connecting",
      streamer: null,
      payUrl: o.payUrl ?? null,
      goalGapMs: o.goalGapMs ?? null,
      bots: o.bots ?? null,
      units: { symbol: "CKB", decimals: 8 },
      effects: [],
      avatar: { hat: false, blush: false, expressions: [], tint: null, look: null },
      obs: { shake: false, red: false, confetti: false },
      goals: [],
      taps: [],
      counts: { fired: 0, notCharged: 0, since: this.now() },
      refuseNext: null,
    };
  }

  on(fn: (e: StageEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: StageEvent, withState = true): void {
    for (const fn of this.listeners) fn(e);
    if (withState && e.type !== "state") for (const fn of this.listeners) fn({ type: "state", state: this.state });
  }

  private changed(): void {
    this.emit({ type: "state", state: this.state });
  }

  async start(): Promise<void> {
    await this.vts.start();
    await this.obs.start();
    this.vts.onTrigger = (t) => this.hotkey(t);
    this.vts.onAction = (a) => this.vtsAction(a);
    this.obs.onAction = (a) => this.obsAction(a);
    const store = (key: string) => ({ get: () => this.undo.get(key) ?? null, set: (v: string | null) => void (v === null ? this.undo.delete(key) : this.undo.set(key, v)) });
    let vtsToken: string | null = null;
    const socket = this.watched();
    this.vtsClient = new VtsClient({ url: this.vts.url, pluginName: "Crowdcue", pluginDeveloper: "Crowdcue", tokens: { get: () => vtsToken, set: (t) => void (vtsToken = t) }, socket, onStatus: () => this.core?.vtsChanged(), undoStore: store("vts") });
    this.obsClient = new ObsClient({ url: this.obs.url, socket, onStatus: () => this.core?.obsChanged(), undoStore: store("obs") });
    this.core = new OverlayCore({
      agentUrl: `${this.o.agentUrl.replace(/^http/, "ws").replace(/\/$/, "")}/overlay/ws`,
      token: this.o.overlayToken,
      socket,
      vts: this.vtsClient,
      obs: this.obsClient,
      inObs: true,
      onAir: true,
      userAgent: "Crowdcue stage",
      ui: {
        connection: (c) => {
          this.state.connection = c;
          if (c === "replaced" && !this.reclaimTimer) {
            this.reclaimTimer = setTimeout(() => {
              this.reclaimTimer = null;
              this.core?.stop();
              this.core?.start();
            }, this.o.reclaimMs ?? 5 * 60_000);
            this.reclaimTimer.unref?.();
          }
          this.changed();
        },
        welcome: (w) => {
          this.state.streamer = w.streamer;
          this.state.effects = w.effects.map((e: Effect) => ({ id: e.id, name: e.name, ...(e.emoji ? { emoji: e.emoji } : {}), ...(e.description ? { description: e.description } : {}), price: e.price, cooldownMs: e.cooldownMs }));
          if (w.payUrl) this.state.payUrl = w.payUrl;
          if (w.units) this.state.units = w.units;
          this.changed();
        },
        alert: () => undefined,
        goal: (g) => this.goal(g),
      },
    });
    this.vtsClient.start();
    this.obsClient.start();
    this.core.start();
  }

  async stop(): Promise<void> {
    this.core?.stop();
    this.vtsClient?.stop();
    this.obsClient?.stop();
    if (this.refuseTimer) clearTimeout(this.refuseTimer);
    if (this.reclaimTimer) clearTimeout(this.reclaimTimer);
    await this.vts.stop();
    await this.obs.stop();
  }

  /** The stand-in VTube Studio refuses the next hotkey, as when its queue is full: that tap ends not charged. Returns until when. */
  refuseNextHotkey(): number {
    this.vts.failNext = [REFUSAL];
    const ms = this.o.refuseForMs ?? 60_000;
    this.state.refuseNext = { until: this.now() + ms };
    if (this.refuseTimer) clearTimeout(this.refuseTimer);
    this.refuseTimer = setTimeout(() => {
      this.vts.failNext = [];
      this.state.refuseNext = null;
      this.changed();
    }, ms);
    this.refuseTimer.unref?.();
    this.changed();
    return this.state.refuseNext.until;
  }

  /** The overlay's socket to the agent (and to the stand-ins), watched for fires and their answers. */
  private watched(): SocketFactory {
    return (url) => {
      const ws = new WebSocket(url, { headers: { "user-agent": "Crowdcue stage" } });
      const toAgent = url.includes("/overlay/ws");
      const s: SocketLike = {
        get readyState() {
          return ws.readyState;
        },
        send: (data) => {
          if (toAgent) this.outgoing(data);
          ws.send(data);
        },
        close: (code, reason) => ws.close(code, reason),
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      ws.onopen = (e) => s.onopen?.(e);
      ws.onmessage = (e) => {
        if (toAgent) this.incoming(e.data);
        s.onmessage?.(e);
      };
      ws.onclose = (e) => s.onclose?.(e);
      ws.onerror = (e) => s.onerror?.(e);
      return s;
    };
  }

  private incoming(data: unknown): void {
    const m = parse(data);
    if (m?.type === "fire" && typeof m.id === "string") {
      this.fires.set(m.id, m as FireMessage);
      // Forget old ones: a fire is answered within seconds.
      if (this.fires.size > 200) this.fires.delete(this.fires.keys().next().value!);
    }
  }

  private outgoing(data: string): void {
    const m = parse(data);
    if ((m?.type !== "ack" && m?.type !== "nack") || typeof m.id !== "string") return;
    // The overlay sends the same answer again if the agent asks again: count each tap once.
    if (this.seen.has(m.id)) return;
    this.seen.add(m.id);
    if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value!);
    const f = this.fires.get(m.id);
    const tap: Tap = {
      id: m.id,
      effectId: f?.effectId ?? "?",
      name: f?.name ?? "An effect",
      ...(f?.emoji ? { emoji: f.emoji } : {}),
      ...(f?.viewerName ? { viewerName: f.viewerName } : {}),
      at: this.now(),
      outcome: m.type === "ack" ? "fired" : "not_charged",
      ...(m.type === "nack" && typeof m.reason === "string" ? { reason: m.reason } : {}),
    };
    this.state.taps.unshift(tap);
    this.state.taps.length = Math.min(this.state.taps.length, KEEP_TAPS);
    if (tap.outcome === "fired") this.state.counts.fired++;
    else this.state.counts.notCharged++;
    if (this.state.refuseNext && this.vts.failNext.length === 0) {
      this.state.refuseNext = null;
      if (this.refuseTimer) clearTimeout(this.refuseTimer);
    }
    this.emit({ type: "tap", tap });
  }

  private hotkey(t: Triggered): void {
    // Hat and Blush are toggles in VTube Studio: each press flips them.
    if (t.name === "Hat") this.state.avatar.hat = !this.state.avatar.hat;
    if (t.name === "Blush") this.state.avatar.blush = !this.state.avatar.blush;
    this.emit({ type: "hotkey", name: t.name });
  }

  private vtsAction(a: VtsAction): void {
    const av = this.state.avatar;
    switch (a.type) {
      case "expression":
        av.expressions = a.active ? [...new Set([...av.expressions, a.file])] : av.expressions.filter((f) => f !== a.file);
        return this.changed();
      case "tint": {
        const [r, g, b] = a.rgba;
        av.tint = r === 255 && g === 255 && b === 255 ? null : `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
        return this.changed();
      }
      case "postprocessing":
        av.look = a.on ? (a.preset ?? "on") : null;
        return this.changed();
      case "item.load":
        return this.emit({ type: "item", phase: "load", instanceID: a.instanceID, fileName: a.fileName, x: a.x, y: a.y }, false);
      case "item.move":
        return this.emit({ type: "item", phase: "move", instanceID: a.instanceID, x: a.x, y: a.y, seconds: a.timeInSeconds }, false);
      case "item.unload":
        return this.emit({ type: "item", phase: "unload", instanceID: a.instanceID, fileName: a.fileName }, false);
      case "inject": {
        // Face tracking is still here: an added value moves Cue that far, a set one is blended by its weight.
        let moved = false;
        for (const v of a.values) {
          const k = POSE_PARAMS[v.id];
          if (!k) continue;
          const at = a.mode === "set" ? v.value * (v.weight ?? 1) : v.value;
          if (this.pose[k] !== at) moved = true;
          this.pose[k] = at;
        }
        if (moved) this.emit({ type: "pose", pose: { ...this.pose } }, false);
        return;
      }
    }
  }

  private obsAction(a: ObsAction): void {
    const o = this.state.obs;
    if (a.type === "filter" && a.filter === "Shake") o.shake = a.enabled;
    else if (a.type === "filter" && a.filter === "Red") o.red = a.enabled;
    else if (a.type === "item" && a.source === "Confetti") o.confetti = a.enabled;
    this.emit({ type: "obs", action: a });
  }

  private goal(g: GoalView): void {
    const others = this.state.goals.filter((x) => x.id !== g.id);
    // The open one first, then the one that ended last.
    const open = [g, ...others].filter((x) => x.phase !== "ended");
    const ended = [g, ...others].filter((x) => x.phase === "ended").sort((a, b) => (b.closedAt ?? b.endsAt) - (a.closedAt ?? a.endsAt));
    this.state.goals = [...open, ...ended.slice(0, 1)];
    this.changed();
  }
}

function parse(data: unknown): Record<string, unknown> | null {
  try {
    const v = JSON.parse(typeof data === "string" ? data : String(data));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
