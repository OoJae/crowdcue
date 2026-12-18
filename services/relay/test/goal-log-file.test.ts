import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labelledKey, signStatement, statementDigest } from "@crowdcue/keys";
import { type GoalRecord, type HubCount, canonicalJson } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { GoalDesk } from "../src/goal-desk.js";
import { memoryLogger } from "../src/log.js";
import { STREAMER_PUBKEY } from "./fakes.js";

const S_KEY = labelledKey(new Uint8Array(32).fill(3), "crowdcue/outcome-key/v1");
const COUNT_KEY = labelledKey(new Uint8Array(32).fill(5), "crowdcue/hub-count-key/v1");
const HUB = `02${"ab".repeat(32)}`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function desk(dir: string, keepLogs?: number) {
  return new GoalDesk({
    slug: "demo",
    limits: { maxUnpaidPerViewer: 3, maxHeldPerViewer: 3, pledgeWaitMs: 1000 },
    feeMillionths: 50_000,
    send: () => null,
    log: memoryLogger(),
    dir,
    ...(keepLogs ? { keepLogs } : {}),
  });
}

/** H's count and S's signed record for goal `n`, the record naming the count. */
function goal(n: number) {
  const count: HubCount = { v: 1, slug: "demo", goalId: `g${n}`, hub: HUB, streamerNode: STREAMER_PUBKEY, at: 1000 + n, held: [], count: 0, total: "0" };
  const record: GoalRecord = {
    v: 1,
    slug: "demo",
    streamerNode: STREAMER_PUBKEY,
    goal: { id: `g${n}`, kind: "goal", title: "Boss mode", mode: "refundable", target: "1", options: [{ id: "main", label: "Boss mode" }], startedAt: 1, endsAt: 2 },
    closedAt: 3,
    pledges: [],
    totals: [{ option: "main", total: "0", pledges: 0 }],
    result: "missed",
    hubCount: { count: 0, total: "0", digest: statementDigest(canonicalJson(count)) },
  };
  return {
    count,
    countSignature: signStatement(COUNT_KEY.secretKey, "hub count", canonicalJson(count)),
    record,
    signature: signStatement(S_KEY.secretKey, "goal outcome", canonicalJson(record)),
  };
}

const lines = (dir: string) => readFileSync(join(dir, "goals-demo.jsonl"), "utf8").split("\n").filter(Boolean).length;

describe("the goal log's file", () => {
  it("takes an agent's last day of records, sent again oldest first after a restart, without writing any again or losing H's counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "goal-log-"));
    dirs.push(dir);
    const goals = Array.from({ length: 8 }, (_, i) => goal(i));
    const first = desk(dir, 5);
    for (const g of goals) {
      first.onCount(g.count, g.countSignature);
      expect(first.onOutcome(g.record, g.signature, S_KEY.publicKey, COUNT_KEY.publicKey)?.count).toEqual(g.count);
    }
    expect(lines(dir)).toBe(8);

    // More records come back than the desk keeps in memory: none may push out the one sent next.
    const second = desk(dir, 5);
    for (const g of goals) second.onOutcome(g.record, g.signature, S_KEY.publicKey, COUNT_KEY.publicKey);
    expect(lines(dir)).toBe(8);
    for (const g of goals.slice(3)) expect(second.log(g.record.goal.id)?.count).toEqual(g.count);
  });

  it("keeps a record's line with H's count over a later line of the same record without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "goal-log-"));
    dirs.push(dir);
    const g = goal(1);
    const first = desk(dir);
    first.onCount(g.count, g.countSignature);
    first.onOutcome(g.record, g.signature, S_KEY.publicKey, COUNT_KEY.publicKey);
    // What a relay before this fix wrote when the agent sent the record again.
    appendFileSync(join(dir, "goals-demo.jsonl"), `${JSON.stringify({ record: g.record, signature: g.signature, outcomeKey: S_KEY.publicKey })}\n`);

    expect(desk(dir).log("g1")?.count).toEqual(g.count);
  });
});
