/**
 * A crowd goal on the hosted services, on CKB testnet: a new viewer's pledges held in its own
 * channel, then charged when the goal is reached or released when it isn't, with the stage
 * (tools/stage) as the streamer's overlay.
 *
 *   pnpm e2e:hosted-goal
 *
 * A fresh phone profile with a passkey (Chromium's virtual authenticator, with PRF) opens the demo
 * streamer's pay page, makes its wallet with a free tap, and waits for the treasury to fund it. Then:
 *   1. it pledges the whole target to the goal the stage keeps open; the streamer's controls close it
 *      early (the dock key), so it is reached: the pledge is charged, Boss mode fires on the stage,
 *      and the page checks the signed record, counted by the hub too;
 *   2. it pledges a little to the next goal, which is closed short of its target: the pledge is
 *      released and the balance comes back to the shannon;
 *   3. it withdraws to the treasury's address, so the test CKB goes back to the pool.
 *
 * Variables (defaults: the hosted hub and the demo streamer):
 *   CROWDCUE_HOSTED_URL     the relay
 *   CROWDCUE_HOSTED_SLUG    the streamer's slug (demo)
 *   CROWDCUE_STREAMER_URL   the streamer's node
 *   CROWDCUE_STAGE_URL      the stage connected as its overlay
 *   CROWDCUE_DOCK_KEY       the node's OBS dock key; read from .testnet/demo.env when unset
 *   CROWDCUE_HOSTED_RECORD  the record's name (hosted-goal)
 * Writes docs/m6/<record>.json and screenshots in docs/m6/<record>/.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addressOf, type AnyScript } from "@crowdcue/keys";
import type { GoalView } from "@crowdcue/protocol";
import { chromium, type Page } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const OUT = join(ROOT, "docs/m6");
const RECORD = process.env.CROWDCUE_HOSTED_RECORD ?? "hosted-goal";
if (!/^[a-z0-9-]+$/.test(RECORD)) throw new Error("CROWDCUE_HOSTED_RECORD: a-z, 0-9 and -");
const SHOTS = join(OUT, RECORD);
const HUB = (process.env.CROWDCUE_HOSTED_URL ?? "https://hub-production-eded20a3.up.railway.app").replace(/\/$/, "");
const SLUG = process.env.CROWDCUE_HOSTED_SLUG ?? "demo";
const STREAMER = (process.env.CROWDCUE_STREAMER_URL ?? "https://streamer-production-8f3d64b3.up.railway.app").replace(/\/$/, "");
const STAGE = (process.env.CROWDCUE_STAGE_URL ?? "https://stage-production-c713218c.up.railway.app").replace(/\/$/, "");
const CKB = 100_000_000n;
const TESTNET_RPC = "https://testnet.ckbapp.dev/";
/** What H takes for forwarding: 5%, rounded up. */
const fee = (amount: bigint) => (amount * 5n + 99n) / 100n;

function dockKey(): string {
  if (process.env.CROWDCUE_DOCK_KEY) return process.env.CROWDCUE_DOCK_KEY;
  const file = join(ROOT, ".testnet/demo.env");
  const m = existsSync(file) ? readFileSync(file, "utf8").match(/^CROWDCUE_DOCK_KEY=(.+)$/m) : null;
  if (!m) throw new Error("set CROWDCUE_DOCK_KEY (the node's OBS dock key: pnpm --filter @crowdcue/stage prepare-node)");
  return m[1]!.trim();
}

interface Check { name: string; ok: boolean; detail?: unknown }
const result: {
  startedAt: string; chain: "testnet"; relay: string; streamer: string; stage: string; checks: Check[];
  timings: Record<string, number>; reached?: unknown; missed?: unknown; withdrawal?: unknown; error?: string; durationMs?: number; pass?: boolean;
} = { startedAt: new Date().toISOString(), chain: "testnet", relay: HUB, streamer: SLUG, stage: STAGE, checks: [], timings: {} };
const check = (name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${!ok && detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms: number, every = 250): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* not yet */
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}
async function onChain(lock: AnyScript): Promise<bigint> {
  const res = await fetch(TESTNET_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params: [{ script: lock, script_type: "lock" }] }) });
  return BigInt(((await res.json()) as { result: { capacity: string } }).result.capacity);
}

interface Tap { phase: string; effectId: string; sponsored: boolean; goalId?: string; why?: { kind?: string; reason?: string } }
interface Seen { stage: string; paused: string | null; keys: { source: string | null }; balance: string | null; budget: unknown; heldInGoals: string | null; taps: Tap[] }
const state = (page: Page): Promise<Seen> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue.state;
    return {
      stage: st.stage, paused: st.info?.paused ?? null, keys: { source: st.keys.source },
      balance: st.channel ? String(st.channel.balance) : null, budget: st.budget ? { limit: String(st.budget.limit), spent: String(st.budget.spent) } : null,
      heldInGoals: st.heldInGoals === undefined || st.heldInGoals === null ? null : String(st.heldInGoals),
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, sponsored: !!t.sponsored, ...(t.goalId ? { goalId: t.goalId } : {}), ...(t.why ? { why: { kind: t.why.kind, reason: t.why.reason } } : {}) })),
    };
  });
const goals = async () => (await (await fetch(`${STREAMER}/goals`)).json()) as GoalView[];
const dock = async (path: string) => (await fetch(`${STREAMER}${path}`, { method: "POST", headers: { authorization: `Bearer ${dockKey()}` } })).status;
const stageTaps = async () => ((await (await fetch(`${STAGE}/api/state`)).json()) as { taps: Array<{ id: string; effectId: string; outcome: string }> }).taps;
/** An open goal with at least `leftMs` to run, waiting for the stage to start the next if need be. */
const openGoal = (leftMs: number, not: string[] = []) =>
  until("an open goal on the stage", async () => (await goals()).find((g) => g.phase === "open" && g.endsAt - Date.now() > leftMs && !not.includes(g.id)), 10 * 60_000, 3000);

const t0 = Date.now();
mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch();
try {
  const health = (await (await fetch(`${HUB}/api/health`)).json()) as { treasury: { lock: AnyScript } | null; sponsor: { enabled: boolean } };
  if (!health.treasury || !health.sponsor.enabled) throw new Error("this run needs the relay's free taps and treasury switched on");
  const s0 = (await (await fetch(`${STAGE}/health`)).json()) as { overlay: string; streamer: string | null };
  check("the stage is connected to the streamer's node as its overlay", s0.overlay === "live" && s0.streamer === SLUG, s0);
  const stagePage = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
  await stagePage.goto(STAGE);

  // A phone that has never seen the page: a wallet from a free tap, then the treasury's funding.
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pay = await ctx.newPage();
  const cdp = await ctx.newCDPSession(pay);
  await cdp.send("WebAuthn.enable", { enableUI: false } as never);
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } } as never);
  await pay.goto(`${HUB}/s/${SLUG}`);
  await until("the stream to show live", async () => (await state(pay)).paused === null, 60_000);
  await until("a card marked free", async () => (await pay.locator('.card[data-free="yes"]').count()) >= 1, 15_000);
  const free = (await pay.locator('.card[data-free="yes"]').first().getAttribute("data-effect"))!;
  await pay.locator(`.card[data-effect="${free}"]`).click();
  await until("the free tap to fire", async () => (await state(pay)).taps[0]?.phase === "fired", 60_000, 100);
  const openFrom = Date.now();
  await until("the funded wallet", async () => (await state(pay)).stage === "ready" && (await state(pay)).balance !== null, 8 * 60_000, 1000);
  result.timings.fundedOpenMs = Date.now() - openFrom;
  check("the wallet, from the passkey, was funded by the treasury", (await state(pay)).keys.source === "passkey" && BigInt((await state(pay)).balance!) > 0n, { balance: (await state(pay)).balance });
  const allow = pay.locator('[data-action="allow"]').first();
  await allow.scrollIntoViewIfNeeded();
  await allow.click();
  await until("the limit", async () => (await state(pay)).budget !== null, 5000);

  const goalBox = (id: string) => pay.locator(`.goal[data-goal="${id}"]`);
  const pledgesTo = async (id: string) => (await state(pay)).taps.filter((t) => t.goalId === id);
  const pledge = async (id: string, amount: bigint): Promise<number> => {
    const n = (await pledgesTo(id)).length;
    await until("the goal on the pay page", async () => (await goalBox(id).count()) === 1, 30_000);
    await goalBox(id).scrollIntoViewIfNeeded();
    await goalBox(id).locator(`[data-amount="${amount}"]`).click();
    const at = Date.now();
    await goalBox(id).locator('[data-action="pledge"]').click();
    await until("the pledge to be held", async () => {
      const p = await pledgesTo(id);
      return p.length === n + 1 && p[0]!.phase === "held";
    }, 60_000, 50);
    return Date.now() - at;
  };

  // 1. A goal reached: the whole target pledged, then closed.
  const a = await openGoal(90_000);
  const target = BigInt(a.target!);
  check(`the stage has a refundable goal open: “${a.title}”, ${Number(target) / 1e8} CKB`, a.mode === "refundable" && a.reward?.effectId === "boss", { id: a.id, target: a.target, endsAt: a.endsAt });
  const beforeA = BigInt((await state(pay)).balance!);
  const heldMs = await pledge(a.id, target);
  result.timings.pledgeToHeldMs = heldMs;
  check(`the pledge of ${Number(target) / 1e8} CKB is held in the viewer's channel, not spent (${heldMs} ms)`, (await state(pay)).heldInGoals === String(target + fee(target)), { heldInGoals: (await state(pay)).heldInGoals });
  await until("the goal's total to count it", async () => (await goals()).find((g) => g.id === a.id)?.options[0]?.total === String(target), 20_000, 500);
  await stagePage.screenshot({ path: join(SHOTS, "stage-goal-full.png") });
  await pay.screenshot({ path: join(SHOTS, "pay-goal-held.png") });
  const stageBefore = (await stageTaps()).map((t) => t.id);
  const closeAt = Date.now();
  check("the streamer's controls close it now", (await dock(`/goals/${a.id}/close`)) === 202);
  await until("the pledge to be charged", async () => (await pledgesTo(a.id))[0]?.phase === "fired", 60_000, 100);
  result.timings.closeToChargedMs = Date.now() - closeAt;
  const endedA = await until("the goal to end", async () => (await goals()).find((g) => g.id === a.id && g.phase === "ended"), 60_000, 500);
  check("it was reached, and the pledge was charged", endedA.result === "hit" && endedA.charged === String(target), { result: endedA.result, charged: endedA.charged });
  const boss = await until("Boss mode on the stage", async () => (await stageTaps()).find((t) => !stageBefore.includes(t.id) && t.effectId === "boss"), 20_000, 300).catch(() => null);
  check("Boss mode, the reward, fired on the stage", boss?.outcome === "fired", boss);
  await sleep(500);
  await stagePage.screenshot({ path: join(SHOTS, "stage-goal-reached.png") });
  await until("the balance after the goal", async () => BigInt((await state(pay)).balance!) === beforeA - target - fee(target), 20_000, 300).catch(() => null);
  const afterA = BigInt((await state(pay)).balance!);
  result.reached = { goal: a.id, pledged: String(target), fee: String(fee(target)), before: String(beforeA), after: String(afterA) };
  check("the wallet paid the pledge plus the hub's 5%, to the shannon", afterA === beforeA - target - fee(target), result.reached);
  const record = await until("the page to check the signed record", async () => ((await goalBox(a.id).locator("[data-check]").count()) === 1 ? goalBox(a.id).locator("[data-check]").innerText() : null), 60_000, 500).catch(() => "");
  check("the page checked the goal's signed record: the streamer signed it, the hub's own count matches, the pledge is in it", /counted by the hub/.test(record) && /your 1 pledge is in it|your pledge is in it|your 1 pledges? (is|are) in it/.test(record), record);
  await pay.screenshot({ path: join(SHOTS, "pay-goal-charged.png") });

  // 2. A goal missed: a little pledged to the next one, which is closed short.
  const b = await openGoal(90_000, [a.id]);
  const small = BigInt(b.suggested[0] ?? b.minPledge);
  const beforeB = BigInt((await state(pay)).balance!);
  await pledge(b.id, small);
  check(`a pledge of ${Number(small) / 1e8} CKB to the next goal is held`, (await pledgesTo(b.id))[0]?.phase === "held");
  // Closed only once the streamer's node holds it: one still on its way at the close would be
  // released as late, not missed.
  await until("the goal's total to count it", async () => (await goals()).find((g) => g.id === b.id)?.options[0]?.total === String(small), 20_000, 500);
  check("the streamer's controls close it short of its target", (await dock(`/goals/${b.id}/close`)) === 202);
  await until("the pledge to end", async () => ["fired", "not_charged"].includes((await pledgesTo(b.id))[0]?.phase ?? ""), 60_000, 100);
  const p = (await pledgesTo(b.id))[0]!;
  const endedB = await until("the goal to end", async () => (await goals()).find((g) => g.id === b.id && g.phase === "ended"), 60_000, 500);
  check("it missed, and the pledge was released, not charged", endedB.result === "missed" && p.phase === "not_charged" && p.why?.reason === "missed", { result: endedB.result, pledge: p });
  await until("the balance back", async () => BigInt((await state(pay)).balance!) === beforeB, 20_000, 300).catch(() => null);
  const afterB = BigInt((await state(pay)).balance!);
  result.missed = { goal: b.id, pledged: String(small), before: String(beforeB), after: String(afterB) };
  check("the balance is back where it was, to the shannon", afterB === beforeB, result.missed);
  await sleep(500);
  await stagePage.screenshot({ path: join(SHOTS, "stage-goal-missed.png") });
  await pay.screenshot({ path: join(SHOTS, "pay-goal-released.png") });

  // 3. Withdraw to the treasury's address.
  const treasuryLock = health.treasury.lock;
  const left = BigInt((await state(pay)).balance!);
  const t1 = await onChain(treasuryLock);
  await pay.locator('[data-action="withdraw-elsewhere"]').scrollIntoViewIfNeeded();
  await pay.locator('[data-action="withdraw-elsewhere"]').click();
  await pay.locator(".withdraw-to input").fill(addressOf(treasuryLock, "testnet"));
  await pay.locator('[data-action="withdraw-to"]').click();
  await until("the channel to close", async () => (await state(pay)).stage === "setup", 8 * 60_000, 1000);
  await until("the money at the treasury", async () => (await onChain(treasuryLock)) > t1, 8 * 60_000, 3000).catch(() => undefined);
  const moved = (await onChain(treasuryLock)) - t1;
  result.withdrawal = { channelLeft: String(left), arrived: String(moved) };
  check("the balance and the deposit went back to the treasury", moved > left + 100n * CKB - CKB / 100n && moved <= left + 100n * CKB, result.withdrawal);
} catch (e) {
  result.error = (e as Error).message;
  console.log(`ERROR ${result.error}`);
} finally {
  result.durationMs = Date.now() - t0;
  result.pass = !result.error && result.checks.every((c) => c.ok);
  writeFileSync(join(OUT, `${RECORD}.json`), `${JSON.stringify(result, null, 2)}\n`);
  console.log(`${result.pass ? "PASS" : "FAIL"}: ${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks in ${(result.durationMs / 1000).toFixed(1)} s. Wrote ${join(OUT, `${RECORD}.json`)}`);
  await browser.close();
  process.exit(result.pass ? 0 : 1);
}
