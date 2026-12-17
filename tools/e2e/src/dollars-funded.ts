/**
 * A viewer with an empty wallet gets a wallet in test dollars that the treasury pays for, end to
 * end on the local devnet.
 *
 *   pnpm e2e:dollars:funded            (devnet B running, and `pnpm -r build` done)
 *   pnpm e2e:dollars:funded --headed   watch it
 *
 * The streamer prices effects in test-USD. The relay's treasury funds channels in test-USD as well
 * as in CKB (treasury.udt): each token slot holds $20 and the 181 CKB a token channel's cells take.
 *   1. A viewer whose wallet holds nothing opens the stream: prices in dollars, and an offer of a
 *      wallet in dollars.
 *   2. Without bringing anything, the viewer's channel opens in test-USD: $20 from a treasury slot,
 *      the 181 CKB too. The funding cell is in the token, and the wallet's own address still holds nothing.
 *   3. The viewer sets a limit; paid taps fire, charged in dollars.
 *   4. Withdraw: the dollars left and the 181 CKB come to the viewer's own address. The money was
 *      theirs. The offer is used: the page says so and offers bringing their own.
 *   5. The treasury counts one channel in the token and tops its slot up again.
 * Channels, payments, the treasury's signature and the close are real, on the devnet. Writes
 * docs/m6/dollars-funded-e2e.json and screenshots to docs/m6/.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockArgsFromPrivateKey, randomPrivateKey } from "@crowdcue/ckb";
import { type Channel, fromHex } from "@crowdcue/fiber-rpc";
import { type BrowserContext, type Page, chromium } from "playwright";
import { CKB, DEVNET, EFFECTS, ROOT, USD, deployment, onChainCkb, onTestnet, saveLog, startStack, testUsdDecimals, testUsdScript, until } from "./stack.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
if (onTestnet()) {
  console.error("This test runs on a local devnet.");
  process.exit(2);
}
if (!(deployment() as unknown as { testUsd?: unknown }).testUsd || testUsdDecimals() !== 6) {
  console.error(`${DEVNET}/deployment.json has no test-USD with 6 decimals: pnpm devnet:b:mint-usd (or make the devnet again).`);
  process.exit(2);
}
if (!existsSync(join(ROOT, "apps/pay/dist/index.html"))) {
  console.error("apps/pay/dist/index.html is missing. Build first: pnpm -r build");
  process.exit(2);
}
const OUT = join(ROOT, "docs/m6");
mkdirSync(OUT, { recursive: true });
const FUNDED = 20n * USD;
const UDT_RESERVE = 181n * CKB;
const FEE_MILLIONTHS = 50_000n;

const IDS = ["wave", "hat", "blush", "cheer", "tomato", "boss"];
const DOLLAR_EFFECTS = EFFECTS.filter((e) => IDS.includes(e.id)).map((e) => ({ ...e, price: (BigInt(e.price) / 100n).toString() }));
const priceOf = (id: string) => BigInt(DOLLAR_EFFECTS.find((e) => e.id === id)!.price);
const costOf = (id: string) => priceOf(id) + (priceOf(id) * FEE_MILLIONTHS + 999_999n) / 1_000_000n;

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  const d = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  checks.push({ name, ok, ...(d !== undefined ? { detail: d } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && d !== undefined ? `\n         ${d}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);

async function ckbRpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(deployment().ckbRpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) });
  return ((await res.json()) as { result: T }).result;
}
const amountOf = (data: string): bigint => {
  const hex = data.slice(2, 34);
  let v = 0n;
  for (let i = hex.length - 2; i >= 0; i -= 2) v = (v << 8n) | BigInt(Number.parseInt(hex.slice(i, i + 2), 16));
  return v;
};
const udt = testUsdScript();
const isUsd = (t: { code_hash: string; hash_type: string; args: string } | null | undefined) => !!t && t.code_hash === udt.code_hash && t.hash_type === udt.hash_type && t.args === udt.args;
const inUsd = (c: Channel) => isUsd(c.funding_udt_type_script);

/** test-USD under a secp256k1 lock, from the indexer. */
async function onChainUsd(args: string): Promise<bigint> {
  const r = await ckbRpc<{ objects: Array<{ output_data: string }> }>("get_cells", [{ script: { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args }, script_type: "lock", filter: { script: udt } }, "asc", "0x64"]);
  return r.objects.reduce((a, c) => a + amountOf(c.output_data), 0n);
}

interface Seen {
  stage: string;
  live: boolean;
  balance: string | null;
  held: string | null;
  channelId: string | null;
  fundingTx: string | null;
  l1: string | null;
  token: string | null;
  taps: Array<{ phase: string; effectId: string; sponsored: boolean; amount: string | null; fee: string | null }>;
  budget: { limit: string; spent: string } | null;
  problem: { kind: string; message: string } | null;
  opening: { funded: boolean; step: string; error: string | null } | null;
  offer: { state: string; amount: string } | null;
  nodePubkey: string | null;
}
const state = (page: Page): Promise<Seen | null> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue?.state;
    if (!st) return null;
    const t = st.account?.fundingToken;
    return {
      stage: st.stage,
      live: !!st.info && !st.info.paused,
      balance: st.channel ? String(st.channel.balance) : null,
      held: st.channel ? String(st.channel.held) : null,
      channelId: st.channel?.id ?? null,
      fundingTx: st.channel?.fundingTx ?? null,
      l1: st.wallet.l1 === null ? null : String(st.wallet.l1),
      token: st.wallet.token === null || st.wallet.token === undefined ? null : String(st.wallet.token),
      taps: st.taps.map((x: any) => ({ phase: x.phase, effectId: x.effectId, sponsored: !!x.sponsored, amount: x.amount === undefined ? null : String(x.amount), fee: x.fee === undefined ? null : String(x.fee) })),
      budget: st.budget ? { limit: String(st.budget.limit), spent: String(st.budget.spent) } : null,
      problem: st.problem,
      opening: st.opening ? { funded: !!st.opening.funded, step: st.opening.step, error: st.opening.error } : null,
      offer: t ? { state: t.state, amount: String(t.amount) } : null,
      nodePubkey: st.nodePubkey,
    } as Seen;
  });
const now = async (page: Page) => (await state(page))!;
const stageIs = (page: Page, want: string, ms = 120_000) =>
  until(`the pay page to reach "${want}"`, async () => (await state(page))?.stage === want, ms, 100).catch(async (e) => {
    const st = await state(page);
    throw new Error(`${(e as Error).message}; it is "${st?.stage}" with ${JSON.stringify(st?.problem ?? st?.opening ?? null)}`);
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

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), chain: "devnet", decimals: testUsdDecimals() };
const s = await startStack({
  verbose,
  pay: true,
  testUsd: true,
  effects: DOLLAR_EFFECTS,
  treasury: { slots: 1, udt: { slots: 1, fundingAmount: FUNDED.toString() } },
  dataDir: join(DEVNET, "e2e-dollars-funded-agent"),
  relayDataDir: mkdtempSync(join(tmpdir(), "crowdcue-dollars-funded-relay-")),
});
const browser = await chromium.launch({ headless: !headed });
const contexts: BrowserContext[] = [];
const consoleProblems: string[] = [];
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
const treasury = () => s.relay.treasury!.stats();

try {
  await until("the treasury's token slot to hold $20 and its CKB", () => treasury().token?.slotsFunded === 1, 90_000, 250);

  // ---- 1. A viewer with nothing ----------------------------------------------------------------
  step("1. A viewer whose wallet holds nothing opens a stream priced in dollars");
  const key = randomPrivateKey();
  const args = lockArgsFromPrivateKey(key);
  check("the wallet's address holds no CKB and no test dollars", (await onChainCkb(args)) === 0n && (await onChainUsd(args)) === 0n);
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  contexts.push(ctx);
  const pay = await ctx.newPage();
  pay.on("console", (m) => {
    if (verbose) console.log(`  [pay] ${m.text().slice(0, 300)}`);
    if (m.type() === "error" && /Content Security Policy|Refused to|SharedArrayBuffer/i.test(m.text())) consoleProblems.push(m.text().slice(0, 300));
  });
  pay.on("pageerror", (e) => consoleProblems.push(`uncaught ${e.message}`));
  const streamerBefore = await quietStreamerUsd();
  await pay.goto(`${s.payUrl()}#ckbKey=${key}`);
  await until("the streamer's effects to show", async () => (await pay.locator(".card[data-effect]").count()) >= 4, 30_000);
  check("the cards show prices in dollars", (await card(pay, "wave").innerText()).includes("$0.10"), await card(pay, "wave").innerText());
  await until("the relay's offer", async () => (await state(pay))?.offer !== null, 90_000, 100);
  const offer = (await now(pay)).offer;
  check("the relay offers this viewer a wallet with $20 in test dollars", offer?.amount === FUNDED.toString() && ["available", "busy"].includes(offer.state), offer);

  // ---- 2. Funded, in the token ---------------------------------------------------------------------
  step("2. Without bringing anything, the viewer's wallet opens in test dollars");
  const openAt = Date.now();
  await until("the funded opening", async () => (await state(pay))?.opening?.funded === true || (await state(pay))?.stage === "ready", 60_000, 50);
  if ((await now(pay)).stage !== "ready") {
    const text = await pay.locator('[data-funded="yes"]').innerText();
    check("the page says Crowdcue puts $20.00 in test dollars into a channel only this wallet controls", text.includes("Crowdcue puts $20.00 in test dollars into a channel that only this wallet controls"), text);
    check("its steps name dollars, not CKB", text.includes("Setting test dollars aside for your wallet") && !/CKB/.test(text), text);
    await shot(pay, "pay-dollars-funded-opening");
  }
  await stageIs(pay, "ready", 240_000);
  result.openMs = Date.now() - openAt;
  await until("the balance", async () => (await now(pay)).balance !== null, 10_000);
  let st = await now(pay);
  check("the channel holds $20", st.balance === FUNDED.toString(), st.balance);
  check("the balance shows in dollars", (await pay.locator(".balance").innerText()).includes("$20.00"));
  const hubSide = (await s.H.rpc.listChannels({ pubkey: st.nodePubkey as never })).find((c) => c.channel_id === st.channelId);
  check("on the hub, the viewer's channel is in test-USD, the viewer's side $20", !!hubSide && inUsd(hubSide) && fromHex(hubSide.remote_balance) === FUNDED, hubSide ? { udt: hubSide.funding_udt_type_script, remote: fromHex(hubSide.remote_balance) } : null);
  await until("the funding transaction on the page", async () => (await now(pay)).fundingTx !== null, 15_000).catch(() => undefined);
  st = await now(pay);
  const fundingTx = st.fundingTx ? await ckbRpc<{ transaction: { outputs: Array<{ capacity: string; type: { code_hash: string; hash_type: string; args: string } | null }>; outputs_data: string[] } }>("get_transaction", [st.fundingTx]) : null;
  const cell = fundingTx?.transaction.outputs.map((o, i) => ({ o, data: fundingTx.transaction.outputs_data[i]! })).find((x) => isUsd(x.o.type));
  check("its funding cell is a test-USD cell holding the $20", !!cell && amountOf(cell.data) === FUNDED, cell ? { capacity: fromHex(cell.o.capacity as never), usd: amountOf(cell.data) } : st.fundingTx);
  check("the wallet's own address still holds nothing: the treasury paid the dollars and the 181 CKB", (await onChainCkb(args)) === 0n && (await onChainUsd(args)) === 0n);
  await until("the treasury to count it", () => treasury().tokenFunded === 1, 30_000, 250).catch(() => undefined);
  check("the treasury counts one channel funded in the token", treasury().tokenFunded === 1 && treasury().funded === 1, treasury());
  result.treasury = treasury();

  // ---- 3. Limit and paid taps ------------------------------------------------------------------------
  step("3. The viewer sets a limit; paid taps fire, charged in dollars");
  check("paid taps wait for a limit: the money was given, so the viewer chooses how much taps may spend", (await now(pay)).budget === null);
  const choice = pay.locator('[data-action="allow"]').first();
  await choice.click();
  await until("the limit", async () => (await now(pay)).budget !== null, 5000);
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000);
  await shot(pay, "pay-dollars-funded-ready");
  const taps: Array<{ id: string; t: Seen["taps"][number] }> = [];
  for (const id of ["wave", "hat"]) {
    const t = await tap(pay, id);
    taps.push({ id, t });
    check(`a paid ${id} fires, charged its price and the hub's 5% in dollars`, t.phase === "fired" && !t.sponsored && t.amount === priceOf(id).toString() && BigInt(t.fee ?? "0") + priceOf(id) === costOf(id), t);
  }
  await until("nothing held", async () => (await now(pay)).held === "0", 30_000);
  const spent = taps.reduce((a, x) => a + costOf(x.id), 0n);
  check("the balance went down by exactly what the taps cost", BigInt((await now(pay)).balance!) === FUNDED - spent, { balance: (await now(pay)).balance, expected: FUNDED - spent });
  const streamerAfter = await quietStreamerUsd();
  check("the streamer's node received the prices, in the token", streamerAfter - streamerBefore === priceOf("wave") + priceOf("hat"), { got: streamerAfter - streamerBefore });

  // ---- 4. Withdraw --------------------------------------------------------------------------------
  step("4. Withdraw: the dollars left and the 181 CKB come to the viewer's own address");
  const left = BigInt((await now(pay)).balance!);
  const closeAt = Date.now();
  await pay.locator('[data-action="withdraw"]').click();
  await stageIs(pay, "setup", 240_000);
  const usdBack = await until("the dollars at the wallet's address", async () => {
    const v = await onChainUsd(args);
    return v > 0n ? v : null;
  }, 120_000, 250);
  result.withdrawMs = Date.now() - closeAt;
  const ckbBack = await onChainCkb(args);
  check("the dollars left in the channel are at the viewer's address, to the unit", usdBack === left, { back: usdBack, left });
  check("so is the channel's 181 CKB, less the closing fee", ckbBack > UDT_RESERVE - CKB / 100n && ckbBack <= UDT_RESERVE, { ckbBack });
  await until("the page to see the offer used, and the money at the address", async () => {
    const x = await now(pay);
    return x.offer?.state === "used" && x.token === usdBack.toString() && x.l1 === ckbBack.toString();
  }, 30_000, 250).catch(() => undefined);
  const holds = await pay.locator("[data-holds]").innerText();
  check("the page shows what came back to the address", holds.includes(`It holds $${Number(usdBack) / 1e6}`.replace(/(\.\d)$/, "$10")) || /It holds \$\d+\.\d\d and 18\d(\.\d+)? CKB\./.test(holds), holds);
  const setupText = await pay.locator('[data-asset="token"]').innerText();
  check("the page says Crowdcue set up a channel for this wallet once, and offers bringing their own", setupText.includes("Crowdcue already set up a channel for this wallet once.") && setupText.includes("You can bring your own."), setupText);
  await shot(pay, "pay-dollars-funded-withdrawn");
  result.l1After = { usd: usdBack, ckb: ckbBack };

  // ---- 5. Afterwards ---------------------------------------------------------------------------------
  step("5. Afterwards");
  await until("the token slot topped up again", () => treasury().token?.slotsFunded === 1, 60_000, 250).catch(() => undefined);
  check("the treasury topped its token slot up to $20 again", treasury().token?.slotsFunded === 1 && treasury().token?.problem === null, treasury().token);
  check("the browser blocked nothing and no page threw", consoleProblems.length === 0, consoleProblems);
  const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
  check("no charged-without-fire and no fire-without-charge", anomalies.length === 0, anomalies);
  const refusals = s.relayLog.lines.filter((l) => /refused to sign/.test(l.msg));
  check("the treasury refused nothing", refusals.length === 0, refusals);
} catch (e) {
  check("the run completed", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  for (const [i, c] of contexts.entries()) for (const [j, p] of c.pages().entries()) await p.screenshot({ path: join(OUT, `dollars-funded-failure-${i}-${j}.png`) }).catch(() => undefined);
} finally {
  for (const c of contexts) await c.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await s.stop().catch(() => undefined);
  const logs = join(DEVNET, "e2e-dollars-funded-logs");
  mkdirSync(logs, { recursive: true });
  saveLog(join(logs, "relay.log"), s.relayLog);
  saveLog(join(logs, "agent.log"), s.agentLog);
  console.log(`Relay and agent logs: ${logs}`);
}

const failed = checks.filter((c) => !c.ok);
result.checks = checks;
result.pass = failed.length === 0;
result.durationMs = Date.now() - t0;
const out = join(OUT, "dollars-funded-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
