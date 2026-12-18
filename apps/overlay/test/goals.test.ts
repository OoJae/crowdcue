import type { GoalView } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { GoalBoard, MAX_SHOWN, SHOW_ENDED_MS, formatAmount, formatLeft, goalCard, proofUrl } from "../src/goals.js";

const CKB = { symbol: "CKB", decimals: 8 };
const T0 = 1_800_000_000_000;

const goal = (over: Partial<GoalView> = {}): GoalView => ({
  id: "g1",
  kind: "goal",
  title: "Hat rain",
  mode: "refundable",
  target: "30000000",
  options: [{ id: "go", label: "Hat rain", total: "21000000", pledges: 7 }],
  startedAt: T0,
  endsAt: T0 + 120_000,
  minPledge: "1000000",
  maxPledge: "10000000",
  suggested: [],
  reward: { effectId: "hat", name: "Hat rain" },
  phase: "open",
  ...over,
});

const vote = (totals: [string, string, string], over: Partial<GoalView> = {}): GoalView =>
  goal({
    id: "v1",
    kind: "vote",
    title: "Next game",
    target: undefined,
    reward: undefined,
    options: [
      { id: "a", label: "Cozy farm", emoji: "🌾", total: totals[0], pledges: 3 },
      { id: "b", label: "Horror", emoji: "👻", total: totals[1], pledges: 2 },
      { id: "c", label: "Racing", total: totals[2], pledges: 0 },
    ],
    ...over,
  });

/** No word a viewer could read as gambling. */
const BANNED = /\b(bet|odds|wins?|won|payout|pot|jackpot)\b/i;

describe("amounts and time on the bar", () => {
  it.each([
    [21_000_000n, "0.21 CKB"],
    [30_000_000n, "0.3 CKB"],
    [100_000_000n, "1 CKB"],
    [123_456_789n, "1.23 CKB"],
    [12_345_678_900n, "123 CKB"],
    [123_456_789_000_00n, "123,456 CKB"],
    [12_345n, "0.0001 CKB"],
    [0n, "0 CKB"],
  ])("shows %s shannons as %s", (amount, text) => {
    expect(formatAmount(amount, CKB)).toBe(text);
  });

  it("shows a token with its own decimals", () => {
    expect(formatAmount(2_100_000n, { symbol: "tUSD", decimals: 6 })).toBe("2.1 tUSD");
    expect(formatAmount(5n, { symbol: "PTS", decimals: 0 })).toBe("5 PTS");
  });

  it("shows dollars with a sign and cents, and whole dollars from $1,000", () => {
    const USD = { symbol: "USD", decimals: 6 };
    expect(formatAmount(2_100_000n, USD)).toBe("$2.10");
    expect(formatAmount(0n, USD)).toBe("$0.00");
    expect(formatAmount(105_000n, USD)).toBe("$0.10");
    expect(formatAmount(1_234_560_000n, USD)).toBe("$1,234");
    expect(goalCard({ ...goal(), target: "3000000", options: [{ id: "go", label: "Hat rain", total: "2100000", pledges: 7 }] } as never, T0 + 37_000, USD).amountText).toBe("$2.10 / $3.00");
  });

  it("counts down in m:ss and stops at 0:00", () => {
    expect([125_000, 60_000, 9_001, 500, 0, -4000].map(formatLeft)).toEqual(["2:05", "1:00", "0:10", "0:01", "0:00", "0:00"]);
  });
});

describe("a goal's card", () => {
  it("fills toward the target and counts down while open", () => {
    const m = goalCard(goal(), T0 + 37_000, CKB);
    expect(m).toMatchObject({ state: "open", amountText: "0.21 / 0.3 CKB", statusText: "1:23 left · 7 pledges", secondsLeft: 83 });
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]!.fill).toBeCloseTo(0.7, 4);
  });

  it("never fills past full", () => {
    expect(goalCard(goal({ options: [{ id: "go", label: "x", total: "45000000", pledges: 9 }] }), T0, CKB).rows[0]!.fill).toBe(1);
  });

  it("says when time is up and the streamer's node is counting", () => {
    expect(goalCard(goal({ phase: "closing" }), T0 + 121_000, CKB)).toMatchObject({ state: "closing", statusText: "Time's up · counting…", secondsLeft: null });
  });

  it.each([
    ["reached, with its effect", { result: "hit", charged: "31000000" }, "hit", "Reached! Hat rain fired"],
    ["reached, but the effect couldn't fire", { result: "hit", charged: "0" }, "hit", "Reached, but the effect couldn't fire · every pledge released"],
    ["missed", { result: "missed", charged: "0" }, "missed", "Missed · every pledge released"],
    ["missed in all-pay mode", { result: "missed", mode: "all_pay", charged: "21000000" }, "missed", "Time's up · all-pay, pledges charged"],
    ["cancelled", { result: "cancelled", charged: "0" }, "cancelled", "Cancelled · every pledge released"],
  ] as const)("ends %s", (_name, over, state, text) => {
    const m = goalCard(goal({ phase: "ended", ...over }), T0 + 130_000, CKB);
    expect(m.state).toBe(state);
    expect(m.statusText).toBe(text);
    expect(m.statusText).not.toMatch(BANNED);
  });
});

describe("a vote's card", () => {
  it("gives each option a bar against the leader, and marks the leader", () => {
    const m = goalCard(vote(["6000000", "4000000", "0"]), T0, CKB);
    expect(m.rows.map((r) => [r.label, r.amount, r.fill, r.leading])).toEqual([
      ["Cozy farm", "0.06 CKB", 1, true],
      ["Horror", "0.04 CKB", expect.closeTo(0.6667, 3), false],
      ["Racing", "0 CKB", 0, false],
    ]);
    expect(m.amountText).toBe("0.1 CKB");
    expect(m.statusText).toBe("2:00 left · 5 pledges");
  });

  it("fills toward the minimum until an option passes it", () => {
    const below = goalCard(vote(["5000000", "2500000", "0"], { target: "10000000" }), T0, CKB);
    expect(below.rows.map((r) => r.fill)).toEqual([0.5, 0.25, 0]);
    const above = goalCard(vote(["20000000", "5000000", "0"], { target: "10000000" }), T0, CKB);
    expect(above.rows.map((r) => r.fill)).toEqual([1, 0.25, 0]);
  });

  it("names the option picked, and says the rest were released", () => {
    const m = goalCard(vote(["6000000", "4000000", "0"], { phase: "ended", result: "hit", winner: "a", charged: "6000000" }), T0 + 130_000, CKB);
    expect(m.rows.map((r) => r.picked)).toEqual([true, false, false]);
    expect(m.rows.every((r) => !r.leading)).toBe(true);
    expect(m.statusText).toBe("Picked: 🌾 Cozy farm · other pledges released");
    expect(m.statusText).not.toMatch(BANNED);
  });

  it("says when no option reached the minimum", () => {
    const m = goalCard(vote(["5000000", "2500000", "0"], { target: "10000000", phase: "ended", result: "missed", charged: "0" }), T0 + 130_000, CKB);
    expect(m.statusText).toBe("No option reached the minimum · every pledge released");
  });
});

describe("which goals are on screen", () => {
  it("keeps an ended goal for a few seconds from when the overlay saw it end, then drops it", () => {
    const board = new GoalBoard();
    board.upsert(goal(), 1000);
    board.upsert(goal({ phase: "ended", result: "hit" }), 5000);
    // The agent sends the ended view again on a reconnect: that doesn't restart the clock.
    board.upsert(goal({ phase: "ended", result: "hit" }), 9000);
    expect(board.shown(5000 + SHOW_ENDED_MS).map((g) => g.id)).toEqual(["g1"]);
    expect(board.shown(5001 + SHOW_ENDED_MS)).toEqual([]);
    expect(board.ticking()).toBe(false);
  });

  it(`shows open goals before ended ones, newest first, at most ${MAX_SHOWN}`, () => {
    const board = new GoalBoard();
    board.upsert(goal({ id: "old", startedAt: T0, phase: "ended", result: "missed" }), 0);
    board.upsert(goal({ id: "first", startedAt: T0 + 1 }), 0);
    board.upsert(vote(["0", "0", "0"], { id: "second", startedAt: T0 + 2 }), 0);
    expect(board.shown(1).map((g) => g.id)).toEqual(["second", "first"]);
    board.upsert(goal({ id: "first", startedAt: T0 + 1, phase: "ended", result: "hit" }), 2);
    expect(board.shown(3).map((g) => g.id)).toEqual(["second", "first"]);
    expect(board.ticking()).toBe(true);
  });
});

describe("an ended goal's proof page", () => {
  it("is the goal's page under the streamer's pay page on the hub", () => {
    expect(proofUrl("https://hub.example/s/oojae", "gmxs1c1sj")).toBe("https://hub.example/s/oojae/goal/gmxs1c1sj");
    expect(proofUrl("https://hub.example/s/oojae/", "g 1")).toBe("https://hub.example/s/oojae/goal/g%201");
    expect(proofUrl("http://127.0.0.1:8080/s/demo", "g1")).toBe("http://127.0.0.1:8080/s/demo/goal/g1");
  });
  it("is unknown when the pay URL isn't a hub's streamer page", () => {
    expect(proofUrl(null, "g1")).toBeNull();
    expect(proofUrl("https://short.example/oojae", "g1")).toBeNull();
    expect(proofUrl("https://hub.example/s/oojae?ref=qr", "g1")).toBeNull();
    expect(proofUrl("https://hub.example/s/oojae/goal/g0", "g1")).toBeNull();
    expect(proofUrl("not a url", "g1")).toBeNull();
  });
});
