import type { ApiError, RealMoneyCaps } from "@crowdcue/protocol";
import type { RelayConfig } from "./config.js";
import type { RelayStore } from "./store.js";

/**
 * Real-money caps (config `realMoney`, required on mainnet).
 *
 * Each tap or pledge the relay hands out is held against two daily caps until it ends: the viewer's
 * wallet (price plus the hub's fee, what leaves their channel) and the streamer (the price). One that
 * fires or settles is spent; one that is released, abandoned or never paid gives its share back. The
 * day is the UTC day. Spent amounts are kept in the relay's store, so a restart doesn't reset them;
 * holds live in memory, so taps in flight across a restart aren't counted (a few at most).
 */
export interface Caps {
  maxChannel: bigint;
  maxPrice: bigint;
  perViewerPerDay: bigint;
  perStreamerPerDay: bigint;
}

interface Hold {
  slug: string;
  viewer: string;
  /** What leaves the viewer's channel: price plus fee. */
  paid: bigint;
  /** What the streamer takes: the price. */
  taken: bigint;
}

/** Midnight UTC after `t`: when the day's caps start again. */
export function nextUtcMidnight(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** Shannons as CKB for people: "60 CKB", "0.5 CKB". */
export function ckbText(shannons: bigint): string {
  const whole = shannons / 100_000_000n;
  const frac = (shannons % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} CKB`;
}

export class SpendCaps {
  private readonly holds = new Map<string, Hold>();
  readonly counters = { held: 0, spent: 0, released: 0, refusedViewer: 0, refusedStreamer: 0, refusedPrice: 0, refusedAsset: 0 };

  constructor(
    readonly caps: Caps,
    private readonly store: RelayStore,
    private readonly now: () => number = Date.now,
  ) {}

  static from(config: NonNullable<RelayConfig["realMoney"]>, store: RelayStore, now?: () => number): SpendCaps {
    return new SpendCaps({ maxChannel: BigInt(config.maxChannel), maxPrice: BigInt(config.maxPrice), perViewerPerDay: BigInt(config.perViewerPerDay), perStreamerPerDay: BigInt(config.perStreamerPerDay) }, store, now);
  }

  /** As the pay page shows them. */
  info(): RealMoneyCaps {
    const c = this.caps;
    return { maxChannel: c.maxChannel.toString(), maxPrice: c.maxPrice.toString(), perViewerPerDay: c.perViewerPerDay.toString(), perStreamerPerDay: c.perStreamerPerDay.toString() };
  }

  private heldBy(pick: (h: Hold) => boolean, amount: (h: Hold) => bigint): bigint {
    let sum = 0n;
    for (const h of this.holds.values()) if (pick(h)) sum += amount(h);
    return sum;
  }

  /** Spent today by this viewer's wallet, and held for it in taps and pledges that haven't ended. */
  viewerToday(viewer: string): { spent: bigint; held: bigint } {
    return { spent: this.store.spentToday(viewer), held: this.heldBy((h) => h.viewer === viewer, (h) => h.paid) };
  }

  /** Taken today by this streamer, and held for them. */
  streamerToday(slug: string): { taken: bigint; held: bigint; resetsAt: number } {
    return { taken: this.store.takenToday(slug), held: this.heldBy((h) => h.slug === slug, (h) => h.taken), resetsAt: nextUtcMidnight(this.now()) };
  }

  /** Why a payment of `amount` (the hub's `fee` on top) can't be handed out now, or null if it can. */
  check(slug: string, viewer: string, amount: bigint, fee: bigint): ApiError | null {
    if (amount > this.caps.maxPrice) {
      this.counters.refusedPrice++;
      return { error: "unavailable", message: `Above this hub's limit of ${ckbText(this.caps.maxPrice)} a tap` };
    }
    const retryAfterMs = nextUtcMidnight(this.now()) - this.now();
    const v = this.viewerToday(viewer);
    if (v.spent + v.held + amount + fee > this.caps.perViewerPerDay) {
      this.counters.refusedViewer++;
      return { error: "spend_cap", cap: "viewer", retryAfterMs, message: `This wallet may spend ${ckbText(this.caps.perViewerPerDay)} a day here, and has ${ckbText(v.spent + v.held)} of it spent or held` };
    }
    const st = this.streamerToday(slug);
    if (st.taken + st.held + amount > this.caps.perStreamerPerDay) {
      this.counters.refusedStreamer++;
      return { error: "spend_cap", cap: "streamer", retryAfterMs, message: `This stream has taken its ${ckbText(this.caps.perStreamerPerDay)} for today` };
    }
    return null;
  }

  /** The same check, then holds the amount against both caps until `spent` or `release` says how it ended. */
  hold(hash: string, slug: string, viewer: string, amount: bigint, fee: bigint): ApiError | null {
    if (this.holds.has(hash)) return null;
    const no = this.check(slug, viewer, amount, fee);
    if (no) return no;
    this.holds.set(hash, { slug, viewer, paid: amount + fee, taken: amount });
    this.counters.held++;
    return null;
  }

  /** It fired, or the pledge settled: the amount counts as spent today. */
  spent(hash: string): void {
    const h = this.holds.get(hash);
    if (!h) return;
    this.holds.delete(hash);
    this.store.addSpend(h.viewer, h.slug, h.paid, h.taken);
    this.counters.spent++;
  }

  /** Released, abandoned or never paid: it gives its share back. */
  release(hash: string): void {
    if (this.holds.delete(hash)) this.counters.released++;
  }

  stats() {
    const day = this.store.spendTotals();
    return { ...this.info(), today: { spent: day.spent.toString(), taken: day.taken.toString(), wallets: day.wallets, resetsAt: nextUtcMidnight(this.now()) }, holds: this.holds.size, ...this.counters };
  }
}
