import type { TapOutcome } from "./activity.js";
import type { SpendCaps } from "./caps.js";
import type { GoalDesk } from "./goal-desk.js";
import { type AgentToRelay, type ApiError, type ChatPlatform, type HubInfo, MESSAGE_PROBLEM_COPY, type PauseReason, type PooledInvoice, type PublicEffect, type RelayToAgent, type ReleaseReason, type StreamerInfo, type TapGrant, type TapStatus, cleanMessage, lineHoldMs, messageProblem } from "@crowdcue/protocol";

export type AgentHello = Extract<AgentToRelay, { type: "hello" }>;
export type Send = (msg: RelayToAgent) => void;
export type TakeResult = { ok: true; grant: TapGrant } | { ok: false; status: number; error: ApiError };

export interface SessionLimits {
  maxOpenPerViewer: number;
  minInvoiceLifeMs: number;
  invoiceWaitMs: number;
  feeMillionths: number;
}

interface Handed {
  effectId: string;
  viewer: string;
  expiresAt: number;
  /** The price the viewer was asked. */
  amount: string;
  /** A song request: the song picked. */
  trackId?: string;
  /** The viewer gave up; the agent has been (or will be) told to cancel it. */
  abandoned?: true;
}

/** Outcomes are kept this long so a viewer's page can still ask why a tap ended. */
const OUTCOME_TTL_MS = 15 * 60_000;
/** An unpaid, expired invoice is forgotten this long after fnn stops accepting it. */
const EXPIRED_GRACE_MS = 60_000;
/** At most one `need` per effect in this window. */
const NEED_EVERY_MS = 250;

/** The hub's fee on `amount`, rounded up: what `trampolineHubFee` computes when the rate is 5%. */
export function hubFee(amount: bigint, feeMillionths: number): bigint {
  return (amount * BigInt(feeMillionths) + 999_999n) / 1_000_000n;
}

/**
 * Everything the relay knows about one streamer: the agent's connection, its unused invoices, and
 * who was handed what.
 *
 * The one rule that protects viewers: **an invoice goes to at most one viewer.** `handed` outlives
 * agent reconnects for that reason; an invoice the agent sends again is dropped if it is in there.
 */
export class StreamerSession {
  hello: AgentHello | null = null;
  private send: Send | null = null;
  private agentPaused: PauseReason | null = "starting";
  private unavailable = new Set<string>();
  private readonly pools = new Map<string, PooledInvoice[]>();
  private readonly waiters = new Map<string, Array<(inv: PooledInvoice | null) => void>>();
  private readonly handed = new Map<string, Handed>();
  private readonly openByViewer = new Map<string, Set<string>>();
  private readonly outcomes = new Map<string, { status: TapStatus; at: number }>();
  /** Paid messages waiting for the streamer's review or their turn, as the agent last said. */
  private readonly waiting = new Map<string, { status: Extract<TapStatus, { state: "waiting" }>; keepUntil: number }>();
  private readonly readyAt = new Map<string, number>();
  /** For effects with a per-viewer limit: when each viewer's taps of it fired, by "effectId viewer". Kept in memory only. */
  private readonly firedBy = new Map<string, number[]>();
  private readonly needAskedAt = new Map<string, number>();
  readonly counters = { handed: 0, fired: 0, released: 0, abandoned: 0, starved: 0, duplicatesDropped: 0, stalePriceDropped: 0 };
  /** This streamer's goals; set by the relay at start. */
  goals: GoalDesk | null = null;
  /** Told how each tap this session handed out ended, once (the activity record). */
  onOutcome: ((o: TapOutcome) => void) | null = null;
  /** Real-money caps (config realMoney); set by the relay at start. Each tap is held against them until it ends. */
  caps: SpendCaps | null = null;

  constructor(
    readonly slug: string,
    private readonly limits: SessionLimits,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- Agent connection -------------------------------------------------------------------------

  get online(): boolean {
    return this.send !== null;
  }

  /** Sends to the agent, or null while it is offline. */
  get agentSend(): Send | null {
    return this.send;
  }

  /**
   * Does the hub have a ready channel to this streamer's node? Until it does, no payment can
   * arrive, so the streamer shows as "getting ready" rather than taking taps that would all fail.
   */
  routeReady = true;

  /** The streamer ended the stream: the hub needn't keep a channel to their node until they go live again. */
  get ended(): boolean {
    return this.send !== null && this.agentPaused === "ended";
  }

  /** Why taps are refused right now, or null. */
  get paused(): PauseReason | null {
    if (!this.send) return "agent_offline";
    return this.agentPaused ?? (this.routeReady ? null : "starting");
  }

  /** A (new) agent connection. Its pool arrives right after; nothing from the old connection is trusted. */
  attach(hello: AgentHello, send: Send): void {
    this.hello = hello;
    this.send = send;
    this.agentPaused = hello.ended ? "ended" : "starting";
    this.unavailable = new Set();
    this.pools.clear();
    // Abandons the agent may have missed while it was away.
    const now = this.now();
    for (const [hash, h] of this.handed) if (h.abandoned && h.expiresAt > now) send({ type: "abandoned", hash });
  }

  /** A chat bot of the agent's is listening for claim codes. Forgotten when the agent goes. */
  chatListening = false;

  detach(): void {
    this.send = null;
    this.chatListening = false;
    this.goals?.detach();
    this.pools.clear();
    for (const list of this.waiters.values()) for (const w of list.splice(0)) w(null);
  }

  onInvoices(effectId: string, items: PooledInvoice[]): void {
    const effect = this.hello?.effects.find((e) => e.id === effectId);
    if (!effect) return;
    const now = this.now();
    const pool = this.pools.get(effectId) ?? [];
    this.pools.set(effectId, pool);
    for (const item of items) {
      if (this.handed.has(item.hash) || this.outcomes.has(item.hash) || pool.some((p) => p.hash === item.hash)) {
        this.counters.duplicatesDropped++;
        continue;
      }
      if (item.expiresAt - now < this.limits.minInvoiceLifeMs) continue;
      // Made before the streamer changed the price, and sent before the agent took it back.
      if (item.amount !== undefined && item.amount !== effect.price) {
        this.counters.stalePriceDropped++;
        continue;
      }
      const waiter = this.waiters.get(effectId)?.shift();
      if (waiter) waiter(item);
      else pool.push(item);
    }
  }

  /**
   * The streamer edited their effects. The pool of an effect that is gone, renamed or repriced is
   * dropped (the agent cancels those invoices and sends new ones); anyone waiting for a removed
   * effect's invoice gets none. Pages see the new list at their next poll.
   */
  setEffects(effects: PublicEffect[]): void {
    if (!this.hello) return;
    const before = new Map(this.hello.effects.map((e) => [e.id, e]));
    const after = new Map(effects.map((e) => [e.id, e]));
    this.hello = { ...this.hello, effects };
    for (const [id, old] of before) {
      const now = after.get(id);
      if (now && now.price === old.price && now.name === old.name) continue;
      this.pools.delete(id);
      if (now) continue;
      for (const w of this.waiters.get(id)?.splice(0) ?? []) w(null);
      this.unavailable.delete(id);
      this.readyAt.delete(id);
      this.needAskedAt.delete(id);
    }
  }

  onRevoke(hashes: string[]): void {
    const gone = new Set(hashes);
    for (const [effectId, pool] of this.pools)
      this.pools.set(
        effectId,
        pool.filter((p) => !gone.has(p.hash)),
      );
  }

  onStatus(paused: PauseReason | null, unavailable: string[]): void {
    // Back live after an end (and maybe a cash-out that closed its channels): look at the route again first.
    if (this.agentPaused === "ended" && paused !== "ended") this.routeReady = false;
    this.agentPaused = paused;
    this.unavailable = new Set(unavailable);
    // Nobody should wait for an invoice from a stream that just paused.
    if (paused) for (const list of this.waiters.values()) for (const w of list.splice(0)) w(null);
  }

  onFired(hash: string, effectId: string, at: number): void {
    this.counters.fired++;
    const viewer = this.handed.get(hash)?.viewer;
    if (viewer && this.effect(effectId)?.viewerLimit && this.outcomes.get(hash)?.status.state !== "fired") {
      const key = `${effectId} ${viewer}`;
      this.firedBy.set(key, [...(this.firedBy.get(key) ?? []), this.now()]);
    }
    this.finish(hash, { state: "fired" });
    const cooldownMs = this.hello?.effects.find((e) => e.id === effectId)?.cooldownMs ?? 0;
    // `at` is the agent's clock; never let a fast clock there extend the cooldown here.
    if (cooldownMs > 0) this.readyAt.set(effectId, Math.min(at, this.now()) + cooldownMs);
  }

  /** A paid message is waiting for the streamer's review, or for its turn to be read. Ignored once the tap has ended. */
  onWaiting(hash: string, stage: "review" | "queue", until?: number, ahead?: number): void {
    const h = this.handed.get(hash);
    if (this.outcomes.has(hash) || !h) return;
    // Kept while the tap may still be held (its review, its turn, then reading or playing), so a
    // long line never looks like a lost tap; an agent that went away without a word is forgotten.
    const effect = this.effect(h.effectId);
    const holdMs = (effect && lineHoldMs(effect, effect.request?.tracks.find((t) => t.id === h.trackId))) ?? 0;
    this.waiting.set(hash, { status: { state: "waiting", stage, ...(until !== undefined ? { until } : {}), ...(ahead !== undefined ? { ahead } : {}) }, keepUntil: this.now() + holdMs + OUTCOME_TTL_MS });
  }

  onReleased(hash: string, reason: ReleaseReason): void {
    // An effect that fired stays fired. A release after it is stale: the relay's own guess that a
    // free tap's payment never arrived, made while a slow hub was still delivering it.
    if (this.outcomes.get(hash)?.status.state === "fired") return;
    this.counters.released++;
    this.finish(hash, { state: "released", reason });
  }

  private finish(hash: string, status: Extract<TapStatus, { state: "fired" | "released" }>): void {
    if (status.state === "fired") this.caps?.spent(hash);
    else this.caps?.release(hash);
    const before = this.outcomes.get(hash)?.status.state;
    this.outcomes.set(hash, { status, at: this.now() });
    this.waiting.delete(hash);
    this.close(hash);
    const h = this.handed.get(hash);
    if (h && before !== status.state) this.onOutcome?.({ hash, effectId: h.effectId, viewer: h.viewer, amount: h.amount, state: status.state, ...(status.state === "released" ? { reason: status.reason } : {}) });
  }

  /** The tap no longer counts against its viewer's open limit. The hash stays in `handed` so it is never handed again. */
  private close(hash: string): void {
    const h = this.handed.get(hash);
    if (!h) return;
    const open = this.openByViewer.get(h.viewer);
    open?.delete(hash);
    if (open && open.size === 0) this.openByViewer.delete(h.viewer);
  }

  // ---- Viewers ----------------------------------------------------------------------------------

  info(hub: HubInfo, sponsored?: StreamerInfo["sponsored"]): StreamerInfo | null {
    const h = this.hello;
    if (!h) return null;
    const now = this.now();
    return {
      slug: h.slug,
      name: h.name,
      nodePubkey: h.nodePubkey,
      hub,
      asset: h.asset,
      effects: h.effects.map((e) => {
        const readyAt = this.readyAt.get(e.id) ?? 0;
        return { ...e, available: !this.unavailable.has(e.id) && !this.overCap(e), ...(readyAt > now ? { readyAt } : {}) };
      }),
      paused: this.paused,
      hubFeeMillionths: this.limits.feeMillionths,
      ...(sponsored ? { sponsored } : {}),
      goals: this.goals?.list() ?? [],
      ...(this.chatListening ? { chatNames: true } : {}),
      ...(this.caps ? { realMoney: { takenToday: this.caps.streamerToday(this.slug).taken.toString(), resetsAt: this.caps.streamerToday(this.slug).resetsAt } } : {}),
    };
  }

  /** Under real-money caps: priced above the cap, or in a token (the caps are in CKB). */
  private overCap(e: PublicEffect): boolean {
    return !!this.caps && (this.hello?.asset.kind !== "ckb" || BigInt(e.price) > this.caps.caps.maxPrice);
  }

  /**
   * How long until `viewer` may tap `effect` again under its per-viewer limit: 0 if they may now,
   * null if only their taps still in flight stand in the way (whether those fire decides it).
   */
  private viewerWait(effect: PublicEffect, viewer: string): number | null {
    const limit = effect.viewerLimit;
    if (!limit) return 0;
    const now = this.now();
    const key = `${effect.id} ${viewer}`;
    const fired = (this.firedBy.get(key) ?? []).filter((t) => t > now - limit.windowMs);
    if (fired.length) this.firedBy.set(key, fired);
    else this.firedBy.delete(key);
    if (fired.length >= limit.count) return fired[fired.length - limit.count]! + limit.windowMs - now;
    this.openCount(viewer);
    let inFlight = 0;
    for (const hash of this.openByViewer.get(viewer) ?? []) if (this.handed.get(hash)?.effectId === effect.id) inFlight++;
    return fired.length + inFlight >= limit.count ? null : 0;
  }

  private openCount(viewer: string): number {
    const open = this.openByViewer.get(viewer);
    if (!open) return 0;
    const now = this.now();
    for (const hash of open) if ((this.handed.get(hash)?.expiresAt ?? 0) <= now) open.delete(hash);
    if (open.size === 0) this.openByViewer.delete(viewer);
    return open.size;
  }

  /**
   * One of the pooled invoices, for the hub to check its route with a dry run (hub.ts, checkRoute).
   * It stays in the pool: a dry run pays nothing and leaves nothing behind in fnn. The dearest
   * effect's, so a route blocked only for larger amounts shows too.
   */
  probeInvoice(): { invoice: string; amount: bigint } | null {
    const now = this.now();
    let best: { invoice: string; amount: bigint } | null = null;
    for (const [effectId, pool] of this.pools) {
      const effect = this.hello?.effects.find((e) => e.id === effectId);
      const inv = pool.find((p) => p.expiresAt - now >= this.limits.minInvoiceLifeMs);
      if (!effect || !inv) continue;
      const amount = BigInt(inv.amount ?? effect.price);
      if (!best || amount > best.amount) best = { invoice: inv.invoice, amount };
    }
    return best;
  }

  private pop(effectId: string): PooledInvoice | null {
    const pool = this.pools.get(effectId);
    if (!pool) return null;
    const now = this.now();
    while (pool.length) {
      const inv = pool.shift()!;
      if (inv.expiresAt - now >= this.limits.minInvoiceLifeMs) return inv;
    }
    return null;
  }

  private wait(effectId: string): Promise<PooledInvoice | null> {
    return new Promise((resolve) => {
      const list = this.waiters.get(effectId) ?? [];
      this.waiters.set(effectId, list);
      let done = false;
      const settle = (inv: PooledInvoice | null) => {
        if (done) {
          // Timed out a moment ago: put the invoice back for the next viewer.
          if (inv) (this.pools.get(effectId) ?? []).unshift(inv);
          return;
        }
        done = true;
        clearTimeout(timer);
        resolve(inv);
      };
      const timer = setTimeout(() => {
        const i = list.indexOf(settle);
        if (i >= 0) list.splice(i, 1);
        settle(null);
      }, this.limits.invoiceWaitMs);
      list.push(settle);
      const now = this.now();
      if (now - (this.needAskedAt.get(effectId) ?? 0) >= NEED_EVERY_MS) {
        this.needAskedAt.set(effectId, now);
        this.send?.({ type: "need", effectId, count: Math.min(100, Math.max(1, list.length)) });
      }
    });
  }

  /** What an effect costs, or null if this streamer has none by that id. */
  price(effectId: string): bigint | null {
    const e = this.effect(effectId);
    return e ? BigInt(e.price) : null;
  }

  effect(effectId: string): PublicEffect | null {
    return this.hello?.effects.find((x) => x.id === effectId) ?? null;
  }

  /**
   * One invoice for `viewer`, or the reason there isn't one. An effect that carries a message needs
   * one: it is cleaned and checked here, before any invoice is handed out, and goes to the agent
   * with the invoice. An effect that plays requests needs a song from its list, the same way. Any
   * other effect ignores both.
   */
  async take(effectId: string, viewer: string, rawMessage?: string, rawTrackId?: string, shownPrice?: string, viewerName?: string, namePlatform?: ChatPlatform): Promise<TakeResult> {
    const refuse = (status: number, error: ApiError): TakeResult => ({ ok: false, status, error });
    const settings = this.effect(effectId)?.message;
    let message: string | undefined;
    if (settings) {
      message = cleanMessage(rawMessage ?? "");
      const problem = messageProblem(message, settings.maxChars);
      if (problem) return refuse(400, { error: "bad_message", message: MESSAGE_PROBLEM_COPY[problem] });
    }
    const request = this.effect(effectId)?.request;
    let trackId: string | undefined;
    if (request) {
      if (!rawTrackId || !request.tracks.some((t) => t.id === rawTrackId)) return refuse(400, { error: "bad_track", message: rawTrackId ? "That song isn't on the streamer's list" : "Pick a song first" });
      trackId = rawTrackId;
    }
    const check = (): TakeResult | null => {
      const paused = this.paused;
      if (paused || !this.hello) return refuse(503, { error: "paused", paused: paused ?? "agent_offline" });
      const effect = this.hello.effects.find((e) => e.id === effectId);
      if (!effect) return refuse(404, { error: "unknown_effect" });
      // The streamer changed the price since the page showed it: no invoice at a price the viewer didn't see.
      if (shownPrice !== undefined && shownPrice !== effect.price) return refuse(409, { error: "price_changed", message: "The streamer just changed this effect's price" });
      if (this.unavailable.has(effectId)) return refuse(409, { error: "unavailable" });
      const readyAt = this.readyAt.get(effectId) ?? 0;
      const now = this.now();
      if (readyAt > now) return refuse(409, { error: "cooldown", retryAfterMs: readyAt - now });
      const viewerWait = this.viewerWait(effect, viewer);
      if (viewerWait !== 0) return refuse(429, { error: "viewer_limit", ...(viewerWait !== null ? { retryAfterMs: viewerWait } : {}) });
      if (this.openCount(viewer) >= this.limits.maxOpenPerViewer) return refuse(429, { error: "too_many_open" });
      if (this.caps) {
        if (this.hello.asset.kind !== "ckb") {
          this.caps.counters.refusedAsset++;
          return refuse(409, { error: "unavailable", message: "This hub takes real money in CKB only" });
        }
        const price = BigInt(effect.price);
        const no = this.caps.check(this.slug, viewer, price, hubFee(price, this.limits.feeMillionths));
        if (no) return refuse(no.error === "spend_cap" ? 429 : 409, no);
      }
      return null;
    };
    const refused = check();
    if (refused) return refused;

    let inv = this.pop(effectId);
    if (!inv) {
      inv = await this.wait(effectId);
      if (!inv) {
        // Paused, or the streamer removed the effect, while this tap waited: say which.
        const late = check();
        if (late) return late;
        this.counters.starved++;
        return refuse(503, { error: "busy", retryAfterMs: 1000 });
      }
      // Things may have changed while we waited (another tap of this viewer, a pause, a cooldown).
      const late = check();
      if (late) {
        this.pools.get(effectId)?.unshift(inv);
        return late;
      }
    }

    const effect = this.hello!.effects.find((e) => e.id === effectId)!;
    if (this.caps) {
      // Checked above; held now, in case another tap of this viewer's got in while this one waited.
      const price = BigInt(effect.price);
      const no = this.caps.hold(inv.hash, this.slug, viewer, price, hubFee(price, this.limits.feeMillionths));
      if (no) {
        this.pools.get(effectId)?.unshift(inv);
        return refuse(no.error === "spend_cap" ? 429 : 409, no);
      }
    }
    this.handed.set(inv.hash, { effectId, viewer, expiresAt: inv.expiresAt, amount: effect.price, ...(trackId !== undefined ? { trackId } : {}) });
    const open = this.openByViewer.get(viewer) ?? new Set<string>();
    open.add(inv.hash);
    this.openByViewer.set(viewer, open);
    this.counters.handed++;
    // A name only from a chat account the viewer proved with a claim code, and only on a tap that proved it is theirs (index.ts).
    this.send?.({ type: "handed", hash: inv.hash, effectId, viewer, ...(viewerName ? { viewerName, ...(namePlatform ? { namePlatform } : {}) } : {}), ...(message !== undefined ? { message } : {}), ...(trackId !== undefined ? { trackId } : {}) });
    return {
      ok: true,
      grant: {
        hash: inv.hash,
        invoice: inv.invoice,
        effectId,
        amount: effect.price,
        fee: hubFee(BigInt(effect.price), this.limits.feeMillionths).toString(),
        expiresAt: inv.expiresAt,
      },
    };
  }

  status(hash: string): TapStatus | null {
    const outcome = this.outcomes.get(hash);
    if (outcome) return outcome.status;
    return this.waiting.get(hash)?.status ?? (this.handed.has(hash) ? { state: "handed" } : null);
  }

  /** The viewer gave up on an unpaid tap. False if this session never handed out `hash`. */
  abandon(hash: string): boolean {
    const h = this.handed.get(hash);
    if (!h) return false;
    if (h.abandoned || this.outcomes.has(hash)) return true;
    h.abandoned = true;
    this.counters.abandoned++;
    this.caps?.release(hash);
    this.close(hash);
    this.send?.({ type: "abandoned", hash });
    return true;
  }

  // ---- Housekeeping -----------------------------------------------------------------------------

  prune(): void {
    this.goals?.prune();
    const now = this.now();
    for (const [hash, h] of this.handed)
      if (h.expiresAt + EXPIRED_GRACE_MS < now && !this.waiting.has(hash)) {
        this.close(hash);
        this.handed.delete(hash);
        // Never paid, or its end never reached the relay: either way it no longer holds a share of the caps.
        this.caps?.release(hash);
      }
    for (const [hash, o] of this.outcomes) if (o.at + OUTCOME_TTL_MS < now) this.outcomes.delete(hash);
    for (const [hash, w] of this.waiting) if (w.keepUntil < now) this.waiting.delete(hash);
    for (const [effectId, at] of this.readyAt) if (at <= now) this.readyAt.delete(effectId);
    for (const [key, times] of this.firedBy) {
      const windowMs = this.effect(key.slice(0, key.indexOf(" ")))?.viewerLimit?.windowMs ?? 0;
      const kept = times.filter((t) => t > now - windowMs);
      if (kept.length) this.firedBy.set(key, kept);
      else this.firedBy.delete(key);
    }
    for (const [effectId, pool] of this.pools)
      this.pools.set(
        effectId,
        pool.filter((p) => p.expiresAt - now >= this.limits.minInvoiceLifeMs),
      );
  }

  stats() {
    const pools: Record<string, number> = {};
    for (const [effectId, pool] of this.pools) pools[effectId] = pool.length;
    return { online: this.online, paused: this.paused, pools, remembered: this.handed.size, viewersWithOpenTaps: this.openByViewer.size, ...this.counters };
  }
}
