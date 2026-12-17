import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { CROWDCUE, heldTlcs, invoiceExpiresAt, invoiceTerminal, toHex, type Hex } from "@crowdcue/fiber-rpc";
import { labelledKey, signStatement, statementDigest, verifyStatement } from "@crowdcue/keys";
import {
  type AgentToRelay,
  type Effect,
  type FireMessage,
  type GoalRecord,
  type GoalResult,
  type GoalSpec,
  type GoalView,
  type HubCount,
  type PledgeReleaseReason,
  type RelayToAgent,
  type ReleaseReason,
  canonicalJson,
} from "@crowdcue/protocol";
import type { AgentConfig } from "./config.js";
import { currencyFor } from "./config.js";
import type { Logger } from "./log.js";
import type { FnnPort, OverlayState } from "./ports.js";
import { pledgePreimage, sha256Hash } from "./preimage.js";

/**
 * Goals and votes on S.
 *
 * A pledge is a hold invoice that S issues when a viewer asks for one, with a derived preimage, so
 * the money stays locked in the viewer's own channel until the goal ends. Then:
 *
 *   time up -> ask the relay for H's count -> decide from the TLCs still held -> journal the decision
 *           -> fire the reward effect (if any; nobody is charged unless it fires)
 *           -> settle the pledges that count, release the rest -> sign the record -> publish
 *
 * Every step that decides money is fsynced before it acts, and every step is idempotent, so a
 * restart picks up where the last run stopped. A refundable goal that can't be decided properly
 * releases: a viewer is never charged on a guess.
 */

export type PledgeState = "issued" | "held" | "settled" | "released" | "dropped";

export interface Pledge {
  hash: Hex;
  goalId: string;
  optionId: string;
  index: number;
  amount: string;
  viewer: string;
  issuedAt: number;
  expiresAt: number;
  state: PledgeState;
  at: number;
  /** When the money arrived: breaks ties in a vote. */
  heldAt?: number;
  reason?: PledgeReleaseReason;
}

interface Decision {
  result: GoalResult;
  winner?: string;
  closedAt: number;
  settle: Hex[];
  release: Array<{ hash: Hex; reason: PledgeReleaseReason }>;
  totals: Array<{ option: string; total: string; pledges: number }>;
  count?: { count: HubCount; signature: string };
  /** The effect that must fire before `settle` is charged. */
  rewardEffectId?: string;
}

export interface Goal {
  id: string;
  spec: GoalSpec;
  startedAt: number;
  endsAt: number;
  /** When it stopped taking pledges (the close record's time). */
  closedAt?: number;
  next: number;
  phase: "open" | "closing" | "ended";
  decision?: Decision;
  /** Reward attempts so far, and how the reward came out. */
  rewardTries: number;
  reward?: "fired" | "failed";
  outcome?: { record: GoalRecord; signature: string };
}

type Rec =
  | { k: "g"; id: string; spec: GoalSpec; s: number; e: number }
  | { k: "p"; h: Hex; g: string; o: string; i: number; a: string; v: string; t: number; x: number }
  | { k: "s"; h: Hex; s: PledgeState; t: number; r?: PledgeReleaseReason }
  | { k: "close"; g: string; t: number }
  | { k: "decide"; g: string; d: Decision }
  | { k: "try"; g: string; n: number }
  | { k: "reward"; g: string; r: "fired" | "failed" }
  | { k: "end"; g: string; o: { record: GoalRecord; signature: string } };

const NEXT: Record<PledgeState, readonly PledgeState[]> = {
  issued: ["held", "dropped"],
  held: ["settled", "released"],
  settled: [],
  released: [],
  dropped: [],
};

/** Ended goals are kept this long (the relay keeps the public log). */
const KEEP_ENDED_MS = 7 * 24 * 3600_000;
/** Ended goals stay on the overlay and the pay page this long. */
const SHOW_ENDED_MS = 10 * 60_000;
/** No pledge is handed out with less than this left before the goal ends. */
const MIN_LEFT_MS = 3000;
/** fnn keeps accepting a pledge this long after the goal ends; one that arrives after the close is released. */
const INVOICE_GRACE_MS = 120_000;
const RETRY_MS = [250, 500, 1000, 2000, 4000, 8000];
const MAX_ATTEMPTS = 30;
/** VTube Studio refusals worth trying again for a reward: they clear in a moment. */
const TRANSIENT: ReadonlySet<ReleaseReason> = new Set(["vts_queue_full", "vts_cooldown", "no_overlay", "ack_timeout"]);
const VIEW_EVERY_MS = 250;

export const OUTCOME_KEY_LABEL = "crowdcue/outcome-key/v1";

/** The id of a reward attempt: distinct per attempt, because the overlay answers each id once. */
export const rewardFireId = (goalId: string, attempt: number): Hex => `0x${createHash("sha256").update(`crowdcue goal reward|${goalId}|${attempt}`).digest("hex")}`;

/** What the goal book needs from the overlay connection. */
export interface GoalOverlay {
  state(): OverlayState;
  fire(msg: FireMessage): boolean;
  goal(view: GoalView): void;
}

type GoalsConfig = Pick<AgentConfig, "slug" | "network" | "asset" | "effects" | "goals"> & { limits: Pick<AgentConfig["limits"], "ackTimeoutMs" | "requireOnAir"> };

export class GoalBook {
  private readonly goals = new Map<string, Goal>();
  private readonly pledges = new Map<Hex, Pledge>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly countWaiters = new Map<string, (c: { count: HubCount; signature: string }) => void>();
  private readonly fireWaiters = new Map<Hex, (answer: { fired: true } | { fired: false; reason: ReleaseReason }) => void>();
  private readonly viewTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly viewSentAt = new Map<string, number>();
  private readonly sleeps = new Set<() => void>();
  private effects: Map<string, Effect>;
  private readonly signingKey: Uint8Array;
  private fd: number | null = null;
  private stopped = false;
  /** S's outcome key, announced to the relay in `hello`. */
  readonly outcomeKey: `0x${string}`;
  /** The relay's count key, from its `welcome`. Counts not signed by it are ignored. */
  countKey: string | null = null;
  readonly counters = { requested: 0, issued: 0, refused: 0, held: 0, late: 0, settled: 0, released: 0, goals: 0 };

  constructor(
    private readonly d: {
      fnn: FnnPort;
      seed: Uint8Array;
      config: GoalsConfig;
      overlay: GoalOverlay;
      /** Sends to the relay; a no-op while the link is down (`relayConnected` re-sends what matters). */
      send: (m: AgentToRelay) => void;
      log: Logger;
      nodePubkey: string;
      /** The journal; null keeps everything in memory (tests). */
      path: string | null;
      now?: () => number;
    },
  ) {
    this.effects = new Map(d.config.effects.map((e) => [e.id, e]));
    const key = labelledKey(d.seed, OUTCOME_KEY_LABEL);
    this.signingKey = key.secretKey;
    this.outcomeKey = key.publicKey;
    if (d.path) {
      mkdirSync(dirname(d.path), { recursive: true });
      if (existsSync(d.path)) this.replay(readFileSync(d.path, "utf8"));
      this.compact();
      this.fd = openSync(d.path, "a");
    }
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  // ---- Journal ----------------------------------------------------------------------------------

  private replay(text: string): void {
    for (const line of text.split("\n")) {
      if (!line) continue;
      let r: Rec;
      try {
        r = JSON.parse(line) as Rec;
      } catch {
        continue; // a torn last line after a crash
      }
      this.applyRec(r);
    }
  }

  private applyRec(r: Rec): void {
    switch (r.k) {
      case "g":
        this.goals.set(r.id, { id: r.id, spec: r.spec, startedAt: r.s, endsAt: r.e, next: 0, phase: "open", rewardTries: 0 });
        break;
      case "p": {
        this.pledges.set(r.h, { hash: r.h, goalId: r.g, optionId: r.o, index: r.i, amount: r.a, viewer: r.v, issuedAt: r.t, expiresAt: r.x, state: "issued", at: r.t });
        const g = this.goals.get(r.g);
        if (g) g.next = Math.max(g.next, r.i + 1);
        break;
      }
      case "s": {
        const p = this.pledges.get(r.h);
        if (!p) break;
        p.state = r.s;
        p.at = r.t;
        if (r.s === "held") p.heldAt = r.t;
        if (r.r) p.reason = r.r;
        break;
      }
      case "close": {
        const g = this.goals.get(r.g);
        if (g && g.phase === "open") {
          g.phase = "closing";
          g.closedAt = r.t;
        }
        break;
      }
      case "decide": {
        const g = this.goals.get(r.g);
        if (g) g.decision = r.d;
        break;
      }
      case "try": {
        const g = this.goals.get(r.g);
        if (g) g.rewardTries = Math.max(g.rewardTries, r.n);
        break;
      }
      case "reward": {
        const g = this.goals.get(r.g);
        if (g) g.reward = r.r;
        break;
      }
      case "end": {
        const g = this.goals.get(r.g);
        if (g) {
          g.phase = "ended";
          g.outcome = r.o;
        }
        break;
      }
    }
  }

  /** Rewrites the journal without goals that ended long ago. Runs once at start. */
  private compact(): void {
    if (!this.d.path) return;
    const cutoff = this.now() - KEEP_ENDED_MS;
    for (const [id, g] of this.goals) {
      if (g.phase !== "ended" || g.endsAt >= cutoff) continue;
      this.goals.delete(id);
      for (const [h, p] of this.pledges) if (p.goalId === id) this.pledges.delete(h);
    }
    const lines: string[] = [];
    const push = (r: Rec) => lines.push(JSON.stringify(r));
    for (const g of this.goals.values()) {
      push({ k: "g", id: g.id, spec: g.spec, s: g.startedAt, e: g.endsAt });
      for (const p of this.pledges.values()) {
        if (p.goalId !== g.id) continue;
        push({ k: "p", h: p.hash, g: p.goalId, o: p.optionId, i: p.index, a: p.amount, v: p.viewer, t: p.issuedAt, x: p.expiresAt });
        if (p.state !== "issued") {
          if (p.heldAt && p.state !== "held") push({ k: "s", h: p.hash, s: "held", t: p.heldAt });
          push({ k: "s", h: p.hash, s: p.state, t: p.state === "held" ? (p.heldAt ?? p.at) : p.at, ...(p.reason ? { r: p.reason } : {}) });
        }
      }
      if (g.phase !== "open") push({ k: "close", g: g.id, t: g.closedAt ?? g.endsAt });
      if (g.decision) push({ k: "decide", g: g.id, d: g.decision });
      if (g.rewardTries) push({ k: "try", g: g.id, n: g.rewardTries });
      if (g.reward) push({ k: "reward", g: g.id, r: g.reward });
      if (g.outcome) push({ k: "end", g: g.id, o: g.outcome });
    }
    const tmp = `${this.d.path}.tmp`;
    const fd = openSync(tmp, "w");
    writeSync(fd, lines.length ? `${lines.join("\n")}\n` : "");
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.d.path);
  }

  private write(r: Rec, sync: boolean): void {
    this.applyRec(r);
    if (this.fd === null) return;
    writeSync(this.fd, `${JSON.stringify(r)}\n`);
    if (sync) fsyncSync(this.fd);
  }

  private move(hash: Hex, state: PledgeState, reason?: PledgeReleaseReason): Pledge {
    const p = this.pledges.get(hash);
    if (!p) throw new Error(`unknown pledge ${hash}`);
    if (!NEXT[p.state].includes(state)) throw new Error(`pledge ${hash}: ${p.state} -> ${state} is not allowed`);
    this.write({ k: "s", h: hash, s: state, t: this.now(), ...(reason ? { r: reason } : {}) }, state !== "dropped");
    if (state === "settled") this.counters.settled++;
    if (state === "released") this.counters.released++;
    if (state === "held" || state === "settled" || state === "released") this.d.send({ type: "pledge", hash, goalId: p.goalId, state, ...(reason ? { reason } : {}) });
    return p;
  }

  // ---- Reading ----------------------------------------------------------------------------------

  /** Is this payment hash one of ours? (The watcher's events go here first.) */
  has(hash: Hex): boolean {
    return this.pledges.has(hash);
  }

  get(id: string): Goal | undefined {
    return this.goals.get(id);
  }

  pledge(hash: Hex): Pledge | undefined {
    return this.pledges.get(hash);
  }

  pledgesOf(goalId: string): Pledge[] {
    return [...this.pledges.values()].filter((p) => p.goalId === goalId);
  }

  /** Is this fire id one of a goal's reward attempts? */
  ownsFire(id: Hex): boolean {
    return this.fireWaiters.has(id);
  }

  view(g: Goal): GoalView {
    const live = new Map<string, { total: bigint; pledges: number }>();
    for (const o of g.spec.options) live.set(o.id, { total: 0n, pledges: 0 });
    if (g.decision) {
      for (const t of g.decision.totals) live.set(t.option, { total: BigInt(t.total), pledges: t.pledges });
    } else {
      for (const p of this.pledges.values()) {
        if (p.goalId !== g.id || p.state !== "held") continue;
        const o = live.get(p.optionId);
        if (o) {
          o.total += BigInt(p.amount);
          o.pledges++;
        }
      }
    }
    const reward = g.spec.rewardEffectId ? this.effects.get(g.spec.rewardEffectId) : undefined;
    const ended = g.phase === "ended";
    const charged = ended ? this.pledgesOf(g.id).reduce((s, p) => (p.state === "settled" ? s + BigInt(p.amount) : s), 0n) : null;
    return {
      id: g.id,
      kind: g.spec.kind,
      title: g.spec.title,
      mode: g.spec.mode,
      ...(g.spec.target ? { target: g.spec.target } : {}),
      options: g.spec.options.map((o) => ({ ...o, total: (live.get(o.id)?.total ?? 0n).toString(), pledges: live.get(o.id)?.pledges ?? 0 })),
      startedAt: g.startedAt,
      endsAt: g.endsAt,
      ...(g.closedAt !== undefined ? { closedAt: g.closedAt } : {}),
      minPledge: g.spec.minPledge,
      maxPledge: g.spec.maxPledge,
      suggested: g.spec.suggested,
      ...(reward ? { reward: { effectId: reward.id, name: reward.name } } : {}),
      phase: g.phase,
      ...(ended && g.decision ? { result: g.decision.result } : {}),
      ...(ended && g.decision?.winner ? { winner: g.decision.winner } : {}),
      ...(charged !== null ? { charged: charged.toString() } : {}),
    };
  }

  /** Open goals, and ones that ended a few minutes ago. */
  /** The streamer edited their effects: rewards and vote options are looked up in the new list. */
  setEffects(effects: Effect[]): void {
    this.effects = new Map(effects.map((e) => [e.id, e]));
  }

  /** Effects that a goal not yet ended will fire, with that goal's title: they can't be removed until it ends. */
  effectsInUse(): Map<string, string> {
    const used = new Map<string, string>();
    for (const g of this.goals.values()) {
      if (g.phase === "ended") continue;
      for (const id of [g.spec.rewardEffectId, ...g.spec.options.map((o) => o.effectId)]) if (id && !used.has(id)) used.set(id, g.spec.title);
    }
    return used;
  }

  views(): GoalView[] {
    const now = this.now();
    return [...this.goals.values()].filter((g) => g.phase !== "ended" || (g.closedAt ?? g.endsAt) + SHOW_ENDED_MS > now).map((g) => this.view(g));
  }

  /** Tells the relay and the overlay, at most every 250 ms per goal (the last change always goes out). */
  private publish(g: Goal, now = false): void {
    const go = () => {
      this.viewTimers.delete(g.id);
      this.viewSentAt.set(g.id, this.now());
      const v = this.view(g);
      this.d.send({ type: "goal", goal: v });
      this.d.overlay.goal(v);
    };
    if (now) {
      const t = this.viewTimers.get(g.id);
      if (t) clearTimeout(t);
      return go();
    }
    if (this.viewTimers.has(g.id)) return;
    const wait = Math.max(0, (this.viewSentAt.get(g.id) ?? 0) + VIEW_EVERY_MS - this.now());
    if (wait === 0) return go();
    this.viewTimers.set(
      g.id,
      setTimeout(() => !this.stopped && go(), wait),
    );
  }

  // ---- Starting a goal --------------------------------------------------------------------------

  /** Starts a goal or vote. Throws with a message for the streamer if it can't start. */
  start(spec: GoalSpec, id?: string): Goal {
    const open = [...this.goals.values()].filter((g) => g.phase !== "ended").length;
    if (open >= this.d.config.goals.maxOpen) throw new Error(`${open} goals are open already (goals.maxOpen is ${this.d.config.goals.maxOpen})`);
    for (const effectId of [spec.rewardEffectId, ...spec.options.map((o) => o.effectId)]) if (effectId && !this.effects.has(effectId)) throw new Error(`no effect ${effectId} in this agent's config`);
    const now = this.now();
    const goalId = id ?? `g${now.toString(36)}`;
    if (this.goals.has(goalId)) throw new Error(`a goal ${goalId} exists already`);
    this.write({ k: "g", id: goalId, spec, s: now, e: now + spec.durationMs }, true);
    const g = this.goals.get(goalId)!;
    this.counters.goals++;
    this.arm(g);
    this.publish(g, true);
    this.d.log.info("goal started", { goalId, kind: spec.kind, title: spec.title, target: spec.target, endsAt: g.endsAt });
    return g;
  }

  private arm(g: Goal): void {
    const t = this.timers.get(g.id);
    if (t) clearTimeout(t);
    this.timers.set(
      g.id,
      setTimeout(() => void this.closeGoal(g.id), Math.max(0, g.endsAt - this.now())),
    );
  }

  // ---- Pledges ----------------------------------------------------------------------------------

  /** The relay asks for one pledge invoice. Always answers, with a grant or a refusal. */
  async request(m: Extract<RelayToAgent, { type: "pledge_request" }>): Promise<void> {
    this.counters.requested++;
    const refuse = (reason: Extract<AgentToRelay, { type: "pledge_refused" }>["reason"]) => {
      this.counters.refused++;
      this.d.send({ type: "pledge_refused", reqId: m.reqId, reason });
    };
    const g = this.goals.get(m.goalId);
    if (!g) return refuse("unknown_goal");
    const now = this.now();
    if (g.phase !== "open" || g.endsAt - now < MIN_LEFT_MS) return refuse("closed");
    if (!g.spec.options.some((o) => o.id === m.optionId)) return refuse("bad_request");
    const amount = BigInt(m.amount);
    if (amount < BigInt(g.spec.minPledge) || amount > BigInt(g.spec.maxPledge)) return refuse("bad_request");
    const out = this.pledgesOf(g.id).filter((p) => p.state === "held" || (p.state === "issued" && p.expiresAt > now)).length;
    if (out >= this.d.config.goals.maxPledges) return refuse("full");

    const index = g.next;
    const hash = sha256Hash(pledgePreimage(this.d.seed, g.id, index));
    const expiresAt = g.endsAt + INVOICE_GRACE_MS;
    // Journal the index first, so a crash after new_invoice can't hand the same preimage out twice.
    this.write({ k: "p", h: hash, g: g.id, o: m.optionId, i: index, a: amount.toString(), v: m.viewer, t: now, x: expiresAt }, true);
    const asset = this.d.config.asset;
    try {
      const r = await this.d.fnn.newInvoice({
        amount: toHex(amount),
        currency: currencyFor(this.d.config.network),
        description: `Crowdcue pledge: ${g.spec.title}`.slice(0, 120),
        payment_hash: hash,
        hash_algorithm: "sha256",
        expiry: toHex(Math.max(1, Math.ceil((expiresAt - now) / 1000))),
        final_expiry_delta: CROWDCUE.PLEDGE_FINAL_EXPIRY_DELTA,
        allow_trampoline_routing: true,
        ...(asset.kind === "udt" ? { udt_type_script: asset.script as never } : {}),
      });
      this.counters.issued++;
      this.d.send({ type: "pledge_grant", reqId: m.reqId, hash, invoice: r.invoice_address, expiresAt: Math.min(expiresAt, invoiceExpiresAt(r.invoice)) });
    } catch (e) {
      this.d.log.error("goals: new_invoice failed for a pledge", { goalId: g.id, error: e });
      this.move(hash, "dropped");
      refuse("internal");
    }
  }

  /** The viewer gave up before paying: cancel, so a late payment can't count. */
  async abandoned(hash: Hex): Promise<void> {
    const p = this.pledges.get(hash);
    if (!p || p.state !== "issued") return;
    this.move(hash, "dropped");
    await this.cancel(hash);
  }

  /** Pledges whose arrival is being handled: the sweep and the store subscription can both report one. */
  private readonly receiving = new Set<Hex>();

  /** Money for `hash` is held on S (from the watcher). False if it isn't a pledge. */
  async received(hash: Hex): Promise<boolean> {
    const p = this.pledges.get(hash);
    if (!p) return false;
    if (p.state !== "issued" || this.stopped || this.receiving.has(hash)) return true;
    this.receiving.add(hash);
    try {
      await this.receive(hash);
    } finally {
      this.receiving.delete(hash);
    }
    return true;
  }

  private async receive(hash: Hex): Promise<void> {
    const before = this.goals.get(this.pledges.get(hash)!.goalId);
    const open = !!before && !before.decision && before.phase !== "ended";
    const expiry = open ? await this.tlcExpiry(hash) : null;
    // Anything can have happened while fnn answered: look again.
    const p = this.pledges.get(hash);
    if (!p || p.state !== "issued" || this.stopped) return;
    const g = this.goals.get(p.goalId);
    if (!g || g.decision || g.phase === "ended") {
      // Arrived after the goal was decided: it can't count, so it goes straight back. (One that
      // lands while H is counting still counts: it was paid before the end.)
      this.counters.late++;
      this.move(hash, "held");
      this.move(hash, "released", g ? "late" : "unknown_goal");
      await this.cancel(hash);
      return;
    }
    const now = this.now();
    const cfg = this.d.config.goals;
    if (expiry !== null && (expiry > now + cfg.maxLockMs || expiry < g.endsAt + cfg.minLockAfterEndMs)) {
      this.d.log.warn("goals: a pledge's lock time doesn't fit the goal; releasing it", { hash, goalId: g.id, expiryHours: ((expiry - now) / 3.6e6).toFixed(2) });
      this.move(hash, "held");
      this.move(hash, "released", "expiry");
      await this.cancel(hash);
      return;
    }
    this.counters.held++;
    this.move(hash, "held");
    this.publish(g);
  }

  /** The incoming TLC's expiry for `hash`, or null if fnn doesn't list it (yet). */
  private async tlcExpiry(hash: Hex): Promise<number | null> {
    try {
      for (const c of await this.d.fnn.listChannels()) for (const t of heldTlcs(c)) if ("Inbound" in t.status && t.payment_hash === hash) return Number(BigInt(t.expiry));
    } catch (e) {
      this.d.log.warn("goals: list_channels failed while checking a pledge", { hash, error: e });
    }
    return null;
  }

  // ---- Closing ----------------------------------------------------------------------------------

  /** H's count arrived (answering `goal_close`). */
  onCount(count: HubCount, signature: string): void {
    if (this.countKey && !verifyStatement(this.countKey, "hub count", canonicalJson(count), signature)) {
      this.d.log.anomaly("hub_count_bad_signature", { goalId: count.goalId });
      return;
    }
    this.countWaiters.get(count.goalId)?.({ count, signature });
  }

  /** Ends a goal early: it is decided on what is held now, as if its time were up. */
  closeNow(goalId: string): Promise<void> {
    const g = this.goals.get(goalId);
    if (!g) throw new Error(`no goal ${goalId}`);
    return this.closeGoal(goalId);
  }

  /** The streamer calls the goal off: every pledge is released. */
  cancelGoal(goalId: string): Promise<void> {
    const g = this.goals.get(goalId);
    if (!g) throw new Error(`no goal ${goalId}`);
    return this.closeGoal(goalId, true);
  }

  /** Runs a goal's close once at a time; later calls wait for the running one. */
  private closeGoal(goalId: string, cancelled = false): Promise<void> {
    const running = this.closing.get(goalId);
    if (running) return running;
    const run = this.runClose(goalId, cancelled).finally(() => this.closing.delete(goalId));
    this.closing.set(goalId, run);
    return run;
  }

  private async runClose(goalId: string, cancelled: boolean): Promise<void> {
    const g = this.goals.get(goalId);
    if (!g || g.phase === "ended" || this.stopped) return;
    const t = this.timers.get(goalId);
    if (t) clearTimeout(t);
    if (!g.decision) {
      if (g.phase === "open") {
        this.write({ k: "close", g: goalId, t: this.now() }, true);
        this.publish(g, true);
      }
      // A cancelled goal is counted too: its public record then shows every pledge H saw was released.
      const count = await this.askCount(g);
      if (this.stopped) return;
      await this.decide(g, cancelled, count);
    }
    await this.carryOut(g);
  }

  private async askCount(g: Goal): Promise<{ count: HubCount; signature: string } | undefined> {
    const wait = this.d.config.goals.countWaitMs;
    if (wait <= 0) return undefined;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.countWaiters.delete(g.id);
        this.d.log.warn("goals: H's count didn't arrive in time; deciding without it", { goalId: g.id, waitMs: wait });
        resolve(undefined);
      }, wait);
      this.countWaiters.set(g.id, (c) => {
        clearTimeout(timer);
        this.countWaiters.delete(g.id);
        resolve(c);
      });
      this.d.send({ type: "goal_close", goalId: g.id });
    });
  }

  /** Decides who is charged, from the TLCs held right now, and journals it before anything moves. */
  private async decide(g: Goal, cancelled: boolean, count?: { count: HubCount; signature: string }): Promise<void> {
    let live = new Set<Hex>();
    for (let attempt = 0; ; attempt++) {
      try {
        live = new Set();
        for (const c of await this.d.fnn.listChannels()) for (const t of heldTlcs(c)) if ("Inbound" in t.status) live.add(t.payment_hash);
        break;
      } catch (e) {
        if (this.stopped || attempt >= MAX_ATTEMPTS) throw e;
        this.d.log.warn("goals: list_channels failed while deciding; retrying", { goalId: g.id, attempt, error: e });
        await this.sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!);
      }
    }
    const pledges = this.pledgesOf(g.id);
    // Money the watcher hasn't reported yet is held all the same.
    for (const p of pledges) if (p.state === "issued" && live.has(p.hash)) this.move(p.hash, "held");
    const release: Decision["release"] = [];
    const counted: Pledge[] = [];
    for (const p of pledges) {
      if (p.state !== "held") continue;
      if (live.has(p.hash)) counted.push(p);
      else release.push({ hash: p.hash, reason: "gone" }); // its TLC went: nothing left to settle
    }
    const totals = g.spec.options.map((o) => {
      const mine = counted.filter((p) => p.optionId === o.id);
      return { option: o.id, total: mine.reduce((s, p) => s + BigInt(p.amount), 0n), pledges: mine.length, lastAt: Math.max(0, ...mine.map((p) => p.heldAt ?? p.at)) };
    });

    let result: GoalResult;
    let winner: string | undefined;
    let settle: Pledge[] = [];
    if (cancelled) {
      result = "cancelled";
      for (const p of counted) release.push({ hash: p.hash, reason: "cancelled" });
    } else if (g.spec.kind === "goal") {
      const total = totals[0]!.total;
      result = total > 0n && total >= BigInt(g.spec.target!) ? "hit" : "missed";
      if (result === "hit" || g.spec.mode === "all_pay") settle = counted;
      else for (const p of counted) release.push({ hash: p.hash, reason: "missed" });
    } else {
      // The most money wins; a tie goes to the option that got there first.
      const best = [...totals].filter((t) => t.total > 0n).sort((a, b) => (a.total === b.total ? a.lastAt - b.lastAt : a.total > b.total ? -1 : 1))[0];
      if (best && (!g.spec.target || best.total >= BigInt(g.spec.target))) {
        result = "hit";
        winner = best.option;
        settle = counted.filter((p) => p.optionId === winner);
        for (const p of counted) if (p.optionId !== winner) release.push({ hash: p.hash, reason: "lost" });
      } else {
        result = "missed";
        for (const p of counted) release.push({ hash: p.hash, reason: "missed" });
      }
    }
    const rewardEffectId = result === "hit" ? (g.spec.kind === "goal" ? g.spec.rewardEffectId : g.spec.options.find((o) => o.id === winner)?.effectId) : undefined;
    const decision: Decision = {
      result,
      ...(winner ? { winner } : {}),
      closedAt: this.now(),
      settle: settle.map((p) => p.hash),
      release,
      totals: totals.map((t) => ({ option: t.option, total: t.total.toString(), pledges: t.pledges })),
      ...(count ? { count } : {}),
      ...(rewardEffectId && settle.length ? { rewardEffectId } : {}),
    };
    this.write({ k: "decide", g: g.id, d: decision }, true);
    this.d.log.info("goal decided", { goalId: g.id, result, winner, settle: settle.length, release: release.length, hubCount: count?.count.count ?? null });
    if (count && count.count.count !== counted.length) this.d.log.anomaly("hub_count_differs", { goalId: g.id, hub: count.count.count, streamer: counted.length });
  }

  /** Fires the reward if there is one, settles and releases as decided, then signs and publishes. */
  private async carryOut(g: Goal): Promise<void> {
    const d = g.decision!;
    let settle = d.settle;
    const release = [...d.release];
    if (d.rewardEffectId && settle.length && !g.reward) {
      const fired = await this.fireReward(g, d.rewardEffectId);
      if (this.stopped) return;
      this.write({ k: "reward", g: g.id, r: fired ? "fired" : "failed" }, true);
    }
    if (d.rewardEffectId && settle.length && g.reward === "failed" && g.spec.mode === "refundable") {
      // Nobody is charged for an effect that didn't fire.
      for (const hash of settle) release.push({ hash, reason: "reward_failed" });
      settle = [];
    }
    for (const r of release) {
      const p = this.pledges.get(r.hash);
      if (p?.state === "held") this.move(r.hash, "released", r.reason);
    }
    await Promise.all(release.map((r) => this.cancel(r.hash)));
    await Promise.all(
      settle.map(async (hash) => {
        const p = this.pledges.get(hash);
        if (!p || p.state !== "held") return;
        const ok = await this.settle(p);
        if (ok === null) return; // fnn didn't answer; the next start finishes it
        if (ok) {
          this.move(hash, "settled");
        } else {
          this.d.log.anomaly("pledge_settle_refused", { hash, goalId: g.id });
          this.move(hash, "released", "gone");
        }
      }),
    );
    for (const p of this.pledgesOf(g.id)) {
      if (p.state !== "issued") continue;
      this.move(p.hash, "dropped");
      // Its payment may be on its way: cancelling makes it fail. The relay says why, so the
      // viewer's page can: it came too late to count.
      this.d.send({ type: "pledge", hash: p.hash, goalId: g.id, state: "released", reason: "late" });
      void this.cancel(p.hash);
    }
    if (this.pledgesOf(g.id).some((p) => p.state === "held")) {
      this.d.log.error("goals: some pledges are still held after the close; the next start finishes them", { goalId: g.id });
      return;
    }
    const outcome = this.sign(g);
    this.write({ k: "end", g: g.id, o: outcome }, true);
    this.d.send({ type: "goal_outcome", record: outcome.record, signature: outcome.signature });
    this.publish(g, true);
    this.d.log.info("goal ended", { goalId: g.id, result: d.result, charged: this.view(g).charged });
  }

  private sign(g: Goal): { record: GoalRecord; signature: string } {
    const d = g.decision!;
    const record: GoalRecord = {
      v: 1,
      slug: this.d.config.slug,
      streamerNode: this.d.nodePubkey,
      goal: {
        id: g.id,
        kind: g.spec.kind,
        title: g.spec.title,
        mode: g.spec.mode,
        ...(g.spec.target ? { target: g.spec.target } : {}),
        options: g.spec.options.map((o) => ({ id: o.id, label: o.label })),
        startedAt: g.startedAt,
        endsAt: g.endsAt,
      },
      closedAt: d.closedAt,
      pledges: this.pledgesOf(g.id)
        .filter((p) => p.state === "settled" || (p.state === "released" && p.reason !== "late" && p.reason !== "expiry" && p.reason !== "unknown_goal"))
        .map((p) => ({ hash: p.hash, option: p.optionId, amount: p.amount, outcome: p.state as "settled" | "released" }))
        .sort((a, b) => (a.hash < b.hash ? -1 : 1)),
      totals: d.totals,
      result: d.result,
      ...(d.winner ? { winner: d.winner } : {}),
      ...(d.rewardEffectId ? { reward: { effectId: d.rewardEffectId, fired: g.reward === "fired" } } : {}),
      ...(d.count ? { hubCount: { count: d.count.count.count, total: d.count.count.total, digest: statementDigest(canonicalJson(d.count.count)) } } : {}),
    };
    return { record, signature: signStatement(this.signingKey, "goal outcome", canonicalJson(record)) };
  }

  // ---- The reward effect ------------------------------------------------------------------------

  private async fireReward(g: Goal, effectId: string): Promise<boolean> {
    const effect = this.effects.get(effectId);
    if (!effect) return false;
    const deadline = this.now() + this.d.config.goals.rewardWindowMs;
    const ackMs = this.d.config.limits.ackTimeoutMs;
    while (!this.stopped && this.now() < deadline) {
      const o = this.d.overlay.state();
      if (!o.connected || (this.d.config.limits.requireOnAir && o.onAir === false)) {
        await this.sleep(1000);
        continue;
      }
      const attempt = g.rewardTries + 1;
      this.write({ k: "try", g: g.id, n: attempt }, true);
      const id = rewardFireId(g.id, attempt);
      const answer = new Promise<{ fired: true } | { fired: false; reason: ReleaseReason }>((resolve) => {
        const timer = setTimeout(() => {
          this.fireWaiters.delete(id);
          resolve({ fired: false, reason: "ack_timeout" });
        }, ackMs);
        this.fireWaiters.set(id, (a) => {
          clearTimeout(timer);
          this.fireWaiters.delete(id);
          resolve(a);
        });
      });
      const text = g.spec.kind === "vote" ? `${g.spec.title}: ${g.spec.options.find((o) => o.id === g.decision?.winner)?.label ?? ""} it is!` : `${g.spec.title}: reached!`;
      const sent = this.d.overlay.fire({
        type: "fire",
        id,
        effectId: effect.id,
        name: effect.name,
        ...(effect.emoji ? { emoji: effect.emoji } : {}),
        target: effect.target,
        alert: effect.alert === false ? false : { text: effect.alert.text ?? text, durationMs: effect.alert.durationMs },
        deadline: this.now() + ackMs,
        ttlMs: ackMs,
      });
      if (!sent) {
        this.fireWaiters.get(id)?.({ fired: false, reason: "no_overlay" });
        await this.sleep(1000);
        continue;
      }
      const a = await answer;
      if (a.fired) {
        this.d.log.info("goal reward fired", { goalId: g.id, effectId, attempt });
        return true;
      }
      this.d.log.warn("goal reward didn't fire", { goalId: g.id, effectId, attempt, reason: a.reason });
      if (!TRANSIENT.has(a.reason)) return false;
      await this.sleep(1000);
    }
    return false;
  }

  ack(id: Hex): boolean {
    const w = this.fireWaiters.get(id);
    if (!w) return false;
    w({ fired: true });
    return true;
  }

  nack(id: Hex, reason: ReleaseReason): boolean {
    const w = this.fireWaiters.get(id);
    if (!w) return false;
    w({ fired: false, reason });
    return true;
  }

  // ---- fnn calls ----------------------------------------------------------------------------------

  /** True once fnn has it settled; false if the money is gone; null if fnn didn't answer for long. */
  private async settle(p: Pledge): Promise<boolean | null> {
    const preimage = pledgePreimage(this.d.seed, p.goalId, p.index);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.d.fnn.settleInvoice(p.hash, preimage);
        return true;
      } catch (e) {
        const terminal = invoiceTerminal(e);
        if (terminal === "already_settled") return true;
        if (terminal) return false;
        if (this.stopped || attempt >= MAX_ATTEMPTS) {
          this.d.log.error("goals: settle_invoice kept failing", { hash: p.hash, error: e });
          return null;
        }
        await this.sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!);
      }
    }
  }

  private async cancel(hash: Hex): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.d.fnn.cancelInvoice(hash);
        return;
      } catch (e) {
        const terminal = invoiceTerminal(e);
        if (terminal === "already_cancelled" || terminal === "expired" || terminal === "not_received") return;
        if (terminal === "already_settled" || terminal === "has_preimage") {
          this.d.log.anomaly("pledge_charged_not_counted", { hash, fnn: terminal });
          return;
        }
        if (this.stopped || attempt >= MAX_ATTEMPTS) {
          this.d.log.error("goals: cancel_invoice kept failing", { hash, error: e });
          return;
        }
        await this.sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!);
      }
    }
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

  // ---- Start and stop ---------------------------------------------------------------------------

  /**
   * Runs once at start, before the watcher. Open goals carry on; held pledges whose TLC went are
   * released; goals whose time ran out while the agent was down are closed now.
   */
  async resume(): Promise<{ open: number; closed: number; released: number }> {
    const out = { open: 0, closed: 0, released: 0 };
    let live: Set<Hex> | null = null;
    try {
      live = new Set();
      for (const c of await this.d.fnn.listChannels()) for (const t of heldTlcs(c)) if ("Inbound" in t.status) live.add(t.payment_hash);
    } catch (e) {
      this.d.log.warn("goals: list_channels failed at start; checking held pledges at the close instead", { error: e });
    }
    const now = this.now();
    const closing: Promise<void>[] = [];
    for (const g of this.goals.values()) {
      if (g.phase === "ended") continue;
      if (live && !g.decision) {
        for (const p of this.pledgesOf(g.id)) {
          if (p.state !== "held" || live.has(p.hash)) continue;
          this.move(p.hash, "released", "gone");
          void this.cancel(p.hash);
          out.released++;
        }
      }
      if (g.phase === "open" && g.endsAt > now) {
        out.open++;
        this.arm(g);
      } else {
        out.closed++;
        closing.push(this.closeGoal(g.id));
      }
    }
    void Promise.allSettled(closing);
    return out;
  }

  /** The relay link came up: it gets every goal's view again, and outcomes it may have missed. */
  relayConnected(): void {
    for (const v of this.views()) this.d.send({ type: "goal", goal: v });
    const now = this.now();
    for (const g of this.goals.values()) if (g.outcome && g.endsAt + 24 * 3600_000 > now) this.d.send({ type: "goal_outcome", record: g.outcome.record, signature: g.outcome.signature });
  }

  /** Resolves when every running close is done (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.closing.size) await Promise.allSettled([...this.closing.values()]);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    for (const t of this.viewTimers.values()) clearTimeout(t);
    for (const wake of [...this.sleeps]) wake();
    for (const [id, w] of this.fireWaiters) {
      this.fireWaiters.delete(id);
      w({ fired: false, reason: "restart" });
    }
  }

  /** Stops and closes the journal. */
  shutdown(): void {
    this.stop();
    if (this.fd !== null) {
      fsyncSync(this.fd);
      closeSync(this.fd);
      this.fd = null;
    }
  }
}
