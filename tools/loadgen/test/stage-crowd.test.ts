import type { GoalView } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { nextBotPledge, runStageCrowd } from "../src/stage-crowd.ts";

const CKB = 100_000_000n;
const NOW = 1_000_000;
/** The stage's goal: 2 CKB, pledges of 0.1 to 2, suggested 0.5, 1 and 2. */
const goal = (over: Partial<GoalView> = {}, total = 0n): GoalView => ({
  id: "g1",
  kind: "goal",
  title: "Boss mode for everyone",
  mode: "refundable",
  target: (2n * CKB).toString(),
  options: [{ id: "boss", label: "Boss mode", total: total.toString(), pledges: 0 }],
  startedAt: NOW - 10_000,
  endsAt: NOW + 290_000,
  minPledge: (CKB / 10n).toString(),
  maxPledge: (2n * CKB).toString(),
  suggested: [(CKB / 2n).toString(), CKB.toString(), (2n * CKB).toString()],
  phase: "open",
  ...over,
});
const RULES = { bots: 3, fillTo: 0.6, minLeftMs: 45_000 };

describe("which bot pledges next, and how much", () => {
  it("fills the stage goal to 60% with three bots, so one viewer's pledge of 1 CKB reaches it", () => {
    const pledged = new Set<number>();
    let total = 0n;
    const plans = [];
    for (;;) {
      const p = nextBotPledge(goal({}, total), pledged, RULES, NOW);
      if (!p) break;
      plans.push(p);
      pledged.add(p.bot);
      total += p.amount;
    }
    expect(plans).toEqual([
      { bot: 0, amount: CKB / 2n },
      { bot: 1, amount: CKB / 2n },
      { bot: 2, amount: CKB / 5n },
    ]);
    expect(total).toBe((12n * CKB) / 10n);
    expect(total + CKB >= 2n * CKB).toBe(true);
  });

  it("counts viewers' pledges too, and stops once the goal holds its share", () => {
    expect(nextBotPledge(goal({}, (12n * CKB) / 10n), new Set(), RULES, NOW)).toBeNull();
    expect(nextBotPledge(goal({}, CKB), new Set(), RULES, NOW)).toEqual({ bot: 0, amount: CKB / 5n });
  });

  it("never pledges under the goal's minimum, twice from one bot, or near the end", () => {
    expect(nextBotPledge(goal({}, (115n * CKB) / 100n), new Set(), RULES, NOW)).toBeNull();
    expect(nextBotPledge(goal(), new Set([0, 1, 2]), RULES, NOW)).toBeNull();
    expect(nextBotPledge(goal({ endsAt: NOW + 30_000 }), new Set(), RULES, NOW)).toBeNull();
  });

  it("leaves votes, ended goals and goals without a target alone", () => {
    expect(nextBotPledge(goal({ kind: "vote" }), new Set(), RULES, NOW)).toBeNull();
    expect(nextBotPledge(goal({ phase: "ended" }), new Set(), RULES, NOW)).toBeNull();
    expect(nextBotPledge(goal({ target: undefined }), new Set(), RULES, NOW)).toBeNull();
  });
});

describe("the bots' loop", () => {
  it("makes one pledge a look, and each bot pledges once a goal", async () => {
    let total = 0n;
    const made: Array<[number, bigint]> = [];
    const loop = runStageCrowd({
      slug: "demo",
      rules: RULES,
      everyMs: 10,
      goals: async () => [goal({ endsAt: Date.now() + 290_000 }, total)],
      pledge: async (bot, _g, amount) => {
        made.push([bot, amount]);
        total += amount;
      },
      log: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 200));
    loop.stop();
    expect(made).toEqual([
      [0, CKB / 2n],
      [1, CKB / 2n],
      [2, CKB / 5n],
    ]);
    expect(loop.status()).toMatchObject({ running: false, pledges: 3, lastError: null });
  });

  it("lets a bot whose pledge failed sit that goal out, and says why", async () => {
    const tried: number[] = [];
    const loop = runStageCrowd({
      slug: "demo",
      rules: RULES,
      everyMs: 10,
      goals: async () => [goal({ endsAt: Date.now() + 290_000 })],
      pledge: async (bot) => {
        tried.push(bot);
        throw new Error("no channel");
      },
      log: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 200));
    loop.stop();
    expect(tried).toEqual([0, 1, 2]);
    expect(loop.status().lastError).toBe("no channel");
  });
});
