import { CROWDCUE, toHex } from "@crowdcue/fiber-rpc";
import type { GoalView } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { RelayClient, type TapRecord, Viewer, checkPledgeGrant, memoryStore, tapText, verifyReceipt, whyText } from "../src/index.js";
import { HUB, ME, STREAMER, T0, World, goal, info, mint } from "./fakes.js";

function setup(opts: { waitMs?: number } = {}) {
  const w = new World();
  const store = memoryStore();
  const make = () => new Viewer({ rpc: w.rpc, relay: new RelayClient("http://relay.test", { fetch: w.fetch }), store, now: w.now, sleep: w.sleep, ...opts });
  const viewer = make();
  const seen: Array<TapRecord & { heldInGoals: bigint }> = [];
  const pledge = (optionId = "go", amount: bigint | string = 5_000_000n, g: GoalView = w.goals[0]!) =>
    viewer.pledge(w.streamerInfo, g, optionId, amount, (p) => seen.push({ ...p, heldInGoals: viewer.receipts.heldInGoals("CKB") }));
  return { w, viewer, seen, pledge, store, make };
}

const vote = (over: Partial<GoalView> = {}) =>
  goal({
    id: "v1",
    kind: "vote",
    title: "Next game",
    target: undefined,
    reward: undefined,
    options: [
      { id: "a", label: "Cozy farm", total: "0", pledges: 0, effectId: "wave" },
      { id: "b", label: "Horror", total: "0", pledges: 0, effectId: "hat" },
    ],
    ...over,
  });

describe("checking a pledge invoice", () => {
  const base = (over: Parameters<typeof mint>[0] = {}) => {
    const m = mint({ amount: 5_000_000n, expiresInS: 240, ...over });
    const grant = { hash: m.hash, invoice: m.address, goalId: "g1", optionId: "go", amount: "5000000", fee: "250000", expiresAt: T0 + 240_000, endsAt: T0 + 120_000 };
    return { grant, invoice: m.invoice, streamerKey: STREAMER, goal: goal(), optionId: "go", amount: 5_000_000n, info: info(), now: T0 };
  };

  it("passes the goal, option and amount the viewer picked", () => {
    expect(checkPledgeGrant(base())).toEqual([]);
  });

  it("accepts an invoice with seconds left, as one asked for in a goal's last moments", () => {
    expect(checkPledgeGrant({ ...base({ expiresInS: 15 }) })).toEqual([]);
  });

  it.each([
    ["another goal", (a: ReturnType<typeof base>) => ({ ...a, grant: { ...a.grant, goalId: "g2" } }), /different goal/],
    ["another option", (a: ReturnType<typeof base>) => ({ ...a, grant: { ...a.grant, optionId: "zz" } }), /different option/],
    ["an option the goal doesn't have", (a: ReturnType<typeof base>) => ({ ...a, optionId: "zz", grant: { ...a.grant, optionId: "zz" } }), /different option/],
    ["another amount from the relay", (a: ReturnType<typeof base>) => ({ ...a, grant: { ...a.grant, amount: "6000000" } }), /relay's amount/],
    ["a fee above the hub's rate", (a: ReturnType<typeof base>) => ({ ...a, grant: { ...a.grant, fee: "250001" } }), /published rate/],
    ["an invoice payable an hour after the goal", (a: ReturnType<typeof base>) => ({ ...a, ...(() => { const m = mint({ amount: 5_000_000n, expiresInS: 3600 }); return { invoice: m.invoice, grant: { ...a.grant, hash: m.hash } }; })() }), /long after the goal ends/],
  ])("refuses %s", (_name, change, expected) => {
    expect(checkPledgeGrant(change(base())).join("; ")).toMatch(expected);
  });
});

describe("pledging", () => {
  it("holds the pledge until the goal ends, then is charged when it hits", async () => {
    const { w, viewer, seen, pledge } = setup();
    w.goalEnd = { at: T0 + 125_000, outcome: "settled" };
    const p = await pledge("go", 5_000_000n);

    expect(w.pledgeRequests()).toEqual([{ optionId: "go", amount: "5000000", viewer: ME }]);
    expect(w.sent()[0]).toMatchObject({ trampoline_hops: [HUB], max_fee_amount: toHex(250_000n), tlc_expiry_limit: CROWDCUE.TRAMPOLINE_TLC_EXPIRY_LIMIT });

    // While held: shown as held, counted in "Held in goals", never "Checking…".
    const held = seen.filter((s) => s.phase === "held");
    expect(held.length).toBeGreaterThan(0);
    expect(held[0]!.heldInGoals).toBe(5_250_000n);
    expect(tapText(held[0]!)).toBe("Held");
    expect(seen.some((s) => s.slow)).toBe(false);

    // Followed past the 90 s a tap waits, until the goal closed.
    expect(p.phase).toBe("fired");
    expect(p.endedAt).toBeGreaterThanOrEqual(T0 + 125_000);
    expect(tapText(p)).toBe("Charged");
    expect(p).toMatchObject({ goalId: "g1", optionId: "go", optionLabel: "Hat rain", effectName: "Hat rain", amount: "5000000", fee: "250000" });
    expect(await verifyReceipt(p.hash!, p.preimage!)).toBe(true);
    expect(viewer.receipts.heldInGoals("CKB")).toBe(0n);
    expect(viewer.receipts.spent("CKB")).toBe(5_250_000n);
    expect(viewer.receipts.export()).toEqual([expect.objectContaining({ kind: "pledge", option: "go", effectId: "g1", hash: p.hash, preimage: p.preimage })]);
    expect(w.abandoned()).toEqual([]);
  });

  it("is released, not charged, when the goal misses", async () => {
    const { w, viewer, pledge } = setup();
    w.goalEnd = { at: T0 + 125_000, outcome: "released", reason: "missed" };
    const p = await pledge();
    expect(p.phase).toBe("not_charged");
    expect(p.why).toEqual({ kind: "pledge_released", reason: "missed" });
    expect(tapText(p)).toBe("Released, not charged");
    expect(whyText(p.why!)).toBe("It didn't reach its target in time");
    expect(viewer.receipts.spent("CKB")).toBe(0n);
    expect(viewer.receipts.heldInGoals("CKB")).toBe(0n);
    expect(w.abandoned()).toEqual([]);
  });

  it("says another option was picked when a vote goes the other way", async () => {
    const { w, pledge } = setup();
    w.goals = [vote()];
    w.goalEnd = { at: T0 + 125_000, outcome: "released", reason: "lost" };
    const p = await pledge("b", 2_000_000n, w.goals[0]);
    expect(p).toMatchObject({ goalId: "v1", optionId: "b", optionLabel: "Horror", phase: "not_charged", why: { kind: "pledge_released", reason: "lost" } });
    expect(whyText(p.why!)).toBe("Another option was picked");
  });

  it("still says released when the relay has lost track of the pledge", async () => {
    const { w, pledge } = setup();
    w.goalEnd = { at: T0 + 125_000, outcome: "released" };
    w.pledgeReasons = false;
    const p = await pledge();
    expect(p.why).toEqual({ kind: "pledge_released", reason: null });
    expect(tapText(p)).toBe("Released, not charged");
  });

  it.each([
    ["the goal is closing", { goal: goal({ phase: "closing" }) }, "goal_closed"],
    ["the goal has under 3 s left", { goal: goal({ endsAt: T0 + 2000 }) }, "goal_closed"],
    ["the amount is under the minimum", { amount: 999_999n }, "bad_amount"],
    ["the amount is over the maximum", { amount: 10_000_001n }, "bad_amount"],
    ["the option doesn't exist", { option: "zz" }, "unknown_option"],
  ])("doesn't ask the relay when %s", async (_name, over: { goal?: GoalView; amount?: bigint; option?: string }, error) => {
    const { w, pledge } = setup();
    const p = await pledge(over.option ?? "go", over.amount ?? 5_000_000n, over.goal ?? w.goals[0]);
    expect(p.phase).toBe("not_charged");
    expect(p.why).toEqual({ kind: "refused", error });
    expect(tapText(p)).toBe("Not pledged");
    expect(w.pledgeRequests()).toEqual([]);
    expect(w.sent()).toEqual([]);
  });

  it("shows the relay's refusal", async () => {
    const { w, pledge } = setup();
    w.pledgeRefuse = { status: 409, error: { error: "goal_full" } };
    const p = await pledge();
    expect(p.why).toEqual({ kind: "refused", error: "goal_full" });
    expect(whyText(p.why!)).toBe("That goal can't take more pledges");
    expect(w.sent()).toEqual([]);
  });

  it("keeps the relay's words when a real-money cap refuses the pledge", async () => {
    const { w, pledge } = setup();
    w.pledgeRefuse = { status: 429, error: { error: "spend_cap", cap: "viewer", retryAfterMs: 3_600_000, message: "This wallet may spend 60 CKB a day here, and has 58 CKB of it spent or held" } };
    const p = await pledge();
    expect(p.why).toEqual({ kind: "refused", error: "spend_cap", cap: "viewer", retryAfterMs: 3_600_000, message: "This wallet may spend 60 CKB a day here, and has 58 CKB of it spent or held" });
    expect(whyText(p.why!)).toBe("This wallet may spend 60 CKB a day here, and has 58 CKB of it spent or held. It starts again at midnight UTC");
    expect(w.sent()).toEqual([]);
  });

  it.each([
    ["for another option", { grant: (g: any) => ({ ...g, optionId: "zz" }) }, /different option/],
    ["for another amount", { invoice: { amount: 6_000_000n } }, /asks for 6000000/],
    ["payable long after the goal", { invoice: { expiresInS: 3600 } }, /long after the goal ends/],
    ["paying another node", { invoice: { payee: `02${"ee".repeat(32)}` } }, /doesn't pay this streamer/],
  ])("refuses an invoice %s, pays nothing, and tells the relay to cancel it", async (_name, over: { grant?: (g: any) => any; invoice?: Parameters<typeof mint>[0] }, expected) => {
    const { w, pledge } = setup();
    if (over.grant) w.tamperGrant = over.grant;
    if (over.invoice) w.tamper = over.invoice;
    const p = await pledge();
    expect(p.phase).toBe("not_charged");
    expect(p.why?.kind).toBe("rejected");
    expect((p.why as { problems: string[] }).problems.join("; ")).toMatch(expected);
    expect(w.sent()).toEqual([]);
    expect(w.relayCalls.filter((c) => c.path.endsWith("/abandon")).map((c) => c.path)).toEqual([`/api/pledges/${p.hash}/abandon`]);
  });

  it("sends again when the first try finds no route", async () => {
    const { w, pledge } = setup();
    w.script = "no_path_then_success";
    w.sendFailures = 1;
    w.goalEnd = { at: T0 + 125_000, outcome: "settled" };
    const p = await pledge();
    expect(p.phase).toBe("fired");
    expect(p.attempts).toBe(2);
  });

  it("stops waiting a while after the goal ends, and a later page load picks the pledge up", async () => {
    const { w, pledge, make } = setup();
    const p = await pledge();
    expect(p.phase).toBe("held");
    // Followed until 5 minutes after the goal's end, not just the 90 s a tap gets.
    expect(w.now()).toBeGreaterThanOrEqual(T0 + 120_000 + 300_000);

    w.goalEnd = { at: 0, outcome: "settled" };
    const later = make();
    expect(later.receipts.heldInGoals("CKB")).toBe(5_250_000n);
    const [done] = await later.resume(HUB);
    expect(done).toMatchObject({ hash: p.hash, phase: "fired" });
    expect(later.receipts.heldInGoals("CKB")).toBe(0n);
  });

  it("abandons a pledge whose payment a previous page load never sent", async () => {
    const { w, viewer, make } = setup();
    const m = mint();
    viewer.receipts.save({ id: "p1", slug: "demo", streamerKey: STREAMER, effectId: "g1", effectName: "Hat rain", goalId: "g1", optionId: "go", goalEndsAt: T0 + 120_000, phase: "paying", startedAt: T0, hash: m.hash, amount: "5000000", fee: "250000", symbol: "CKB", decimals: 8 });
    const [done] = await make().resume(HUB);
    expect(done).toMatchObject({ phase: "not_charged", why: { kind: "failed" } });
    expect(w.relayCalls.filter((c) => c.path.endsWith("/abandon")).map((c) => c.path)).toEqual([`/api/pledges/${m.hash}/abandon`]);
  });

  it("counts only pledges in Held in goals, not taps waiting to fire", async () => {
    const { w, viewer, seen, pledge } = setup();
    w.script = "hold";
    const tapping = viewer.tap(w.streamerInfo, "wave");
    w.goalEnd = { at: T0 + 125_000, outcome: "settled" };
    const pledging = pledge("go", 2_000_000n);
    await Promise.all([tapping, pledging]);
    // While both were held, only the pledge (2 000 000 + 5% fee) counted.
    const held = seen.find((s) => s.phase === "held")!;
    expect(viewer.receipts.all().find((t) => !t.goalId)?.phase).toBe("held");
    expect(held.heldInGoals).toBe(2_100_000n);
    // The tap is still held (script "hold"); the pledge was charged.
    expect(viewer.receipts.pending().map((t) => t.goalId ?? "tap")).toEqual(["tap"]);
    expect(viewer.receipts.heldInGoals("CKB")).toBe(0n);
  });
});
