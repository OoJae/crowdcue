import type { PledgeReleaseReason, ReleaseReason } from "@crowdcue/protocol";

/** Where receipts and pinned streamer keys are kept. `localStorage` fits as it is. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function memoryStore(): KeyValueStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

/** Why a tap cost nothing. */
export type NotCharged =
  /** The streamer's side released the payment. */
  | { kind: "released"; reason: ReleaseReason | null }
  /** A pledge the streamer's side released: the goal missed, another option won, and so on. */
  | { kind: "pledge_released"; reason: PledgeReleaseReason | null }
  /**
   * The relay didn't hand out an invoice. `message` is the relay's own words, when it gave some (a message
   * that can't be sent says why); `cap`, which real-money cap a spend_cap refusal hit.
   */
  | { kind: "refused"; error: string; paused?: string; retryAfterMs?: number; message?: string; cap?: "viewer" | "streamer" }
  /** The invoice failed this page's own checks, so it was never paid. */
  | { kind: "rejected"; problems: string[] }
  /** No route to the streamer through the hub, after retries. */
  | { kind: "unroutable"; detail: string; shortBy?: string }
  /** The payment failed for another reason. */
  | { kind: "failed"; detail: string };

export type TapPhase =
  /** Asking the relay for an invoice and checking it. */
  | "requesting"
  /** Payment sent; not yet known to be held. */
  | "paying"
  /** The money is locked on the way to the streamer, waiting for the effect to fire (a pledge: for the goal to end). */
  | "held"
  /** The effect fired and the viewer was charged (a pledge: the goal hit or the option won, and it was charged). */
  | "fired"
  /** Nothing was charged. */
  | "not_charged";

/** One tap or pledge, as the pay page shows it and as it is kept. */
export interface TapRecord {
  /** Local id, unique per page load; the hash is only known once the relay answers. */
  id: string;
  slug: string;
  streamerKey: string;
  /** For a pledge: the goal's id and title. */
  effectId: string;
  effectName: string;
  phase: TapPhase;
  startedAt: number;
  endedAt?: number;
  hash?: string;
  /** What the streamer gets and what the hub takes, in the asset's smallest unit. */
  amount?: string;
  fee?: string;
  symbol: string;
  decimals: number;
  /** The receipt: sha256(preimage) is the hash, and only a paid invoice reveals it. */
  preimage?: string;
  why?: NotCharged;
  /** How many times the payment was sent (more than 1 means a route wasn't found at first). */
  attempts?: number;
  /** The hub connection was refreshed for this tap, to clear the node's memory of a failed route. */
  refreshed?: boolean;
  /** Still held after longer than an effect normally takes. */
  slow?: boolean;
  /** A message read out on stream: the text, as sent. Kept only on this device. */
  message?: string;
  /** A song request: the song picked from the streamer's list. */
  track?: { id: string; title: string; artist?: string };
  /** A message's or song's money may be held this long from the start: the streamer's review, its turn, then reading or playing it. */
  followMs?: number;
  /** A paid message or song waiting for the streamer's review (until when), or for its turn (how many are ahead). */
  waiting?: { stage: "review" | "queue"; until?: number; ahead?: number };
  /**
   * A free tap: the hub paid the streamer, not this viewer. `amount` is what the effect costs,
   * there is no fee and no preimage, and the relay (not this viewer's node) says how it ended.
   */
  sponsored?: boolean;
  /**
   * A pledge to a goal or vote. It stays held until the goal ends, then is charged (phase
   * `fired`) only if the goal hit or the option won and the reward effect fired.
   */
  goalId?: string;
  optionId?: string;
  optionLabel?: string;
  goalEndsAt?: number;
}

const RECEIPTS_KEY = "crowdcue.taps.v1";
const PINS_KEY = "crowdcue.pins.v1";
const MAX_KEPT = 500;

const read = <T>(store: KeyValueStore, key: string, fallback: T): T => {
  try {
    const raw = store.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};

/** Taps that reached a payment (anything with a hash), newest first. */
export class Receipts {
  private list: TapRecord[];

  constructor(private readonly store: KeyValueStore) {
    this.list = read<TapRecord[]>(store, RECEIPTS_KEY, []);
  }

  all(): TapRecord[] {
    return [...this.list];
  }

  /** The viewer's own payments that were sent and whose end this page hasn't seen yet. */
  pending(): TapRecord[] {
    return this.list.filter((t) => !t.sponsored && (t.phase === "paying" || t.phase === "held"));
  }

  /** Free taps whose end this page hasn't seen yet. */
  pendingSponsored(): TapRecord[] {
    return this.list.filter((t) => t.sponsored && t.phase === "held");
  }

  /** Pledges whose goal hasn't ended yet, as this page last saw them. */
  pendingPledges(): TapRecord[] {
    return this.list.filter((t) => t.goalId && (t.phase === "paying" || t.phase === "held"));
  }

  /** What is locked in pledges right now, fees included: charged only if their goals hit. */
  heldInGoals(symbol: string): bigint {
    let total = 0n;
    for (const t of this.pendingPledges()) if (t.symbol === symbol) total += BigInt(t.amount ?? "0") + BigInt(t.fee ?? "0");
    return total;
  }

  /** What the viewer has paid in fired taps and charged pledges, fees included, in the smallest unit of `symbol`. */
  spent(symbol: string): bigint {
    let total = 0n;
    for (const t of this.list) if (!t.sponsored && t.phase === "fired" && t.symbol === symbol) total += BigInt(t.amount ?? "0") + BigInt(t.fee ?? "0");
    return total;
  }

  save(tap: TapRecord): void {
    if (!tap.hash) return;
    const i = this.list.findIndex((t) => t.hash === tap.hash);
    if (i >= 0) this.list[i] = { ...tap };
    else this.list.unshift({ ...tap });
    if (this.list.length > MAX_KEPT) {
      // Never drop a payment that is still in flight.
      const keep = this.list.filter((t, n) => n < MAX_KEPT || t.phase === "paying" || t.phase === "held");
      this.list = keep;
    }
    try {
      this.store.setItem(RECEIPTS_KEY, JSON.stringify(this.list));
    } catch {
      // Storage full or blocked: the receipts stay in memory for this page load.
    }
  }

  /** Fired taps and charged pledges as rows for a CSV or JSON download. For a pledge, `effectId` is the goal. */
  export(): Array<Pick<TapRecord, "hash" | "preimage" | "slug" | "streamerKey" | "effectId" | "effectName" | "amount" | "fee" | "symbol" | "decimals"> & { kind: "tap" | "pledge"; option?: string; firedAt: string }> {
    return this.list
      .filter((t) => t.phase === "fired" && !t.sponsored)
      .map((t) => ({ kind: t.goalId ? ("pledge" as const) : ("tap" as const), hash: t.hash, preimage: t.preimage, slug: t.slug, streamerKey: t.streamerKey, effectId: t.effectId, effectName: t.effectName, option: t.optionId, amount: t.amount, fee: t.fee, symbol: t.symbol, decimals: t.decimals, firedAt: new Date(t.endedAt ?? t.startedAt).toISOString() }));
  }
}

/**
 * The node key first seen for each streamer. The relay tells the page which node a streamer's
 * invoices must pay; remembering the first answer means a relay that later names another node is
 * noticed instead of obeyed.
 */
export class Pins {
  constructor(private readonly store: KeyValueStore) {}

  get(slug: string): string | null {
    return read<Record<string, string>>(this.store, PINS_KEY, {})[slug] ?? null;
  }

  set(slug: string, nodePubkey: string): void {
    const pins = read<Record<string, string>>(this.store, PINS_KEY, {});
    pins[slug] = nodePubkey;
    try {
      this.store.setItem(PINS_KEY, JSON.stringify(pins));
    } catch {
      // Without storage the pin lasts for this page load only (the caller keeps it in memory).
    }
  }
}
