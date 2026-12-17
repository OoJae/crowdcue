/**
 * M3, goals and votes, end to end on the local devnet with native viewer nodes.
 *
 *   pnpm e2e:goals             (devnet B must be running: pnpm devnet:b:start)
 *
 * Four viewers (the devnet's viewer node and three more started here) pledge through the hub to
 * the streamer's node, inside the limits a deployment has: at most 3 pledge invoices unpaid at
 * once per viewer, 15 held per viewer per goal, 20 payments in flight on each viewer's channel.
 *
 *   A. 60 pledges, the goal hits: every pledge is charged, the reward fires once.
 *   B. 60 pledges, the goal misses: every pledge is released, no money moves.
 *   C. A vote: only the picked option's pledges are charged.
 *   D. The streamer cancels a goal: every pledge is released.
 *   E. All-pay: the goal misses, the pledges are charged anyway.
 *   F. The cue agent crashes with pledges held, restarts, and finishes the goal.
 *
 * Every goal's public record is fetched from the relay and checked as a viewer's page checks it:
 * both signatures, the hub's count bound to the record, every viewer's pledges in it with the
 * outcome their own node saw. The relay's activity record (what the pilot report counts) must have
 * every goal once, with the hub's count agreeing and no pledge left out. Writes docs/m3/goals-e2e.json.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyse, parseRecord } from "@crowdcue/pilot";
import { heldTlcs, liveTlcs } from "@crowdcue/fiber-rpc";
import type { GoalSpec, GoalView, StreamerInfo } from "@crowdcue/protocol";
import { RelayClient, type TapRecord, Viewer, checkGoalLog, hubChannel, hubFee, memoryStore, openHubChannel, verifyReceipt } from "@crowdcue/viewer";
import { CKB, type Node, ROOT, type Stack, settledBalance, startStack, stats, until } from "./stack.ts";
import { type ExtraViewer, startViewerNode } from "./viewers.ts";

const verbose = process.argv.includes("--verbose");
const PER_VIEWER = Number(process.env.PER_VIEWER ?? 15);
const EXTRA = [
  { name: "crowd1", key: "browser2" },
  { name: "crowd2", key: "browser3" },
  { name: "crowd3", key: "browser4" },
];
const VIEWERS = EXTRA.length + 1;
const TOTAL = PER_VIEWER * VIEWERS;
/** What the relay lets one viewer have unpaid at once (its default). */
const MAX_UNPAID = 3;

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  checks.push({ name, ok, ...(detail !== undefined ? { detail: typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n         ${checks.at(-1)!.detail}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);
const ckb = (shannons: bigint) => `${Number(shannons) / 1e8} CKB`;
const tally = (keys: Array<string | number>) => keys.reduce<Record<string, number>>((acc, k) => ((acc[k] = (acc[k] ?? 0) + 1), acc), {});

const t0 = Date.now();
/** A new one each run: the relay keeps its goal logs and activity record here. */
const RELAY_DATA = mkdtempSync(join(tmpdir(), "crowdcue-goals-relay-"));
const s: Stack = await startStack({ verbose, relayDataDir: RELAY_DATA, relayGoals: { maxUnpaidPerViewer: MAX_UNPAID, maxHeldPerViewer: Math.min(20, PER_VIEWER) }, agentGoals: { maxPledges: Math.max(60, TOTAL) } });
const { H, S } = s;
const relay = new RelayClient(s.relay.url);
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), viewers: VIEWERS, perViewer: PER_VIEWER };
const extras: ExtraViewer[] = [];

interface Crowd {
  name: string;
  node: Node;
  viewer: Viewer;
}
const crowd: Crowd[] = [];

let info!: StreamerInfo;
const refresh = async () => (info = await relay.streamer(s.slug));
const goalNow = async (id: string): Promise<GoalView | undefined> => (await relay.goals(s.slug)).goals.find((g) => g.id === id);
const fee = (amount: bigint) => hubFee(amount, 50_000);
const balances = async () => Promise.all(crowd.map((c) => settledBalance(c.node.rpc, H.pubkey)));
const sBal = () => settledBalance(S.rpc, H.pubkey);
const heldToStreamer = async () => (await H.rpc.listChannels({ pubkey: S.pubkey })).reduce((a, c) => a + heldTlcs(c).filter((t) => "Outbound" in t.status).length, 0);
const outcome = (t: TapRecord): string => (t.phase === "fired" ? "charged" : t.why?.kind === "pledge_released" ? `released:${t.why.reason ?? "?"}` : t.why?.kind === "refused" ? `refused:${t.why.error}` : (t.why?.kind ?? t.phase));

/** The streamer's goal controls on the agent. */
async function agentApi(method: "POST", path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${s.agent.url}${path}`, { method, headers: { authorization: `Bearer ${s.overlayToken}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function startGoal(id: string, spec: Partial<GoalSpec> & Pick<GoalSpec, "kind" | "title" | "options">): Promise<GoalView> {
  const r = await agentApi("POST", "/goals", { id, mode: "refundable", durationMs: 600_000, minPledge: (CKB / 20n).toString(), maxPledge: CKB.toString(), suggested: [], ...spec });
  if (r.status !== 201) throw new Error(`starting goal ${id}: ${r.status} ${JSON.stringify(r.json)}`);
  // The relay shows it once the agent has told it.
  return until(`the relay to show goal ${id}`, () => goalNow(id), 10_000, 50);
}

interface Plan {
  viewer: number;
  option: string;
  amount: bigint;
}

/**
 * Sends every planned pledge, each viewer keeping at most MAX_UNPAID invoices unpaid at a time (a
 * pledge stops counting as unpaid once the streamer's node holds it). Resolves with a promise per
 * pledge that ends when the goal does, once all of them are held.
 */
async function pledgeAll(goal: GoalView, plan: Plan[]): Promise<{ ends: Array<Promise<TapRecord>>; refused: TapRecord[] }> {
  await refresh();
  const ends: Array<Promise<TapRecord>> = [];
  const refused: TapRecord[] = [];
  await Promise.all(
    crowd.map(async (c, i) => {
      const mine = plan.filter((p) => p.viewer === i);
      let unpaid = 0;
      const waiting: Array<() => void> = [];
      for (const p of mine) {
        while (unpaid >= MAX_UNPAID) await new Promise<void>((r) => waiting.push(r));
        unpaid++;
        let freed = false;
        const free = () => {
          if (freed) return;
          freed = true;
          unpaid--;
          waiting.shift()?.();
        };
        let watching = false;
        const done = c.viewer.pledge(info, goal, p.option, p.amount, (rec) => {
          if (rec.phase === "held" && rec.hash && !watching) {
            watching = true;
            // Held on this node; the relay counts it unpaid until the streamer's node has it too.
            void until("the relay to see the pledge held", async () => ((await relay.pledgeStatus(rec.hash!)).state !== "handed" ? true : null), 15_000, 50).then(free, free);
          }
        });
        void done.then((rec) => {
          if (rec.phase === "not_charged" && rec.why?.kind === "refused") refused.push(rec);
          free();
        });
        ends.push(done);
      }
    }),
  );
  return { ends, refused };
}

/** Waits until the goal shows `n` pledges held and H holds that many payments to the streamer. */
async function allHeld(id: string, n: number, base: number): Promise<void> {
  await until(`goal ${id} to hold ${n} pledges`, async () => {
    const g = await goalNow(id);
    return g && g.options.reduce((a, o) => a + o.pledges, 0) === n ? true : null;
  }, 60_000, 100);
  await until(`the hub to hold ${n} payments to the streamer`, async () => ((await heldToStreamer()) - base === n ? true : null), 20_000, 100);
}

/** The goal's public record, checked as each viewer's page would check it. */
async function checkRecord(id: string, label: string, records: TapRecord[], expectCount: number): Promise<void> {
  const log = await until(`goal ${id}'s record at the relay`, () => relay.goalLog(s.slug, id).catch(() => null), 15_000, 100);
  const problems: string[] = [];
  for (const c of crowd) {
    const mine = records.filter((r) => r.slug === s.slug && c.viewer.receipts.all().some((k) => k.hash === r.hash)).map((r) => ({ hash: r.hash!, outcome: r.phase === "fired" ? ("settled" as const) : ("released" as const) }));
    const r = checkGoalLog(log, { slug: s.slug, streamerKey: S.pubkey, mine });
    problems.push(...r.problems.map((p) => `${c.name}: ${p}`));
    if (r.hubCount !== "matches") problems.push(`${c.name}: hub count ${r.hubCount}`);
  }
  check(`${label}: the signed record checks out for every viewer, and the hub's count (${log.count?.count}) matches`, problems.length === 0 && log.count?.count === expectCount && log.record.pledges.length === expectCount, problems.length ? problems : { count: log.count?.count, pledges: log.record.pledges.length });
}

const planFor = (n: number, options: string[], amounts: bigint[]): Plan[] => Array.from({ length: n }, (_, i) => ({ viewer: i % VIEWERS, option: options[i % options.length]!, amount: amounts[i % amounts.length]! }));

try {
  // ---- 0. Four viewers with channels to the hub ---------------------------------------------------
  step(`0. Setup: the hub's channel to the streamer, and ${VIEWERS} viewers with channels to the hub`);
  await until("the streamer's node to dial the hub", async () => (await H.rpc.listPeers()).some((p) => p.pubkey === S.pubkey), 30_000);
  await until("the hub's channel to the streamer", async () => (await H.rpc.listChannels({ pubkey: S.pubkey })).some((c) => c.state.state_name === "ChannelReady"), 180_000, 500);
  for (const [i, e] of EXTRA.entries()) extras.push(await startViewerNode(e.name, e.key, i));
  const nodes: Array<{ name: string; node: Node }> = [{ name: "viewer", node: s.V }, ...extras.map((e) => ({ name: e.name, node: e as Node }))];
  const openStart = Date.now();
  await Promise.all(
    nodes.map(async ({ name, node }) => {
      if (!(await node.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) await node.rpc.connectPeer({ address: H.address });
      if ((await hubChannel(node.rpc, H.pubkey)).state !== "ready") await openHubChannel(node.rpc, relay, (await relay.registerViewer(node.pubkey)).hub, { fundingAmount: 300n * CKB });
      crowd.push({ name, node, viewer: new Viewer({ rpc: node.rpc, relay, store: memoryStore() }) });
    }),
  );
  crowd.sort((a, b) => nodes.findIndex((n) => n.name === a.name) - nodes.findIndex((n) => n.name === b.name));
  check(`${VIEWERS} viewers each have a ready channel to the hub`, (await Promise.all(crowd.map(async (c) => (await hubChannel(c.node.rpc, H.pubkey)).state))).every((st) => st === "ready"));
  result.setupMs = Date.now() - openStart;
  await until("the streamer to take payments", async () => (await refresh()).paused === null, 60_000);
  const base = await heldToStreamer();
  check("nothing is held on the hub's channel to the streamer before the goals", base === 0, { held: base });

  // ---- A. 60 pledges, the goal hits ----------------------------------------------------------------
  step(`A. ${TOTAL} pledges from ${VIEWERS} viewers; the goal hits, every pledge is charged, the reward fires once`);
  {
    const amounts = [CKB / 10n, (CKB * 15n) / 100n, CKB / 5n, CKB / 4n];
    const plan = planFor(TOTAL, ["go"], amounts);
    const sum = plan.reduce((a, p) => a + p.amount, 0n);
    const goal = await startGoal("hit60", { kind: "goal", title: "Hat rain", target: (sum / 2n).toString(), options: [{ id: "go", label: "Hat rain" }], rewardEffectId: "wave" });
    const [b0, s0] = [await balances(), await sBal()];
    const vts0 = s.vts.triggered.length;
    const pledgeStart = Date.now();
    const { ends, refused } = await pledgeAll(goal, plan);
    check(`every one of the ${TOTAL} pledges was taken (none refused by the relay's limits)`, refused.length === 0, tally(refused.map(outcome)));
    await allHeld("hit60", TOTAL, base);
    const heldMs = Date.now() - pledgeStart;
    check(`the goal shows all ${TOTAL} pledges, and the hub holds ${TOTAL} payments to the streamer`, true);
    const view = (await goalNow("hit60"))!;
    check("the goal's total is the sum of the pledges", BigInt(view.options[0]!.total) === sum, { total: view.options[0]!.total, sum: sum.toString() });
    const closeAt = Date.now();
    check("the streamer closes it", (await agentApi("POST", "/goals/hit60/close")).status === 202);
    const done = await Promise.all(ends);
    const closeMs = Date.now() - closeAt;
    check(`all ${TOTAL} pledges ended charged`, done.every((d) => d.phase === "fired"), tally(done.map(outcome)));
    check("every pledge has a valid receipt", (await Promise.all(done.map((d) => verifyReceipt(d.hash!, d.preimage ?? "")))).every(Boolean));
    await until("VTube Studio to run the reward", () => s.vts.triggered.length > vts0, 10_000);
    check("the reward fired once (VTube Studio ran Wave once)", s.vts.triggered.length === vts0 + 1 && s.vts.triggered.at(-1)!.name === "Wave", { ran: s.vts.triggered.slice(vts0).map((t) => t.name) });
    const [b1, s1] = [await balances(), await sBal()];
    const owed = crowd.map((_, i) => plan.filter((p) => p.viewer === i).reduce((a, p) => a + p.amount + fee(p.amount), 0n));
    check("each viewer paid their pledges plus the 5% fee, to the shannon", crowd.every((_, i) => b0[i]! - b1[i]! === owed[i]), crowd.map((c, i) => ({ viewer: c.name, paid: ckb(b0[i]! - b1[i]!), owed: ckb(owed[i]!) })));
    check("the streamer received the sum of the pledges", s1 - s0 === sum, { received: ckb(s1 - s0), expected: ckb(sum) });
    const ended = (await goalNow("hit60"))!;
    check("the goal shows hit, charged the full sum", ended.phase === "ended" && ended.result === "hit" && BigInt(ended.charged ?? "0") === sum, { phase: ended.phase, result: ended.result, charged: ended.charged });
    await checkRecord("hit60", "A", done, TOTAL);
    result.A = { pledges: TOTAL, sum: sum.toString(), allHeldMs: heldMs, closeToAllChargedMs: closeMs, pledgeToChargedMs: stats(done.map((d) => d.endedAt! - d.startedAt)) };
  }

  // ---- B. 60 pledges, the goal misses -------------------------------------------------------------
  step(`B. ${TOTAL} pledges; the goal misses, every pledge is released and no money moves`);
  {
    const plan = planFor(TOTAL, ["go"], [CKB / 10n, CKB / 5n]);
    const sum = plan.reduce((a, p) => a + p.amount, 0n);
    const goal = await startGoal("miss60", { kind: "goal", title: "Boss mode", target: (sum * 2n).toString(), options: [{ id: "go", label: "Boss mode" }], rewardEffectId: "hat" });
    const [b0, s0] = [await balances(), await sBal()];
    const vts0 = s.vts.triggered.length;
    const { ends, refused } = await pledgeAll(goal, plan);
    check(`every one of the ${TOTAL} pledges was taken`, refused.length === 0, tally(refused.map(outcome)));
    await allHeld("miss60", TOTAL, base);
    check(`the hub holds ${TOTAL} payments to the streamer`, true);
    const closeAt = Date.now();
    check("the streamer closes it", (await agentApi("POST", "/goals/miss60/close")).status === 202);
    const done = await Promise.all(ends);
    const closeMs = Date.now() - closeAt;
    check(`all ${TOTAL} pledges ended released, reason "missed"`, done.every((d) => d.phase === "not_charged" && d.why?.kind === "pledge_released" && d.why.reason === "missed"), tally(done.map(outcome)));
    check("no pledge has a receipt", done.every((d) => !d.preimage));
    check("the reward didn't fire", s.vts.triggered.length === vts0);
    const [b1, s1] = [await balances(), await sBal()];
    check("every viewer's balance is unchanged, to the shannon", crowd.every((_, i) => b1[i] === b0[i]), crowd.map((c, i) => ({ viewer: c.name, delta: ckb(b1[i]! - b0[i]!) })));
    check("the streamer received nothing", s1 === s0, { delta: ckb(s1 - s0) });
    await checkRecord("miss60", "B", done, TOTAL);
    result.B = { pledges: TOTAL, sum: sum.toString(), closeToAllReleasedMs: closeMs };
  }

  // ---- C. A vote -----------------------------------------------------------------------------------
  step("C. A vote: only the picked option's pledges are charged");
  {
    // Cozy gets 6 pledges of 0.25, Horror 4 of 0.2, Racing 2 of 0.1: Cozy is picked.
    const plan: Plan[] = [...planFor(6, ["cozy"], [CKB / 4n]), ...planFor(4, ["horror"], [CKB / 5n]).map((p, i) => ({ ...p, viewer: (i + 1) % VIEWERS })), ...planFor(2, ["racing"], [CKB / 10n]).map((p, i) => ({ ...p, viewer: (i + 2) % VIEWERS }))];
    const goal = await startGoal("vote1", {
      kind: "vote",
      title: "Next game",
      options: [
        { id: "cozy", label: "Cozy farm", emoji: "🌾", effectId: "cheer" },
        { id: "horror", label: "Horror", emoji: "👻", effectId: "hat" },
        { id: "racing", label: "Racing", emoji: "🏎️", effectId: "spin" },
      ],
    });
    const [b0, s0] = [await balances(), await sBal()];
    const alerts0 = s.overlay!.alerts.length;
    const { ends } = await pledgeAll(goal, plan);
    await allHeld("vote1", plan.length, base);
    await agentApi("POST", "/goals/vote1/close");
    const done = await Promise.all(ends);
    const byOption = (o: string) => done.filter((d) => d.optionId === o);
    check("the picked option's pledges were charged", byOption("cozy").every((d) => d.phase === "fired"), tally(byOption("cozy").map(outcome)));
    check('every other pledge was released, reason "lost"', [...byOption("horror"), ...byOption("racing")].every((d) => d.phase === "not_charged" && d.why?.kind === "pledge_released" && d.why.reason === "lost"), tally([...byOption("horror"), ...byOption("racing")].map(outcome)));
    await until("the picked option's effect", () => s.overlay!.alerts.length > alerts0, 10_000);
    check("the picked option's effect fired (Cheer, on the overlay)", s.overlay!.alerts.slice(alerts0).some((a) => a.effectId === "cheer") && !s.overlay!.alerts.slice(alerts0).some((a) => a.effectId === "hat" || a.effectId === "spin"));
    const [b1, s1] = [await balances(), await sBal()];
    const cozy = plan.filter((p) => p.option === "cozy");
    const owed = crowd.map((_, i) => cozy.filter((p) => p.viewer === i).reduce((a, p) => a + p.amount + fee(p.amount), 0n));
    check("each viewer paid only for their Cozy pledges, to the shannon", crowd.every((_, i) => b0[i]! - b1[i]! === owed[i]), crowd.map((c, i) => ({ viewer: c.name, paid: ckb(b0[i]! - b1[i]!), owed: ckb(owed[i]!) })));
    check("the streamer received only the Cozy pledges", s1 - s0 === cozy.reduce((a, p) => a + p.amount, 0n));
    const ended = (await goalNow("vote1"))!;
    check("the vote shows Cozy farm picked", ended.result === "hit" && ended.winner === "cozy", { result: ended.result, winner: ended.winner });
    await checkRecord("vote1", "C", done, plan.length);
  }

  // ---- D. The streamer cancels ---------------------------------------------------------------------
  step("D. The streamer cancels a goal: every pledge is released");
  {
    const plan = planFor(8, ["go"], [CKB / 5n]);
    const goal = await startGoal("cancel1", { kind: "goal", title: "Cancelled one", target: CKB.toString(), options: [{ id: "go", label: "x" }] });
    const b0 = await balances();
    const { ends } = await pledgeAll(goal, plan);
    await allHeld("cancel1", plan.length, base);
    check("the streamer cancels it", (await agentApi("POST", "/goals/cancel1/cancel")).status === 202);
    const done = await Promise.all(ends);
    check('every pledge was released, reason "cancelled"', done.every((d) => d.phase === "not_charged" && d.why?.kind === "pledge_released" && d.why.reason === "cancelled"), tally(done.map(outcome)));
    const b1 = await balances();
    check("every viewer's balance is unchanged", crowd.every((_, i) => b1[i] === b0[i]));
    check("the goal shows cancelled", (await goalNow("cancel1"))?.result === "cancelled");
    await checkRecord("cancel1", "D", done, plan.length);
  }

  // ---- E. All-pay ----------------------------------------------------------------------------------
  step("E. All-pay: the goal misses, and the pledges are charged anyway");
  {
    const plan = planFor(4, ["go"], [CKB / 10n]);
    const sum = plan.reduce((a, p) => a + p.amount, 0n);
    const goal = await startGoal("allpay1", { kind: "goal", title: "Tip jar", mode: "all_pay", target: (sum * 10n).toString(), options: [{ id: "go", label: "Tip jar" }] });
    const s0 = await sBal();
    const { ends } = await pledgeAll(goal, plan);
    await allHeld("allpay1", plan.length, base);
    await agentApi("POST", "/goals/allpay1/close");
    const done = await Promise.all(ends);
    check("every pledge was charged though the goal missed", done.every((d) => d.phase === "fired"), tally(done.map(outcome)));
    check("the streamer received the pledges", (await sBal()) - s0 === sum);
    const ended = (await goalNow("allpay1"))!;
    check("the goal shows missed, charged in full", ended.result === "missed" && BigInt(ended.charged ?? "0") === sum, { result: ended.result, charged: ended.charged });
    await checkRecord("allpay1", "E", done, plan.length);
  }

  // ---- F. The agent crashes with pledges held -------------------------------------------------------
  step("F. The cue agent crashes with pledges held, restarts, and finishes the goal");
  {
    const plan = planFor(12, ["go"], [CKB / 5n]);
    const sum = plan.reduce((a, p) => a + p.amount, 0n);
    const goal = await startGoal("crash1", { kind: "goal", title: "Through a crash", target: (sum / 2n).toString(), options: [{ id: "go", label: "x" }], rewardEffectId: "cheer" });
    const [b0, s0] = [await balances(), await sBal()];
    const { ends } = await pledgeAll(goal, plan);
    await allHeld("crash1", plan.length, base);
    await s.crashAgent();
    check("with the agent down, the hub still holds every pledge", (await heldToStreamer()) - base === plan.length);
    const restartAt = Date.now();
    await s.startAgentAgain();
    // The restarted agent reads its journal: the goal is open again with every pledge held.
    await until("the restarted agent to show the goal with its pledges", async () => {
      const g = s.agent.goals.views().find((v) => v.id === "crash1");
      return g && g.phase === "open" && g.options[0]!.pledges === plan.length ? true : null;
    }, 30_000, 100);
    check(`after the restart the goal is open again, holding all ${plan.length} pledges`, true);
    result.F = { restartToGoalBackMs: Date.now() - restartAt };
    await until("the relay to see the agent again", async () => ((await refresh()).paused === null ? true : null), 30_000, 100);
    check("the streamer closes it", (await agentApi("POST", "/goals/crash1/close")).status === 202);
    const done = await Promise.all(ends);
    check("every pledge was charged", done.every((d) => d.phase === "fired"), tally(done.map(outcome)));
    const [b1, s1] = [await balances(), await sBal()];
    const owed = crowd.map((_, i) => plan.filter((p) => p.viewer === i).reduce((a, p) => a + p.amount + fee(p.amount), 0n));
    check("each viewer paid exactly their pledges and fees", crowd.every((_, i) => b0[i]! - b1[i]! === owed[i]));
    check("the streamer received the sum", s1 - s0 === sum);
    await checkRecord("crash1", "F", done, plan.length);
  }

  // ---- Nothing left behind --------------------------------------------------------------------------
  step("Afterwards");
  {
    await new Promise((r) => setTimeout(r, 500));
    const live = async (rpc: Node["rpc"], peer: string) => (await rpc.listChannels({ pubkey: peer })).reduce((a, c) => a + liveTlcs(c).length, 0);
    const stuck = { viewers: (await Promise.all(crowd.map((c) => live(c.node.rpc, H.pubkey)))).reduce((a, b) => a + b, 0), hubToStreamer: await live(H.rpc, S.pubkey), streamer: await live(S.rpc, H.pubkey) };
    check("0 stuck pledges: no payment is left in flight on any channel", stuck.viewers + stuck.hubToStreamer + stuck.streamer === 0, stuck);
    check("no viewer has a pledge left pending", crowd.every((c) => c.viewer.receipts.pendingPledges().length === 0));
    const held = s.agent.goals.views().flatMap((g) => g.options).reduce((a, o) => a + (o.pledges ?? 0), 0);
    const open = s.agent.goals.views().filter((g) => g.phase !== "ended");
    check("the agent has no goal left open", open.length === 0, open.map((g) => [g.id, g.phase]));
    const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
    check("no anomaly was logged (no count mismatch, no charge without the reward, no rejected record)", anomalies.length === 0, anomalies);
    result.agentGoals = (s.agent.health() as { goals?: unknown }).goals ?? null;
    result.heldInEndedViews = held;

    // The pilot report's record: every goal once, as the report counts it.
    const { events, skipped } = parseRecord(readFileSync(join(RELAY_DATA, "activity.jsonl"), "utf8"));
    const goals = events.filter((e) => e.e === "goal");
    const of = (id: string) => goals.find((g) => g.goal === id);
    check("the activity record has each of the six goals once, every line readable", skipped === 0 && goals.length === 6 && ["hit60", "miss60", "vote1", "cancel1", "allpay1", "crash1"].every((id) => goals.filter((g) => g.goal === id).length === 1), goals.map((g) => g.goal));
    check("in it, no pledge is left out of any goal's record, and the hub's count agrees with each", goals.every((g) => g.unrecorded === 0 && g.hubCount === g.pledges), goals.map((g) => [g.goal, g.pledges, g.hubCount, g.unrecorded]));
    const hit = of("hit60");
    const miss = of("miss60");
    check(
      `it has the hit (${TOTAL} pledges from ${VIEWERS} viewers, all charged) and the miss (none charged)`,
      hit?.result === "hit" && hit.pledges === TOTAL && hit.pledgers === VIEWERS && hit.charged === hit.total && miss?.result === "missed" && miss.pledges === TOTAL && miss.charged === "0",
      { hit, miss },
    );
    const vote = of("vote1");
    const allpay = of("allpay1");
    check(
      "it has the vote, the cancelled goal (nothing charged) and the all-pay miss (charged in full) as they ended",
      vote?.kind === "vote" && vote.charged === (6n * (CKB / 4n)).toString() && of("cancel1")?.result === "cancelled" && of("cancel1")?.charged === "0" && allpay?.mode === "all_pay" && allpay.result === "missed" && allpay.charged === allpay.total,
      { vote, cancel: of("cancel1"), allpay },
    );
    const report = analyse(events);
    const byId = Object.fromEntries(report.targets.map((t) => [t.id, t]));
    const refundable = report.modes.find((m) => m.mode === "refundable");
    check(
      "the pilot report reads it: 5 goals decided (the cancelled one isn't), 0 stuck pledges, and refundable and all-pay apart",
      byId.goals?.result === "5" && byId.stuck?.result === "0" && refundable?.goals === 4 && refundable.hit === 2 && refundable.missed === 1 && refundable.cancelled === 1 && report.modes.find((m) => m.mode === "all_pay")?.goals === 1,
      { targets: report.targets.map((t) => [t.id, t.result]), modes: report.modes },
    );
  }
} catch (e) {
  check("the run completed", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  await s.stop().catch(() => undefined);
  for (const e of extras) await e.stop().catch(() => undefined);
}

const failed = checks.filter((c) => !c.ok);
result.checks = checks;
result.pass = failed.length === 0;
result.durationMs = Date.now() - t0;
mkdirSync(join(ROOT, "docs/m3"), { recursive: true });
const out = join(ROOT, "docs/m3/goals-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
