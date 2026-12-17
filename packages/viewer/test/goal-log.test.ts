import { labelledKey, signStatement, statementDigest } from "@crowdcue/keys";
import { type GoalLog, type GoalRecord, type HubCount, canonicalJson } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { checkGoalLog } from "../src/index.js";
import { HUB, STREAMER, T0 } from "./fakes.js";

const outcome = labelledKey(new Uint8Array(32).fill(7), "crowdcue/outcome-key/v1");
const counter = labelledKey(new Uint8Array(32).fill(9), "crowdcue/hub-count-key/v1");
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/** A goal of 0.3 CKB that three pledges reached, signed by S and counted by H. */
function signedLog(change: { record?: (r: GoalRecord) => GoalRecord; count?: (c: HubCount) => HubCount; recordCount?: HubCount } = {}): GoalLog {
  const pledges = [
    { hash: h(1), option: "go", amount: "10000000", outcome: "settled" as const },
    { hash: h(2), option: "go", amount: "15000000", outcome: "settled" as const },
    { hash: h(3), option: "go", amount: "5000000", outcome: "settled" as const },
  ];
  let count: HubCount = { v: 1, slug: "demo", goalId: "g1", hub: HUB, streamerNode: STREAMER, at: T0 + 121_000, held: pledges.map((p) => ({ hash: p.hash, amount: p.amount })), count: 3, total: "30000000" };
  count = change.count ? change.count(count) : count;
  const bound = change.recordCount ?? count;
  let record: GoalRecord = {
    v: 1,
    slug: "demo",
    streamerNode: STREAMER,
    goal: { id: "g1", kind: "goal", title: "Hat rain", mode: "refundable", target: "30000000", options: [{ id: "go", label: "Hat rain" }], startedAt: T0, endsAt: T0 + 120_000 },
    closedAt: T0 + 125_000,
    pledges,
    totals: [{ option: "go", total: "30000000", pledges: 3 }],
    result: "hit",
    reward: { effectId: "hat", fired: true },
    hubCount: { count: bound.count, total: bound.total, digest: statementDigest(canonicalJson(bound)) },
  };
  record = change.record ? change.record(record) : record;
  return {
    record,
    signature: signStatement(outcome.secretKey, "goal outcome", canonicalJson(record)),
    outcomeKey: outcome.publicKey,
    count,
    countSignature: signStatement(counter.secretKey, "hub count", canonicalJson(count)),
    countKey: counter.publicKey,
  };
}

const opts = { slug: "demo", streamerKey: STREAMER };

describe("checking a goal's public record in the browser", () => {
  it("passes a record signed by the streamer's node, bound to the hub's signed count, with the viewer's pledge in it", () => {
    const r = checkGoalLog(signedLog(), { ...opts, mine: [{ hash: h(2), outcome: "settled" }] });
    expect(r).toEqual({ outcomeSigned: true, hubCount: "matches", mine: [{ hash: h(2), outcome: "settled", inRecord: true, agrees: true }], problems: [] });
  });

  it("catches a record changed after it was signed", () => {
    const log = signedLog();
    log.record = { ...log.record, pledges: log.record.pledges.map((p) => (p.hash === h(3) ? { ...p, outcome: "released" as const } : p)) };
    const r = checkGoalLog(log, opts);
    expect(r.outcomeSigned).toBe(false);
    expect(r.problems).toContain("the streamer's signature doesn't match the record");
  });

  it("catches a pledge the hub saw held that the streamer left out of its record", () => {
    const extra = { hash: h(4), amount: "2000000" };
    const r = checkGoalLog(signedLog({ count: (c) => ({ ...c, held: [...c.held, extra], count: 4, total: "32000000" }) }), opts);
    expect(r.outcomeSigned).toBe(true);
    expect(r.hubCount).toBe("bad");
    expect(r.problems).toContain("1 pledge the hub saw held is missing from the record");
  });

  it("catches a record decided with another count than the one the hub signed", () => {
    const other: HubCount = { v: 1, slug: "demo", goalId: "g1", hub: HUB, streamerNode: STREAMER, at: T0, held: [], count: 0, total: "0" };
    const r = checkGoalLog(signedLog({ recordCount: other }), opts);
    expect(r.hubCount).toBe("bad");
    expect(r.problems).toContain("the record wasn't decided with this count");
  });

  it("catches a count the hub didn't sign", () => {
    const log = signedLog();
    log.countSignature = signStatement(outcome.secretKey, "hub count", canonicalJson(log.count));
    expect(checkGoalLog(log, opts).problems).toContain("the hub's signature doesn't match its count");
  });

  it("says when the viewer's own wallet saw something else", () => {
    const r = checkGoalLog(signedLog(), { ...opts, mine: [{ hash: h(1), outcome: "released" }, { hash: h(9), outcome: "released" }] });
    expect(r.mine.map((m) => [m.inRecord, m.agrees])).toEqual([
      [true, false],
      [false, false],
    ]);
    expect(r.problems).toEqual(["the record says one of your pledges was settled; your wallet says released", "one of your pledges isn't in the record"]);
  });

  it("catches charges a refundable goal's rules don't allow, even when signed", () => {
    const missed = checkGoalLog(signedLog({ record: (r) => ({ ...r, result: "missed" }) }), opts);
    expect(missed.outcomeSigned).toBe(true);
    expect(missed.problems).toContain("pledges were charged though the goal didn't hit");
    const noReward = checkGoalLog(signedLog({ record: (r) => ({ ...r, reward: { effectId: "hat", fired: false } }) }), opts);
    expect(noReward.problems).toContain("pledges were charged though the reward didn't fire");
  });

  it("catches a vote that charged an option that wasn't picked", () => {
    const vote = (r: GoalRecord): GoalRecord => ({
      ...r,
      goal: { ...r.goal, kind: "vote", target: undefined, options: [{ id: "go", label: "Cozy" }, { id: "b", label: "Horror" }] },
      totals: [{ option: "go", total: "30000000", pledges: 3 }, { option: "b", total: "0", pledges: 0 }],
      winner: "b",
      reward: undefined,
    });
    expect(checkGoalLog(signedLog({ record: vote }), opts).problems).toContain("pledges to an option that wasn't picked were charged");
  });

  it("catches totals that don't add up", () => {
    const r = checkGoalLog(signedLog({ record: (r) => ({ ...r, totals: [{ option: "go", total: "31000000", pledges: 3 }] }) }), opts);
    expect(r.problems).toContain("the totals for go don't add up");
  });

  it("accepts a record without a hub count, and says the count is absent", () => {
    const log = signedLog({ record: (r) => ({ ...r, hubCount: undefined }) });
    const { count: _c, countSignature: _s, countKey: _k, ...bare } = log;
    expect(checkGoalLog(bare, opts)).toMatchObject({ outcomeSigned: true, hubCount: "absent", problems: [] });
  });

  it("refuses a record for another node or streamer", () => {
    const r = checkGoalLog(signedLog(), { slug: "other", streamerKey: `02${"ee".repeat(32)}` });
    expect(r.problems.slice(0, 2)).toEqual(["the record is for another streamer", "the record names another node than the one this page pays"]);
  });
});
