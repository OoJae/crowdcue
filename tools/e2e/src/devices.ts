/**
 * The same wallet on another device, end to end on the local devnet.
 *
 *   pnpm e2e:devices            (devnet B running, and `pnpm -r build` done)
 *   pnpm e2e:devices --headed   watch it
 *
 * A passkey that syncs opens the same wallet on every device it reaches, but each device runs a
 * Fiber node of its own, and a channel lives in the node that opened it. Three browser profiles
 * play three devices with one wallet (the same CKB key from the link, a different node key in each):
 *   1. Device A opens a channel and taps.
 *   2. Device B, with A still open, sees A's channel and brings it here: the hub closes it together
 *      with A, the money comes back to the wallet's address, and B opens its own channel and taps.
 *   3. B's browser closes. Device C sees B's channel with B offline and brings it here: the hub
 *      force-closes it, W settles the wallet's share, and the watch proxy's sweep returns it to the
 *      wallet's address, with no one doing anything.
 * Channels, closes, W's settlement and the sweep are real. Writes docs/m4/devices-e2e.json and
 * screenshots to docs/m4/.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BrowserContext, type Page, chromium } from "playwright";
import { CKB, DEVNET, ROOT, devKeys, onChainCkb, onTestnet, saveLog, startStack, until } from "./stack.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
if (onTestnet()) {
  console.error("This test runs on a local devnet: on testnet a forced close waits about 4 hours before W can return the money.");
  process.exit(2);
}
const key = devKeys().browser3;
if (!key) {
  console.error(`${DEVNET}/keys.json has no browser3 key: this test runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
if (!existsSync(join(ROOT, "apps/pay/dist/index.html"))) {
  console.error("apps/pay/dist/index.html is missing. Build first: pnpm -r build");
  process.exit(2);
}
const OUT = join(ROOT, "docs/m4");
mkdirSync(OUT, { recursive: true });
const RESERVE = 100n * CKB;

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  const d = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  checks.push({ name, ok, ...(d !== undefined ? { detail: d } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && d !== undefined ? `\n         ${d}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);

interface Elsewhere {
  channels: Array<{ channelId: string; node: string; balance: string; state: string; online: boolean }>;
  force: boolean;
  returning: Array<{ channelId: string; how: string; amount: string; base: string }>;
  busy: string | null;
  error: string | null;
}
interface Seen {
  stage: string;
  live: boolean;
  balance: string | null;
  held: string | null;
  channelId: string | null;
  l1: string | null;
  address: string;
  lockArgs: string | null;
  taps: Array<{ phase: string; effectId: string }>;
  nodePubkey: string | null;
  protection: string;
  problem: { kind: string; message: string } | null;
  elsewhere: Elsewhere | null;
}
const state = (page: Page): Promise<Seen | null> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue?.state;
    if (!st) return null;
    return {
      stage: st.stage,
      live: !!st.info && !st.info.paused,
      balance: st.channel ? String(st.channel.balance) : null,
      held: st.channel ? String(st.channel.held) : null,
      channelId: st.channel?.id ?? null,
      l1: st.wallet.l1 === null ? null : String(st.wallet.l1),
      address: st.wallet.address,
      lockArgs: st.account?.lockArgs ?? null,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId })),
      nodePubkey: st.nodePubkey,
      protection: st.protection,
      problem: st.problem,
      elsewhere: st.elsewhere ? JSON.parse(JSON.stringify(st.elsewhere, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) : null,
    } as Seen;
  });
const now = async (page: Page) => (await state(page))!;
const stageIs = (page: Page, want: string, ms = 120_000) =>
  until(`the pay page to reach "${want}"`, async () => (await state(page))?.stage === want, ms, 100).catch(async (e) => {
    const st = await state(page);
    throw new Error(`${(e as Error).message}; it is "${st?.stage}" with ${JSON.stringify(st?.problem ?? null)}`);
  });
const card = (page: Page, id: string) => page.locator(`.card[data-effect="${id}"]`);
const shot = async (page: Page, name: string) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
};
async function tap(page: Page, effect: string): Promise<string> {
  const n = (await now(page)).taps.length;
  await card(page, effect).click();
  return until(`the ${effect} tap to end`, async () => {
    const t = (await now(page)).taps;
    return t.length > n && ["fired", "not_charged", "failed"].includes(t[0]!.phase) ? t[0]!.phase : null;
  }, 45_000, 25);
}

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), chain: "devnet" };
const s = await startStack({ verbose, pay: true, dataDir: join(DEVNET, "e2e-devices-agent"), sweep: { pollMs: 500 } });
const browser = await chromium.launch({ headless: !headed });
const contexts: BrowserContext[] = [];
const consoleProblems: string[] = [];
const relayHealth = async () => ((await (await fetch(s.payUrl().replace(/\/s\/.*$/, "/api/health"))).json()) as { devices?: Record<string, number> }).devices;

/** A browser profile of its own: another device. The link gives it the wallet's key; its node key is its own. */
async function device(name: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  contexts.push(ctx);
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (verbose) console.log(`  [${name}] ${m.text().slice(0, 300)}`);
    if (m.type() === "error" && /Content Security Policy|Refused to|SharedArrayBuffer/i.test(m.text())) consoleProblems.push(`${name}: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => consoleProblems.push(`${name}: uncaught ${e.message}`));
  await page.goto(`${s.payUrl()}#ckbKey=${key!.privateKey}`);
  await until(`device ${name}'s wallet to start`, async () => ["setup", "opening", "ready", "blocked"].includes((await state(page))?.stage ?? ""), 90_000);
  if ((await now(page)).stage === "blocked") throw new Error(`device ${name}'s wallet didn't start: ${(await now(page)).problem?.message}`);
  await until(`device ${name} to be signed in, live, and to know its L1 balance`, async () => {
    const st = await now(page);
    return st.live && st.l1 !== null && st.lockArgs !== null;
  }, 120_000);
  return { ctx, page };
}

/** Opens this device's own channel from what the wallet holds on L1, and waits until W has it. */
async function openHere(page: Page): Promise<void> {
  await page.locator('[data-action="open"]').click();
  await stageIs(page, "ready", 240_000);
  await until("the balance to show", async () => (await now(page)).balance !== null, 10_000);
  if (s.watch) await until("the wallet's link to the watchtower", async () => (await now(page)).protection === "ok", 30_000);
  await until("the cards to be tappable", async () => card(page, "wave").isEnabled(), 30_000);
}

/** How the hub closed this channel, as far as this page knows: it asked, and the money hasn't arrived yet. */
const asked = (st: Seen, id: string) => st.elsewhere?.returning.find((r) => r.channelId === id)?.how;
const peers = async () => new Set((await s.H.rpc.listPeers()).map((p) => p.pubkey as string));
const hubChannel = async (node: string, id: string) => (await s.H.rpc.listChannels({ pubkey: node as never, include_closed: true })).find((c) => c.channel_id === id);

try {
  if (!s.watch?.sweeper) throw new Error("the stack has no watch proxy with a sweep");
  const sweeper = s.watch.sweeper;
  {
    // An earlier run that stopped half way may have left a settlement to return: let it go out first.
    const res = await fetch(s.payUrl().replace(/\/s\/.*$/, "/api/health"));
    if (!res.ok) throw new Error("the relay isn't answering");
    await until("the sweep to catch up with the chain", () => sweeper.stats().inFlight === 0 && sweeper.stats().owed === "0", 120_000, 250);
  }

  // ---- 1. Device A ------------------------------------------------------------------------------
  step("1. Device A opens the wallet's channel and taps");
  const A = await device("A");
  await openHere(A.page);
  const phaseA = await tap(A.page, "wave");
  check("a tap from device A fires", phaseA === "fired", phaseA);
  await until("nothing held on A", async () => (await now(A.page)).held === "0", 30_000);
  const a = await now(A.page);
  const aChannel = a.channelId!;
  const aBalance = BigInt(a.balance!);
  const args = a.lockArgs!;
  result.deviceA = { node: a.nodePubkey, channel: aChannel, balance: aBalance };
  check("device A shows nothing on another device: it is the only one so far", (a.elsewhere?.channels.length ?? 0) === 0, a.elsewhere);

  // ---- 2. Device B, with A online ---------------------------------------------------------------
  step("2. Device B opens the same wallet, sees A's channel, and brings it here with A online");
  const B = await device("B");
  let b = await now(B.page);
  check("device B is the same wallet (same address) with a node of its own", b.address === a.address && b.lockArgs === args && b.nodePubkey !== a.nodePubkey, { a: [a.address, a.nodePubkey], b: [b.address, b.nodePubkey] });
  check("device B has no channel of its own yet", b.stage === "setup", b.stage);
  const listed = b.elsewhere?.channels.find((c) => c.channelId === aChannel);
  check("it lists A's channel, with A's balance, and A online", !!listed && listed.balance === aBalance.toString() && listed.online && listed.state === "ready" && listed.node === a.nodePubkey, b.elsewhere);
  const row = B.page.locator(`.elsewhere-row[data-channel="${aChannel}"]`);
  const rowText = await row.innerText();
  check("the page says what's there and that the hub closes it together with the other device", /CKB\b.*in this wallet's channel on another device/s.test(rowText) && /online now/.test(rowText) && (await row.locator('[data-action="bring-here"]').isVisible()), rowText);
  await shot(B.page, "pay-elsewhere");

  const l1Before = await onChainCkb(args);
  const coopAt = Date.now();
  await row.locator('[data-action="bring-here"]').click();
  await until("the hub to close A's channel", async () => asked(await now(B.page), aChannel) !== undefined || (await now(B.page)).elsewhere?.error, 30_000);
  b = await now(B.page);
  check("the hub closed it together with device A", asked(b, aChannel) === "cooperative" && !b.elsewhere?.error, b.elsewhere);
  const coming = await row.innerText().catch(() => "");
  check("the row says the money is on its way back to this wallet's address", /on its way back/.test(coming) && (await row.getAttribute("data-state").catch(() => null)) === "coming", coming);
  await shot(B.page, "pay-elsewhere-coming");
  await until("the hub to list A's channel no more", async () => {
    const ch = await hubChannel(a.nodePubkey!, aChannel);
    return !ch || ch.state.state_name === "Closed";
  }, 60_000, 250);
  {
    const st = await now(B.page);
    const note = await B.page.locator(`.elsewhere-row[data-channel="${aChannel}"][data-state="coming"]`).count();
    const seen = st.l1 !== null && BigInt(st.l1) + CKB >= l1Before + aBalance + RESERVE;
    check("with the channel closed, the note stays until the page sees the money at the address", seen ? note === 0 : note === 1, { l1: st.l1, note, listed: st.elsewhere?.channels.length });
  }
  await stageIs(A.page, "setup", 60_000);
  check("device A's page sees its channel closed and goes back to setup", (await now(A.page)).stage === "setup" && (await now(A.page)).balance === null);
  const l1After = await until("the money at the wallet's address", async () => {
    const v = await onChainCkb(args);
    return v > l1Before ? v : null;
  }, 60_000, 250);
  result.coopCloseToL1Ms = Date.now() - coopAt;
  const back = l1After - l1Before;
  check("A's balance and its 100 CKB deposit came back to the wallet's address", back > aBalance + RESERVE - CKB / 100n && back <= aBalance + RESERVE, { back, expectedAbout: aBalance + RESERVE });
  await until("device B to see it arrive, and the note to go", async () => {
    const st = await now(B.page);
    return st.l1 !== null && BigInt(st.l1) >= l1After && !(st.elsewhere?.channels ?? []).some((c) => c.channelId === aChannel) && !st.elsewhere?.returning.length;
  }, 30_000, 250);
  check("device B shows the new L1 balance and no longer lists A's channel", (await B.page.locator("[data-elsewhere]").count()) === 0);
  result.coop = { returned: back, msToL1: result.coopCloseToL1Ms };

  await openHere(B.page);
  const phaseB = await tap(B.page, "wave");
  check("device B opens its own channel from the wallet and its tap fires", phaseB === "fired", phaseB);
  await until("nothing held on B", async () => (await now(B.page)).held === "0", 30_000);
  b = await now(B.page);
  const bChannel = b.channelId!;
  const bBalance = BigInt(b.balance!);
  const bNode = b.nodePubkey!;
  result.deviceB = { node: bNode, channel: bChannel, balance: bBalance };
  await until("W to have B's channel's latest state", () => s.watch!.stats().queued === 0 && s.watch!.stats().upstream === "up", 20_000);
  await A.ctx.close();

  // ---- 3. Device C, with B offline --------------------------------------------------------------
  step("3. Device B's browser closes; device C brings B's channel here, and W returns the money");
  await B.ctx.close();
  await until("the hub to see device B gone", async () => !(await peers()).has(bNode), 60_000, 250);
  const C = await device("C");
  let c = await now(C.page);
  const offline = c.elsewhere?.channels.find((x) => x.channelId === bChannel);
  check("device C lists B's channel, with B offline, and says the hub can close it without B", !!offline && !offline.online && offline.state === "ready" && offline.balance === bBalance.toString() && c.elsewhere?.force === true, c.elsewhere);
  check("A's closed channel isn't listed", !(c.elsewhere?.channels ?? []).some((x) => x.channelId === aChannel), c.elsewhere);
  const rowC = C.page.locator(`.elsewhere-row[data-channel="${bChannel}"]`);
  const offText = await rowC.innerText();
  check("the page says the device is offline and the watchtower sends the money after the waiting period", /offline/.test(offText) && /watchtower/.test(offText) && /under a minute on this local network/.test(offText), offText);
  await shot(C.page, "pay-elsewhere-offline");

  const l1BeforeForce = await onChainCkb(args);
  const forceAt = Date.now();
  await rowC.locator('[data-action="bring-here"]').click();
  await until("the hub to force-close B's channel", async () => asked(await now(C.page), bChannel) !== undefined || (await now(C.page)).elsewhere?.error, 30_000);
  c = await now(C.page);
  check("the hub closed it without device B", asked(c, bChannel) === "force" && !c.elsewhere?.error, c.elsewhere);
  const forceText = await rowC.innerText().catch(() => "");
  check("the row says the watchtower sends the money once the waiting period is over", /on its way back/.test(forceText) && /watchtower sends the money here/.test(forceText), forceText);
  await shot(C.page, "pay-elsewhere-force");
  await until("the hub to see B's channel closed", async () => (await hubChannel(bNode, bChannel))?.state.state_name === "Closed", 120_000, 500);
  result.forceCloseToClosedMs = Date.now() - forceAt;
  const returned = await until("the sweep to return B's share", () => sweeper.recoveredFor(args).find((x) => x.channelId === bChannel && x.status === "returned"), 180_000, 250);
  result.forceCloseToReturnedMs = Date.now() - forceAt;
  const l1AfterForce = await until("the money at the wallet's address", async () => {
    const v = await onChainCkb(args);
    return v > l1BeforeForce ? v : null;
  }, 30_000, 250);
  const got = l1AfterForce - l1BeforeForce;
  const lost = bBalance + RESERVE - got;
  check("W settled B's side and the sweep paid it to the wallet's address: the balance and deposit, less two transaction fees", lost >= 0n && lost < CKB / 10_000n, { got, side: bBalance + RESERVE, lost, sweep: returned });
  await until("device C to see it arrive, and the note to go", async () => {
    const st = await now(C.page);
    return st.l1 !== null && BigInt(st.l1) >= l1AfterForce && !(st.elsewhere?.channels ?? []).some((x) => x.channelId === bChannel) && !st.elsewhere?.returning.length;
  }, 30_000, 250);
  check("device C shows the new L1 balance and no longer lists B's channel", (await C.page.locator("[data-elsewhere]").count()) === 0);
  result.force = { returned: got, lostToFees: lost, msToClosed: result.forceCloseToClosedMs, msToReturned: result.forceCloseToReturnedMs };

  step("4. Afterwards");
  const counters = await relayHealth();
  result.relayDevices = counters;
  check("the relay closed one channel with its device and one without, and refused nothing", counters?.coopClosed === 1 && counters?.forceClosed === 1 && counters?.refused === 0 && counters?.failed === 0, counters);
  check("the browser blocked nothing and no page threw", consoleProblems.length === 0, consoleProblems);
  const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
  check("no charged-without-fire and no fire-without-charge", anomalies.length === 0, anomalies);
} catch (e) {
  check("the run completed", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  for (const [i, c] of contexts.entries()) for (const [j, p] of c.pages().entries()) await p.screenshot({ path: join(OUT, `devices-failure-${i}-${j}.png`) }).catch(() => undefined);
} finally {
  for (const c of contexts) await c.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await s.stop().catch(() => undefined);
  const logs = join(DEVNET, "e2e-devices-logs");
  mkdirSync(logs, { recursive: true });
  saveLog(join(logs, "relay.log"), s.relayLog);
  saveLog(join(logs, "agent.log"), s.agentLog);
  console.log(`Relay and agent logs: ${logs}`);
}

const failed = checks.filter((c) => !c.ok);
result.checks = checks;
result.pass = failed.length === 0;
result.durationMs = Date.now() - t0;
const out = join(OUT, "devices-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
