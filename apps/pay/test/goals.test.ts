import { labelledKey, signStatement } from "@crowdcue/keys";
import { type GoalRecord, type GoalView, canonicalJson } from "@crowdcue/protocol";
import { RelayClient, memoryStore } from "@crowdcue/viewer";
import { afterEach, describe, expect, it } from "vitest";
import { ME, STREAMER, T0, World, goal, info } from "../../../packages/viewer/test/fakes.js";
import { PaySession } from "../src/session.js";
import { fromHex } from "../src/wallet.js";

const keys = { fiberKey: fromHex("11".repeat(32)), ckbKey: fromHex("22".repeat(32)), fresh: false };
const outcome = labelledKey(new Uint8Array(32).fill(7), "crowdcue/outcome-key/v1");

const sessions: PaySession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.stop();
});

async function until(what: string, fn: () => unknown, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A ready page (a channel this browser opened before, so its limit is the balance) showing `goals`. */
async function ready(goals: GoalView[] = [goal()]) {
  const w = new World();
  w.goals = goals;
  w.streamerInfo = info({ goals });
  const session = new PaySession({
    slug: "demo",
    relay: new RelayClient("http://relay.test", { fetch: w.fetch }),
    keys,
    store: memoryStore(),
    startNode: async () => ({ rpc: w.rpc, pubkey: ME, stop: async () => undefined }),
    l1Balance: async () => 0n,
    pollMs: 10,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 3))),
  });
  sessions.push(session);
  await session.start();
  await until("ready with a limit", () => session.state.stage === "ready" && session.state.budget !== null);
  /** The streamer's side ends the goal: the relay shows it ended, and the pledges' payments end. */
  const end = (view: Partial<GoalView>, payments: World["goalEnd"]) => {
    w.goalEnd = payments;
    w.streamerInfo = info({ goals: goals.map((g) => ({ ...g, phase: "ended" as const, ...view })) });
  };
  return { w, session, end };
}

/** S's signed record of a goal with one pledge, `hash`, settled. */
function record(hash: string, outcome_: "settled" | "released" = "settled") {
  const rec: GoalRecord = {
    v: 1,
    slug: "demo",
    streamerNode: STREAMER,
    goal: { id: "g1", kind: "goal", title: "Hat rain", mode: "refundable", target: "5000000", options: [{ id: "go", label: "Hat rain" }], startedAt: T0, endsAt: T0 + 120_000 },
    closedAt: T0 + 125_000,
    pledges: [{ hash: hash as `0x${string}`, option: "go", amount: "5000000", outcome: outcome_ }],
    totals: [{ option: "go", total: "5000000", pledges: 1 }],
    result: outcome_ === "settled" ? "hit" : "missed",
    reward: { effectId: "hat", fired: outcome_ === "settled" },
  };
  return { record: rec, signature: signStatement(outcome.secretKey, "goal outcome", canonicalJson(rec)), outcomeKey: outcome.publicKey };
}

describe("pledging from the pay page", () => {
  it("holds the pledge in goals, charges it when the goal hits, and checks the signed record", async () => {
    const { w, session, end } = await ready([goal({ target: "5000000" })]);
    const limit = session.state.budget!.limit;
    expect(session.cannotPledge("g1", 5_000_000n)).toBeNull();

    const done = session.pledge("g1", "go", 5_000_000n);
    await until("the pledge held", () => session.state.heldInGoals === 5_250_000n);
    const hash = session.myPledges("g1")[0]!.hash!;
    expect(session.myPledges("g1")[0]).toMatchObject({ phase: "held", optionId: "go" });

    w.goalLogs.set("g1", record(hash));
    end({ result: "hit", charged: "5000000" }, { at: 0, outcome: "settled" });
    const p = await done;
    expect(p?.phase).toBe("fired");
    expect(session.state.heldInGoals).toBe(0n);
    expect(session.state.budget).toEqual({ limit, spent: 5_250_000n });

    await until("the record checked", () => session.state.goalChecks.g1?.state === "checked");
    expect(session.state.goalChecks.g1).toMatchObject({ state: "checked", outcomeSigned: true, hubCount: "absent", problems: [], mine: [{ hash, outcome: "settled", agrees: true }], url: "http://relay.test/api/s/demo/goals/g1/log" });
  });

  it("releases the pledge when the goal misses, and nothing is spent", async () => {
    const { w, session, end } = await ready();
    const done = session.pledge("g1", "go", 2_000_000n);
    await until("the pledge held", () => session.state.heldInGoals === 2_100_000n);
    const hash = session.myPledges("g1")[0]!.hash!;
    w.goalLogs.set("g1", record(hash, "released"));
    end({ result: "missed", charged: "0" }, { at: 0, outcome: "released", reason: "missed" });
    const p = await done;
    expect(p).toMatchObject({ phase: "not_charged", why: { kind: "pledge_released", reason: "missed" } });
    expect(session.state.heldInGoals).toBe(0n);
    expect(session.state.budget?.spent).toBe(0n);
    await until("the record checked", () => session.state.goalChecks.g1?.state === "checked");
    expect(session.state.goalChecks.g1).toMatchObject({ problems: [], mine: [{ outcome: "released", agrees: true }] });
  });

  it("flags a signed record that disagrees with what the viewer's wallet saw", async () => {
    const { w, session, end } = await ready([goal({ target: "5000000" })]);
    const done = session.pledge("g1", "go", 5_000_000n);
    await until("the pledge held", () => session.state.heldInGoals > 0n);
    const hash = session.myPledges("g1")[0]!.hash!;
    // The record claims the pledge was released, but the viewer's node paid it.
    w.goalLogs.set("g1", record(hash, "released"));
    end({ result: "hit", charged: "5000000" }, { at: 0, outcome: "settled" });
    await done;
    await until("the record checked", () => session.state.goalChecks.g1?.state === "checked");
    const check = session.state.goalChecks.g1 as { problems: string[] };
    expect(check.problems).toContain("the record says one of your pledges was released; your wallet says settled");
  });

  it("says why a pledge can't be made", async () => {
    const { w, session } = await ready([goal(), goal({ id: "late", phase: "closing" })]);
    expect(session.cannotPledge("g1", 999_999n)).toBe("amount");
    expect(session.cannotPledge("g1", 10_000_001n)).toBe("amount");
    expect(session.cannotPledge("late", 5_000_000n)).toBe("closed");
    expect(session.cannotPledge("nope", 5_000_000n)).toBe("gone");
    expect(session.cannotPledge("g1", 5_000_000n)).toBeNull();
    w.streamerInfo = info({ goals: w.goals, paused: "agent_offline" });
    await until("the streamer offline", () => session.state.info?.paused === "agent_offline");
    expect(session.cannotPledge("g1", 5_000_000n)).toBe("paused");
    expect(await session.pledge("g1", "go", 5_000_000n)).toBeNull();
    expect(w.pledgeRequests()).toEqual([]);
  });

  it("won't pledge more than is left under the limit, fee included", async () => {
    const { session } = await ready();
    session.approveBudget(5_000_000n);
    expect(session.cannotPledge("g1", 4_000_000n)).toBeNull();
    // 5 000 000 plus the hub's 5% is over a limit of 5 000 000.
    expect(session.cannotPledge("g1", 5_000_000n)).toBe("limit");
  });
});
