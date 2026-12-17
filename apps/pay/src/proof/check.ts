/**
 * The checks behind a goal's public proof page (/s/<slug>/goal/<id>), for anyone, with no wallet.
 *
 * It runs the same check the pay page runs for a pledger (checkGoalLog), against the node key the
 * hub names for this streamer, and adds what a stranger can check that a pledger's page takes for
 * granted: that the hub's count names the node this hub runs as. What it can't check, it says.
 */
import { type GoalLog, type StreamerInfo, GoalLog as GoalLogSchema } from "@crowdcue/protocol";
import { checkGoalLog } from "@crowdcue/viewer";

export interface ProofCheck {
  id: "outcome" | "count" | "complete" | "sums" | "node";
  ok: boolean | null;
  label: string;
  detail: string;
}

export interface Proof {
  /** holds: every check passed. no_count: the record holds up, but the hub's count is missing. fails: something didn't check out. */
  verdict: "holds" | "no_count" | "fails";
  checks: ProofCheck[];
  problems: string[];
  log: GoalLog;
  /** Pledges whose hashes the visitor brought (from their own receipts, in the URL's #fragment). */
  mine: Array<{ hash: string; outcome: "settled" | "released" | null }>;
}

type Hub = Pick<StreamerInfo, "slug" | "nodePubkey"> & { hub: Pick<StreamerInfo["hub"], "pubkey"> };

const SIGNATURE = ["the streamer's signature doesn't match the record"];
const COUNT = ["the hub's signature doesn't match its count", "the record wasn't decided with this count", "the hub's count is for another goal", "the record names a hub count the log doesn't include"];
const NODE = ["the record is for another streamer", "the record names another node than the one this page pays"];

/** Hashes from a "#mine=0x…,0x…" fragment: what the visitor's own receipts say they pledged. */
export function hashesFromFragment(hash: string): string[] {
  const raw = new URLSearchParams(hash.replace(/^#/, "")).get("mine") ?? "";
  return [...new Set(raw.split(",").map((h) => h.trim().toLowerCase()))].filter((h) => /^0x[0-9a-f]{64}$/.test(h)).slice(0, 60);
}

export function proveGoal(raw: unknown, info: Hub, mineHashes: string[] = []): Proof | { error: string } {
  const parsed = GoalLogSchema.safeParse(raw);
  if (!parsed.success) return { error: "The hub's answer isn't a goal record this page can read." };
  const log = parsed.data;
  const r = checkGoalLog(log, { slug: info.slug, streamerKey: info.nodePubkey });
  const problems = [...r.problems];
  const countHub = log.count ? log.count.hub === info.hub.pubkey : null;
  if (countHub === false) problems.push("the hub's count names another node than this hub");
  const missingFromRecord = problems.filter((p) => p.includes("missing from the record"));
  const sums = problems.filter((p) => !SIGNATURE.includes(p) && !COUNT.includes(p) && !NODE.includes(p) && !p.includes("missing from the record") && !p.startsWith("the hub's count names"));
  const n = log.record.pledges.length;
  const checks: ProofCheck[] = [
    {
      id: "outcome",
      ok: r.outcomeSigned,
      label: "Signed by the streamer's node",
      detail: r.outcomeSigned ? "The record's signature matches the outcome key the hub recorded when this streamer's node first connected." : "The signature doesn't match the record: it was changed after signing, or signed by another key.",
    },
    {
      id: "count",
      ok: r.hubCount === "matches" && countHub !== false ? true : r.hubCount === "absent" ? null : false,
      label: "Counted by the hub on its own",
      detail:
        r.hubCount === "absent"
          ? "The hub didn't answer in time when the goal closed, so there is no independent count for this goal."
          : r.hubCount === "matches" && countHub !== false
            ? `The hub counted ${log.count!.count} pledge${log.count!.count === 1 ? "" : "s"} held in its channels before the streamer settled anything, signed the count, and the streamer's record names that exact count.`
            : "The hub's count doesn't check out against the record.",
    },
    {
      id: "complete",
      ok: r.hubCount === "absent" ? null : missingFromRecord.length === 0,
      label: "No pledge left out",
      detail: r.hubCount === "absent" ? "Needs the hub's count." : missingFromRecord.length === 0 ? `Every pledge the hub saw held is in the record, with the same amount (${n} in all).` : missingFromRecord[0]!,
    },
    {
      id: "sums",
      ok: sums.length === 0,
      label: "The outcome follows from the pledges",
      detail: sums.length === 0 ? (log.record.result === "hit" ? "The totals add up, and pledges were charged only because the goal was reached and its reward fired." : "The totals add up, and no pledge was charged.") : sums.join("; "),
    },
    {
      id: "node",
      ok: !problems.some((p) => NODE.includes(p)),
      label: "For this streamer's node",
      detail: "The record names the node this hub routes this streamer's payments to. A pledger's own wallet goes further: it pinned that key on its first visit.",
    },
  ];
  const byHash = new Map(log.record.pledges.map((p) => [p.hash, p.outcome]));
  const mine = mineHashes.map((hash) => ({ hash, outcome: byHash.get(hash) ?? null }));
  const verdict = problems.length ? "fails" : r.hubCount === "absent" ? "no_count" : "holds";
  return { verdict, checks, problems, log, mine };
}
