import { describe, expect, it } from "vitest";
import { type TapSample, arrivals, dist, outcomeOf, parts, perSecond, percentile, rng, summarize } from "../src/stats.ts";

const tap = (o: Partial<TapSample>): TapSample => ({ phase: "steady", region: "local", viewer: 0, streamer: "s", effectId: "wave", at: 0, outcome: "fired", ...o });

describe("percentiles", () => {
  it("interpolates between the closest ranks, whatever the order", () => {
    expect(percentile([4, 1, 3, 2], 50)).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5], 95)).toBeCloseTo(4.8);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 50)).toBeNull();
  });

  it("summarises a distribution, ignoring anything that isn't a number", () => {
    const d = dist([100, 200, 300, Number.NaN, 400]);
    expect(d).toMatchObject({ n: 4, min: 100, p50: 250, max: 400, mean: 250 });
    expect(dist([])).toMatchObject({ n: 0, p50: null, mean: null });
  });
});

describe("how a tap ended", () => {
  const base = { id: "x", slug: "s", streamerKey: "k", effectId: "wave", effectName: "Wave", startedAt: 0, symbol: "CKB", decimals: 8 };
  it("names each ending in one word", () => {
    expect(outcomeOf({ ...base, phase: "fired" })).toBe("fired");
    expect(outcomeOf({ ...base, phase: "held" })).toBe("unfinished:held");
    expect(outcomeOf({ ...base, phase: "not_charged", why: { kind: "refused", error: "busy" } })).toBe("refused:busy");
    expect(outcomeOf({ ...base, phase: "not_charged", why: { kind: "released", reason: "ack_timeout" } as never })).toBe("released:ack_timeout");
    expect(outcomeOf({ ...base, phase: "not_charged", why: { kind: "unroutable", detail: "no path" } })).toBe("unroutable");
  });
});

describe("a run's summary", () => {
  it("counts limits apart from failures: refused taps moved no money", () => {
    const s = summarize([
      tap({ at: 0, end: 500 }),
      tap({ at: 100, end: 900 }),
      tap({ at: 200, end: 210, outcome: "refused:busy" }),
      tap({ at: 300, end: 2300, outcome: "released:busy" }),
    ]);
    expect(s).toMatchObject({ taps: 4, fired: 2, capped: 1, letThrough: 3, unfinished: 0 });
    expect(s.successRate).toBeCloseTo(2 / 3);
    expect(s.tapToFired).toMatchObject({ n: 2, min: 500, max: 800 });
  });

  it("splits a fired tap's time into its parts, from both sides' timestamps", () => {
    const t = tap({ at: 0, paying: 40, end: 600, s: { received: 140, firing: 300, acked: 380, settled: 420 } });
    expect(parts(t)).toEqual({ invoice: 40, toStreamer: 100, queue: 160, overlay: 80, settle: 40, receipt: 180 });
    expect(parts(tap({ at: 0, end: 10 }))).toMatchObject({ invoice: null, queue: null });
    expect(summarize([t]).tapToScreen).toMatchObject({ n: 1, p50: 380 });
  });

  it("counts unfinished taps, which a run must never have", () => {
    expect(summarize([tap({ outcome: "unfinished:held" })]).unfinished).toBe(1);
  });

  it("bins taps by second: pressed by when they were pressed, the rest by when they ended", () => {
    const rows = perSecond([tap({ at: 100, end: 1200 }), tap({ at: 900, end: 950, outcome: "refused:busy" }), tap({ at: 1500, end: 2100, outcome: "released:busy" })]);
    expect(rows).toEqual([
      { s: 0, pressed: 2, fired: 0, capped: 1, other: 0 },
      { s: 1, pressed: 1, fired: 1, capped: 0, other: 0 },
      { s: 2, pressed: 0, fired: 0, capped: 0, other: 1 },
    ]);
  });
});

describe("the tap schedule", () => {
  it("is the same for the same seed, so a run can be repeated", () => {
    expect(arrivals(2, 10_000, rng(7))).toEqual(arrivals(2, 10_000, rng(7)));
    expect(arrivals(2, 10_000, rng(7))).not.toEqual(arrivals(2, 10_000, rng(8)));
  });

  it("averages the rate asked for", () => {
    const xs = arrivals(5, 200_000, rng(1));
    expect(xs.length / 200).toBeGreaterThan(4.6);
    expect(xs.length / 200).toBeLessThan(5.4);
    expect(xs.every((x, i) => i === 0 || x >= xs[i - 1]!)).toBe(true);
  });
});
