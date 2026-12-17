import { labelledKey, signStatement, statementDigest } from "@crowdcue/keys";
import { type GoalLog, type GoalRecord, type HubCount, canonicalJson } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { hashesFromFragment, proveGoal } from "../src/proof/check.js";

const HUB = `02${"11".repeat(32)}`;
const OTHER_HUB = `03${"22".repeat(32)}`;
const STREAMER = `02${"33".repeat(32)}`;
const T0 = 1_797_500_000_000;
const outcome = labelledKey(new Uint8Array(32).fill(7), "crowdcue/outcome-key/v1");
const counter = labelledKey(new Uint8Array(32).fill(9), "crowdcue/hub-count-key/v1");
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const info = { slug: "demo", nodePubkey: STREAMER, hub: { pubkey: HUB } };

/** A 0.3 CKB goal three pledges reached, signed by S and counted by H; `missed` makes it a miss with every pledge released. */
function signedLog(o: { missed?: boolean; hub?: string; noCount?: boolean; record?: (r: GoalRecord) => GoalRecord } = {}): GoalLog {
  const outcomeOf = o.missed ? ("released" as const) : ("settled" as const);
  const pledges = [
    { hash: h(1), option: "go", amount: "10000000", outcome: outcomeOf },
    { hash: h(2), option: "go", amount: "15000000", outcome: outcomeOf },
    { hash: h(3), option: "go", amount: o.missed ? "1000000" : "5000000", outcome: outcomeOf },
  ];
  const total = pledges.reduce((s, p) => s + BigInt(p.amount), 0n).toString();
  const count: HubCount = { v: 1, slug: "demo", goalId: "g1", hub: o.hub ?? HUB, streamerNode: STREAMER, at: T0 + 121_000, held: pledges.map((p) => ({ hash: p.hash, amount: p.amount })), count: 3, total };
  let record: GoalRecord = {
    v: 1,
    slug: "demo",
    streamerNode: STREAMER,
    goal: { id: "g1", kind: "goal", title: "Boss mode for everyone", mode: "refundable", target: "30000000", options: [{ id: "go", label: "Boss mode" }], startedAt: T0, endsAt: T0 + 120_000 },
    closedAt: T0 + 125_000,
    pledges,
    totals: [{ option: "go", total, pledges: 3 }],
    result: o.missed ? "missed" : "hit",
    reward: { effectId: "boss", fired: !o.missed },
    ...(o.noCount ? {} : { hubCount: { count: count.count, total: count.total, digest: statementDigest(canonicalJson(count)) } }),
  };
  record = o.record ? o.record(record) : record;
  const log: GoalLog = { record, signature: signStatement(outcome.secretKey, "goal outcome", canonicalJson(record)), outcomeKey: outcome.publicKey };
  if (!o.noCount) Object.assign(log, { count, countSignature: signStatement(counter.secretKey, "hub count", canonicalJson(count)), countKey: counter.publicKey });
  return log;
}

describe("a goal's public proof page", () => {
  it("says a reached goal's record holds up, with every check passed", () => {
    const p = proveGoal(signedLog(), info);
    if ("error" in p) throw new Error(p.error);
    expect(p.verdict).toBe("holds");
    expect(p.problems).toEqual([]);
    expect(p.checks.map((c) => [c.id, c.ok])).toEqual([
      ["outcome", true],
      ["count", true],
      ["complete", true],
      ["sums", true],
      ["node", true],
    ]);
    expect(p.checks.find((c) => c.id === "sums")!.detail).toContain("reached");
  });

  it("says a missed goal holds up when nothing was charged", () => {
    const p = proveGoal(signedLog({ missed: true }), info);
    if ("error" in p) throw new Error(p.error);
    expect(p.verdict).toBe("holds");
    expect(p.checks.find((c) => c.id === "sums")!.detail).toBe("The totals add up, and no pledge was charged.");
  });

  it("fails a record changed after it was signed", () => {
    const log = signedLog();
    log.record = { ...log.record, pledges: log.record.pledges.map((x) => (x.hash === h(3) ? { ...x, outcome: "released" as const } : x)) };
    const p = proveGoal(log, info);
    if ("error" in p) throw new Error(p.error);
    expect(p.verdict).toBe("fails");
    expect(p.checks.find((c) => c.id === "outcome")!.ok).toBe(false);
  });

  it("fails a record that charged pledges on a missed goal, even when the streamer signed it", () => {
    const p = proveGoal(signedLog({ record: (r) => ({ ...r, result: "missed", reward: { effectId: "boss", fired: false } }) }), info);
    if ("error" in p) throw new Error(p.error);
    expect(p.verdict).toBe("fails");
    expect(p.checks.find((c) => c.id === "outcome")!.ok).toBe(true);
    expect(p.checks.find((c) => c.id === "sums")!.ok).toBe(false);
  });

  it("fails a count that names another hub node than this hub", () => {
    const p = proveGoal(signedLog({ hub: OTHER_HUB }), info);
    if ("error" in p) throw new Error(p.error);
    expect(p.verdict).toBe("fails");
    expect(p.checks.find((c) => c.id === "count")!.ok).toBe(false);
    expect(p.problems).toContain("the hub's count names another node than this hub");
  });

  it("fails a record for a node other than the one this hub routes the streamer's payments to", () => {
    const p = proveGoal(signedLog(), { ...info, nodePubkey: `03${"44".repeat(32)}` });
    if ("error" in p) throw new Error(p.error);
    expect(p.verdict).toBe("fails");
    expect(p.checks.find((c) => c.id === "node")!.ok).toBe(false);
  });

  it("holds up without the hub's count, but says the count is missing", () => {
    const p = proveGoal(signedLog({ noCount: true }), info);
    if ("error" in p) throw new Error(p.error);
    expect(p.verdict).toBe("no_count");
    expect(p.checks.find((c) => c.id === "count")!.ok).toBeNull();
    expect(p.checks.find((c) => c.id === "complete")!.ok).toBeNull();
  });

  it("finds the visitor's own pledges from the URL fragment, and says which aren't in the record", () => {
    const fragment = `#mine=${h(2)},${h(9).toUpperCase().replace("0X", "0x")},nonsense,${h(2)}`;
    const mine = hashesFromFragment(fragment);
    expect(mine).toEqual([h(2), h(9)]);
    const p = proveGoal(signedLog(), info, mine);
    if ("error" in p) throw new Error(p.error);
    expect(p.mine).toEqual([
      { hash: h(2), outcome: "settled" },
      { hash: h(9), outcome: null },
    ]);
  });

  it("refuses an answer that isn't a goal record", () => {
    expect(proveGoal({ hello: "world" }, info)).toEqual({ error: "The hub's answer isn't a goal record this page can read." });
  });
});
