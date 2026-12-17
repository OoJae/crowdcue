/**
 * What a load run measures, and how it is summed up. No I/O here: the runner, the WAN coordinator
 * and the charts all read the same samples the same way.
 */
import type { TapRecord } from "@crowdcue/viewer";

/** The streamer's side of one tap, from its agent: when the money arrived, went to the overlay, was acked, then settled or released. */
export interface StreamerTimes {
  received?: number;
  firing?: number;
  acked?: number;
  settled?: number;
  released?: number;
}

/**
 * One tap, timed. Times are milliseconds since the run began. Viewer times are the viewer host's
 * clock; `s` is the streamer host's clock (the same clock in a local run).
 */
export interface TapSample {
  /** Which part of the run: "steady", "burst", "ramp". */
  phase: string;
  /** In a ramp: the step's offered rate, taps a second across the hub. */
  step?: number;
  /** Where the viewer ran (a region in a WAN run, "local" otherwise). */
  region: string;
  viewer: number;
  streamer: string;
  effectId: string;
  /** Pressed. */
  at: number;
  /** The invoice came back, passed the page's checks, and the payment was sent. */
  paying?: number;
  /**
   * The viewer's own node reported the payment in flight (the page's "Firing…"). This is the first
   * hop only: it is not the streamer's node holding the money, which is `s.received`.
   */
  held?: number;
  /** The viewer saw how it ended ("Fired" or "not charged"). */
  end?: number;
  outcome: string;
  hash?: string;
  /** Payment attempts (more than 1: a route wasn't found at first and it was sent again). */
  attempts?: number;
  /** For a tap that wasn't charged: the words that came with it (the relay's message, the payment's error). */
  detail?: string;
  /** A fired tap's charge: what the streamer got and the hub's fee, in shannons. */
  amount?: string;
  fee?: string;
  s?: StreamerTimes;
}

/** Refusals that are the product's own limits working (per viewer, per IP, per streamer, cooldowns): no money moved. */
export const CAP_REFUSALS = new Set(["refused:busy", "refused:rate_limited", "refused:too_many_open", "refused:cooldown"]);

/** One word for how a tap ended. */
export function outcomeOf(t: TapRecord): string {
  if (t.phase === "fired") return "fired";
  if (t.phase !== "not_charged") return `unfinished:${t.phase}`;
  const w = t.why;
  if (!w) return "unknown";
  if (w.kind === "refused") return `refused:${w.error}`;
  if (w.kind === "released") return `released:${w.reason ?? "unknown"}`;
  return w.kind;
}

/** Linear interpolation between the closest ranks (the usual "type 7" percentile). `xs` needn't be sorted. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const h = (s.length - 1) * (p / 100);
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return s[lo]! + (s[hi]! - s[lo]!) * (h - lo);
}

export interface Dist {
  n: number;
  min: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  mean: number | null;
}

const round = (x: number | null) => (x === null ? null : Math.round(x));

export function dist(xs: readonly number[]): Dist {
  const ys = xs.filter((x) => Number.isFinite(x));
  return {
    n: ys.length,
    min: ys.length ? Math.min(...ys) : null,
    p50: round(percentile(ys, 50)),
    p90: round(percentile(ys, 90)),
    p95: round(percentile(ys, 95)),
    p99: round(percentile(ys, 99)),
    max: ys.length ? Math.max(...ys) : null,
    mean: ys.length ? Math.round(ys.reduce((a, b) => a + b, 0) / ys.length) : null,
  };
}

export const tally = (keys: readonly string[]) => keys.reduce<Record<string, number>>((acc, k) => ((acc[k] = (acc[k] ?? 0) + 1), acc), {});

/** The parts of a fired tap's time, in order. Each is null where a timestamp is missing. */
export function parts(t: TapSample): Record<"invoice" | "toStreamer" | "queue" | "overlay" | "settle" | "receipt", number | null> {
  const d = (a?: number, b?: number) => (a === undefined || b === undefined ? null : b - a);
  return {
    /** Press → invoice checked and payment sent: the relay's round trip and the page's checks. */
    invoice: d(t.at, t.paying),
    /** Payment sent → the money held on the streamer's node: Fiber, viewer → hub → streamer. */
    toStreamer: d(t.paying, t.s?.received),
    /** Held → sent to the overlay: the agent noticing, and waiting for a fire slot. */
    queue: d(t.s?.received, t.s?.firing),
    /** Sent to the overlay → the overlay says it fired. */
    overlay: d(t.s?.firing, t.s?.acked),
    /** Acked → settled: settle_invoice on the streamer's node. */
    settle: d(t.s?.acked, t.s?.settled),
    /** Settled → the viewer sees "Fired": the preimage back through the hub, and the page noticing. */
    receipt: d(t.s?.settled, t.end),
  };
}

export interface Summary {
  taps: number;
  outcomes: Record<string, number>;
  fired: number;
  /** Refused by a limit before any money moved. */
  capped: number;
  /** Taps the limits let through. */
  letThrough: number;
  /** Fired out of those let through. */
  successRate: number | null;
  /** Still held or paying when the run ended: must be 0. */
  unfinished: number;
  /**
   * Payments that reached the streamer's node and were held there, fired or not: what the hub and
   * the channels carried. An effect can still be released after this (VTube Studio busy, say).
   * From the streamer's own times (`s.received`); null when the run has none.
   */
  held: number | null;
  /** Held out of those let through. */
  heldRate: number | null;
  /** Press → the payment is held at the streamer's node. Needs the streamer's times, on the viewer's clock. */
  tapToHeld: Dist;
  /** Press → the viewer's own node reports the payment in flight ("Firing…" on the page): the first hop only. */
  tapToInFlight: Dist;
  /** Taps held a second, over the phase. */
  heldPerSecond: number | null;
  /** Press → "Fired" on the viewer's page. */
  tapToFired: Dist;
  /** Press → the overlay says the effect fired (the effect is on screen). Needs both clocks to agree on a WAN run. */
  tapToScreen: Dist;
  /** Median and p95 of each part of a fired tap. */
  parts: Record<string, { p50: number | null; p95: number | null }>;
  /** Taps fired a second, over the phase. */
  firedPerSecond: number | null;
  durationMs: number;
}

export function summarize(xs: readonly TapSample[]): Summary {
  const outcomes = tally(xs.map((x) => x.outcome));
  const fired = xs.filter((x) => x.outcome === "fired");
  const capped = xs.filter((x) => CAP_REFUSALS.has(x.outcome)).length;
  const letThrough = xs.length - capped;
  const start = xs.length ? Math.min(...xs.map((x) => x.at)) : 0;
  const end = xs.length ? Math.max(...xs.map((x) => x.end ?? x.at)) : 0;
  const ps = fired.map(parts);
  // Held at the streamer's node: only the streamer's own times say so (the viewer's `held` is its first hop).
  const timed = xs.some((x) => x.s !== undefined);
  const held = xs.filter((x) => x.s?.received !== undefined);
  const keys = ["invoice", "toStreamer", "queue", "overlay", "settle", "receipt"] as const;
  return {
    taps: xs.length,
    outcomes,
    fired: fired.length,
    capped,
    letThrough,
    successRate: letThrough ? fired.length / letThrough : null,
    unfinished: xs.filter((x) => x.outcome.startsWith("unfinished")).length,
    held: timed ? held.length : null,
    heldRate: timed && letThrough ? held.length / letThrough : null,
    tapToHeld: dist(held.map((x) => x.s!.received! - x.at)),
    tapToInFlight: dist(xs.filter((x) => x.held !== undefined).map((x) => x.held! - x.at)),
    heldPerSecond: timed && end > start ? Math.round((held.length / ((end - start) / 1000)) * 100) / 100 : null,
    tapToFired: dist(fired.filter((x) => x.end !== undefined).map((x) => x.end! - x.at)),
    tapToScreen: dist(fired.filter((x) => x.s?.acked !== undefined).map((x) => x.s!.acked! - x.at)),
    parts: Object.fromEntries(keys.map((k) => {
      const v = ps.map((p) => p[k]).filter((x): x is number => x !== null);
      return [k, { p50: round(percentile(v, 50)), p95: round(percentile(v, 95)) }];
    })),
    firedPerSecond: end > start ? Math.round((fired.length / ((end - start) / 1000)) * 100) / 100 : null,
    durationMs: end - start,
  };
}

/** Per whole second since the run began: taps pressed, fired and refused by a limit, by when each ended. */
export function perSecond(xs: readonly TapSample[]): Array<{ s: number; pressed: number; fired: number; capped: number; other: number }> {
  const rows = new Map<number, { s: number; pressed: number; fired: number; capped: number; other: number }>();
  const row = (s: number) => rows.get(s) ?? (rows.set(s, { s, pressed: 0, fired: 0, capped: 0, other: 0 }), rows.get(s)!);
  for (const x of xs) {
    row(Math.floor(x.at / 1000)).pressed++;
    const r = row(Math.floor((x.end ?? x.at) / 1000));
    if (x.outcome === "fired") r.fired++;
    else if (CAP_REFUSALS.has(x.outcome)) r.capped++;
    else r.other++;
  }
  // Every second from the first to the last, so a quiet second reads as 0, not as a line drawn across it.
  const keys = [...rows.keys()];
  if (keys.length) for (let k = Math.min(...keys); k <= Math.max(...keys); k++) row(k);
  return [...rows.values()].sort((a, b) => a.s - b.s);
}

/** A small deterministic random source (mulberry32), so a run's tap schedule can be repeated. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exponentially spaced press times (a Poisson process) at `perSecond`, from 0 up to `durationMs`. */
export function arrivals(perSecond: number, durationMs: number, random: () => number): number[] {
  const out: number[] = [];
  let t = -Math.log(1 - random()) * (1000 / perSecond);
  while (t < durationMs) {
    out.push(Math.round(t));
    t += -Math.log(1 - random()) * (1000 / perSecond);
  }
  return out;
}
