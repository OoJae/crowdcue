import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hex } from "@crowdcue/fiber-rpc";
import { labelledKey, signStatement, statementDigest, verifyStatement } from "@crowdcue/keys";
import { type AgentToRelay, GoalSpec, type HubCount, canonicalJson } from "@crowdcue/protocol";
import { AgentConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { GoalBook } from "../src/goals.js";
import { memoryLogger } from "../src/log.js";
import { TapStore } from "../src/taps.js";
import { FakeFnn, FakeOverlay, SEED, effects } from "./fakes.js";

const NODE = `02${"aa".repeat(32)}`;
const HUB = `03${"bb".repeat(32)}`;
const VIEWER = `02${"cc".repeat(32)}`;
const COUNT_KEY = labelledKey(new Uint8Array(32).fill(9), "crowdcue/hub-count-key/v1");
const CKB = 100_000_000n;

const goalSpec = (over: Record<string, unknown> = {}) =>
  GoalSpec.parse({ kind: "goal", title: "Hat rain", target: (3n * CKB).toString(), options: [{ id: "main", label: "Hat rain" }], durationMs: 120_000, minPledge: "1000", maxPledge: (10n * CKB).toString(), rewardEffectId: "boss", ...over });
const voteSpec = (over: Record<string, unknown> = {}) =>
  GoalSpec.parse({ kind: "vote", title: "Next game", options: [{ id: "a", label: "Chess" }, { id: "b", label: "Golf", effectId: "boss" }], durationMs: 60_000, minPledge: "1000", maxPledge: (10n * CKB).toString(), ...over });

function setup(opts: { fnn?: FakeFnn; path?: string | null; goals?: Partial<AgentConfig["goals"]>; hubAnswers?: boolean } = {}) {
  const fnn = opts.fnn ?? new FakeFnn();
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
    goals: { countWaitMs: 500, rewardWindowMs: 5000, ...opts.goals },
  });
  let book: GoalBook;
  const counts: HubCount[] = [];
  const hubAnswers = opts.hubAnswers ?? true;
  const send = (m: AgentToRelay) => {
    sent.push(m);
    // The relay's part: grant pledge invoices as the agent sends them, and count when asked.
    if (m.type === "goal_close" && hubAnswers) queueMicrotask(() => book.onCount(...hubCount(m.goalId)));
  };
  const hubCount = (goalId: string): [HubCount, string] => {
    const held = [...fnn.invoices]
      .filter(([h, i]) => i.status === "Received" && !fnn.tlcs.has(h) && book.pledge(h)?.goalId === goalId)
      .map(([hash, i]) => ({ hash, amount: BigInt(i.amount).toString() }))
      .sort((a, b) => (a.hash < b.hash ? -1 : 1));
    const count: HubCount = { v: 1, slug: "demo", goalId, hub: HUB, streamerNode: NODE, at: Date.now(), held, count: held.length, total: held.reduce((s, x) => s + BigInt(x.amount), 0n).toString() };
    counts.push(count);
    return [count, signStatement(COUNT_KEY.secretKey, "hub count", canonicalJson(count))];
  };
  book = new GoalBook({ fnn, seed: SEED, config, overlay, send, log, nodePubkey: NODE, path: opts.path ?? null });
  book.countKey = COUNT_KEY.publicKey;
  /** A viewer asks for a pledge and pays it; returns its hash. */
  const pledge = async (goalId: string, amount: bigint, optionId = "main"): Promise<Hex> => {
    const reqId = `r${sent.length}`;
    await book.request({ type: "pledge_request", reqId, goalId, optionId, amount: amount.toString(), viewer: VIEWER });
    const grant = sent.find((m) => (m.type === "pledge_grant" || m.type === "pledge_refused") && m.reqId === reqId);
    if (grant?.type !== "pledge_grant") throw new Error(`refused: ${grant?.type === "pledge_refused" ? grant.reason : "no answer"}`);
    fnn.pay(grant.hash as Hex);
    await book.received(grant.hash as Hex);
    return grant.hash as Hex;
  };
  const outcome = () => sent.find((m) => m.type === "goal_outcome") as Extract<AgentToRelay, { type: "goal_outcome" }> | undefined;
  const anomalies = () => log.lines.filter((l) => l.level === "anomaly").map((l) => l.msg);
  return { fnn, overlay, log, sent, book, config, pledge, outcome, anomalies, counts };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a goal", () => {
  it("charges every pledge once it hits and its reward fires, and signs a record bound to H's count", async () => {
    const s = setup();
    s.overlay.onFire = (m) => queueMicrotask(() => s.book.ack(m.id));
    const g = s.book.start(goalSpec());
    const hashes = [await s.pledge(g.id, CKB), await s.pledge(g.id, CKB), await s.pledge(g.id, 2n * CKB)];
    expect(s.book.view(g).options[0]).toMatchObject({ total: (4n * CKB).toString(), pledges: 3 });
    await vi.advanceTimersByTimeAsync(120_000);
    await s.book.idle();

    for (const h of hashes) expect(s.fnn.status(h)).toBe("Paid");
    expect(s.overlay.fired).toHaveLength(1);
    expect(s.overlay.fired[0]).toMatchObject({ effectId: "boss", alert: { text: "Hat rain: reached!" } });
    const view = s.book.view(g);
    expect(view).toMatchObject({ phase: "ended", result: "hit", charged: (4n * CKB).toString() });

    const o = s.outcome()!;
    expect(verifyStatement(s.book.outcomeKey, "goal outcome", canonicalJson(o.record), o.signature)).toBe(true);
    expect(o.record).toMatchObject({ result: "hit", reward: { effectId: "boss", fired: true }, hubCount: { count: 3, total: (4n * CKB).toString() } });
    expect(o.record.pledges.map((p) => p.outcome)).toEqual(["settled", "settled", "settled"]);
    // The digest names the exact count H signed, taken before anything was settled.
    expect(s.counts).toHaveLength(1);
    expect(s.counts[0]!.count).toBe(3);
    expect(o.record.hubCount!.digest).toBe(statementDigest(canonicalJson(s.counts[0])));
    expect(s.sent.filter((m) => m.type === "pledge" && m.state === "settled")).toHaveLength(3);
    expect(s.anomalies()).toEqual([]);
  });

  it("counts a pledge once when the watcher reports it twice at the same moment", async () => {
    const s = setup();
    const g = s.book.start(goalSpec());
    const reqId = "twice";
    await s.book.request({ type: "pledge_request", reqId, goalId: g.id, optionId: "main", amount: CKB.toString(), viewer: VIEWER });
    const grant = s.sent.find((m) => m.type === "pledge_grant" && m.reqId === reqId) as Extract<AgentToRelay, { type: "pledge_grant" }>;
    s.fnn.pay(grant.hash as Hex);
    // The sweep and the store subscription both see it Received, before either has looked at fnn's TLCs.
    const both = await Promise.all([s.book.received(grant.hash as Hex), s.book.received(grant.hash as Hex)]);
    expect(both).toEqual([true, true]);
    expect(s.book.pledge(grant.hash as Hex)?.state).toBe("held");
    expect(s.book.view(g).options[0]).toMatchObject({ total: CKB.toString(), pledges: 1 });
    expect(s.sent.filter((m) => m.type === "pledge" && m.state === "held")).toHaveLength(1);
  });

  it("leaves alone a pledge the goal's close dealt with while fnn was being asked about it", async () => {
    const s = setup();
    const g = s.book.start(goalSpec());
    const reqId = "late";
    await s.book.request({ type: "pledge_request", reqId, goalId: g.id, optionId: "main", amount: CKB.toString(), viewer: VIEWER });
    const grant = s.sent.find((m) => m.type === "pledge_grant" && m.reqId === reqId) as Extract<AgentToRelay, { type: "pledge_grant" }>;
    s.fnn.pay(grant.hash as Hex);
    // fnn is slow to answer the watcher's question; the streamer cancels the goal meanwhile, and the
    // close finds the pledge's money held and releases it.
    let answer!: () => void;
    const slow = new Promise<void>((r) => (answer = r));
    const list = s.fnn.listChannels.bind(s.fnn);
    let first = true;
    s.fnn.listChannels = async (p) => {
      if (first) {
        first = false;
        await slow;
      }
      return list(p);
    };
    const arriving = s.book.received(grant.hash as Hex);
    await s.book.cancelGoal(g.id);
    expect(s.book.pledge(grant.hash as Hex)?.state).toBe("released");
    answer();
    expect(await arriving).toBe(true);
    await s.book.idle();
    expect(s.book.pledge(grant.hash as Hex)?.state).toBe("released");
    expect(s.fnn.status(grant.hash as Hex)).toBe("Cancelled");
    expect(s.anomalies()).toEqual([]);
  });

  it("releases every pledge when it misses", async () => {
    const s = setup();
    const g = s.book.start(goalSpec());
    const hashes = [await s.pledge(g.id, CKB), await s.pledge(g.id, CKB)];
    await vi.advanceTimersByTimeAsync(120_000);
    await s.book.idle();
    for (const h of hashes) expect(s.fnn.status(h)).toBe("Cancelled");
    expect(s.overlay.fired).toHaveLength(0);
    expect(s.book.view(g)).toMatchObject({ result: "missed", charged: "0" });
    expect(s.book.pledgesOf(g.id).map((p) => p.reason)).toEqual(["missed", "missed"]);
    expect(s.outcome()!.record.pledges.map((p) => p.outcome)).toEqual(["released", "released"]);
  });

  it("keeps pledges in all-pay mode even when it misses", async () => {
    const s = setup();
    const g = s.book.start(goalSpec({ mode: "all_pay" }));
    const h = await s.pledge(g.id, CKB);
    await vi.advanceTimersByTimeAsync(120_000);
    await s.book.idle();
    expect(s.fnn.status(h)).toBe("Paid");
    expect(s.overlay.fired).toHaveLength(0); // the reward is for a hit
    expect(s.book.view(g)).toMatchObject({ result: "missed", charged: CKB.toString() });
  });

  it("charges nobody when the reward can't fire", async () => {
    const s = setup();
    s.overlay.onFire = (m) => queueMicrotask(() => s.book.nack(m.id, "vts_hotkey_not_found"));
    const g = s.book.start(goalSpec());
    const hashes = [await s.pledge(g.id, 2n * CKB), await s.pledge(g.id, 2n * CKB)];
    await vi.advanceTimersByTimeAsync(120_000);
    await s.book.idle();
    for (const h of hashes) expect(s.fnn.status(h)).toBe("Cancelled");
    expect(s.book.pledgesOf(g.id).map((p) => p.reason)).toEqual(["reward_failed", "reward_failed"]);
    expect(s.outcome()!.record).toMatchObject({ result: "hit", reward: { effectId: "boss", fired: false } });
  });

  it("tries the reward again while VTube Studio is only busy, with a new fire id each time", async () => {
    const s = setup();
    let n = 0;
    s.overlay.onFire = (m) => queueMicrotask(() => (++n < 3 ? s.book.nack(m.id, "vts_queue_full") : s.book.ack(m.id)));
    const g = s.book.start(goalSpec());
    const h = await s.pledge(g.id, 3n * CKB);
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(3000);
    await s.book.idle();
    expect(s.fnn.status(h)).toBe("Paid");
    expect(new Set(s.overlay.fired.map((f) => f.id)).size).toBe(3);
  });

  it("refuses pledges it can't take, and cancels unpaid invoices at the close", async () => {
    const s = setup({ goals: { maxPledges: 2 } });
    const g = s.book.start(goalSpec({ rewardEffectId: undefined }));
    await expect(s.pledge(g.id, 1n)).rejects.toThrow("bad_request"); // below the minimum
    await expect(s.pledge(g.id, CKB, "nope")).rejects.toThrow("bad_request");
    await expect(s.pledge("nope", CKB)).rejects.toThrow("unknown_goal");
    await s.pledge(g.id, 2n * CKB);
    await s.pledge(g.id, 2n * CKB);
    await expect(s.pledge(g.id, CKB)).rejects.toThrow("full");

    // An invoice handed out before the close, paid after the decision.
    const g2 = s.book.start(goalSpec({ rewardEffectId: undefined }), "late-one");
    await s.book.request({ type: "pledge_request", reqId: "late", goalId: g2.id, optionId: "main", amount: CKB.toString(), viewer: VIEWER });
    const grant = s.sent.find((m) => m.type === "pledge_grant" && m.reqId === "late") as Extract<AgentToRelay, { type: "pledge_grant" }>;
    await vi.advanceTimersByTimeAsync(120_000);
    await s.book.idle();
    expect(s.fnn.status(grant.hash as Hex)).toBe("Cancelled"); // the close cancelled the unpaid invoice
    // Its payment may have been on its way: the relay is told why it will fail, so the viewer's page can say.
    expect(s.sent).toContainEqual({ type: "pledge", hash: grant.hash, goalId: g2.id, state: "released", reason: "late" });
    await expect(s.pledge(g2.id, CKB)).rejects.toThrow("closed");
  });

  it("releases a pledge paid after the decision (while the reward fires): it can't count", async () => {
    const s = setup();
    let ack: (() => void) | null = null;
    s.overlay.onFire = (m) => void (ack = () => s.book.ack(m.id));
    const g = s.book.start(goalSpec());
    const counted = await s.pledge(g.id, 3n * CKB);
    await s.book.request({ type: "pledge_request", reqId: "late", goalId: g.id, optionId: "main", amount: CKB.toString(), viewer: VIEWER });
    const grant = s.sent.find((m) => m.type === "pledge_grant" && m.reqId === "late") as Extract<AgentToRelay, { type: "pledge_grant" }>;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ack).not.toBeNull(); // decided, reward on screen, waiting for the overlay
    s.fnn.pay(grant.hash as Hex);
    await s.book.received(grant.hash as Hex);
    expect(s.book.pledge(grant.hash as Hex)).toMatchObject({ state: "released", reason: "late" });
    expect(s.fnn.status(grant.hash as Hex)).toBe("Cancelled");
    ack!();
    await s.book.idle();
    expect(s.fnn.status(counted)).toBe("Paid");
    expect(s.outcome()!.record.pledges.map((p) => p.hash)).toEqual([counted]); // a late pledge isn't part of the goal
  });

  it("releases a pledge whose lock time doesn't fit the goal", async () => {
    const s = setup();
    s.fnn.tlcExpiry = () => Date.now() + 20 * 3600_000; // longer than goals.maxLockMs (18 h)
    const g = s.book.start(goalSpec());
    const h = await s.pledge(g.id, CKB);
    expect(s.book.pledge(h)).toMatchObject({ state: "released", reason: "expiry" });
    expect(s.fnn.status(h)).toBe("Cancelled");
  });

  it("decides without H's count if it doesn't come, and ignores one with a bad signature", async () => {
    const s = setup({ hubAnswers: false });
    const g = s.book.start(goalSpec({ rewardEffectId: undefined }));
    await s.pledge(g.id, 3n * CKB);
    const [count] = [{ v: 1, slug: "demo", goalId: g.id, hub: HUB, streamerNode: NODE, at: 0, held: [], count: 0, total: "0" } as HubCount];
    s.book.onCount(count, `0x${"00".repeat(64)}`);
    expect(s.anomalies()).toContain("hub_count_bad_signature");
    await vi.advanceTimersByTimeAsync(120_000 + 500);
    await s.book.idle();
    expect(s.outcome()!.record.result).toBe("hit");
    expect(s.outcome()!.record.hubCount).toBeUndefined();
  });

  it("is called off: every pledge released as cancelled", async () => {
    const s = setup();
    const g = s.book.start(goalSpec());
    const h = await s.pledge(g.id, 5n * CKB);
    await s.book.cancelGoal(g.id);
    expect(s.fnn.status(h)).toBe("Cancelled");
    expect(s.book.view(g)).toMatchObject({ phase: "ended", result: "cancelled" });
    expect(s.book.pledge(h)?.reason).toBe("cancelled");
    // Counted by H like any other close, so the public record shows every pledge H saw was released.
    expect(s.sent.some((m) => m.type === "goal_close" && m.goalId === g.id)).toBe(true);
    expect(s.outcome()?.record).toMatchObject({ result: "cancelled", hubCount: { count: 1 }, pledges: [{ hash: h, outcome: "released" }] });
  });

  it("closed early, stays listed for ten minutes from its close, not from its scheduled end", async () => {
    const s = setup();
    const g = s.book.start(goalSpec({ durationMs: 30 * 60_000 }));
    await vi.advanceTimersByTimeAsync(60_000);
    const closedAt = Date.now();
    await s.book.closeNow(g.id);
    const v = s.book.views().find((x) => x.id === g.id)!;
    expect(v).toMatchObject({ phase: "ended", closedAt });
    expect(v.endsAt - closedAt).toBe(29 * 60_000);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
    expect(s.book.views().some((x) => x.id === g.id)).toBe(false);
  });
});

describe("a vote", () => {
  it("charges only the winning option, after its effect fires", async () => {
    const s = setup();
    s.overlay.onFire = (m) => queueMicrotask(() => s.book.ack(m.id));
    const g = s.book.start(voteSpec());
    const a = [await s.pledge(g.id, CKB, "a"), await s.pledge(g.id, CKB, "a")];
    const b = [await s.pledge(g.id, 3n * CKB, "b")];
    await vi.advanceTimersByTimeAsync(60_000);
    await s.book.idle();
    for (const h of a) expect(s.fnn.status(h)).toBe("Cancelled");
    for (const h of b) expect(s.fnn.status(h)).toBe("Paid");
    expect(s.overlay.fired[0]).toMatchObject({ effectId: "boss", alert: { text: "Next game: Golf it is!" } });
    expect(s.book.view(g)).toMatchObject({ result: "hit", winner: "b", charged: (3n * CKB).toString() });
    expect(s.book.pledgesOf(g.id).filter((p) => p.optionId === "a").map((p) => p.reason)).toEqual(["lost", "lost"]);
  });

  it("gives a tie to the option that got there first, and needs no effect for an option without one", async () => {
    const s = setup();
    const g = s.book.start(voteSpec());
    await s.pledge(g.id, 2n * CKB, "a");
    await vi.advanceTimersByTimeAsync(1000);
    await s.pledge(g.id, 2n * CKB, "b");
    await vi.advanceTimersByTimeAsync(60_000);
    await s.book.idle();
    expect(s.book.view(g)).toMatchObject({ result: "hit", winner: "a" });
    expect(s.overlay.fired).toHaveLength(0); // option a has no effect
  });

  it("misses when the winner is below the vote's minimum", async () => {
    const s = setup();
    const g = s.book.start(voteSpec({ target: (5n * CKB).toString() }));
    const h = await s.pledge(g.id, 2n * CKB, "b");
    await vi.advanceTimersByTimeAsync(60_000);
    await s.book.idle();
    expect(s.book.view(g)).toMatchObject({ result: "missed" });
    expect(s.fnn.status(h)).toBe("Cancelled");
  });
});

describe("effects in use", () => {
  it("names the effects an open goal or vote will fire, until it has ended", async () => {
    const s = setup();
    expect(s.book.effectsInUse()).toEqual(new Map());
    const g = s.book.start(goalSpec());
    s.book.start(voteSpec({ title: "Next game", options: [{ id: "a", label: "Chess", effectId: "wave" }, { id: "b", label: "Golf" }] }), "vote-1");
    expect(s.book.effectsInUse()).toEqual(new Map([["boss", "Hat rain"], ["wave", "Next game"]]));
    await s.book.cancelGoal(g.id);
    await s.book.idle();
    expect(s.book.effectsInUse()).toEqual(new Map([["wave", "Next game"]]));
  });
});

describe("restart", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "goals-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps an open goal's pledges, and releases one whose TLC went while it was down", async () => {
    const fnn = new FakeFnn();
    const path = join(dir, "goals.jsonl");
    const before = setup({ fnn, path });
    const g = before.book.start(goalSpec({ rewardEffectId: undefined }));
    const kept = await before.pledge(g.id, 2n * CKB);
    const gone = await before.pledge(g.id, 2n * CKB);
    before.book.shutdown();
    fnn.tlcs.set(gone, "gone");

    const after = setup({ fnn, path });
    expect(await after.book.resume()).toEqual({ open: 1, closed: 0, released: 1 });
    expect(after.book.pledge(gone)).toMatchObject({ state: "released", reason: "gone" });
    expect(after.book.pledge(kept)?.state).toBe("held");
    await vi.advanceTimersByTimeAsync(120_000);
    await after.book.idle();
    // 2 CKB held of a 3 CKB target: missed, and the kept pledge goes back too.
    expect(after.book.view(after.book.get(g.id)!)).toMatchObject({ result: "missed" });
    expect(fnn.status(kept)).toBe("Cancelled");
    after.book.shutdown();
  });

  it("closes a goal whose time ran out while it was down", async () => {
    const fnn = new FakeFnn();
    const path = join(dir, "goals.jsonl");
    const before = setup({ fnn, path });
    const g = before.book.start(goalSpec({ rewardEffectId: undefined }));
    const h = await before.pledge(g.id, 3n * CKB);
    before.book.shutdown();
    vi.setSystemTime(Date.now() + 10 * 60_000);

    const after = setup({ fnn, path });
    expect(await after.book.resume()).toMatchObject({ closed: 1 });
    await vi.advanceTimersByTimeAsync(600);
    await after.book.idle();
    expect(fnn.status(h)).toBe("Paid");
    expect(after.outcome()!.record.result).toBe("hit");
    after.book.shutdown();
  });

  it("carries out a journalled decision without deciding again", async () => {
    const fnn = new FakeFnn();
    const path = join(dir, "goals.jsonl");
    const before = setup({ fnn, path });
    const g = before.book.start(goalSpec({ rewardEffectId: undefined }));
    const h = await before.pledge(g.id, 3n * CKB);
    // Stop right after the decision is written: settle_invoice never reaches fnn.
    fnn.failNext = Array.from({ length: 40 }, () => ({ method: "settle" as const, error: new Error("settle_invoice: HTTP 503") }));
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(1000);
    before.book.shutdown();
    await before.book.idle();
    expect(fnn.status(h)).toBe("Received");
    fnn.failNext = [];

    const after = setup({ fnn, path });
    await after.book.resume();
    await after.book.idle();
    expect(fnn.status(h)).toBe("Paid");
    expect(after.sent.filter((m) => m.type === "goal_close")).toHaveLength(0); // no second count, no second decision
    after.book.shutdown();
  });
});

describe("the engine and the goal book together", () => {
  it("leaves held pledges alone when the engine reconciles", async () => {
    const s = setup();
    const g = s.book.start(goalSpec());
    const h = await s.pledge(g.id, CKB);
    const engine = new Engine({ fnn: s.fnn, taps: new TapStore(null), seed: SEED, config: s.config, overlay: s.overlay, log: s.log, report: () => undefined, isForeign: (x) => s.book.has(x) });
    const r = await engine.reconcile();
    expect(r).toMatchObject({ unknown: 0 });
    expect(s.fnn.status(h)).toBe("Received");
  });

  it("derives the outcome key from the seed, and binds the count by digest", () => {
    const s = setup();
    expect(s.book.outcomeKey).toBe(labelledKey(SEED, "crowdcue/outcome-key/v1").publicKey);
    expect(statementDigest("{}")).toMatch(/^0x/);
  });
});
