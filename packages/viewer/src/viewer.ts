import { CROWDCUE, type FiberRpc, type Hex, type PaymentResult, bytesToHex, fromHex, hexToBytes, toHex } from "@crowdcue/fiber-rpc";
import { type GoalView, type HubInfo, MESSAGE_PROBLEM_COPY, PAUSE_COPY, PLEDGE_RELEASE_COPY, type PauseReason, RELEASE_COPY, type StreamerInfo, cleanMessage, lineHoldMs, messageProblem } from "@crowdcue/protocol";
import type { RelaySession } from "./account.js";
import { type ChannelAsset, channelAssetOf, hubChannel, inChannelAsset } from "./channel.js";
import { checkGrant, checkPledgeGrant } from "./checks.js";
import { type RelayClient, RelayError } from "./relay-client.js";
import { type KeyValueStore, type NotCharged, Pins, Receipts, type TapRecord, memoryStore } from "./store.js";

/** A payment that found no route is sent again: 200 ms x attempt, up to this many retries (spike 11, finding 2). */
const MAX_ROUTE_RETRIES = 5;
const ROUTE_RETRY_MS = 200;
/** A channel being re-established after a reconnect is waited for this often, up to this many times (10 s). */
const GAP_WAIT_MS = 500;
const MAX_GAP_WAITS = 20;
/** The hub connection is not refreshed more often than this, however many taps ask. */
const MIN_REFRESH_GAP_MS = 5000;
/** A pledge is followed until this long after its goal ends: the streamer's side counts, fires the reward and settles in under a minute. */
const PLEDGE_CLOSE_MARGIN_MS = 5 * 60_000;
/** The relay refuses pledges in a goal's last 3 s, so the page doesn't ask. */
const MIN_PLEDGE_LEFT_MS = 3000;
/** A message or song is followed this much longer than its money may be held (`lineHoldMs`): the streamer's side ends it first. */
const LINE_MARGIN_MS = 60_000;
/** While a message or song waits, the relay is asked where it stands this often. */
const WAITING_POLL_MS = 1500;

export interface ViewerOptions {
  /**
   * The viewer's own node: fiber-js in a browser, fnn in tests. May come later (`attach`): free
   * taps need no node, so a page can run them while its node is still starting.
   */
  rpc?: FiberRpc;
  relay: RelayClient;
  store?: KeyValueStore;
  /** A tap still held after this long is shown as "Checking…". An effect normally ends within 10 s. */
  slowAfterMs?: number;
  /** `tap()` returns after this long even if the payment is still held; `resume()` picks it up later. */
  waitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type PinState = { status: "new" | "same"; key: string } | { status: "changed"; key: string; offered: string };

/**
 * Did the payment end without a route, so that sending it again may work?
 *
 *  - `no path found`: the node had no usable route when it looked (a channel still coming up, or
 *    every slot taken).
 *  - `max_fee_amount is too low for trampoline routing … current_fee=0`: in fnn 0.10.1 a trampoline
 *    payment cannot survive the node's own retry. `resend_payment_attempt` rebuilds the route with
 *    `remain_fee_amount()`, which still counts the attempt being retried, and a trampoline attempt
 *    carries the whole fee budget, so the budget left is 0. Whatever made the first attempt fail
 *    (the channel's in-flight limit, a hub that couldn't forward just then) is lost behind this
 *    message. `current_fee=0` tells it apart from a fee that really is too low, which shows our fee.
 *
 * Either way the payment is over with nothing in flight, and the invoice is still unpaid.
 */
const isRetryBudgetBug = (text: string | null | undefined) => /too low for trampoline routing.*\bcurrent_fee=0\b/i.test(text ?? "");
const isNoRoute = (text: string | null | undefined) => /no path found/i.test(text ?? "") || isRetryBudgetBug(text);
/**
 * fnn says its channel can send nothing. Right after a reconnect that is the channel being
 * re-established, which takes a moment longer than the peer connection (native e2e, overload step):
 * worth sending again, when this node's own balance covers the payment.
 */
const isLiquidityGap = (text: string | null | undefined) => /max outbound liquidity 0(?!\d)/i.test(text ?? "");
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function sha256Hex(bytes: Uint8Array): Promise<Hex> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}

/** Is `preimage` the receipt for `hash`? Anyone can check this; only a paid invoice reveals the preimage. */
export async function verifyReceipt(hash: string, preimage: string): Promise<boolean> {
  try {
    return (await sha256Hex(hexToBytes(preimage))) === hash.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * The viewer's side of Crowdcue. One instance per page.
 *
 * `tap()` asks the relay for an invoice, checks it against what the page showed and the streamer's
 * pinned node key, pays it through the hub, and follows the payment on the viewer's own node until
 * it is charged (the effect fired) or released (it didn't). The viewer's node is the only
 * authority on whether money moved; the relay is asked only for the reason.
 */
export class Viewer {
  readonly receipts: Receipts;
  private readonly pins: Pins;
  private readonly memoryPins = new Map<string, string>();
  private readonly slowAfterMs: number;
  private readonly waitMs: number;
  private pubkeyCache: string | null = null;
  private seq = 0;
  private readonly following = new Set<string>();
  private refreshing: Promise<boolean> | null = null;
  private refreshedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly d: ViewerOptions) {
    this.node = d.rpc ?? null;
    const store = d.store ?? memoryStore();
    this.receipts = new Receipts(store);
    this.pins = new Pins(store);
    this.slowAfterMs = d.slowAfterMs ?? 15_000;
    this.waitMs = d.waitMs ?? 90_000;
  }

  private node: FiberRpc | null;

  /** The viewer's node, once it runs. */
  attach(rpc: FiberRpc): void {
    this.node = rpc;
    this.pubkeyCache = null;
  }

  private get rpc(): FiberRpc {
    if (!this.node) throw new Error("the wallet isn't running yet");
    return this.node;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private sleep(ms: number): Promise<void> {
    return this.d.sleep ? this.d.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  async pubkey(): Promise<string> {
    this.pubkeyCache ??= (await this.rpc.nodeInfo()).pubkey;
    return this.pubkeyCache;
  }

  // ---- Streamer and pinned key ------------------------------------------------------------------

  /** The streamer's page data, and whether its node key is the one this viewer saw first. */
  async streamer(slug: string): Promise<{ info: StreamerInfo; pin: PinState }> {
    const info = await this.d.relay.streamer(slug);
    return { info, pin: this.pin(info) };
  }

  pin(info: Pick<StreamerInfo, "slug" | "nodePubkey">): PinState {
    const known = this.memoryPins.get(info.slug) ?? this.pins.get(info.slug);
    if (!known) {
      this.trustKey(info.slug, info.nodePubkey);
      return { status: "new", key: info.nodePubkey };
    }
    return known === info.nodePubkey ? { status: "same", key: known } : { status: "changed", key: known, offered: info.nodePubkey };
  }

  /** The viewer accepts a streamer's new node key (after being asked). */
  trustKey(slug: string, nodePubkey: string): void {
    this.memoryPins.set(slug, nodePubkey);
    this.pins.set(slug, nodePubkey);
  }

  // ---- Tapping ----------------------------------------------------------------------------------

  /**
   * One tap. Resolves when the tap ended, or after `waitMs` if the payment is still held.
   * `onUpdate` gets a copy of the record at every change.
   */
  async tap(info: StreamerInfo, effectId: string, onUpdate: (tap: TapRecord) => void = () => undefined, opts: { message?: string; trackId?: string; /** The viewer's session token (RelaySession.freshToken), so the tap carries their linked chat name. */ token?: string | null } = {}): Promise<TapRecord> {
    const effect = info.effects.find((e) => e.id === effectId);
    const text = effect?.message ? cleanMessage(opts.message ?? "") : undefined;
    const song = effect?.request?.tracks.find((t) => t.id === opts.trackId);
    const holdMs = effect ? lineHoldMs(effect, song) : null;
    const tap: TapRecord = {
      id: `t${this.now().toString(36)}-${++this.seq}`,
      slug: info.slug,
      streamerKey: info.nodePubkey,
      effectId,
      effectName: effect?.name ?? effectId,
      phase: "requesting",
      startedAt: this.now(),
      symbol: info.asset.symbol,
      decimals: info.asset.decimals,
      ...(text !== undefined ? { message: text } : {}),
      ...(song ? { track: { id: song.id, title: song.title, ...(song.artist ? { artist: song.artist } : {}) } } : {}),
      ...(holdMs !== null ? { followMs: holdMs + LINE_MARGIN_MS } : {}),
    };
    const emit = () => {
      this.receipts.save(tap);
      onUpdate({ ...tap });
    };
    const notCharged = (why: NotCharged): TapRecord => {
      tap.phase = "not_charged";
      tap.why = why;
      tap.endedAt = this.now();
      emit();
      return { ...tap };
    };
    emit();
    if (!effect) return notCharged({ kind: "refused", error: "unknown_effect" });
    // A message read out on stream: checked here the way the relay checks it, so a bad one costs no round trip.
    if (effect.message) {
      const problem = messageProblem(text ?? "", effect.message.maxChars);
      if (problem) return notCharged({ kind: "refused", error: "bad_message", message: MESSAGE_PROBLEM_COPY[problem] });
    }
    // A song request needs a song from the streamer's list.
    if (effect.request && !song) return notCharged({ kind: "refused", error: "bad_track", message: opts.trackId ? "That song isn't on the streamer's list" : "Pick a song first" });

    const pin = this.pin(info);
    if (pin.status === "changed") return notCharged({ kind: "rejected", problems: ["this streamer's node key changed since you first paid them"] });
    tap.streamerKey = pin.key;

    // 1. One invoice from the relay.
    let grant: Awaited<ReturnType<RelayClient["tap"]>>;
    try {
      grant = await this.d.relay.tap(info.slug, { effectId, viewer: await this.pubkey(), price: effect.price, ...(tap.message ? { message: tap.message } : {}), ...(tap.track ? { trackId: tap.track.id } : {}) }, opts.token ?? undefined);
    } catch (e) {
      if (e instanceof RelayError) return notCharged(refusal(e));
      return notCharged({ kind: "refused", error: "internal" });
    }
    tap.hash = grant.hash;
    tap.amount = grant.amount;
    tap.fee = grant.fee;
    const giveUp = (why: NotCharged) => {
      // Tell the streamer's side to cancel the invoice, so nothing can fire on a late payment.
      this.abandonFor(tap);
      return notCharged(why);
    };

    // 2. Check it with this node, against what the page showed.
    let problems: string[];
    try {
      const { invoice } = await this.rpc.parseInvoice(grant.invoice);
      problems = checkGrant({ grant, invoice, streamerKey: pin.key, effect, info, now: this.now() });
    } catch (e) {
      problems = [`this wallet couldn't read the invoice (${errorText(e)})`];
    }
    if (problems.length) return giveUp({ kind: "rejected", problems });

    return this.send(tap, grant, info, emit, giveUp);
  }

  /**
   * Pays a checked invoice through the hub and follows the payment until it ends, or until the wait
   * for it runs out. Taps and pledges both come here; the record says which (`goalId`).
   */
  private async send(tap: TapRecord, grant: { hash: string; invoice: string; amount: string; fee: string }, info: StreamerInfo, emit: () => void, giveUp: (why: NotCharged) => TapRecord): Promise<TapRecord> {
    // Pay through the hub. In trampoline mode the fee is paid in full, so it is exactly the published rate.
    tap.phase = "paying";
    emit();
    const pay = () =>
      this.rpc.sendPayment({
        invoice: grant.invoice,
        trampoline_hops: [info.hub.pubkey],
        max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
        max_fee_amount: toHex(BigInt(grant.fee)),
        tlc_expiry_limit: CROWDCUE.TRAMPOLINE_TLC_EXPIRY_LIMIT,
      });
    const unroutable = async (detail: string) => {
      const total = BigInt(grant.amount) + BigInt(grant.fee);
      const spendable = await this.spendable(info.hub.pubkey, channelAssetOf(info.asset)).catch(() => null);
      return giveUp({ kind: "unroutable", detail, ...(spendable !== null && spendable < total ? { shortBy: (total - spendable).toString() } : {}) });
    };

    // Before sending again after "no route": either make the node forget its channel's history, or wait a little.
    let refreshed = false;
    const beforeResend = async (attempt: number, detail: string) => {
      // `no path found` right after a channel comes up clears by itself, so that gets two plain retries first.
      if (!refreshed && (attempt >= 2 || isRetryBudgetBug(detail)) && (await this.forgetHubHistory(info.hub, BigInt(grant.amount) + BigInt(grant.fee), channelAssetOf(info.asset)))) {
        refreshed = true;
        tap.refreshed = true;
        return;
      }
      await this.sleep(ROUTE_RETRY_MS * (attempt + 1));
    };

    const total = BigInt(grant.amount) + BigInt(grant.fee);
    // Sends that met a channel being re-established. They have their own allowance, so they don't
    // use up the retries for "no route".
    let gapWaits = 0;
    /** Waits as the error calls for and says true, or says false when it is time to stop. */
    const again = async (attempt: number, text: string | null | undefined): Promise<boolean> => {
      if (isNoRoute(text)) {
        const tries = attempt - gapWaits;
        if (tries >= MAX_ROUTE_RETRIES) return false;
        await beforeResend(tries, text ?? "");
        return true;
      }
      if (isLiquidityGap(text) && gapWaits < MAX_GAP_WAITS && (await this.spendable(info.hub.pubkey, channelAssetOf(info.asset)).catch(() => 0n)) >= total) {
        gapWaits++;
        await this.sleep(GAP_WAIT_MS);
        return true;
      }
      return false;
    };

    for (let attempt = 0; ; attempt++) {
      let sendError: string | null = null;
      tap.attempts = attempt + 1;
      try {
        await pay();
      } catch (e) {
        sendError = errorText(e);
      }
      if (sendError !== null) {
        if (await again(attempt, sendError)) continue;
        if (isNoRoute(sendError)) return unroutable(sendError);
        // Anything else: the call may or may not have started a payment. Ask the node.
        const started = await this.rpc.getPayment(grant.hash as Hex).catch(() => null);
        if (!started) return giveUp({ kind: "failed", detail: sendError });
      }
      const end = await this.follow(tap, emit);
      if (end === "still_held") return { ...tap };
      if (end.status === "Success") return this.fired(tap, end, emit);
      if (await again(attempt, end.failed_error)) continue;
      return this.failed(tap, end, emit, info.hub.pubkey);
    }
  }

  // ---- Pledging ---------------------------------------------------------------------------------

  /**
   * One pledge to a goal or vote: `amount` to `optionId`, plus the hub's fee. The money stays held
   * in this viewer's channel until the goal ends, then is charged only if the goal hit (a vote:
   * only if this option won) and its reward fired; otherwise it is released. Resolves when that is
   * known, or a few minutes after the goal's end if it still isn't (`resume()` picks it up later).
   * `onUpdate` gets a copy of the record at every change, including when the pledge is held.
   */
  async pledge(info: StreamerInfo, goal: GoalView, optionId: string, amount: bigint | string, onUpdate: (pledge: TapRecord) => void = () => undefined): Promise<TapRecord> {
    const option = goal.options.find((o) => o.id === optionId);
    const value = BigInt(amount);
    const rec: TapRecord = {
      id: `p${this.now().toString(36)}-${++this.seq}`,
      slug: info.slug,
      streamerKey: info.nodePubkey,
      effectId: goal.id,
      effectName: goal.title,
      goalId: goal.id,
      optionId,
      optionLabel: option?.label ?? optionId,
      goalEndsAt: goal.endsAt,
      phase: "requesting",
      startedAt: this.now(),
      amount: value.toString(),
      symbol: info.asset.symbol,
      decimals: info.asset.decimals,
    };
    const emit = () => {
      this.receipts.save(rec);
      onUpdate({ ...rec });
    };
    const notPledged = (why: NotCharged): TapRecord => {
      rec.phase = "not_charged";
      rec.why = why;
      rec.endedAt = this.now();
      emit();
      return { ...rec };
    };
    emit();
    if (!option) return notPledged({ kind: "refused", error: "unknown_option" });
    if (goal.phase !== "open" || goal.endsAt - this.now() < MIN_PLEDGE_LEFT_MS) return notPledged({ kind: "refused", error: "goal_closed" });
    if (value < BigInt(goal.minPledge) || value > BigInt(goal.maxPledge)) return notPledged({ kind: "refused", error: "bad_amount" });

    const pin = this.pin(info);
    if (pin.status === "changed") return notPledged({ kind: "rejected", problems: ["this streamer's node key changed since you first paid them"] });
    rec.streamerKey = pin.key;

    let grant: Awaited<ReturnType<RelayClient["pledge"]>>;
    try {
      grant = await this.d.relay.pledge(info.slug, goal.id, { optionId, amount: value.toString(), viewer: await this.pubkey() });
    } catch (e) {
      if (e instanceof RelayError) return notPledged(refusal(e));
      return notPledged({ kind: "refused", error: "internal" });
    }
    rec.hash = grant.hash;
    rec.fee = grant.fee;
    const giveUp = (why: NotCharged) => {
      this.abandonFor(rec);
      return notPledged(why);
    };

    let problems: string[];
    try {
      const { invoice } = await this.rpc.parseInvoice(grant.invoice);
      problems = checkPledgeGrant({ grant, invoice, streamerKey: pin.key, goal, optionId, amount: value, info, now: this.now() });
    } catch (e) {
      problems = [`this wallet couldn't read the invoice (${errorText(e)})`];
    }
    if (problems.length) return giveUp({ kind: "rejected", problems });
    return this.send(rec, grant, info, emit, giveUp);
  }

  /** Tells the streamer's side to cancel an invoice this page won't pay (or no longer follows). */
  private abandonFor(rec: TapRecord): void {
    if (!rec.hash) return;
    void (rec.goalId ? this.d.relay.abandonPledge(rec.hash) : this.d.relay.abandon(rec.hash)).catch(() => undefined);
  }

  /** How long to follow a payment: an effect ends within seconds, a message once it has been reviewed and read, a pledge once its goal has. */
  private waitFor(rec: TapRecord): number {
    if (rec.followMs) return Math.max(this.waitMs, rec.startedAt + rec.followMs - this.now());
    if (!rec.goalId) return this.waitMs;
    return Math.max(this.waitMs, (rec.goalEndsAt ?? this.now()) + PLEDGE_CLOSE_MARGIN_MS - this.now());
  }

  // ---- Free taps --------------------------------------------------------------------------------

  /**
   * A tap the hub pays for. Nothing of the viewer's moves, so this needs no channel and no node:
   * the relay hands the streamer's invoice to the hub, and says how it ended. The streamer's side
   * still settles only after the effect fired, so a free tap that doesn't fire isn't used up.
   */
  async freeTap(info: StreamerInfo, effectId: string, session: RelaySession, onUpdate: (tap: TapRecord) => void = () => undefined): Promise<TapRecord> {
    const effect = info.effects.find((e) => e.id === effectId);
    const tap: TapRecord = {
      id: `f${this.now().toString(36)}-${++this.seq}`,
      slug: info.slug,
      streamerKey: info.nodePubkey,
      effectId,
      effectName: effect?.name ?? effectId,
      phase: "requesting",
      startedAt: this.now(),
      symbol: info.asset.symbol,
      decimals: info.asset.decimals,
      sponsored: true,
    };
    const emit = () => {
      this.receipts.save(tap);
      onUpdate({ ...tap });
    };
    const end = (why: NotCharged): TapRecord => {
      tap.phase = "not_charged";
      tap.why = why;
      tap.endedAt = this.now();
      delete tap.slow;
      emit();
      return { ...tap };
    };
    emit();
    if (!effect) return end({ kind: "refused", error: "unknown_effect" });
    try {
      const grant = await session.sponsoredTap(info.slug, effectId);
      tap.hash = grant.hash;
      tap.amount = grant.amount;
      tap.fee = "0";
    } catch (e) {
      if (e instanceof RelayError) return end({ kind: "refused", error: e.api.error, ...(e.api.paused ? { paused: e.api.paused } : {}), ...(e.api.retryAfterMs ? { retryAfterMs: e.api.retryAfterMs } : {}) });
      return end({ kind: "refused", error: "internal" });
    }
    // The hub has been asked to pay, and the streamer's side holds the money until the effect fires.
    tap.phase = "held";
    emit();
    return this.followFree(tap, emit);
  }

  /** Asks the relay how a free tap ended, until it says or `waitMs` has passed. */
  private async followFree(tap: TapRecord, emit: () => void): Promise<TapRecord> {
    const hash = tap.hash!;
    this.following.add(hash);
    try {
      const began = this.now();
      let unknown = 0;
      for (;;) {
        const status = await this.d.relay.tapStatus(hash).catch(() => null);
        if (status?.state === "fired" || status?.state === "released" || (status?.state === "unknown" && ++unknown >= 3)) {
          tap.endedAt = this.now();
          delete tap.slow;
          if (status.state === "fired") tap.phase = "fired";
          else {
            tap.phase = "not_charged";
            // `unknown` three times running: the relay restarted and no longer knows this tap.
            tap.why = status.state === "released" ? { kind: "released", reason: status.reason } : { kind: "failed", detail: "the relay lost track of this tap" };
          }
          emit();
          return { ...tap };
        }
        const waited = this.now() - began;
        if (this.now() - tap.startedAt >= this.slowAfterMs && !tap.slow) {
          tap.slow = true;
          emit();
        }
        if (waited >= this.waitMs) return { ...tap };
        await this.sleep(waited < 3000 ? 150 : waited < 15_000 ? 500 : 2000);
      }
    } finally {
      this.following.delete(hash);
    }
  }

  /**
   * Makes this node forget what it has learnt about its channel to the hub, by dropping the
   * connection and dialling again. Resolves true if it did.
   *
   * fnn keeps a success/failure history per channel and refuses to route an amount it believes
   * will fail. One failed payment of amount A on the viewer's only channel (it took one payment
   * too many at once, say) makes the node answer `no path found` for every amount above A: for
   * 20 minutes outright, then for amounts above 2A, 3A… as the memory decays over hours. A node
   * with one channel has nothing else to try, so the pricier effects would be dead for the rest
   * of the stream. fnn drops a channel's history when the channel is re-established, which a
   * reconnect does in well under a second.
   *
   * Only done when the node has no reason of its own to find no route: the channel is ready, the
   * balance covers the payment, and no other payment is in flight (a payment in flight keeps
   * its place across a reconnect, but there is no need to test that with a viewer's money).
   */
  private async forgetHubHistory(hub: HubInfo, total: bigint, asset: ChannelAsset): Promise<boolean> {
    if (this.refreshing) return this.refreshing;
    if (this.now() - this.refreshedAt < MIN_REFRESH_GAP_MS) return false;
    const rpc = this.rpc;
    const run = async (): Promise<boolean> => {
      const channel = await hubChannel(rpc, hub.pubkey, asset);
      if (channel.state !== "ready" || channel.held > 0n || (await this.spendable(hub.pubkey, asset)) < total) return false;
      const connected = async () => (await rpc.listPeers()).find((p) => p.pubkey === hub.pubkey);
      const peer = await connected();
      // Not connected: the node has no route for that reason, and dialling is the pay page's job.
      if (!peer) return false;
      const wait = async (until: () => Promise<unknown>, ms: number) => {
        for (const end = this.now() + ms; !(await until().catch(() => false)) && this.now() < end; ) await this.sleep(25);
      };
      await rpc.disconnectPeer(hub.pubkey);
      await wait(async () => !(await connected()), 2000);
      // The address this node reached the hub at before; the published one if that fails.
      await rpc.connectPeer({ address: peer.address }).catch(() => rpc.connectPeer({ address: hub.address }).catch(() => undefined));
      await wait(connected, 10_000);
      this.refreshedAt = this.now();
      return true;
    };
    this.refreshing = run()
      .catch(() => false)
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** Polls this node until the payment ends, or until the wait for it (`waitFor`) has passed. */
  private async follow(tap: TapRecord, emit: () => void): Promise<PaymentResult | "still_held"> {
    const hash = tap.hash as Hex;
    const waitMs = this.waitFor(tap);
    this.following.add(hash);
    try {
      const began = this.now();
      let askedAt = Number.NEGATIVE_INFINITY;
      /** "Slow" counts from here: the start, or for a message or song, the end of its wait for review and its turn. */
      let since = tap.startedAt;
      for (;;) {
        const p = await this.rpc.getPayment(hash).catch(() => null);
        if (p?.status === "Success" || p?.status === "Failed") return p;
        const waited = this.now() - began;
        // A held message or song may wait minutes for the streamer: ask the relay where it stands, now and then.
        if ((tap.message !== undefined || tap.track) && p && this.now() - askedAt >= WAITING_POLL_MS) {
          askedAt = this.now();
          const s = await this.d.relay.tapStatus(hash).catch(() => null);
          const waiting = s?.state === "waiting" ? { stage: s.stage, ...(s.until !== undefined ? { until: s.until } : {}), ...(s.ahead !== undefined ? { ahead: s.ahead } : {}) } : undefined;
          if (JSON.stringify(waiting) !== JSON.stringify(tap.waiting)) {
            if (waiting) tap.waiting = waiting;
            else {
              delete tap.waiting;
              since = this.now();
            }
            emit();
          }
        }
        // A pledge is meant to stay held until its goal ends, and a message or song while it waits its turn, so neither is "slow".
        const slow = !tap.goalId && !tap.waiting && this.now() - since >= this.slowAfterMs;
        if ((p && tap.phase === "paying") || slow !== !!tap.slow) {
          if (p) tap.phase = "held";
          if (slow) tap.slow = true;
          else delete tap.slow;
          emit();
        }
        if (waited >= waitMs) return "still_held";
        await this.sleep(waited < 2000 ? 50 : waited < 15_000 ? 250 : waited < 60_000 ? 1000 : 2000);
      }
    } finally {
      this.following.delete(hash);
    }
  }

  private async fired(tap: TapRecord, p: PaymentResult, emit: () => void): Promise<TapRecord> {
    tap.phase = "fired";
    tap.endedAt = this.now();
    delete tap.slow;
    delete tap.waiting;
    // What was really paid, from the node rather than the relay.
    tap.fee = fromHex(p.fee).toString();
    const preimage = p.payment_preimage;
    if (preimage && (await verifyReceipt(tap.hash!, preimage))) tap.preimage = preimage;
    emit();
    return { ...tap };
  }

  private async failed(tap: TapRecord, p: PaymentResult, emit: () => void, hubPubkey: string): Promise<TapRecord> {
    const hash = tap.hash!;
    // The payment is over and nothing was charged. The rest is only finding out why.
    let why: NotCharged | null = null;
    for (let i = 0; i < 6 && !why; i++) {
      const status = await this.releasedWhy(tap);
      if (status === "pending") {
        // No outcome at the relay: either it is on its way, or the payment never reached the streamer.
        if (i < 5) await this.sleep(250);
      } else if (status === "other") break;
      else why = status;
    }
    if (!why) {
      const detail = p.failed_error ?? "the payment failed";
      if (/InvoiceCancelled|IncorrectOrUnknownPaymentDetails/i.test(detail)) why = tap.goalId ? { kind: "pledge_released", reason: null } : { kind: "released", reason: null };
      else {
        const total = BigInt(tap.amount ?? "0") + BigInt(tap.fee ?? "0");
        const spendable = await this.spendable(hubPubkey).catch(() => null);
        why = { kind: "unroutable", detail, ...(spendable !== null && spendable < total ? { shortBy: (total - spendable).toString() } : {}) };
        this.abandonFor(tap);
      }
    }
    tap.phase = "not_charged";
    tap.why = why;
    tap.endedAt = this.now();
    delete tap.slow;
    delete tap.waiting;
    emit();
    return { ...tap };
  }

  /** What the relay says about a payment that failed: why it was released, no word yet, or something else. */
  private async releasedWhy(rec: TapRecord): Promise<NotCharged | "pending" | "other"> {
    const hash = rec.hash!;
    if (rec.goalId) {
      const s = await this.d.relay.pledgeStatus(hash).catch(() => null);
      if (s?.state === "released") return { kind: "pledge_released", reason: s.reason };
      return !s || s.state === "unknown" || s.state === "handed" || s.state === "held" ? "pending" : "other";
    }
    const s = await this.d.relay.tapStatus(hash).catch(() => null);
    if (s?.state === "released") return { kind: "released", reason: s.reason };
    return !s || s.state === "unknown" || s.state === "handed" || s.state === "waiting" ? "pending" : "other";
  }

  /**
   * Picks up payments a previous page load (or a `tap()` or `pledge()` that stopped waiting) left
   * in flight. Each one ends as fired (charged) or not charged; the node's own record decides.
   */
  async resume(hubPubkey: string, onUpdate: (tap: TapRecord) => void = () => undefined): Promise<TapRecord[]> {
    const pending = this.receipts.pending().filter((t) => t.hash && !this.following.has(t.hash));
    const free = this.resumeFree(onUpdate);
    const own = Promise.all(
      pending.map(async (saved) => {
        const tap = { ...saved };
        const emit = () => {
          this.receipts.save(tap);
          onUpdate({ ...tap });
        };
        const known = await this.rpc.getPayment(tap.hash as Hex).then(
          () => true,
          (e) => (/not found/i.test(errorText(e)) ? false : null),
        );
        if (known === false) {
          // The page stopped between getting the invoice and sending the payment.
          tap.phase = "not_charged";
          tap.why = { kind: "failed", detail: "the payment was never sent" };
          tap.endedAt = this.now();
          emit();
          this.abandonFor(tap);
          return { ...tap };
        }
        const end = await this.follow(tap, emit);
        if (end === "still_held") return { ...tap };
        return end.status === "Success" ? this.fired(tap, end, emit) : this.failed(tap, end, emit, hubPubkey);
      }),
    );
    return [...(await own), ...(await free)];
  }

  /** Free taps a previous page load left unfinished. They need no node, so this can run before one starts. */
  resumeFree(onUpdate: (tap: TapRecord) => void = () => undefined): Promise<TapRecord[]> {
    return Promise.all(
      this.receipts
        .pendingSponsored()
        .filter((t) => t.hash && !this.following.has(t.hash))
        .map((saved) => {
          const tap = { ...saved };
          return this.followFree(tap, () => {
            this.receipts.save(tap);
            onUpdate({ ...tap });
          });
        }),
    );
  }

  /** The most this viewer can send in one payment: the largest balance on a ready channel with the hub, in `asset`. */
  async spendable(hubPubkey: string, asset?: ChannelAsset): Promise<bigint> {
    const channels = await this.rpc.listChannels({ pubkey: hubPubkey });
    let best = 0n;
    for (const c of channels) if (c.state.state_name === "ChannelReady" && inChannelAsset(c, asset) && fromHex(c.local_balance) > best) best = fromHex(c.local_balance);
    return best;
  }
}

/** What a relay refusal says, kept with the tap or pledge it refused. */
function refusal(e: RelayError): Extract<NotCharged, { kind: "refused" }> {
  const a = e.api;
  return { kind: "refused", error: a.error, ...(a.paused ? { paused: a.paused } : {}), ...(a.retryAfterMs ? { retryAfterMs: a.retryAfterMs } : {}), ...(a.message ? { message: a.message } : {}), ...(a.cap ? { cap: a.cap } : {}) };
}

// ---- Words --------------------------------------------------------------------------------------

const REFUSED_COPY: Record<string, string> = {
  cooldown: "That effect is cooling down",
  viewer_limit: "You've had that one as often as the streamer allows for now",
  rate_limited: "Slow down a little",
  too_many_open: "Too many taps are still waiting; give them a moment",
  no_channel: "Your wallet isn't connected to the hub yet",
  unavailable: "That effect isn't available right now",
  busy: "The streamer is busy; try again",
  unknown_effect: "That effect no longer exists",
  price_changed: "The streamer just changed this effect's price; check it and tap again",
  not_found: "This streamer isn't on Crowdcue",
  no_free_taps: "Your free taps are used up",
  sponsor_limit: "Free taps have run out for today",
  too_expensive: "Free taps don't cover that effect",
  unauthorized: "This page couldn't sign in; reload it",
  keys_changed: "Your passkey gave different keys than before",
  goal_closed: "That goal has closed",
  goal_full: "That goal can't take more pledges",
  bad_amount: "That amount isn't allowed for this goal",
  unknown_goal: "That goal no longer exists",
  unknown_option: "That option no longer exists",
  bad_message: "That message can't be sent",
  bad_track: "That song can't be requested",
  spend_cap: "A daily limit on real money is reached",
};

/** One short sentence saying why a tap cost nothing. */
export function whyText(why: NotCharged): string {
  switch (why.kind) {
    case "released":
      return why.reason ? RELEASE_COPY[why.reason] : "The streamer's side released the payment";
    case "pledge_released":
      return why.reason ? PLEDGE_RELEASE_COPY[why.reason] : "The streamer's side released the pledge";
    case "refused":
      if (why.error === "paused") return PAUSE_COPY[(why.paused ?? "agent_offline") as PauseReason] ?? "The streamer isn't taking effects right now";
      if ((why.error === "bad_message" || why.error === "bad_track") && why.message) return why.message;
      // Real-money caps: the relay says whose limit, and how far along it is; it starts again at midnight UTC.
      if (why.error === "spend_cap" && why.message) return `${why.message}. It starts again at midnight UTC`;
      if ((why.error === "unavailable" || why.error === "bad_amount") && why.message?.startsWith("Above this hub's limit")) return why.message;
      return REFUSED_COPY[why.error] ?? "Couldn't reach Crowdcue";
    case "rejected":
      return `This page refused the invoice: ${why.problems[0] ?? "it didn't match"}`;
    case "unroutable":
      return why.shortBy ? "Not enough balance for that effect" : "Couldn't reach the streamer's node";
    case "failed":
      return "The payment didn't go through";
  }
}

/** The line the pay page shows for a tap or a pledge. `now` counts down a message's review. */
export function tapText(tap: Pick<TapRecord, "phase" | "slow" | "why" | "sponsored" | "goalId" | "message" | "track" | "waiting">, now = Date.now()): string {
  if (tap.goalId) return pledgeText(tap);
  if (tap.message !== undefined || tap.track) return messageText(tap, now);
  switch (tap.phase) {
    case "requesting":
    case "paying":
      return "Firing…";
    case "held":
      return tap.slow ? "Checking…" : "Firing…";
    case "fired":
      return tap.sponsored ? "Fired, free" : "Fired";
    case "not_charged":
      // A free tap that was never started (the relay said no) isn't "kept": there was none to keep.
      return tap.sponsored ? (tap.why?.kind === "refused" ? "Didn't fire" : "Didn't fire, free tap kept") : "Didn't fire, not charged";
  }
}

/**
 * The line the pay page shows for a message read out on stream, or a song request. `short`: the
 * same in fewer words, for an effect card's one-line status.
 */
export function messageText(tap: Pick<TapRecord, "phase" | "slow" | "waiting" | "track">, now = Date.now(), short = false): string {
  const song = !!tap.track;
  switch (tap.phase) {
    case "requesting":
    case "paying":
      return "Sending…";
    case "held": {
      const w = tap.waiting;
      if (w?.stage === "review") {
        const left = w.until !== undefined ? Math.max(0, Math.ceil((w.until - now) / 1000)) : null;
        const clock = left === null ? "" : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
        if (short) return clock ? `Awaiting approval · ${clock}` : "Awaiting approval";
        return clock ? `Waiting for the streamer to approve · ${clock} left` : "Waiting for the streamer to approve";
      }
      if (w?.stage === "queue") return w.ahead ? `${short ? "In line" : song ? "In line to be played" : "In line to be read"} · ${w.ahead} ahead` : "Up next";
      return tap.slow ? "Checking…" : song ? "Starting…" : "Reading…";
    }
    case "fired":
      return song ? "Played on stream" : "Read on stream";
    case "not_charged":
      return song ? "Not played, not charged" : "Not read, not charged";
  }
}

/** The line the pay page shows for a pledge. */
export function pledgeText(p: Pick<TapRecord, "phase" | "why">): string {
  switch (p.phase) {
    case "requesting":
    case "paying":
      return "Pledging…";
    case "held":
      return "Held";
    case "fired":
      return "Charged";
    case "not_charged":
      return p.why?.kind === "pledge_released" ? "Released, not charged" : "Not pledged";
  }
}
