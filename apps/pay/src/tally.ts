import type { TapRecord } from "@crowdcue/viewer";

/**
 * What the viewer's paid taps came to: how many fired and what they cost, how many didn't and
 * what stayed in the wallet. Free taps and pledges are left out (a pledge says how it ended on
 * its goal); so are taps in another unit than the stream's.
 */
export interface Tally {
  fired: number;
  charged: bigint;
  missed: number;
  kept: bigint;
}

export function tally(taps: readonly TapRecord[], symbol: string): Tally | null {
  const t: Tally = { fired: 0, charged: 0n, missed: 0, kept: 0n };
  for (const tap of taps) {
    if (tap.sponsored || tap.goalId || tap.symbol !== symbol) continue;
    const total = BigInt(tap.amount ?? "0") + BigInt(tap.fee ?? "0");
    if (tap.phase === "fired") {
      t.fired++;
      t.charged += total;
    } else if (tap.phase === "not_charged") {
      t.missed++;
      t.kept += total;
    }
  }
  return t.fired + t.missed > 0 ? t : null;
}

/**
 * How long a tap that didn't fire held its money: from the tap to the moment the page knew it
 * wasn't charged. Only for a paid effect tap whose payment was held (it has a hash), not a pledge.
 */
export function heldFor(tap: TapRecord): number | null {
  if (tap.phase !== "not_charged" || tap.sponsored || tap.goalId || !tap.hash || tap.endedAt === undefined) return null;
  return Math.max(0, tap.endedAt - tap.startedAt);
}

/** "0.4 s", "1.2 s", "14 s", "2 min": a short span for a sentence. */
export function span(ms: number): string {
  if (ms < 10_000) return `${(Math.max(ms, 100) / 1000).toFixed(1)} s`;
  if (ms < 120_000) return `${Math.round(ms / 1000)} s`;
  return `${Math.round(ms / 60_000)} min`;
}
