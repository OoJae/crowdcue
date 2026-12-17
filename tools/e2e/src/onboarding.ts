/**
 * M2 end to end: a viewer with a fresh browser profile goes from the overlay's QR code to a fired
 * tap, then to a channel the treasury funds, a spending limit, paid taps, a return visit and a
 * withdrawal. On the local devnet (or the public testnet, with a funded treasury key).
 *
 *   pnpm e2e:onboarding            (devnet B running, and `pnpm -r build` done)
 *   pnpm e2e:onboarding --headed   watch it
 *
 * Headless Chromium plays the viewer's phone, with a virtual passkey authenticator (PRF on, as on a
 * current phone) set up through the DevTools protocol; a second authenticator without PRF plays a
 * browser that can't hold a passkey wallet. The QR code is read off a screenshot of the real
 * overlay page. Payments, channels and the treasury's funding transactions are real.
 * Writes docs/m2/onboarding-e2e.json and screenshots to docs/m2/.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import jsQRImport from "jsqr";
import { type BrowserContext, type CDPSession, type Page, chromium } from "playwright";
import { PNG } from "pngjs";
import { CKB, DEVNET, ROOT, type Stack, onChainCkb, onTestnet, saveLog, settledBalance, startStack, until } from "./stack.ts";

// A CommonJS package: TypeScript sees the module object, tsx hands over the function.
type Scan = typeof jsQRImport.default;
const jsQR: Scan = typeof jsQRImport === "function" ? (jsQRImport as unknown as Scan) : jsQRImport.default;

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const testnet = onTestnet();
const OUT = join(ROOT, testnet ? "docs/m2/testnet" : "docs/m2");
mkdirSync(OUT, { recursive: true });
const CHAIN_MS = testnet ? 15 * 60_000 : 240_000;

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  checks.push({ name, ok, ...(detail !== undefined ? { detail: typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n         ${checks.at(-1)!.detail}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);

for (const dir of ["apps/pay/dist/index.html", "apps/overlay/dist/index.html"]) {
  if (!existsSync(join(ROOT, dir))) {
    console.error(`${dir} is missing. Build first: pnpm -r build`);
    process.exit(2);
  }
}

// Prices in the test set: wave 0.1, cheer 0.05, blush 0.15 (free-eligible below), spin 0.2, hat 0.25.
const WAVE = CKB / 10n;
const HAT = CKB / 4n;
const FREE_TAPS = 3;
const FREE_MAX = (CKB * 15n) / 100n;
const fee = (amount: bigint) => (amount * 5n + 99n) / 100n;

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), chain: testnet ? "testnet" : "devnet" };
const s: Stack = await startStack({
  verbose,
  pay: true,
  overlay: false,
  realLimits: true,
  relayPort: testnet ? 8898 : 8798,
  dataDir: join(DEVNET, "e2e-onboarding-agent"),
  sponsor: { tapsPerViewer: FREE_TAPS, maxPrice: FREE_MAX.toString() },
  treasury: { slots: 2 },
  ckbPrice: { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) },
});
const browser = await chromium.launch({ headless: !headed });
const streamerCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
const contexts: BrowserContext[] = [];

const consoleProblems: string[] = [];
/** API answers other than 2xx. Some are the design: the treasury says "busy" (503, retry later) while its slots fill up. */
const refusals: Array<{ who: string; method: string; path: string; status: number; error: string | null }> = [];
const EXPECTED = [
  { method: "POST", path: /^\/api\/viewers\/funding$/, status: 503, error: "busy" },
  // Step 11 answers one sign-in with keys_changed on purpose.
  { method: "POST", path: /^\/api\/viewers\/session$/, status: 409, error: "keys_changed" },
];
const expected = (r: (typeof refusals)[number]) => EXPECTED.some((e) => e.method === r.method && e.path.test(r.path) && e.status === r.status && e.error === r.error);
const watch = (page: Page, who: string) => {
  page.on("console", (m) => {
    const text = m.text();
    if (verbose) console.log(`  [${who}] ${text.slice(0, 300)}`);
    // A failed load is judged from its response below, where the address and the answer are known.
    if (m.type() === "error" && /Content Security Policy|Refused to|ERR_BLOCKED|SharedArrayBuffer/i.test(text)) consoleProblems.push(`${who}: ${text.slice(0, 300)}`);
  });
  page.on("pageerror", (e) => consoleProblems.push(`${who}: uncaught ${e.message}`));
  page.on("response", async (r) => {
    if (r.status() < 400) return;
    const body = (await r.json().catch(() => null)) as { error?: string } | null;
    refusals.push({ who, method: r.request().method(), path: new URL(r.url()).pathname, status: r.status(), error: body?.error ?? null });
  });
};

/** A new browser profile, as on a phone that has never seen the page. `prf`: whether its passkeys can hold a wallet. */
async function phone(name: string, o: { prf?: boolean; userAgent?: string } = {}): Promise<{ ctx: BrowserContext; page: Page; cdp: CDPSession; authenticatorId: string | null }> {
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, ...(o.userAgent ? { userAgent: o.userAgent } : {}) });
  contexts.push(ctx);
  const page = await ctx.newPage();
  watch(page, name);
  const cdp = await ctx.newCDPSession(page);
  let authenticatorId: string | null = null;
  if (o.prf !== undefined) {
    await cdp.send("WebAuthn.enable", { enableUI: false } as never);
    const r = (await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: o.prf, automaticPresenceSimulation: true },
    } as never)) as { authenticatorId: string };
    authenticatorId = r.authenticatorId;
  }
  return { ctx, page, cdp, authenticatorId };
}

interface Seen {
  stage: string;
  paused: string | null;
  keys: { source: string | null; known: boolean; prf: boolean | null; device: boolean; error: string | null };
  account: { lockArgs: string; sponsored: { left: number } | null; funding: { state: string } | null } | null;
  wallet: { address: string; l1: string | null };
  balance: string | null;
  held: string | null;
  budget: { limit: string; spent: string } | null;
  opening: { step: string; funded: boolean; expectedMs: number | null; error: string | null } | null;
  closing: unknown;
  taps: Array<{ phase: string; effectId: string; sponsored: boolean; why: { kind: string; reason?: string | null } | null }>;
  nodePubkey: string | null;
  problem: { kind: string; message: string } | null;
  storage: { persisted: boolean | null; webkit: boolean };
}

const state = (page: Page): Promise<Seen | null> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue?.state;
    if (!st) return null;
    return {
      stage: st.stage,
      paused: st.info?.paused ?? null,
      keys: { source: st.keys.source, known: st.keys.known, prf: st.keys.prf, device: st.keys.device, error: st.keys.error },
      account: st.account,
      wallet: { address: st.wallet.address, l1: st.wallet.l1 === null ? null : String(st.wallet.l1) },
      balance: st.channel ? String(st.channel.balance) : null,
      held: st.channel ? String(st.channel.held) : null,
      budget: st.budget ? { limit: String(st.budget.limit), spent: String(st.budget.spent) } : null,
      opening: st.opening && { step: st.opening.step, funded: st.opening.funded, expectedMs: st.opening.expectedMs, error: st.opening.error },
      closing: st.closing,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, sponsored: !!t.sponsored, why: t.why ?? null })),
      nodePubkey: st.nodePubkey,
      problem: st.problem,
      storage: st.storage,
    } as Seen;
  });
const now = async (page: Page) => (await state(page))!;
const stageIs = (page: Page, want: string, ms = 120_000) => until(`the pay page to reach "${want}"`, async () => (await state(page))?.stage === want, ms, 100).catch(async (e) => {
  throw new Error(`${(e as Error).message}; it is "${(await state(page))?.stage}" with ${JSON.stringify((await state(page))?.problem ?? (await state(page))?.opening ?? null)}`);
});
const shot = async (page: Page, name: string) => {
  await page
    .evaluate(() => {
      const short = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
      return Promise.race([Promise.all(short.map((a) => a.finished.catch(() => undefined))), new Promise((r) => setTimeout(r, 600))]).then(() => undefined);
    })
    .catch(() => undefined);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
};
const card = (page: Page, id: string) => page.locator(`.card[data-effect="${id}"]`);
const balance = async (page: Page) => BigInt((await now(page)).balance ?? "0");
const lastTap = async (page: Page, effectId: string) => (await now(page)).taps.find((t) => t.effectId === effectId);
async function tapAndWait(page: Page, effectId: string, what: string) {
  const n0 = (await now(page)).taps.length;
  await card(page, effectId).click();
  await until(what, async () => {
    const st = await now(page);
    return st.taps.length > n0 && ["fired", "not_charged", "failed"].includes(st.taps[0]!.phase);
  }, 45_000, 25);
  return (await now(page)).taps[0]!;
}

try {
  // ---- 1. The overlay's QR code -----------------------------------------------------------------
  step("1. The streamer's overlay shows where to pay, as a QR code");
  const overlay = await streamerCtx.newPage();
  watch(overlay, "overlay");
  await overlay.addInitScript(() => {
    (window as any).obsstudio = { pluginVersion: "33.0.3" };
  });
  await overlay.goto(s.overlayUrl());
  await overlay.evaluate(() => window.dispatchEvent(new CustomEvent("obsSourceActiveChanged", { detail: { active: true } })));
  await until("the QR code on the overlay", async () => overlay.locator("#cue").isVisible(), 30_000);
  check("on air, the setup text is hidden and the QR code shows", (await overlay.locator("#hint").isHidden()) && (await overlay.locator("#cue").isVisible()));
  const qrPng = PNG.sync.read(await overlay.locator("#cue svg").screenshot());
  const read = jsQR(new Uint8ClampedArray(qrPng.data.buffer, qrPng.data.byteOffset, qrPng.data.length), qrPng.width, qrPng.height);
  const qrUrl = read?.data ?? "";
  result.qrUrl = qrUrl;
  check("the code on screen reads back as the streamer's pay page", qrUrl === s.publicPayUrl(), { read: qrUrl, expected: s.publicPayUrl() });
  check("the link under it is short and readable", (await overlay.locator(".cue-link").innerText()) === s.publicPayUrl().replace(/^https?:\/\//, ""), await overlay.locator(".cue-link").innerText());
  await shot(overlay, "overlay-qr");

  // ---- 2. A link opened inside an app -----------------------------------------------------------
  step("2. Opened inside an app's own browser, the page says to open it in Chrome");
  {
    const inApp = await phone("in-app", { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 350.0.0.30.89 Android" });
    await inApp.page.goto(qrUrl || s.publicPayUrl());
    const open = inApp.page.locator('[data-action="open-in-chrome"]');
    await until("the in-app banner", async () => open.isVisible(), 20_000);
    const href = (await open.getAttribute("href")) ?? "";
    check("a banner names the app and links out to Chrome", href.startsWith("intent://") && href.includes("package=com.android.chrome") && (await inApp.page.locator(".banner-inapp").innerText()).includes("Instagram"), { href, text: await inApp.page.locator(".banner-inapp").innerText() });
    await shot(inApp.page, "pay-in-app");
    await inApp.ctx.close();
  }

  // ---- 3. From the QR code to a fired tap -------------------------------------------------------
  step("3. A new viewer scans the code, makes a passkey with the first tap, and the effect fires free");
  const v1 = await phone("viewer", { prf: true });
  const pay = v1.page;
  const arrive = Date.now();
  await pay.goto(qrUrl || s.publicPayUrl());
  await stageIs(pay, "signin", 30_000);
  await until("the streamer's effects", async () => (await pay.locator(".card[data-effect]").count()) >= 4, 30_000);
  await until("the stream to be live", async () => (await now(pay)).paused === null, 60_000);
  result.effectsVisibleMs = Date.now() - arrive;
  const first = await now(pay);
  check("a fresh profile has no wallet: it waits for the viewer, with passkeys and PRF available", first.keys.source === null && !first.keys.known && first.keys.prf === true && first.nodePubkey === null, first.keys);
  const terms = await pay.locator(".terms-free").first().innerText().catch(() => "");
  check("the page says how many taps are free, before anything is set up", terms.includes(String(FREE_TAPS)), terms);
  check("the cards invite a tap, and mark the ones the first taps cover as free", (await card(pay, "wave").isEnabled()) && (await card(pay, "wave").innerText()).includes("Tap to start") && (await card(pay, "wave").locator(".card-free").count()) === 1, await card(pay, "wave").innerText());
  check("an effect the free taps don't cover says it is paid, after the setup", (await card(pay, "hat").locator(".card-free").count()) === 0 && (await card(pay, "hat").innerText()).includes("Paid, after setup"), await card(pay, "hat").innerText());
  await shot(pay, "pay-signin");

  const s0 = await settledBalance(s.S.rpc, s.H.pubkey);
  const fired0 = s.vts.triggered.length;
  const tapAt = Date.now();
  await card(pay, "wave").click();
  await until("the first tap to end", async () => ["fired", "not_charged", "failed"].includes((await now(pay)).taps[0]?.phase ?? ""), 60_000, 20);
  result.tapToFirstFireMs = Date.now() - tapAt;
  result.qrToFirstFireMs = Date.now() - arrive;
  const firstTap = (await now(pay)).taps[0]!;
  check("the first tap fired, free", firstTap.phase === "fired" && firstTap.sponsored, firstTap);
  const afterFirst = await now(pay);
  check("the passkey made the wallet: its keys came from the passkey", afterFirst.keys.source === "passkey" && afterFirst.keys.known, afterFirst.keys);
  check("the tap didn't wait for the wallet's channel", afterFirst.balance === null, { stage: afterFirst.stage, balance: afterFirst.balance });
  await until("VTube Studio to run it", () => s.vts.triggered.length === fired0 + 1, 5000).catch(() => undefined);
  check("VTube Studio ran the Wave hotkey", s.vts.triggered.at(-1)?.name === "Wave");
  await until("the alert on the overlay", async () => (await overlay.locator(".alert").count()) >= 1, 5000).catch(() => undefined);
  check("the overlay shows the alert", (await overlay.locator(".alert").count()) >= 1);
  check("the streamer's node received the price, from the hub", (await settledBalance(s.S.rpc, s.H.pubkey)) - s0 === WAVE);
  await shot(pay, "pay-first-free-tap");
  console.log(`  (QR to fired tap: ${result.qrToFirstFireMs} ms, of which the tap itself ${result.tapToFirstFireMs} ms)`);

  // ---- 4. The treasury funds the channel while free taps keep working -----------------------------
  step("4. The treasury funds the viewer's channel; a free tap fires meanwhile");
  await until("the funded opening to start", async () => {
    const st = await now(pay);
    return st.stage === "ready" || (st.stage === "opening" && st.opening?.funded === true);
  }, 60_000);
  const openFrom = Date.now();
  if ((await now(pay)).stage === "opening") {
    const op = (await now(pay)).opening!;
    check("the page says the wallet is being set up, with how long it takes", op.funded && op.expectedMs !== null, op);
    await shot(pay, "pay-funded-opening");
    const cheer = await tapAndWait(pay, "cheer", "a free tap while the channel opens");
    check("a tap during the setup fires free too", cheer.phase === "fired" && cheer.sponsored, cheer);
  }
  await stageIs(pay, "ready", CHAIN_MS);
  result.fundedOpenMs = Date.now() - openFrom;
  result.qrToFundedWalletMs = Date.now() - arrive;
  await until("the balance", async () => (await now(pay)).balance !== null, 15_000);
  const opened = await balance(pay);
  check("the channel holds the treasury's 300 CKB less the 100 CKB deposit", opened === 200n * CKB, { balance: opened });
  const ready = await now(pay);
  check("the viewer brought no CKB of their own", ready.wallet.l1 === "0", ready.wallet);
  const hubSide = (await s.H.rpc.listChannels({ pubkey: ready.nodePubkey! })).find((c) => c.state.state_name === "ChannelReady");
  check("the hub has a private channel with this wallet", !!hubSide && !hubSide.is_public);
  await until("the relay to record the funding", async () => (await pay.evaluate(() => (window as any).crowdcue.relaySession?.refresh?.().then(() => true).catch(() => false))) && (await now(pay)).account?.funding?.state === "used", 20_000).catch(() => undefined);
  check("the relay counts the viewer's one funded channel as used", (await now(pay)).account?.funding?.state === "used", (await now(pay)).account?.funding);
  await until("the treasury to count the channel", () => s.relay.treasury?.stats().funded === 1, 30_000).catch(() => undefined);
  check("the treasury counts one channel funded", s.relay.treasury?.stats().funded === 1, s.relay.treasury?.stats());

  // ---- 5. The spending limit --------------------------------------------------------------------
  step('5. "Allow up to …": the viewer sets a limit before paying for taps');
  check("paid taps wait for a limit", (await now(pay)).budget === null && (await card(pay, "hat").isDisabled()) && (await card(pay, "hat").innerText()).includes("Set your limit first"), await card(pay, "hat").innerText());
  const free = (await now(pay)).account?.sponsored?.left ?? 0;
  check("a free tap is left, and still works without a limit", free === 1 && (await card(pay, "blush").isEnabled()), { free });
  await pay.locator(".limit").scrollIntoViewIfNeeded();
  await shot(pay, "pay-limit");
  const choice = pay.locator('[data-action="allow"]').first();
  const amount = BigInt((await choice.getAttribute("data-amount")) ?? "0");
  check("each limit choice shows about how many dollars it is", /Allow up to [\d.]+ CKB\s*≈ [\d.]+(¢|\$)/.test(await choice.innerText()) || /≈ \$[\d.]+/.test(await choice.innerText()), await choice.innerText());
  await choice.click();
  await until("the limit", async () => (await now(pay)).budget !== null, 5000);
  check("the limit is the amount chosen", (await now(pay)).budget?.limit === amount.toString(), { chose: amount, budget: (await now(pay)).budget });
  result.limit = amount.toString();

  // ---- 6. Paid taps -----------------------------------------------------------------------------
  step("6. Paid taps, the last free tap, then paid again");
  {
    const before = await balance(pay);
    const hat = await tapAndWait(pay, "hat", "the hat");
    check("the hat isn't free (it costs more than free taps cover) and fired, paid", hat.phase === "fired" && !hat.sponsored, hat);
    const blush = await tapAndWait(pay, "blush", "the blush");
    check("the last free tap goes to an effect it covers", blush.phase === "fired" && blush.sponsored, blush);
    await until("the free taps to run out", async () => (await now(pay)).account?.sponsored?.left === 0, 10_000).catch(() => undefined);
    const wave = await tapAndWait(pay, "wave", "a paid wave");
    check("with no free taps left, the wave is paid", wave.phase === "fired" && !wave.sponsored, wave);
    const owed = HAT + fee(HAT) + WAVE + fee(WAVE);
    await until("the balance to settle", async () => (await balance(pay)) === before - owed, 15_000).catch(() => undefined);
    check("the channel paid for exactly the two paid taps, plus 5% each", (await balance(pay)) === before - owed, { before, after: await balance(pay), owed });
    check("the limit counts what they cost", (await now(pay)).budget?.spent === owed.toString(), (await now(pay)).budget);
    const meter = await pay.locator(".meter").innerText();
    check("the meter shows spent and left", /Spent/i.test(meter) && /Left/i.test(meter), meter);
    const meterUsd = await pay.locator("[data-meter-usd]").innerText().catch(() => "");
    check("under it, the same in approximate dollars", /^≈ [\d.]+¢ spent, ≈ [\d.]+¢ left of ≈ [\d.$¢]+$/.test(meterUsd.trim()), meterUsd);
    await pay.locator(".meter").scrollIntoViewIfNeeded();
    await shot(pay, "pay-meter");
  }

  // ---- 7. Coming back ---------------------------------------------------------------------------
  step("7. A reload: the passkey unlocks the same wallet");
  {
    const before = await now(pay);
    const at = Date.now();
    await pay.reload();
    await stageIs(pay, "signin", 30_000);
    const back = await now(pay);
    check("after a reload no key is in the page until the passkey is used", back.keys.source === null && back.keys.known, back.keys);
    await shot(pay, "pay-unlock");
    await pay.locator('[data-action="unlock"]').click();
    await stageIs(pay, "ready", 90_000);
    await until("the balance", async () => (await now(pay)).balance !== null, 15_000);
    result.returningUnlockMs = Date.now() - at;
    const again = await now(pay);
    check("the same wallet came back: same node, same channel balance", again.nodePubkey === before.nodePubkey && again.balance === before.balance, { node: [before.nodePubkey, again.nodePubkey], balance: [before.balance, again.balance] });
    check("the limit and what it has spent are remembered", JSON.stringify(again.budget) === JSON.stringify(before.budget), { before: before.budget, after: again.budget });
    result.storagePersisted = again.storage.persisted;
  }

  // ---- 8. Withdrawing ---------------------------------------------------------------------------
  step("8. The viewer withdraws to the passkey's own address");
  const v1Address = (await now(pay)).wallet.address;
  const v1Args = (await now(pay)).account!.lockArgs;
  {
    await until("held taps to clear", async () => (await now(pay)).held === "0", 30_000);
    const left = await balance(pay);
    const l1 = await onChainCkb(v1Args);
    const at = Date.now();
    await pay.locator('[data-action="withdraw"]').click();
    await until("the channel to close", async () => (await now(pay)).stage === "setup", CHAIN_MS);
    await until("the money on the chain", async () => (await onChainCkb(v1Args)) > l1, testnet ? CHAIN_MS : 60_000);
    result.withdrawOnChainMs = Date.now() - at;
    const back = (await onChainCkb(v1Args)) - l1;
    check("the balance and the deposit came back to the passkey's address", back > left + 100n * CKB - CKB / 100n && back <= left + 100n * CKB, { back, expectedAbout: left + 100n * CKB });
    result.viewer1 = { funded: (300n * CKB).toString(), returned: back.toString() };
    await shot(pay, "pay-withdrawn");
  }

  // ---- 9. A browser whose passkeys can't hold a wallet ------------------------------------------
  step("9. A passkey without PRF: the page offers a wallet kept in the browser (test chains only)");
  {
    const v2 = await phone("viewer-2", { prf: false });
    const p2 = v2.page;
    await p2.goto(s.publicPayUrl());
    await stageIs(p2, "signin", 30_000);
    await until("the stream to be live", async () => (await now(p2)).paused === null, 60_000);
    await p2.locator('[data-action="unlock"]').click();
    await until("the passkey to be refused", async () => (await now(p2)).keys.error !== null, 15_000);
    const st = await now(p2);
    check("the page says why the passkey can't be used, and stays on sign-in", st.stage === "signin" && /PRF|can't hold a wallet/i.test(st.keys.error ?? ""), st.keys);
    check("it offers a wallet kept in this browser instead, as the main button now", st.keys.device && (await p2.locator('[data-action="device-wallet"]').isVisible()) && /btn-primary/.test((await p2.locator('[data-action="device-wallet"]').getAttribute("class")) ?? "") && !/btn-primary/.test((await p2.locator('[data-action="unlock"]').getAttribute("class")) ?? ""));
    await shot(p2, "pay-no-prf");
    await p2.locator('[data-action="device-wallet"]').click();
    await until("the browser wallet to sign in", async () => (await now(p2)).account !== null, 30_000);
    check("the browser wallet is a new viewer, with free taps", (await now(p2)).keys.source === "device" && (await now(p2)).account?.sponsored?.left === FREE_TAPS, (await now(p2)).account);
    const t = await tapAndWait(p2, "wave", "a free tap from the browser wallet");
    check("its first tap fires free", t.phase === "fired" && t.sponsored, t);
    await stageIs(p2, "ready", CHAIN_MS);
    await until("the balance", async () => (await now(p2)).balance !== null, 15_000);
    check("the treasury funded this wallet's channel too", (await balance(p2)) === 200n * CKB, { balance: await balance(p2) });
    check("a funded channel waits for a limit here as well", (await now(p2)).budget === null);

    step("10. It withdraws to another address: the first viewer's");
    await until("held taps to clear", async () => (await now(p2)).held === "0", 30_000);
    const left = await balance(p2);
    const ownArgs = (await now(p2)).account!.lockArgs;
    const l1 = await onChainCkb(v1Args);
    await p2.locator('[data-action="withdraw-elsewhere"]').click();
    await p2.locator(".withdraw-to input").fill(v1Address);
    await p2.locator('[data-action="withdraw-to"]').click();
    await until("the channel to close", async () => (await now(p2)).stage === "setup", CHAIN_MS);
    await until("the money at the other address", async () => (await onChainCkb(v1Args)) > l1, testnet ? CHAIN_MS : 60_000);
    const moved = (await onChainCkb(v1Args)) - l1;
    check("the balance and deposit went to the address given", moved > left + 100n * CKB - CKB / 100n && moved <= left + 100n * CKB, { moved, expectedAbout: left + 100n * CKB });
    check("nothing went to the browser wallet's own address", (await onChainCkb(ownArgs)) === 0n);
    await shot(p2, "pay-withdrawn-elsewhere");
  }

  // ---- 11. A passkey that gives other keys -------------------------------------------------------
  step("11. The relay says this passkey gave other keys: the page stops, then lets the viewer choose again");
  {
    const v3 = await phone("viewer-3", { prf: true });
    const p3 = v3.page;
    await p3.goto(s.publicPayUrl());
    await stageIs(p3, "signin", 30_000);
    await until("the stream to be live", async () => (await now(p3)).paused === null, 60_000);
    // As the relay answers when a credential it knows gives another wallet's keys.
    let refused = 0;
    await p3.route("**/api/viewers/session", (r) => {
      refused++;
      return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "keys_changed", message: "this passkey gave other keys than at its first sign-in" }) });
    });
    await p3.locator('[data-action="unlock"]').click();
    await stageIs(p3, "blocked", 30_000);
    const st = await now(p3);
    check("the page stops before starting a node or asking for money", st.problem?.kind === "keys_changed" && st.balance === null && st.opening === null && refused === 1, { problem: st.problem, refused });
    const other = p3.locator('[data-action="other-passkey"]');
    check("it says nothing was spent, and offers to choose another passkey", (await p3.locator('.wallet-problem[data-problem="keys_changed"]').innerText()).includes("Nothing was spent") && (await other.isVisible()));
    await shot(p3, "pay-keys-changed");
    await p3.unroute("**/api/viewers/session");
    await other.click();
    await stageIs(p3, "signin", 5000);
    const back = await now(p3);
    check("back at sign-in, with the passkey forgotten and why on the page", back.keys.known === false && /Choose the passkey you used first, or make a new wallet/.test(back.keys.error ?? "") && (await p3.locator('[data-action="unlock-other"]').isVisible()), back.keys);
    await shot(p3, "pay-keys-changed-signin");
    await p3.locator('[data-action="unlock-other"]').click();
    await until("the wallet to sign in", async () => (await now(p3)).account !== null, 30_000);
    check("the passkey chosen again signs in, and the wallet carries on", (await now(p3)).problem === null && (await now(p3)).keys.source === "passkey", (await now(p3)).keys);
    await v3.ctx.close();
  }

  step("12. Afterwards");
  check("the browser blocked nothing and no page threw", consoleProblems.length === 0, consoleProblems);
  const unexpected = refusals.filter((r) => !expected(r));
  check("every refused request was one the design expects (the treasury busy while its slots fill)", unexpected.length === 0, unexpected);
  result.refusals = refusals;
  const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
  check("no charged-without-fire and no fire-without-charge", anomalies.length === 0, anomalies);
  result.sponsor = s.relay.sponsor.stats();
  result.treasury = s.relay.treasury?.stats();
} catch (e) {
  check("the run completed", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  for (const [i, c] of contexts.entries()) for (const [j, p] of c.pages().entries()) await p.screenshot({ path: join(OUT, `failure-${i}-${j}.png`) }).catch(() => undefined);
} finally {
  for (const c of contexts) await c.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await s.stop().catch(() => undefined);
  // The relay and agent run in this process; their logs go with the stack unless kept here.
  const logs = join(DEVNET, "e2e-onboarding-logs");
  mkdirSync(logs, { recursive: true });
  saveLog(join(logs, "relay.log"), s.relayLog);
  saveLog(join(logs, "agent.log"), s.agentLog);
  console.log(`Relay and agent logs: ${logs}`);
}

const failed = checks.filter((c) => !c.ok);
result.checks = checks;
result.pass = failed.length === 0;
result.durationMs = Date.now() - t0;
const out = join(OUT, "onboarding-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
