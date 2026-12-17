/**
 * The goal book under random sequences: pledges paid in time, paid while the goal closes, never
 * paid, or whose payment went away; goals that run out, are closed early or are cancelled; rewards
 * that fire or don't. Whatever happens, the rules hold:
 *   - every pledge ends: settled, released, or (never paid) dropped, and fnn agrees;
 *   - a pledge is charged only if it was held when the goal was decided, the goal wasn't cancelled,
 *     and it was reached with its reward fired (or the goal is all-pay);
 *   - a pledge moves forward only: the relay hears "held" before an outcome, and one outcome;
 *   - what the goal says it charged is what was settled, and its signed record lists every pledge
 *     that counted, once, with what happened to it.
 * Seeded, so a failure names the seed that reproduces it.
 */
import type { Hex } from "@crowdcue/fiber-rpc";
import { labelledKey, signStatement, verifyStatement } from "@crowdcue/keys";
import { type AgentToRelay, GoalSpec, type HubCount, canonicalJson } from "@crowdcue/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConfig } from "../src/config.js";
import { GoalBook } from "../src/goals.js";
import { memoryLogger } from "../src/log.js";
import { FakeFnn, FakeOverlay, SEED, effects } from "./fakes.js";

const NODE = `02${"aa".repeat(32)}`;
const HUB = `03${"bb".repeat(32)}`;
const VIEWER = `02${"cc".repeat(32)}`;
const COUNT_KEY = labelledKey(new Uint8Array(32).fill(9), "crowdcue/hub-count-key/v1");
const CKB = 100_000_000n;
const SEEDS = Number(process.env.CROWDCUE_GOAL_SEEDS ?? 120);

/** mulberry32: small, seedable, good enough to pick test cases. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! };
}

type Fate = "in_time" | "while_closing" | "never" | "gone";
type Close = "time" | "early" | "cancel";

function world() {
  const fnn = new FakeFnn();
  const overlay = new FakeOverlay();
  const log = memoryLogger();
  const sent: AgentToRelay[] = [];
  const config = AgentConfig.parse({
    slug: "demo",
    name: "Demo",
    network: "dev",
    fnn: {},
    seed: "11".repeat(32),
    relay: { url: "ws://relay/agent", token: "relay-token-123456" },
    overlay: { token: "overlay-token-123456" },
    effects: effects([{ id: "wave" }, { id: "boss" }]),
    goals: { countWaitMs: 500, rewardWindowMs: 5000 },
  });
  let book: GoalBook;
  const send = (m: AgentToRelay) => {
    sent.push(m);
    if (m.type === "goal_close") queueMicrotask(() => book.onCount(...hubCount(m.goalId)));
  };
  const hubCount = (goalId: string): [HubCount, string] => {
    const held = [...fnn.invoices]
      .filter(([h, i]) => i.status === "Received" && !fnn.tlcs.has(h) && book.pledge(h)?.goalId === goalId)
      .map(([hash, i]) => ({ hash, amount: BigInt(i.amount).toString() }))
      .sort((a, b) => (a.hash < b.hash ? -1 : 1));
    const count: HubCount = { v: 1, slug: "demo", goalId, hub: HUB, streamerNode: NODE, at: Date.now(), held, count: held.length, total: held.reduce((s, x) => s + BigInt(x.amount), 0n).toString() };
    return [count, signStatement(COUNT_KEY.secretKey, "hub count", canonicalJson(count))];
  };
  book = new GoalBook({ fnn, seed: SEED, config, overlay, send, log, nodePubkey: NODE, path: null });
  book.countKey = COUNT_KEY.publicKey;
  return { fnn, overlay, log, sent, book };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("the goal book, under random sequences", () => {
  it(`keeps its rules over ${SEEDS} random goals`, async () => {
    // So the run can't pass by never reaching the interesting cases.
    const seen = { charged: 0, missed: 0, cancelled: 0, rewardFailed: 0, dropped: 0, countedWhileClosing: 0, lateReleased: 0, gone: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = rng(seed);
      const w = world();
      const mode = r.pick(["refundable", "refundable", "all_pay"] as const);
      const withReward = r.next() < 0.7;
      const rewardFires = r.next() < 0.75;
      const target = BigInt(r.int(1, 6)) * CKB;
      const close = r.pick(["time", "early", "cancel", "time"] as const satisfies readonly Close[]);
      w.overlay.onFire = (m) => queueMicrotask(() => (rewardFires ? w.book.ack(m.id) : w.book.nack(m.id, "vts_hotkey_not_found")));
      const g = w.book.start(
        GoalSpec.parse({ kind: "goal", title: "Hat rain", target: target.toString(), mode, options: [{ id: "main", label: "Hat rain" }], durationMs: 120_000, minPledge: "1000", maxPledge: (10n * CKB).toString(), ...(withReward ? { rewardEffectId: "boss" } : {}) }),
      );

      // Pledges: each asked for, then paid in time, paid while the goal closes, never paid, or paid and then gone.
      const pledges: Array<{ hash: Hex; amount: bigint; fate: Fate }> = [];
      const n = r.int(0, 8);
      for (let i = 0; i < n; i++) {
        const amount = BigInt(r.int(1, 30)) * (CKB / 10n);
        const reqId = `s${seed}-${i}`;
        await w.book.request({ type: "pledge_request", reqId, goalId: g.id, optionId: "main", amount: amount.toString(), viewer: VIEWER });
        const grant = w.sent.find((m) => m.type === "pledge_grant" && m.reqId === reqId) as Extract<AgentToRelay, { type: "pledge_grant" }> | undefined;
        if (!grant) continue;
        const fate = r.pick(["in_time", "in_time", "while_closing", "never", "gone"] as const satisfies readonly Fate[]);
        const hash = grant.hash as Hex;
        pledges.push({ hash, amount, fate });
        if (fate === "in_time" || fate === "gone") {
          w.fnn.pay(hash);
          await w.book.received(hash);
          // The viewer's channel went away with the payment on it, before the goal ends.
          if (fate === "gone") w.fnn.tlcs.set(hash, "gone");
        }
      }

      // The close, with the late payments landing while it runs. fnn refuses money for an invoice it cancelled.
      const late = async () => {
        for (const p of pledges.filter((x) => x.fate === "while_closing")) {
          if (w.fnn.status(p.hash) !== "Open") continue;
          w.fnn.pay(p.hash);
          await w.book.received(p.hash);
        }
      };
      // Held, with the money still there, before the close began: these must count. A payment that
      // lands while it runs counts too if it beats the decision.
      const heldBefore = new Set(w.book.pledgesOf(g.id).filter((p) => p.state === "held" && !w.fnn.tlcs.has(p.hash)).map((p) => p.hash));
      const closing = close === "time" ? vi.advanceTimersByTimeAsync(120_000) : close === "early" ? w.book.closeNow(g.id) : w.book.cancelGoal(g.id);
      await late();
      await closing;
      await vi.advanceTimersByTimeAsync(10_000);
      await w.book.idle();

      const ctx = `seed ${seed}: ${mode}, target ${target}, reward ${withReward ? (rewardFires ? "fires" : "fails") : "none"}, close ${close}, fates ${pledges.map((p) => p.fate).join(",")}`;
      const view = w.book.view(g);
      expect(view.phase, ctx).toBe("ended");
      const all = w.book.pledgesOf(g.id);

      // Every pledge ended, and fnn agrees with how.
      for (const p of all) {
        expect(["settled", "released", "dropped"], `${ctx}: ${p.hash} is ${p.state}`).toContain(p.state);
        if (p.state === "settled") expect(w.fnn.status(p.hash), ctx).toBe("Paid");
        else expect(w.fnn.status(p.hash), `${ctx}: ${p.hash} ${p.state}`).toBe("Cancelled");
      }

      // What the decision counted: the record's pledges whose money was there (not gone), each one held first.
      const o = w.sent.find((m): m is Extract<AgentToRelay, { type: "goal_outcome" }> => m.type === "goal_outcome" && m.record.goal.id === g.id);
      expect(o, ctx).toBeDefined();
      const heard = (h: Hex) => w.sent.filter((m): m is Extract<AgentToRelay, { type: "pledge" }> => m.type === "pledge" && m.hash === h).map((m) => m.state);
      const heldAtDecision = new Set(o!.record.pledges.map((p) => p.hash as Hex).filter((h) => !w.fnn.tlcs.has(h)));
      for (const h of heldBefore) expect(heldAtDecision.has(h), `${ctx}: ${h} was held before the close but wasn't counted`).toBe(true);
      for (const h of heldAtDecision) expect(heard(h)[0], `${ctx}: ${h} was counted without being held`).toBe("held");
      for (const p of pledges.filter((x) => x.fate === "never")) expect(w.book.pledge(p.hash)?.state, ctx).toBe("dropped");

      // Charged only when the rules say so.
      const settled = all.filter((p) => p.state === "settled");
      const counted = [...heldAtDecision].reduce((s, h) => s + BigInt(w.fnn.invoices.get(h)!.amount), 0n);
      const shouldCharge = close !== "cancel" && (mode === "all_pay" || (counted >= target && (!withReward || rewardFires)));
      if (!shouldCharge) expect(settled.map((p) => p.hash), ctx).toEqual([]);
      for (const p of settled) expect(heldAtDecision.has(p.hash), `${ctx}: ${p.hash} was charged without being counted`).toBe(true);
      for (const p of pledges.filter((x) => x.fate === "gone")) expect(w.book.pledge(p.hash)?.state, `${ctx}: a pledge whose money went away`).not.toBe("settled");
      if (shouldCharge) expect(new Set(settled.map((p) => p.hash)), ctx).toEqual(heldAtDecision);
      expect(view.charged, ctx).toBe(settled.reduce((s, p) => s + BigInt(p.amount), 0n).toString());
      if (close === "cancel") expect(view.result, ctx).toBe("cancelled");
      else if (mode === "refundable") expect(view.result, ctx).toBe(counted >= target ? "hit" : "missed");

      // Forward only: per pledge, the relay hears held (if it was ever held) before one outcome.
      for (const p of all) {
        const states = w.sent.filter((m): m is Extract<AgentToRelay, { type: "pledge" }> => m.type === "pledge" && m.hash === p.hash).map((m) => m.state);
        const outcomes = states.filter((s) => s !== "held");
        expect(outcomes.length, `${ctx}: ${p.hash} told the relay ${states.join(" > ")}`).toBeLessThanOrEqual(1);
        if (p.state === "settled") expect(states, ctx).toEqual(["held", "settled"]);
        if (p.state === "released") expect(states.at(-1), ctx).toBe("released");
        if (states.includes("held")) expect(states[0], ctx).toBe("held");
      }

      // The signed record: every pledge that counted, once, as it ended.
      expect(verifyStatement(w.book.outcomeKey, "goal outcome", canonicalJson(o!.record), o!.signature), ctx).toBe(true);
      const inRecord = new Map(o!.record.pledges.map((p) => [p.hash, p.outcome]));
      expect(inRecord.size, ctx).toBe(o!.record.pledges.length);
      for (const p of settled) expect(inRecord.get(p.hash), ctx).toBe("settled");
      for (const p of all.filter((x) => x.state === "dropped")) expect(inRecord.has(p.hash), ctx).toBe(false);
      if (settled.length) seen.charged++;
      if (view.result === "missed") seen.missed++;
      if (view.result === "cancelled") seen.cancelled++;
      if (all.some((p) => p.reason === "reward_failed")) seen.rewardFailed++;
      if (all.some((p) => p.state === "dropped")) seen.dropped++;
      if (pledges.some((p) => p.fate === "while_closing" && heldAtDecision.has(p.hash))) seen.countedWhileClosing++;
      if (all.some((p) => p.reason === "late")) seen.lateReleased++;
      if (all.some((p) => p.reason === "gone")) seen.gone++;
      w.book.stop();
    }
    for (const [k, v] of Object.entries(seen)) expect(v, `${k} over ${SEEDS} goals: ${JSON.stringify(seen)}`).toBeGreaterThan(0);
  });
});
