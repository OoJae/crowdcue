import { statementDigest, verifyStatement } from "@crowdcue/keys";
import { type GoalLog, canonicalJson } from "@crowdcue/protocol";

/** What a viewer's own node saw become of one pledge. */
export interface MyPledge {
  hash: string;
  /** settled: this node paid it (it has the receipt). released: the payment failed back. */
  outcome: "settled" | "released";
}

export interface GoalLogCheck {
  /** The streamer's node signed this record with the outcome key the relay pinned for it. */
  outcomeSigned: boolean;
  /** The hub's count: signed and bound to the record, missing (the hub didn't answer in time), or wrong. */
  hubCount: "matches" | "absent" | "bad";
  /** Each of this viewer's pledges: in the record, and with the outcome their own node saw. */
  mine: Array<MyPledge & { inRecord: boolean; agrees: boolean }>;
  /** Everything that didn't check out, in words. Empty means the record holds up. */
  problems: string[];
}

/**
 * Checks a goal's public record, in the viewer's browser, against what the viewer knows for
 * themselves:
 *
 *  - S's signature over the record (with the outcome key in the log);
 *  - H's signature over its count, that the record names that exact count (by digest), and that
 *    every pledge H saw held is in S's record with the same amount: S can't leave a pledge out;
 *  - the totals add up from the pledges, and the result follows from the totals;
 *  - each of the viewer's own pledges is in the record with the outcome their node saw.
 *
 * `streamerKey` is the node key the viewer pinned for this streamer.
 */
export function checkGoalLog(log: GoalLog, opts: { slug: string; streamerKey: string; mine?: MyPledge[] }): GoalLogCheck {
  const problems: string[] = [];
  const { record } = log;
  if (record.slug !== opts.slug) problems.push("the record is for another streamer");
  if (record.streamerNode !== opts.streamerKey) problems.push("the record names another node than the one this page pays");

  const outcomeSigned = verifyStatement(log.outcomeKey, "goal outcome", canonicalJson(record), log.signature);
  if (!outcomeSigned) problems.push("the streamer's signature doesn't match the record");

  let hubCount: GoalLogCheck["hubCount"] = "absent";
  if (log.count) {
    const c = log.count;
    const countOk = !!log.countKey && !!log.countSignature && verifyStatement(log.countKey, "hub count", canonicalJson(c), log.countSignature);
    const bound = record.hubCount?.digest === statementDigest(canonicalJson(c)) && record.hubCount.count === c.count && record.hubCount.total === c.total;
    const same = c.goalId === record.goal.id && c.slug === record.slug && c.streamerNode === record.streamerNode;
    const inRecord = new Map(record.pledges.map((p) => [p.hash, p.amount]));
    const missing = c.held.filter((h) => inRecord.get(h.hash) !== h.amount);
    if (!countOk) problems.push("the hub's signature doesn't match its count");
    if (!bound) problems.push("the record wasn't decided with this count");
    if (!same) problems.push("the hub's count is for another goal");
    if (missing.length) problems.push(`${missing.length} pledge${missing.length === 1 ? "" : "s"} the hub saw held ${missing.length === 1 ? "is" : "are"} missing from the record`);
    hubCount = countOk && bound && same && !missing.length ? "matches" : "bad";
  } else if (record.hubCount) problems.push("the record names a hub count the log doesn't include");

  // Totals from the pledges, and the result from the totals.
  for (const t of record.totals) {
    const ps = record.pledges.filter((p) => p.option === t.option);
    if (ps.length !== t.pledges || ps.reduce((s, p) => s + BigInt(p.amount), 0n) !== BigInt(t.total)) problems.push(`the totals for ${t.option} don't add up`);
  }
  const settled = record.pledges.filter((p) => p.outcome === "settled");
  if (record.result !== "hit" && record.goal.mode !== "all_pay" && settled.length) problems.push("pledges were charged though the goal didn't hit");
  if (record.goal.kind === "vote" && settled.some((p) => p.option !== record.winner)) problems.push("pledges to an option that wasn't picked were charged");
  if (record.reward && !record.reward.fired && record.goal.mode !== "all_pay" && settled.length) problems.push("pledges were charged though the reward didn't fire");

  const byHash = new Map(record.pledges.map((p) => [p.hash, p]));
  const mine = (opts.mine ?? []).map((m) => {
    const p = byHash.get(m.hash);
    const agrees = !!p && p.outcome === m.outcome;
    if (!p) problems.push("one of your pledges isn't in the record");
    else if (!agrees) problems.push(`the record says one of your pledges was ${p.outcome}; your wallet says ${m.outcome}`);
    return { ...m, inRecord: !!p, agrees };
  });
  return { outcomeSigned, hubCount, mine, problems };
}
