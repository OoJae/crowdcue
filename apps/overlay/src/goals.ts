import type { GoalView } from "@crowdcue/protocol";

/** How amounts are shown: the asset's symbol and decimals, from the agent's welcome. */
export interface Units {
  symbol: string;
  decimals: number;
}

/** An ended goal stays on screen this long, so chat sees how it ended and has time to scan its record's code. */
export const SHOW_ENDED_MS = 30_000;

/**
 * An ended goal's public proof page (`/s/<slug>/goal/<id>` on the hub), from the streamer's pay
 * page URL. Null when the pay URL isn't a hub's `/s/<slug>` page (an operator's own short link,
 * say), since then there is no way to know where the proof page is.
 */
export function proofUrl(payUrl: string | null, goalId: string): string | null {
  if (!payUrl) return null;
  let u: URL;
  try {
    u = new URL(payUrl);
  } catch {
    return null;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.search || u.hash || !/^\/s\/[^/]+\/?$/.test(u.pathname)) return null;
  return `${u.origin}${u.pathname.replace(/\/$/, "")}/goal/${encodeURIComponent(goalId)}`;
}
/** At most this many goals on screen at once; the newest get the space. */
export const MAX_SHOWN = 2;

/** `amount` in the asset's smallest unit, as a short number: up to 4 decimals, trailing zeros dropped, rounded down. */
/** Currencies written with a sign in front ("$2.10") rather than a name after ("2.1 CKB"). */
const SIGNS: Record<string, string> = { USD: "$" };

export function formatAmount(amount: bigint, units: Units): string {
  const scale = 10n ** BigInt(units.decimals);
  const whole = amount / scale;
  const sign = SIGNS[units.symbol];
  if (sign) {
    // Dollars: always with cents ("$2.10"), whole dollars from $1,000.
    const cents = whole >= 1000n ? 0 : Math.min(2, units.decimals);
    const c = ((amount % scale) * 10n ** BigInt(cents)) / scale;
    return `${sign}${whole.toLocaleString("en-US")}${cents ? `.${c.toString().padStart(cents, "0")}` : ""}`;
  }
  const shown = Math.min(units.decimals, whole >= 100n ? 0 : whole >= 1n ? 2 : 4);
  const frac = ((amount % scale) * 10n ** BigInt(shown)) / scale;
  const fracText = shown ? frac.toString().padStart(shown, "0").replace(/0+$/, "") : "";
  return `${whole.toLocaleString("en-US")}${fracText ? `.${fracText}` : ""} ${units.symbol}`;
}

/** Time left as m:ss, never below 0:00. */
export function formatLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export interface GoalRowModel {
  id: string;
  label: string;
  emoji?: string;
  amount: string;
  pledges: number;
  /** 0..1: how full this option's bar is. */
  fill: number;
  /** Open vote: has the most money right now. */
  leading: boolean;
  /** Ended vote: the option that was picked. */
  picked: boolean;
}

export interface GoalCardModel {
  id: string;
  kind: GoalView["kind"];
  title: string;
  state: "open" | "closing" | "hit" | "missed" | "cancelled";
  /** Goal: the one bar, against the target. Vote: one bar per option. */
  rows: GoalRowModel[];
  /** "0.21 / 0.3 CKB" or "$2.10 / $3.00" for a goal; the total pledged for a vote. */
  amountText: string;
  /** "1:23 left", "Counting…", or how it ended. */
  statusText: string;
  /** Seconds left while open, for the bar's urgency styling. */
  secondsLeft: number | null;
}

/**
 * What one goal card shows. `now` is the agent's clock (the overlay's clock plus the skew it
 * measured from pings), because `endsAt` is the agent's.
 *
 * Words follow the product's rules: pledges are "charged" or "released", a vote's option is
 * "picked". Never bet, odds, win, payout or pot.
 */
export function goalCard(view: GoalView, now: number, units: Units): GoalCardModel {
  const totals = view.options.map((o) => BigInt(o.total));
  const sum = totals.reduce((a, b) => a + b, 0n);
  const pledges = view.options.reduce((a, o) => a + o.pledges, 0);
  const target = view.target ? BigInt(view.target) : null;
  const top = totals.reduce((a, b) => (b > a ? b : a), 0n);
  const ratio = (part: bigint, whole: bigint) => (whole > 0n ? Math.min(1, Number((part * 10_000n) / whole) / 10_000) : 0);
  const ended = view.phase === "ended";
  const state: GoalCardModel["state"] = view.phase === "ended" ? (view.result ?? "missed") : view.phase;

  const rows: GoalRowModel[] = view.options.map((o, i) => {
    const total = totals[i]!;
    // A goal fills toward its target. A vote's bars compare options: the leader's bar is full,
    // or, with a minimum, each bar fills toward that minimum until one passes it.
    const fill = view.kind === "goal" ? ratio(total, target ?? 1n) : ratio(total, target && top < target ? target : top);
    return {
      id: o.id,
      label: o.label,
      ...(o.emoji ? { emoji: o.emoji } : {}),
      amount: formatAmount(total, units),
      pledges: o.pledges,
      fill,
      leading: !ended && view.kind === "vote" && total > 0n && total === top,
      picked: ended && view.winner === o.id,
    };
  });

  const amountText = view.kind === "goal" && target !== null ? `${formatAmount(sum, units).replace(` ${units.symbol}`, "")} / ${formatAmount(target, units)}` : formatAmount(sum, units);
  const secondsLeft = view.phase === "open" ? Math.max(0, Math.ceil((view.endsAt - now) / 1000)) : null;
  return { id: view.id, kind: view.kind, title: view.title, state, rows, amountText, statusText: statusText(view, now, pledges), secondsLeft };
}

function statusText(view: GoalView, now: number, pledges: number): string {
  const count = `${pledges} pledge${pledges === 1 ? "" : "s"}`;
  switch (view.phase) {
    case "open":
      return `${formatLeft(view.endsAt - now)} left · ${count}`;
    case "closing":
      return "Time's up · counting…";
    case "ended":
      break;
  }
  const charged = BigInt(view.charged ?? "0");
  switch (view.result) {
    case "cancelled":
      return "Cancelled · every pledge released";
    case "hit": {
      // Hit, but nothing charged: the reward couldn't fire, so nobody paid.
      if (charged === 0n && pledges > 0) return `${view.kind === "vote" ? "Picked" : "Reached"}, but the effect couldn't fire · every pledge released`;
      if (view.kind === "vote") {
        const picked = view.options.find((o) => o.id === view.winner);
        return `Picked: ${picked ? `${picked.emoji ? `${picked.emoji} ` : ""}${picked.label}` : "?"} · other pledges released`;
      }
      return view.reward ? `Reached! ${view.reward.name} fired` : "Reached!";
    }
    default:
      if (view.kind === "vote") return "No option reached the minimum · every pledge released";
      if (view.mode === "all_pay" && charged > 0n) return "Time's up · all-pay, pledges charged";
      return "Missed · every pledge released";
  }
}

/**
 * The goals the overlay knows, and which to show. The agent sends a goal on every change; one it
 * stops sending (it ended long ago, or the agent restarted without it) drops off after it ended.
 */
export class GoalBoard {
  private readonly goals = new Map<string, { view: GoalView; endedAt: number | null }>();

  /** `now` is the overlay's own clock: an ended goal is kept for SHOW_ENDED_MS from when this overlay saw it end. */
  upsert(view: GoalView, now: number): void {
    const known = this.goals.get(view.id);
    const endedAt = view.phase === "ended" ? (known?.endedAt ?? now) : null;
    this.goals.set(view.id, { view, endedAt });
  }

  /** Open and closing goals first, newest first, then ones that ended within SHOW_ENDED_MS. */
  shown(now: number): GoalView[] {
    for (const [id, g] of this.goals) if (g.endedAt !== null && now - g.endedAt > SHOW_ENDED_MS) this.goals.delete(id);
    return [...this.goals.values()]
      .sort((a, b) => Number(a.endedAt !== null) - Number(b.endedAt !== null) || b.view.startedAt - a.view.startedAt)
      .slice(0, MAX_SHOWN)
      .map((g) => g.view);
  }

  /** Does anything on screen change with time (a countdown, or an ended goal still to leave)? */
  ticking(): boolean {
    return this.goals.size > 0;
  }
}
