import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyStatement } from "@crowdcue/keys";
import { type ApiError, type GoalHistoryEntry, type GoalLog, type GoalRecord, type GoalView, HubCount, type PledgeGrant, type PledgeReleaseReason, type PledgeStatus, type RelayToAgent, GoalLog as GoalLogSchema, canonicalJson } from "@crowdcue/protocol";
import type { SpendCaps } from "./caps.js";
import type { Logger } from "./log.js";

export type PledgeResult = { ok: true; grant: PledgeGrant } | { ok: false; status: number; error: ApiError };

export interface GoalLimits {
  /** Pledge invoices one viewer may hold unpaid at once. */
  maxUnpaidPerViewer: number;
  /** Pledges one viewer may have held on one goal. */
  maxHeldPerViewer: number;
  /** How long a pledge request waits for the agent's invoice. */
  pledgeWaitMs: number;
}

interface Handed {
  goalId: string;
  optionId: string;
  viewer: string;
  amount: string;
  expiresAt: number;
  state: "handed" | "held" | "settled" | "released" | "abandoned";
  reason?: PledgeReleaseReason;
  at: number;
}

/** Ended goals stay on the pay page this long. */
const SHOW_ENDED_MS = 10 * 60_000;
/** Pledge records are kept this long after their goal ends, so a page can still ask how one ended. */
const KEEP_PLEDGES_MS = 60 * 60_000;
/** No pledge is handed out with less than this left before its goal ends. */
const MIN_LEFT_MS = 3000;
/**
 * Logs kept in memory per streamer (all of them stay in the file): more than the day of records an
 * agent sends again when it reconnects, at one goal every few minutes.
 */
const MAX_LOGS = 1000;

/** The hub's fee on `amount`, rounded up (the same rule as for taps). */
const fee = (amount: bigint, millionths: number) => (amount * BigInt(millionths) + 999_999n) / 1_000_000n;

/**
 * One streamer's goals at the relay: the agent's latest view of each, the pledges handed to
 * viewers, H's counts, and the signed public log.
 *
 * The relay's own part in a goal is the count: it knows which pledge hashes it handed out for
 * which goal, so when the goal closes it can count them on H's channels to S without asking S.
 */
export class GoalDesk {
  private readonly views = new Map<string, GoalView>();
  private readonly pledges = new Map<string, Handed>();
  private readonly waiters = new Map<string, (answer: RelayToAgentAnswer) => void>();
  private readonly counts = new Map<string, { count: HubCount; signature: string }>();
  private readonly logs = new Map<string, GoalLog>();
  /** The signature of every record in the file, by goal, including those no longer kept in memory. */
  private readonly stored = new Map<string, string>();
  private readonly file: string | null;
  /** H's counts, written as they are made: a restart between H's count and S's record would lose one otherwise. */
  private readonly countsFile: string | null;
  readonly counters = { requested: 0, granted: 0, refused: 0, timedOut: 0, counts: 0, outcomes: 0, badOutcomes: 0 };

  constructor(
    private readonly d: {
      slug: string;
      limits: GoalLimits;
      feeMillionths: number;
      /** Sends to this streamer's agent, or null while it is offline. */
      send: () => ((m: RelayToAgent) => void) | null;
      log: Logger;
      /** Where the public log is kept; null keeps it in memory. */
      dir: string | null;
      /** Real-money caps: each pledge is held against them until its goal ends (settled: spent; released: given back). */
      caps?: () => SpendCaps | null;
      now?: () => number;
      /** Logs kept in memory (tests). */
      keepLogs?: number;
    },
  ) {
    this.file = d.dir ? join(d.dir, `goals-${d.slug}.jsonl`) : null;
    if (this.file && existsSync(this.file)) {
      for (const line of readFileSync(this.file, "utf8").split("\n")) {
        if (!line) continue;
        try {
          const log = GoalLogSchema.parse(JSON.parse(line));
          const id = log.record.goal.id;
          const before = this.logs.get(id);
          // A record sent again after a restart was once written without H's count (see onOutcome):
          // the line with the count stands.
          if (!(before && before.signature === log.signature && before.count && !log.count)) this.logs.set(id, log);
          this.stored.set(id, log.signature);
        } catch {
          // a torn last line
        }
      }
      while (this.logs.size > this.keep) this.logs.delete(this.logs.keys().next().value as string);
    }
    this.countsFile = d.dir ? join(d.dir, `counts-${d.slug}.jsonl`) : null;
    if (this.countsFile && existsSync(this.countsFile)) {
      for (const line of readFileSync(this.countsFile, "utf8").split("\n")) {
        if (!line) continue;
        try {
          const { count, signature } = JSON.parse(line) as { count: unknown; signature: unknown };
          if (typeof signature !== "string") continue;
          const c = HubCount.parse(count);
          this.counts.set(c.goalId, { count: c, signature });
        } catch {
          // a torn last line
        }
      }
      while (this.counts.size > this.keep) this.counts.delete(this.counts.keys().next().value as string);
    }
  }

  private get keep(): number {
    return this.d.keepLogs ?? MAX_LOGS;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private ended(hash: string, state: "held" | "settled" | "released" | "abandoned"): void {
    if (state === "settled") this.d.caps?.()?.spent(hash);
    else if (state !== "held") this.d.caps?.()?.release(hash);
  }

  // ---- From the agent ---------------------------------------------------------------------------

  onGoal(view: GoalView): void {
    this.views.set(view.id, view);
  }

  onGrant(reqId: string, answer: { hash: string; invoice: string; expiresAt: number }): void {
    this.waiters.get(reqId)?.({ kind: "grant", ...answer });
  }

  onRefused(reqId: string, reason: "closed" | "full" | "unknown_goal" | "bad_request" | "internal"): void {
    this.waiters.get(reqId)?.({ kind: "refused", reason });
  }

  onPledge(hash: string, goalId: string, state: "held" | "settled" | "released", reason?: PledgeReleaseReason): void {
    const p = this.pledges.get(hash);
    if (!p || p.goalId !== goalId) return; // not one this relay handed out
    this.ended(hash, state);
    p.state = state;
    p.at = this.now();
    if (reason) p.reason = reason;
  }

  /** H's count for a goal, made by the relay when the agent said the goal closed. */
  onCount(count: HubCount, signature: string): void {
    this.counts.set(count.goalId, { count, signature });
    while (this.counts.size > this.keep) this.counts.delete(this.counts.keys().next().value as string);
    if (this.countsFile) {
      mkdirSync(this.d.dir!, { recursive: true });
      appendFileSync(this.countsFile, `${JSON.stringify({ count, signature })}\n`);
    }
    this.counters.counts++;
  }

  /**
   * S's signed record. Kept only if `outcomeKey` (the key pinned for this streamer) signed it and it
   * is about this streamer; H's count for the goal goes beside it.
   */
  onOutcome(record: GoalRecord, signature: string, outcomeKey: string | null, countKey: string): GoalLog | null {
    if (record.slug !== this.d.slug || !outcomeKey || !verifyStatement(outcomeKey, "goal outcome", canonicalJson(record), signature)) {
      this.counters.badOutcomes++;
      this.d.log.anomaly("goal_outcome_rejected", { slug: this.d.slug, goalId: record.goal.id });
      return null;
    }
    const known = this.logs.get(record.goal.id);
    const count = this.counts.get(record.goal.id);
    // Sent again after a reconnect: an agent sends the last day's records each time, oldest first.
    if (known && known.signature === signature && (known.count || !count)) return known;
    // Older than the logs kept in memory and already in the file. Storing it again would push out the
    // next-oldest log, which the agent sends next, and so on through the whole batch.
    if (!known && this.stored.get(record.goal.id) === signature) return null;
    const log: GoalLog = { record, signature, outcomeKey, ...(count ? { count: count.count, countSignature: count.signature, countKey } : {}) };
    this.logs.set(record.goal.id, log);
    this.stored.set(record.goal.id, signature);
    while (this.logs.size > this.keep) this.logs.delete(this.logs.keys().next().value as string);
    if (this.file) {
      mkdirSync(this.d.dir!, { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(log)}\n`);
    }
    this.counters.outcomes++;
    // Every pledge this relay handed out for the goal now has its end, even if a message was lost.
    for (const p of record.pledges) {
      const h = this.pledges.get(p.hash);
      if (h && (h.state === "handed" || h.state === "held")) h.state = p.outcome;
      if (h) this.ended(p.hash, p.outcome);
    }
    return log;
  }

  // ---- For viewers ------------------------------------------------------------------------------

  /** Open goals, and ones that ended a few minutes ago. */
  list(): GoalView[] {
    const now = this.now();
    return [...this.views.values()].filter((g) => g.phase !== "ended" || (g.closedAt ?? g.endsAt) + SHOW_ENDED_MS > now).sort((a, b) => a.startedAt - b.startedAt);
  }

  log(goalId: string): GoalLog | null {
    return this.logs.get(goalId) ?? null;
  }

  history(): GoalHistoryEntry[] {
    return [...this.logs.values()]
      .map((l) => ({
        id: l.record.goal.id,
        title: l.record.goal.title,
        kind: l.record.goal.kind,
        result: l.record.result,
        closedAt: l.record.closedAt,
        charged: l.record.pledges.reduce((s, p) => (p.outcome === "settled" ? s + BigInt(p.amount) : s), 0n).toString(),
      }))
      .sort((a, b) => b.closedAt - a.closedAt);
  }

  /**
   * After a goal's record: the nodes that paid pledges to it, and how many pledges this relay saw
   * held that the record leaves without an end (should be none).
   */
  paidPledges(goalId: string): { nodes: string[]; unrecorded: number } {
    const nodes = new Set<string>();
    let unrecorded = 0;
    for (const p of this.pledges.values()) {
      if (p.goalId !== goalId) continue;
      if (p.state === "settled" || p.state === "released") nodes.add(p.viewer);
      else if (p.state === "held") {
        nodes.add(p.viewer);
        unrecorded++;
      }
    }
    return { nodes: [...nodes], unrecorded };
  }

  /** The nodes of the viewers holding pledges to this goal. */
  pledgersFor(goalId: string): Set<string> {
    const out = new Set<string>();
    for (const p of this.pledges.values()) if (p.goalId === goalId && (p.state === "held" || p.state === "handed")) out.add(p.viewer);
    return out;
  }

  handedFor(goalId: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const [hash, p] of this.pledges) if (p.goalId === goalId && p.state !== "abandoned") out.set(hash, p.amount);
    return out;
  }

  status(hash: string): PledgeStatus | null {
    const p = this.pledges.get(hash);
    if (!p) return null;
    if (p.state === "released") return { state: "released", goalId: p.goalId, reason: p.reason ?? "missed" };
    if (p.state === "abandoned") return { state: "released", goalId: p.goalId, reason: "cancelled" };
    return { state: p.state, goalId: p.goalId };
  }

  /** The viewer gave up before paying. False if this relay never handed out `hash`. */
  abandon(hash: string): boolean {
    const p = this.pledges.get(hash);
    if (!p) return false;
    if (p.state !== "handed") return true;
    p.state = "abandoned";
    p.at = this.now();
    this.ended(hash, "abandoned");
    this.d.send()?.({ type: "abandoned", hash });
    return true;
  }

  /** One pledge invoice for `viewer`, or the reason there isn't one. */
  async pledge(goalId: string, optionId: string, amount: string, viewer: string): Promise<PledgeResult> {
    const refuse = (status: number, error: ApiError): PledgeResult => {
      this.counters.refused++;
      return { ok: false, status, error };
    };
    this.counters.requested++;
    const send = this.d.send();
    if (!send) return refuse(503, { error: "paused", paused: "agent_offline" });
    const g = this.views.get(goalId);
    if (!g) return refuse(404, { error: "unknown_goal" });
    const now = this.now();
    if (g.phase !== "open" || g.endsAt - now < MIN_LEFT_MS) return refuse(409, { error: "goal_closed" });
    if (!g.options.some((o) => o.id === optionId)) return refuse(400, { error: "bad_request", message: "no such option" });
    const a = BigInt(amount);
    if (a < BigInt(g.minPledge) || a > BigInt(g.maxPledge)) return refuse(400, { error: "bad_amount", message: `pledge between ${g.minPledge} and ${g.maxPledge}` });
    let unpaid = 0;
    let held = 0;
    for (const p of this.pledges.values()) {
      if (p.viewer !== viewer) continue;
      if (p.state === "handed" && p.expiresAt > now) unpaid++;
      if (p.goalId === goalId && (p.state === "held" || p.state === "settled")) held++;
    }
    if (unpaid >= this.d.limits.maxUnpaidPerViewer) return refuse(429, { error: "too_many_open" });
    if (held >= this.d.limits.maxHeldPerViewer) return refuse(429, { error: "too_many_open", message: "you have as many pledges on this goal as one viewer may" });
    const caps = this.d.caps?.() ?? null;
    if (caps) {
      const no = caps.check(this.d.slug, viewer, a, fee(a, this.d.feeMillionths));
      if (no) return refuse(no.error === "spend_cap" ? 429 : 400, no.error === "unavailable" ? { error: "bad_amount", message: no.message } : no);
    }

    const reqId = randomBytes(8).toString("hex");
    const answer = await new Promise<RelayToAgentAnswer | null>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(reqId);
        resolve(null);
      }, this.d.limits.pledgeWaitMs);
      this.waiters.set(reqId, (x) => {
        clearTimeout(timer);
        this.waiters.delete(reqId);
        resolve(x);
      });
      send({ type: "pledge_request", reqId, goalId, optionId, amount: a.toString(), viewer });
    });
    if (!answer) {
      this.counters.timedOut++;
      return refuse(503, { error: "busy", retryAfterMs: 1000 });
    }
    if (answer.kind === "refused") {
      switch (answer.reason) {
        case "closed":
          return refuse(409, { error: "goal_closed" });
        case "full":
          return refuse(409, { error: "goal_full" });
        case "unknown_goal":
          return refuse(404, { error: "unknown_goal" });
        case "bad_request":
          return refuse(400, { error: "bad_request" });
        default:
          return refuse(503, { error: "internal", message: "the streamer's node couldn't make the invoice" });
      }
    }
    if (this.pledges.has(answer.hash)) {
      // Never hand one invoice to two viewers, whatever the agent sends.
      this.d.log.error("the agent sent a pledge invoice that was handed out before", { slug: this.d.slug, hash: answer.hash });
      return refuse(503, { error: "internal" });
    }
    if (caps) {
      // Another pledge or tap of this viewer's may have got in while the invoice was made.
      const no = caps.hold(answer.hash, this.d.slug, viewer, a, fee(a, this.d.feeMillionths));
      if (no) {
        send({ type: "abandoned", hash: answer.hash });
        return refuse(429, no);
      }
    }
    this.pledges.set(answer.hash, { goalId, optionId, viewer, amount: a.toString(), expiresAt: answer.expiresAt, state: "handed", at: now });
    this.counters.granted++;
    return {
      ok: true,
      grant: { hash: answer.hash, invoice: answer.invoice, goalId, optionId, amount: a.toString(), fee: fee(a, this.d.feeMillionths).toString(), expiresAt: answer.expiresAt, endsAt: g.endsAt },
    };
  }

  // ---- Housekeeping -----------------------------------------------------------------------------

  /** The agent went away: nobody waits for an invoice from it. */
  detach(): void {
    for (const w of [...this.waiters.values()]) w({ kind: "refused", reason: "internal" });
  }

  prune(): void {
    const now = this.now();
    for (const [id, g] of this.views) if (g.phase === "ended" && (g.closedAt ?? g.endsAt) + SHOW_ENDED_MS < now) this.views.delete(id);
    for (const [hash, p] of this.pledges) {
      const g = this.views.get(p.goalId);
      if (!g && p.expiresAt + KEEP_PLEDGES_MS < now) {
        this.pledges.delete(hash);
        this.d.caps?.()?.release(hash);
      }
    }
    for (const id of this.counts.keys()) if (!this.views.has(id) && this.logs.has(id)) this.counts.delete(id);
  }

  stats() {
    return { goals: this.views.size, open: [...this.views.values()].filter((g) => g.phase !== "ended").length, pledges: this.pledges.size, logs: this.logs.size, ...this.counters };
  }
}

type RelayToAgentAnswer = { kind: "grant"; hash: string; invoice: string; expiresAt: number } | { kind: "refused"; reason: "closed" | "full" | "unknown_goal" | "bad_request" | "internal" };
