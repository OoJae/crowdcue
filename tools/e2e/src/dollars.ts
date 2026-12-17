/**
 * A streamer who prices effects in test dollars, end to end on the local devnet.
 *
 *   pnpm e2e:dollars            (devnet B running, and `pnpm -r build` done)
 *   pnpm e2e:dollars --headed   watch it
 *
 * test-USD is an xUDT the devnet mints (6 decimals, as USDC has); it has no value. The streamer's
 * agent prices every effect in it, so the hub opens a channel in the token to the streamer's node,
 * the viewer's wallet opens one in the token to the hub, and every tap, fee and receipt is in
 * dollars. The CKB a token channel needs for its cells (181 CKB a side) comes back when it closes.
 *   1. The hub's token channel to the streamer is ready.
 *   2. A viewer (a fresh browser profile) sees dollar prices, and the setup asks for dollars and CKB.
 *   3. A free tap fires while the wallet has no channel: the hub pays it in the token.
 *   4. The viewer brings $20; the channel opens in the token; paid taps fire, charged in dollars.
 *   5. Withdraw: the dollars left and the 181 CKB come back to the wallet's address.
 *   6. The same wallet on another device opens a channel in dollars and goes offline. Brought here,
 *      the hub force-closes it; W settles the wallet's dollars, and the watch proxy's sweep returns
 *      them to the wallet's address in a token cell, with no one doing anything.
 *   7. The relay's activity record has the run as the pilot report counts it: the free tap and the
 *      paid ones, both devices as one pseudonymous viewer, and no key or address. An example report
 *      made from it goes to docs/m7/example-dollars-e2e.md.
 * Channels, payments, closes, W's settlement and the sweep are real, on the devnet. Writes docs/m6/dollars-e2e.json and
 * screenshots to docs/m6/.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Channel, fromHex } from "@crowdcue/fiber-rpc";
import { analyse, markdown, parseRecord } from "@crowdcue/pilot";
import { type BrowserContext, type Page, chromium } from "playwright";
import { CKB, DEVNET, EFFECTS, ROOT, USD, deployment, devKeys, onChainCkb, onTestnet, saveLog, startStack, testUsdDecimals, testUsdScript, until } from "./stack.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
if (onTestnet()) {
  console.error("This test runs on a local devnet.");
  process.exit(2);
}
if (!(deployment() as unknown as { testUsd?: unknown }).testUsd) {
  console.error(`${DEVNET}/deployment.json has no test-USD: make the devnet again (pnpm devnet:b:init).`);
  process.exit(2);
}
if (testUsdDecimals() !== 6) {
  console.error(`test-USD on ${DEVNET} isn't recorded with 6 decimals. Top it up first: pnpm devnet:b:mint-usd`);
  process.exit(2);
}
const key = devKeys().browser4;
if (!key) {
  console.error(`${DEVNET}/keys.json has no browser4 key: this test runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
if (!existsSync(join(ROOT, "apps/pay/dist/index.html"))) {
  console.error("apps/pay/dist/index.html is missing. Build first: pnpm -r build");
  process.exit(2);
}
const OUT = join(ROOT, "docs/m6");
mkdirSync(OUT, { recursive: true });
const UDT_RESERVE = 181n * CKB;
const FEE_MILLIONTHS = 50_000n;
const BRING = 20n * USD;

/** The test set's effects, priced in test dollars: 0.1 CKB becomes $0.10. */
const IDS = ["wave", "hat", "blush", "cheer", "tomato", "boss"];
const DOLLAR_EFFECTS = EFFECTS.filter((e) => IDS.includes(e.id)).map((e) => ({ ...e, price: (BigInt(e.price) / 100n).toString() }));
const priceOf = (id: string) => BigInt(DOLLAR_EFFECTS.find((e) => e.id === id)!.price);
/** A paid tap's cost: the price and the hub's 5%, as Fiber counts it (rounded up to a whole unit). */
const costOf = (id: string) => priceOf(id) + (priceOf(id) * FEE_MILLIONTHS + 999_999n) / 1_000_000n;

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  const d = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  checks.push({ name, ok, ...(d !== undefined ? { detail: d } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && d !== undefined ? `\n         ${d}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);

/** The wallet's test-USD on L1, in units, from the indexer. */
async function onChainUsd(args: string): Promise<bigint> {
  const t = testUsdScript();
  let total = 0n;
  let cursor: string | null = null;
  for (;;) {
    const res = await fetch(deployment().ckbRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "get_cells",
        params: [{ script: { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args }, script_type: "lock", filter: { script: t } }, "asc", "0x64", cursor],
      }),
    });
    const j = (await res.json()) as { result: { objects: Array<{ output_data: string }>; last_cursor: string } };
    for (const c of j.result.objects) {
      const hex = c.output_data.slice(2, 34);
      let v = 0n;
      for (let i = hex.length - 2; i >= 0; i -= 2) v = (v << 8n) | BigInt(Number.parseInt(hex.slice(i, i + 2), 16));
      total += v;
    }
    if (j.result.objects.length < 100) return total;
    cursor = j.result.last_cursor;
  }
}

interface Elsewhere {
  channels: Array<{ channelId: string; node: string; balance: string; state: string; online: boolean; udt?: unknown }>;
  force: boolean;
  returning: Array<{ channelId: string; how: string; amount: string; base: string; in?: string }>;
  error: string | null;
}
interface Seen {
  stage: string;
  live: boolean;
  balance: string | null;
  held: string | null;
  channelId: string | null;
  l1: string | null;
  token: string | null;
  lockArgs: string | null;
  taps: Array<{ phase: string; effectId: string; sponsored: boolean; amount: string | null; fee: string | null }>;
  free: number | null;
  budget: { limit: string; spent: string } | null;
  problem: { kind: string; message: string } | null;
  nodePubkey: string | null;
  protection: string;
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
      token: st.wallet.token === null || st.wallet.token === undefined ? null : String(st.wallet.token),
      lockArgs: st.account?.lockArgs ?? null,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, sponsored: !!t.sponsored, amount: t.amount === undefined ? null : String(t.amount), fee: t.fee === undefined ? null : String(t.fee) })),
      free: st.account?.sponsored?.left ?? null,
      budget: st.budget ? { limit: String(st.budget.limit), spent: String(st.budget.spent) } : null,
      problem: st.problem,
      nodePubkey: st.nodePubkey,
      protection: st.protection,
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
async function tap(page: Page, effect: string): Promise<Seen["taps"][number]> {
  const n = (await now(page)).taps.length;
  await card(page, effect).click();
  return until(`the ${effect} tap to end`, async () => {
    const t = (await now(page)).taps;
    return t.length > n && ["fired", "not_charged", "failed"].includes(t[0]!.phase) ? t[0]! : null;
  }, 45_000, 25);
}

const udt = testUsdScript();
const inUsd = (c: Channel) => c.funding_udt_type_script?.code_hash === udt.code_hash && c.funding_udt_type_script?.args === udt.args;

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), chain: "devnet", decimals: testUsdDecimals() };
const RELAY_DATA = mkdtempSync(join(tmpdir(), "crowdcue-dollars-relay-"));
const s = await startStack({
  verbose,
  pay: true,
  testUsd: true,
  effects: DOLLAR_EFFECTS,
  sponsor: { tapsPerViewer: 1, maxPrice: (15n * USD / 100n).toString() },
  dataDir: join(DEVNET, "e2e-dollars-agent"),
  // A new one each run: the relay keeps its activity record (and the watch proxy its state) here.
  relayDataDir: RELAY_DATA,
  sweep: { pollMs: 500 },
});
const browser = await chromium.launch({ headless: !headed });
const contexts: BrowserContext[] = [];
const consoleProblems: string[] = [];
/** The streamer's side of its token channels with the hub: what the taps paid it. */
const streamerUsd = async () => (await s.S.rpc.listChannels({ pubkey: s.H.pubkey })).filter((c) => c.state.state_name === "ChannelReady" && inUsd(c)).reduce((a, c) => a + fromHex(c.local_balance), 0n);
const quietStreamerUsd = async () => {
  let prev = -1n;
  for (let i = 0; i < 60; i++) {
    const v = await streamerUsd();
    if (v === prev) return v;
    prev = v;
    await new Promise((r) => setTimeout(r, 250));
  }
  return prev;
};

try {
  // ---- 1. The hub's channel to the streamer, in the token ----------------------------------------
  step("1. The hub opens a channel in test dollars to the streamer's node");
  const hubSide = (await s.H.rpc.listChannels({ pubkey: s.S.pubkey })).filter((c) => c.state.state_name === "ChannelReady" && !c.is_acceptor && inUsd(c));
  check("the hub has a ready token channel to the streamer, in test-USD, with room", hubSide.length === 1 && fromHex(hubSide[0]!.local_balance) >= 150n * USD, hubSide.map((c) => ({ id: c.channel_id, local: fromHex(c.local_balance) })));
  result.hubChannel = hubSide[0] ? { id: hubSide[0].channel_id, local: fromHex(hubSide[0].local_balance) } : null;
  const streamerBefore = await quietStreamerUsd();

  // ---- 2. A viewer arrives -------------------------------------------------------------------------
  step("2. A viewer opens the streamer's link: prices in dollars, a setup that asks for dollars and CKB");
  const args = key!.args;
  const usdBefore = await onChainUsd(args);
  const ckbBefore = await onChainCkb(args);
  result.l1Before = { usd: usdBefore, ckb: ckbBefore };
  check("the wallet holds test dollars and CKB on L1", usdBefore >= BRING && ckbBefore >= 400n * CKB, { usdBefore, ckbBefore });

  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  contexts.push(ctx);
  const pay = await ctx.newPage();
  pay.on("console", (m) => {
    if (verbose) console.log(`  [pay] ${m.text().slice(0, 300)}`);
    if (m.type() === "error" && /Content Security Policy|Refused to|SharedArrayBuffer/i.test(m.text())) consoleProblems.push(m.text().slice(0, 300));
  });
  pay.on("pageerror", (e) => consoleProblems.push(`uncaught ${e.message}`));
  await pay.goto(`${s.payUrl()}#ckbKey=${key!.privateKey}`);
  await until("the streamer's effects to show", async () => (await pay.locator(".card[data-effect]").count()) >= 4, 30_000);
  const waveText = await card(pay, "wave").innerText();
  const hatText = await card(pay, "hat").innerText();
  check("the cards show prices in dollars", waveText.includes("$0.10") && hatText.includes("$0.25") && !/CKB/.test(waveText), { waveText, hatText });
  await until("the wallet to start", async () => ["setup", "opening", "ready", "blocked"].includes((await state(pay))?.stage ?? ""), 90_000);
  const first = await now(pay);
  check("a new wallet: no channel yet", first.stage === "setup", { stage: first.stage, problem: first.problem });
  await until("the stream to be live and the wallet's balances known", async () => {
    const st = await now(pay);
    return st.live && st.l1 !== null && st.token !== null && st.lockArgs !== null;
  }, 120_000);
  let st = await now(pay);
  check("the page reads the wallet's test dollars and CKB from the chain", st.token === usdBefore.toString() && st.l1 === ckbBefore.toString(), { page: [st.token, st.l1], chain: [usdBefore, ckbBefore] });
  const setup = pay.locator('[data-asset="token"]');
  check("the setup is the one for a streamer in dollars", await setup.isVisible());
  const holds = await pay.locator("[data-holds]").innerText();
  check("it says what the wallet holds, in dollars and CKB", /It holds \$[\d,]+\.\d\d and [\d,.]+ CKB\./.test(holds), holds);
  const setupText = await setup.innerText();
  check("it says the 181 CKB deposit comes back, and that test dollars have no value", /\+ 181 CKB deposit, returned when you withdraw/.test(setupText) && /minted for testing, with no value/.test(setupText), setupText);
  await shot(pay, "pay-dollars-setup");

  // ---- 3. A free tap, before the channel -----------------------------------------------------------
  step("3. A free tap fires before the wallet has a channel: the hub pays it in the token");
  check("the viewer has a free tap", st.free === 1, st.free);
  const freeTap = await tap(pay, "wave");
  check("the free tap fired, paid by the hub", freeTap.phase === "fired" && freeTap.sponsored, freeTap);
  await until("the free tap to be used up", async () => (await now(pay)).free === 0, 10_000).catch(() => undefined);

  // ---- 4. Bring $20, tap ---------------------------------------------------------------------------
  step("4. The viewer brings $20: a channel in test dollars; paid taps fire and are charged in dollars");
  const openAt = Date.now();
  await pay.locator('[data-action="open"]').click();
  await stageIs(pay, "ready", 240_000);
  result.openMs = Date.now() - openAt;
  await until("the balance to show", async () => (await now(pay)).balance !== null, 10_000);
  st = await now(pay);
  check("the channel holds $20", st.balance === BRING.toString(), st.balance);
  const balanceText = await pay.locator(".balance").innerText();
  check("the page shows the balance in dollars", balanceText.includes("$20.00"), balanceText);
  check("the spending limit is what the viewer brought", st.budget?.limit === BRING.toString(), st.budget);
  const viewerChannel = (await s.H.rpc.listChannels({ pubkey: (await pay.evaluate(() => (window as any).crowdcue.state.nodePubkey)) as never })).find((c) => c.channel_id === st.channelId);
  check("on the hub, the viewer's channel is in test-USD", !!viewerChannel && inUsd(viewerChannel), viewerChannel ? { id: viewerChannel.channel_id, udt: viewerChannel.funding_udt_type_script } : null);
  const usdOpen = await onChainUsd(args);
  const ckbOpen = await onChainCkb(args);
  check("$20 left the wallet's address for the channel", usdBefore - usdOpen === BRING, { left: usdBefore - usdOpen });
  check("so did the channel's 181 CKB deposit, and a small fee", ckbBefore - ckbOpen >= UDT_RESERVE && ckbBefore - ckbOpen < UDT_RESERVE + CKB, { left: ckbBefore - ckbOpen });
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000);
  await shot(pay, "pay-dollars-ready");

  const paid: Array<{ id: string; tap: Seen["taps"][number] }> = [];
  for (const id of ["wave", "hat", "cheer"]) {
    const t = await tap(pay, id);
    paid.push({ id, tap: t });
    check(`a paid ${id} fires, charged its price and the hub's 5% in dollars`, t.phase === "fired" && !t.sponsored && t.amount === priceOf(id).toString() && BigInt(t.fee ?? "0") + priceOf(id) === costOf(id), t);
  }
  await until("nothing held", async () => (await now(pay)).held === "0", 30_000);
  const spent = paid.reduce((a, p) => a + costOf(p.id), 0n);
  st = await now(pay);
  check("the balance went down by exactly what the taps cost", BigInt(st.balance!) === BRING - spent, { balance: st.balance, expected: BRING - spent });
  const receipt = await pay.locator('.tap[data-phase="fired"] .tap-money').first().innerText();
  check("the receipt shows the tap's cost in dollars, to the half cent", receipt === "−$0.0525", receipt);
  const receipts = await pay.locator(".tap .tap-money").allInnerTexts();
  check("the hat's receipt reads $0.2625 and the free tap reads free", receipts.includes("−$0.2625") && receipts.includes("free"), receipts);
  const afterTaps = await pay.locator(".balance").innerText();
  const cents = (BRING - spent) / (USD / 100n);
  check("the balance line shows what's left in dollars", afterTaps.includes(`$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`), afterTaps);
  await shot(pay, "pay-dollars-taps");
  const streamerAfter = await quietStreamerUsd();
  const prices = priceOf("wave") * 2n + priceOf("hat") + priceOf("cheer");
  check("the streamer's node received the prices, in the token, the free tap's too", streamerAfter - streamerBefore === prices, { got: streamerAfter - streamerBefore, prices });
  result.taps = { paid: paid.map((p) => ({ id: p.id, amount: p.tap.amount, fee: p.tap.fee })), spent, streamerGot: streamerAfter - streamerBefore };

  // ---- 5. Withdraw ---------------------------------------------------------------------------------
  step("5. Withdraw: the dollars left and the 181 CKB come back to the wallet's address");
  const left = BigInt((await now(pay)).balance!);
  const closeAt = Date.now();
  await pay.locator('[data-action="withdraw"]').click();
  await stageIs(pay, "setup", 240_000);
  const usdBack = await until("the dollars at the wallet's address", async () => {
    const v = await onChainUsd(args);
    return v > usdOpen ? v : null;
  }, 120_000, 250);
  result.withdrawMs = Date.now() - closeAt;
  const ckbBack = await onChainCkb(args);
  check("the dollars left in the channel came back, to the unit", usdBack - usdOpen === left, { back: usdBack - usdOpen, left });
  check("in all, the wallet paid exactly the taps' cost in dollars", usdBefore - usdBack === spent, { paid: usdBefore - usdBack, spent });
  check("the 181 CKB deposit came back: the wallet's CKB is down by only the two transaction fees", ckbBefore - ckbBack >= 0n && ckbBefore - ckbBack < CKB / 100n, { lost: ckbBefore - ckbBack });
  await until("the page to see it", async () => {
    const x = await now(pay);
    return x.token === usdBack.toString() && x.l1 === ckbBack.toString();
  }, 30_000, 250);
  check("the page shows the new balances", true);
  await shot(pay, "pay-dollars-withdrawn");
  result.l1After = { usd: usdBack, ckb: ckbBack, usdPaid: usdBefore - usdBack, ckbLostToFees: ckbBefore - ckbBack };

  // ---- 6. Another device, offline ------------------------------------------------------------------
  step("6. A channel in dollars on another device that went offline: the hub force-closes it, and W returns the dollars");
  const sweeper = s.watch?.sweeper;
  if (!sweeper) throw new Error("the stack has no watch proxy with a sweep");
  const ctxA = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  contexts.push(ctxA);
  const A = await ctxA.newPage();
  A.on("pageerror", (e) => consoleProblems.push(`A: uncaught ${e.message}`));
  await A.goto(`${s.payUrl()}#ckbKey=${key!.privateKey}`);
  await stageIs(A, "setup", 120_000);
  await until("device A live, with the wallet's balances", async () => {
    const x = await now(A);
    return x.live && x.token !== null && x.l1 !== null;
  }, 120_000);
  await A.locator('[data-asset="token"] input[type="range"]').fill("5");
  await A.locator('[data-action="open"]').click();
  await stageIs(A, "ready", 240_000);
  await until("device A's link to the watchtower", async () => (await now(A)).protection === "ok", 30_000);
  check("device A opens a $5 channel of its own", (await now(A)).balance === (5n * USD).toString(), (await now(A)).balance);
  const aTap = await tap(A, "wave");
  check("a tap on device A fires", aTap.phase === "fired" && !aTap.sponsored, aTap);
  await until("nothing held on A", async () => (await now(A)).held === "0", 30_000);
  const a = await now(A);
  const aChannel = a.channelId!;
  const aBalance = BigInt(a.balance!);
  await until("W to have A's channel's latest state", () => s.watch!.stats().queued === 0 && s.watch!.stats().upstream === "up", 20_000);
  await ctxA.close();
  await until("the hub to see device A gone", async () => !(await s.H.rpc.listPeers()).some((p) => p.pubkey === a.nodePubkey), 60_000, 250);

  // Back on the first device: the page looks at the wallet's other devices when it opens. (Away first:
  // the same address with only a new #fragment wouldn't load the page again.)
  await pay.goto("about:blank");
  await pay.goto(`${s.payUrl()}#ckbKey=${key!.privateKey}`);
  await stageIs(pay, "setup", 120_000);
  await until("the first device to list A's channel", async () => (await now(pay)).elsewhere?.channels.some((c) => c.channelId === aChannel), 60_000, 250);
  let b = await now(pay);
  const listed = b.elsewhere!.channels.find((c) => c.channelId === aChannel)!;
  check("it lists A's channel: in test-USD, its dollars, offline, and closable without A", !!listed.udt && listed.balance === aBalance.toString() && !listed.online && b.elsewhere!.force, b.elsewhere);
  const rowA = pay.locator(`.elsewhere-row[data-channel="${aChannel}"]`);
  const aCents = aBalance / (USD / 100n);
  const shown = `$${aCents / 100n}.${(aCents % 100n).toString().padStart(2, "0")}`;
  const rowText = await rowA.innerText();
  check("the page shows it in dollars, and says the watchtower sends it after the waiting period", rowText.includes(`${shown} is in this wallet's channel on another device`) && /offline/.test(rowText) && /watchtower/.test(rowText), rowText);
  await shot(pay, "pay-dollars-elsewhere");
  const usd6 = await onChainUsd(args);
  const ckb6 = await onChainCkb(args);
  const forceAt = Date.now();
  await rowA.locator('[data-action="bring-here"]').click();
  await until("the hub to force-close A's channel", async () => (await now(pay)).elsewhere?.returning.some((r) => r.channelId === aChannel) || (await now(pay)).elsewhere?.error, 30_000);
  b = await now(pay);
  const asked = b.elsewhere?.returning.find((r) => r.channelId === aChannel);
  check("the hub closed it without device A, and the page waits for the dollars", asked?.how === "force" && asked.in === "token" && asked.amount === aBalance.toString(), b.elsewhere);
  const coming = await rowA.innerText().catch(() => "");
  check("the row says the dollars are on their way back, with the deposit", coming.includes(`${shown} is on its way back`) && /with the channel's CKB deposit/.test(coming), coming);
  await shot(pay, "pay-dollars-elsewhere-force");
  const rec = await until("the sweep to return A's dollars", () => sweeper.recoveredFor(args).find((x) => x.channelId === aChannel && x.status === "returned"), 240_000, 250);
  result.forceToReturnedMs = Date.now() - forceAt;
  const usdBack6 = await until("the dollars at the wallet's address", async () => {
    const v = await onChainUsd(args);
    return v > usd6 ? v : null;
  }, 30_000, 250);
  const ckbBack6 = await onChainCkb(args);
  check("W settled A's dollars and the sweep returned every one of them", usdBack6 - usd6 === aBalance && rec.token?.amount === aBalance.toString(), { got: usdBack6 - usd6, balance: aBalance, sweep: rec });
  check("CKB came back with them in the token cell: the channel's deposit, less the fees", ckbBack6 - ckb6 >= 142n * CKB, { got: ckbBack6 - ckb6 });
  await until("the first device to see the dollars arrive, and the note to go", async () => {
    const x = await now(pay);
    return x.token === usdBack6.toString() && !x.elsewhere?.returning.length && !(x.elsewhere?.channels ?? []).some((c) => c.channelId === aChannel);
  }, 30_000, 250);
  check("the page shows the new balance and no longer lists A's channel", (await pay.locator("[data-elsewhere]").count()) === 0);
  result.force = { balance: aBalance, usdReturned: usdBack6 - usd6, ckbReturned: ckbBack6 - ckb6, msToReturned: result.forceToReturnedMs };

  step("7. Afterwards");
  {
    // The pilot report's record (services/relay/src/activity.ts), read as the report reads it.
    const text = readFileSync(join(RELAY_DATA, "activity.jsonl"), "utf8");
    const { events, skipped } = parseRecord(text);
    check("the relay kept an activity record of the run, every line readable", events.length > 0 && skipped === 0, { events: events.length, skipped });
    const live = events.find((e) => e.e === "live" && e.live);
    check("it has the stream going live, priced in USD with 6 decimals", live?.e === "live" && live.symbol === "USD" && live.decimals === 6, live);
    const taps = events.filter((e) => e.e === "tap");
    const free = taps.filter((e) => e.e === "tap" && !e.paid && e.state === "fired").length;
    const paidFired = taps.filter((e) => e.e === "tap" && e.paid && e.state === "fired").length;
    check("it has the free tap as free and the four paid taps as paid, each once, all fired", free === 1 && paidFired === 4 && taps.length === 5, { free, paidFired, taps: taps.length });
    const channels = events.filter((e) => e.e === "channel");
    check("it has the hub's two channels in dollars, one from each device", channels.length === 2 && channels.every((e) => e.e === "channel" && e.asset === "udt"), channels);
    const whos = new Set(events.flatMap((e) => ("who" in e ? [e.who] : [])));
    check("both devices of the wallet are one viewer in it, by a pseudonym made from the wallet", whos.size === 1 && [...whos][0]!.startsWith("v"), [...whos]);
    const secrets = [first.nodePubkey, a.nodePubkey, args].filter((x): x is string => !!x).map((x) => x.replace(/^0x/, "").slice(2));
    check("neither device's node key nor the wallet's address is in it", secrets.length === 3 && secrets.every((x) => !text.includes(x)));
    const report = analyse(events, { builder: [s.slug] });
    const row = report.streamers.find((r) => r.slug === s.slug);
    check(
      "the pilot report counts the run: one viewer, five taps fired (one free), the paid ones' prices charged, and the builder's stream left out of the targets",
      !!row && row.builder && row.tappers === 1 && row.tapsFired === 5 && row.freeFired === 1 && row.charged === prices.toString() && report.targets.find((t) => t.id === "tapped")?.result === "0",
      row,
    );
    const md = markdown(report, Date.now(), "the dollars end-to-end run on a local devnet").replace(
      "# Pilot report\n",
      "# Pilot report (example)\n\n> Made by `pnpm e2e:dollars` from the relay's activity record of that run: one test wallet on two devices, on the builder's own test stream, on a local devnet. It is not pilot data. Every target reads 0 because builder streams never count.\n",
    );
    mkdirSync(join(ROOT, "docs/m7"), { recursive: true });
    writeFileSync(join(ROOT, "docs/m7/example-dollars-e2e.md"), md);
    result.activity = { events: events.length, byKind: Object.fromEntries([...new Set(events.map((e) => e.e))].map((k) => [k, events.filter((e) => e.e === k).length])) };
  }
  check("the browser blocked nothing and no page threw", consoleProblems.length === 0, consoleProblems);
  const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
  check("no charged-without-fire and no fire-without-charge", anomalies.length === 0, anomalies);
} catch (e) {
  check("the run completed", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  for (const [i, c] of contexts.entries()) for (const [j, p] of c.pages().entries()) await p.screenshot({ path: join(OUT, `dollars-failure-${i}-${j}.png`) }).catch(() => undefined);
} finally {
  for (const c of contexts) await c.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await s.stop().catch(() => undefined);
  const logs = join(DEVNET, "e2e-dollars-logs");
  mkdirSync(logs, { recursive: true });
  saveLog(join(logs, "relay.log"), s.relayLog);
  saveLog(join(logs, "agent.log"), s.agentLog);
  console.log(`Relay and agent logs: ${logs}`);
}

const failed = checks.filter((c) => !c.ok);
result.checks = checks;
result.pass = failed.length === 0;
result.durationMs = Date.now() - t0;
const out = join(OUT, "dollars-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
