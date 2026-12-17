/**
 * Capped real-money mode, end to end on the local devnet.
 *
 *   pnpm e2e:real-money            (devnet B running, and `pnpm -r build` done)
 *   pnpm e2e:real-money --headed   watch it
 *
 * The relay runs with the caps a mainnet hub must have (RelayConfig.realMoney), set low so the run
 * reaches each of them: a channel holds at most 300 CKB, an effect costs at most 0.3 CKB, a wallet
 * spends at most 0.35 CKB a day (the hub's fee included), a stream takes at most 100 CKB a day. No
 * treasury, no free taps: under the caps the relay gives nobody CKB.
 *   1. A viewer whose wallet holds 500 CKB of its own opens the pay page. Before any money moves it
 *      says this hub carries real money, lists the caps, and asks the viewer to say they're an adult
 *      where they live and not where it isn't offered. Until they do, there's no wallet card and no tap.
 *   2. They agree. Their channel can hold at most 300 CKB; they open it. The 0.5 CKB effect is shown
 *      as above the hub's limit.
 *   3. Three 0.1 CKB taps fire (0.105 CKB each with the fee): 0.315 of 0.35. The fourth would pass
 *      0.35, so the relay refuses it before anything is paid, and the page says why and when it resets.
 *   4. The relay's public status shows the day's totals. A native viewer node opens a 400 CKB channel:
 *      the hub never accepts it, and counts it.
 *   5. The viewer withdraws, and their CKB is back at their address less what they spent.
 * Channels and payments are real. Writes docs/m7/real-money-e2e.json and screenshots to docs/m7/.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Hex, ccc, devClient, lockArgsFromPrivateKey, randomPrivateKey, secp256k1Lock, waitCommitted } from "@crowdcue/ckb";
import { toHex } from "@crowdcue/fiber-rpc";
import { RelayClient } from "@crowdcue/viewer";
import { type Page, chromium } from "playwright";
import { CKB, DEVNET, ROOT, deployment, devKeys, onChainCkb, onTestnet, saveLog, startStack, until } from "./stack.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
if (onTestnet()) {
  console.error("This test runs on a local devnet: it funds a new wallet from the devnet's treasury key.");
  process.exit(2);
}
const funder = devKeys().treasury;
if (!funder) {
  console.error(`${DEVNET}/keys.json has no treasury key: this test runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
if (!existsSync(join(ROOT, "apps/pay/dist/index.html"))) {
  console.error("apps/pay/dist/index.html is missing. Build first: pnpm -r build");
  process.exit(2);
}
const OUT = join(ROOT, "docs/m7");
mkdirSync(OUT, { recursive: true });

const CAPS = {
  maxChannel: (300n * CKB).toString(),
  maxPrice: ((CKB * 3n) / 10n).toString(),
  perViewerPerDay: ((CKB * 35n) / 100n).toString(),
  perStreamerPerDay: (100n * CKB).toString(),
};
const WALLET = 500n * CKB;
const WAVE = CKB / 10n;
const WAVE_PAID = WAVE + (WAVE * 5n + 99n) / 100n; // the hub's 5%, rounded up

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  const d = detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  checks.push({ name, ok, ...(d !== undefined ? { detail: d } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && d !== undefined ? `\n         ${d}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);

interface Seen {
  stage: string;
  live: boolean;
  balance: string | null;
  held: string | null;
  channelId: string | null;
  l1: string | null;
  nodePubkey: string | null;
  agreed: boolean;
  caps: Record<string, string> | null;
  taps: Array<{ phase: string; effectId: string; why: { kind: string; error?: string; message?: string; cap?: string } | null }>;
  problem: { kind: string; message: string } | null;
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
      nodePubkey: st.nodePubkey,
      agreed: !!st.realMoneyAgreed,
      caps: st.info?.hub?.realMoney ?? null,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, why: t.why ? { kind: t.why.kind, error: t.why.error, message: t.why.message, cap: t.why.cap } : null })),
      problem: st.problem,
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

/** Sends `amount` from the devnet's treasury key to `args`' address, and waits for it to commit. */
async function fund(args: Hex, amount: bigint): Promise<string> {
  const dep = deployment() as unknown as { ckbRpcUrl: string; secp256k1DepGroup: { txHash: Hex } };
  const client = devClient(dep.ckbRpcUrl, { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash });
  const signer = new ccc.SignerCkbPrivateKey(client, funder!.privateKey as Hex);
  const tx = ccc.Transaction.from({ outputs: [{ lock: secp256k1Lock(args), capacity: amount }] });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, 1000);
  const hash = (await signer.sendTransaction(tx)) as Hex;
  await waitCommitted(client, hash, 120_000);
  return hash;
}

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), chain: "devnet", caps: CAPS };
const s = await startStack({ verbose, pay: true, realMoney: CAPS, ckbPrice: { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) } });
const browser = await chromium.launch({ headless: !headed });
const consoleProblems: string[] = [];
const base = s.payUrl().replace(/\/s\/.*$/, "");
const health = async () => (await (await fetch(`${base}/api/health`)).json()) as { hub?: { accepted: number; overCapRefused: number; ghostOpens: number }; realMoney?: { today: { spent: string; taken: string; wallets: number }; holds: number; refusedViewer: number } | null; treasury?: unknown; sponsor?: { enabled: boolean } };
const publicStatus = async () => (await (await fetch(`${base}/api/status`)).json()) as { realMoney: { maxChannelCkb: string; maxPriceCkb: string; perViewerPerDayCkb: string; perStreamerPerDayCkb: string; today: { spentCkb: string; takenCkb: string; wallets: number; resetsAt: number } } | null };

try {
  // ---- 0. A wallet of the viewer's own ------------------------------------------------------------
  step("0. A new wallet gets 500 CKB of its own (no treasury, no free taps under the caps)");
  const key = randomPrivateKey();
  const args = lockArgsFromPrivateKey(key);
  const fundTx = await fund(args, WALLET);
  check("the wallet's address holds 500 CKB", (await onChainCkb(args)) === WALLET, { fundTx });
  const h0 = await health();
  check("the relay runs with no treasury and no free taps", !h0.treasury && h0.sponsor?.enabled === false, { treasury: h0.treasury ?? null, sponsor: h0.sponsor ?? null });

  // ---- 1. The terms, before any money moves -----------------------------------------------------------
  step("1. The pay page says this hub carries real money, with its caps, and asks first");
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pay = await ctx.newPage();
  pay.on("console", (m) => {
    if (verbose) console.log(`  [pay] ${m.text().slice(0, 300)}`);
    if (m.type() === "error" && /Content Security Policy|Refused to|SharedArrayBuffer/i.test(m.text())) consoleProblems.push(m.text().slice(0, 300));
  });
  pay.on("pageerror", (e) => consoleProblems.push(`uncaught ${e.message}`));
  await pay.goto(`${s.payUrl()}#ckbKey=${key}`);
  await until("the streamer's effects to show", async () => (await pay.locator(".card[data-effect]").count()) >= 4, 30_000);
  await until("the wallet to start and see its 500 CKB", async () => {
    const st = await state(pay);
    return st?.live && st.l1 === WALLET.toString() && st.caps !== null;
  }, 120_000);
  let st = await now(pay);
  check("the page knows the hub's caps", JSON.stringify(st.caps) === JSON.stringify(CAPS), st.caps);
  const ask = pay.locator('[data-realmoney="ask"]');
  check("it shows the real-money card", await ask.isVisible());
  const askText = await ask.innerText();
  check("the card names each cap", /Real-money caps, on a test chain/.test(askText) && /at most 300 CKB, its 100 CKB deposit included/.test(askText) && /costs at most 0\.3 CKB/.test(askText) && /at most 0\.35 CKB a day here, the hub's fee included/.test(askText) && /at most 100 CKB a day/.test(askText), askText);
  check("it says nobody is given CKB, payments are held until fired, and where it isn't offered", /no free taps, no funded channels/.test(askText) && /held until the effect fires/.test(askText) && /Not offered in Indonesia, Nigeria or the Philippines/.test(askText), askText);
  const usdLine = await pay.locator("[data-realmoney-usd]").innerText().catch(() => "");
  check("the caps in dollars, at the hub's price, said as what they'd be on mainnet", /^On mainnet these caps would be, at 1 CKB ≈ \$0\.00124 on 17 Dec: a channel holds at most ≈\s37¢, a tap costs at most ≈\s0\.037¢, and your wallet spends at most ≈\s0\.043¢ a day\.$/.test(usdLine.trim()), usdLine);
  check("there's no wallet card until the viewer agrees", (await pay.locator(".panel.wallet").count()) === 0);
  check("a card says to read the terms first", (await card(pay, "wave").innerText()).includes("Read the terms first") && (await card(pay, "wave").isDisabled()), await card(pay, "wave").innerText());
  check("the 0.5 CKB effect is above the hub's limit", (await card(pay, "boss").innerText()).includes("Above this hub's limit"), await card(pay, "boss").innerText());
  check("Continue waits for the box to be ticked", await pay.locator('[data-action="realmoney-agree"]').isDisabled());
  await shot(pay, "real-money-terms");

  // ---- 2. Agree, open a capped channel ---------------------------------------------------------------
  step("2. The viewer agrees, and opens a channel of at most 300 CKB");
  await pay.locator('[data-action="realmoney-sure"]').check();
  await pay.locator('[data-action="realmoney-agree"]').click();
  await until("the agreement", async () => (await now(pay)).agreed, 5_000);
  check("the page remembers the agreement", await pay.evaluate(() => localStorage.getItem("crowdcue.realMoney.v1") === "1"));
  check("a short line keeps the caps in view", /up to 0\.35 CKB a day from your wallet, 0\.3 CKB a tap/.test(await pay.locator('[data-realmoney="agreed"]').innerText()), await pay.locator('[data-realmoney="agreed"]').innerText());
  const slider = pay.locator('input[aria-label="CKB to bring"]');
  await until("the wallet card", async () => slider.isVisible(), 10_000);
  check("the most the wallet can bring is the cap, 300 CKB, though it holds 500", (await slider.getAttribute("max")) === "300", await slider.getAttribute("max"));
  const openAt = Date.now();
  await pay.locator('[data-action="open"]').click();
  // Opening from the wallet's own CKB: each step is named (they were blank on this path until 17 Dec).
  const steps = await pay.locator('.panel.wallet[aria-busy="true"]').innerText({ timeout: 10_000 }).catch(() => "");
  check("while it opens, each step is named", /Introducing your wallet to the hub/.test(steps) && /Connecting to the hub/.test(steps) && /Opening your channel/.test(steps) && /Waiting for the network to confirm it/.test(steps), steps);
  await stageIs(pay, "ready", 240_000);
  result.openMs = Date.now() - openAt;
  await until("the balance", async () => (await now(pay)).balance !== null, 10_000);
  st = await now(pay);
  const hubSide = (await s.H.rpc.listChannels({ pubkey: st.nodePubkey as never })).find((c) => c.channel_id === st.channelId);
  check("the hub accepted it: 300 CKB of the viewer's own, in CKB", !!hubSide && BigInt(hubSide.remote_balance) + 100n * CKB === 300n * CKB && !hubSide.funding_udt_type_script, hubSide ? { remote: BigInt(hubSide.remote_balance), udt: hubSide.funding_udt_type_script } : null);
  const balance0 = BigInt(st.balance!);
  result.channel = { id: st.channelId, balance: balance0 };
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000);
  check("the 0.5 CKB effect stays above the limit, and can't be tapped", (await card(pay, "boss").innerText()).includes("Above this hub's limit") && (await card(pay, "boss").isDisabled()), await card(pay, "boss").innerText());

  // ---- 3. Up to the wallet's day, and no further ---------------------------------------------------------
  step("3. Three 0.1 CKB taps fire (0.315 CKB with the fee); the fourth would pass 0.35 CKB and is refused");
  const fired: string[] = [];
  for (let i = 0; i < 3; i++) fired.push((await tap(pay, "wave")).phase);
  check("three taps fire", fired.every((p) => p === "fired"), fired);
  await until("nothing held", async () => (await now(pay)).held === "0", 30_000);
  const fourth = await tap(pay, "wave");
  check("the fourth isn't charged: the relay refused it under the wallet's day cap", fourth.phase === "not_charged" && fourth.why?.kind === "refused" && fourth.why.error === "spend_cap" && fourth.why.cap === "viewer", fourth);
  const cardText = await card(pay, "wave").innerText();
  check("the card says what the cap is, what's used, and when it starts again", /This wallet may spend 0\.35 CKB a day here, and has 0\.315 CKB of it spent or held/.test(cardText) && /It starts again at midnight UTC/.test(cardText), cardText);
  await shot(pay, "real-money-cap");
  st = await now(pay);
  check("the channel paid for three taps and no more", balance0 - BigInt(st.balance!) === 3n * WAVE_PAID, { before: balance0, after: st.balance, paid: 3n * WAVE_PAID });

  // ---- 4. What the relay shows, and an open over the cap ---------------------------------------------------
  step("4. The relay's numbers; a native viewer's 400 CKB open is never accepted");
  const pub = await publicStatus();
  result.publicStatus = pub.realMoney;
  check("the public status shows the caps and the day: 0.315 CKB spent, 0.3 CKB taken, one wallet", pub.realMoney?.maxChannelCkb === "300" && pub.realMoney.perViewerPerDayCkb === "0.35" && pub.realMoney.today.spentCkb === "0.315" && pub.realMoney.today.takenCkb === "0.3" && pub.realMoney.today.wallets === 1, pub.realMoney);
  const h1 = await health();
  check("its health counts the refusal and holds nothing", (h1.realMoney?.refusedViewer ?? 0) >= 1 && h1.realMoney?.holds === 0, h1.realMoney);

  const V = s.V;
  const relay = new RelayClient(s.relay.url);
  await relay.registerViewer(V.pubkey);
  if (!(await V.rpc.listPeers()).some((p) => p.pubkey === s.H.pubkey)) await V.rpc.connectPeer({ address: s.H.address });
  await until("the viewer node to reach the hub", async () => (await V.rpc.listPeers()).some((p) => p.pubkey === s.H.pubkey), 30_000);
  const refusedBefore = h1.hub?.overCapRefused ?? 0;
  const { temporary_channel_id: openId } = await V.rpc.openChannel({ pubkey: s.H.pubkey as never, funding_amount: toHex(400n * CKB), public: false });
  await until("the relay to note the open", async () => ((await health()).hub?.overCapRefused ?? 0) > refusedBefore, 30_000, 250);
  await new Promise((r) => setTimeout(r, 3_000)); // a few more accept passes
  // fnn lists an open waiting for acceptance net of the opener's 100 CKB reserve.
  const waitingAtHub = async () => (await s.H.rpc.listChannels({ pubkey: V.pubkey as never, only_pending: true })).find((c) => c.channel_id === openId);
  const atHub = await waitingAtHub();
  check("the hub didn't accept it: it still waits, 300 CKB listed plus the 100 CKB reserve", !!atHub && atHub.state.state_name === "NegotiatingFunding" && BigInt(atHub.local_balance) === 0n && BigInt(atHub.remote_balance) + 100n * CKB === 400n * CKB, atHub ? { state: atHub.state.state_name, local: atHub.local_balance, remote: atHub.remote_balance } : null);
  const h2 = await health();
  const said = s.relayLog.lines.filter((l) => l.msg.includes("above the real-money cap") && l.fields?.channel === openId);
  check("the relay counted it and said why once, without trying to abandon it", said.length === 1 && h2.hub!.overCapRefused > refusedBefore && h2.hub!.ghostOpens === (h1.hub?.ghostOpens ?? 0), { said: said.map((l) => l.fields), overCapRefused: h2.hub!.overCapRefused, ghostOpens: h2.hub!.ghostOpens });
  const gaveUp = await V.rpc.abandonChannel(openId).then(() => true, (e) => (e as Error).message);
  check("the viewer's node gives up on its own open", gaveUp === true, gaveUp);
  // fnn keeps an open it never accepted until the opener disconnects; then it forgets it.
  result.hubListsAfterViewerAbandons = !!(await waitingAtHub());
  await s.H.rpc.disconnectPeer(V.pubkey as never);
  await until("the hub to forget the open once the viewer's node disconnects", async () => !(await waitingAtHub()), 15_000, 250);
  check("once the viewer's node disconnects, the hub forgets it", true, { listedAfterAbandon: result.hubListsAfterViewerAbandons });
  await V.rpc.connectPeer({ address: s.H.address }).catch(() => undefined);

  // ---- 5. Withdraw -----------------------------------------------------------------------------------------
  step("5. The viewer withdraws: their CKB is back at their address, less what they spent");
  const left = BigInt((await now(pay)).balance!);
  const closeAt = Date.now();
  await pay.locator('[data-action="withdraw"]').click();
  await stageIs(pay, "setup", 240_000);
  const back = await until("the CKB back at the wallet's address", async () => {
    const v = await onChainCkb(args);
    return v > WALLET - 300n * CKB ? v : null;
  }, 120_000, 250);
  result.withdrawMs = Date.now() - closeAt;
  const spent = 3n * WAVE_PAID;
  check("the address holds its 500 CKB less the 0.315 CKB of taps and the fees", back <= WALLET - spent && back > WALLET - spent - CKB, { back, wallet: WALLET, spent, left });
  check("the page still remembers the agreement", (await now(pay)).agreed && (await pay.locator('[data-realmoney="agreed"]').isVisible()));
  result.l1After = back;

  check("the browser blocked nothing and no page threw", consoleProblems.length === 0, consoleProblems);
} catch (e) {
  check(`the run finished (${(e as Error).message})`, false);
} finally {
  result.finishedAt = new Date().toISOString();
  result.durationMs = Date.now() - t0;
  result.checks = checks;
  result.pass = checks.length > 0 && checks.every((c) => c.ok);
  writeFileSync(join(OUT, "real-money-e2e.json"), JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  saveLog(join(DEVNET, "e2e-real-money-relay.log"), s.relayLog);
  await browser.close().catch(() => undefined);
  await s.stop().catch(() => undefined);
  const passed = checks.filter((c) => c.ok).length;
  console.log(`\n${result.pass ? "PASS" : "FAIL"} ${passed}/${checks.length} in ${Math.round((Date.now() - t0) / 1000)} s; wrote docs/m7/real-money-e2e.json`);
  process.exit(result.pass ? 0 : 1);
}
