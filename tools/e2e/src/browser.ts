/**
 * M1 in a browser, end to end, on the local devnet or on the public CKB testnet.
 *
 *   pnpm e2e:browser            (devnet B running, and `pnpm -r build` done)
 *   pnpm e2e:browser --headed   watch it
 *   pnpm e2e:testnet            the same checks on testnet (`pnpm testnet:init` done and the three
 *                               addresses funded). Slower: each channel waits for the real chain.
 *
 * Headless Chromium opens the real pay page (served by the relay, running a fiber-js wallet) and
 * the real overlay page (served by the cue agent, talking to a stand-in VTube Studio). A viewer
 * funds a wallet, opens a channel, taps effects, sees one fire and one not fire, reloads, and
 * withdraws. Payments are real Fiber payments through the hub to the streamer's node.
 * Writes docs/m1/browser-e2e.json and screenshots to docs/m1/ (docs/m1/testnet/ on testnet).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BrowserContext, type Page, chromium } from "playwright";
import { CKB, DEVNET, ROOT, type Stack, devKeys, onTestnet, settledBalance, startStack, until } from "./stack.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const testnet = onTestnet();
const OUT = join(ROOT, testnet ? "docs/m1/testnet" : "docs/m1");
mkdirSync(OUT, { recursive: true });
/** How long to wait for a transaction to confirm: the devnet makes a block every second, the testnet about every 10 s. */
const CHAIN_MS = testnet ? 15 * 60_000 : 240_000;
const viewerKey = (testnet ? devKeys().viewer : devKeys().browser1)?.privateKey;
if (!viewerKey) {
  console.error("This setup has no test viewer key. Run  pnpm testnet:init  again: it adds one and keeps the nodes' keys.");
  process.exit(2);
}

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

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), chain: testnet ? "testnet" : "devnet" };
// No headless overlay: the overlay is a real page here. The relay keeps a deployment's limits.
// Its port is fixed, so the viewer's profile sees the same site on every run (see step 2), and the
// agent keeps its journal between runs, so a run that was killed has its held taps released by the next.
const s: Stack = await startStack({ verbose, pay: true, overlay: false, realLimits: true, relayPort: testnet ? 8897 : 8797, dataDir: join(DEVNET, "e2e-agent"), ckbPrice: { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) } });
// The streamer's browser plays sound without a click first, as OBS's browser source does.
const browser = await chromium.launch({ headless: !headed, args: ["--autoplay-policy=no-user-gesture-required"] });
// The viewer's browser keeps its profile between runs, so a run that died half way doesn't strand a channel.
const profile = join(DEVNET, "e2e-viewer-profile");
const viewerCtx: BrowserContext = await chromium.launchPersistentContext(profile, { headless: !headed, viewport: { width: 1280, height: 860 } });
const streamerCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });

const consoleProblems: string[] = [];
// While step 9 has the watch proxy down on purpose, the page's health checks are refused; that one error is expected then, and counted.
let proxyDown = false;
let refusedWhileProxyDown = 0;
const watch = (page: Page, who: string) => {
  page.on("console", (m) => {
    const text = m.text();
    if (verbose) console.log(`  [${who}] ${text.slice(0, 300)}`);
    // The browser's own complaints (blocked by policy, failed to load) are the ones that matter; the wallet logs its own errors as text.
    if (m.type() !== "error") return;
    if (proxyDown && who === "pay" && text.includes("net::ERR_CONNECTION_REFUSED")) return void refusedWhileProxyDown++;
    if (/Content Security Policy|Refused to|ERR_BLOCKED|Failed to load resource|SharedArrayBuffer/i.test(text)) consoleProblems.push(`${who}: ${text.slice(0, 300)}`);
  });
  page.on("pageerror", (e) => consoleProblems.push(`${who}: uncaught ${e.message}`));
};

interface SeenTap {
  phase: string;
  effectId: string;
  why: { kind: string; reason?: string | null; error?: string } | null;
  hash: string | null;
  attempts: number | null;
  /** Set on a pledge (its effectId is then the goal's id). */
  goalId: string | null;
}
interface Seen {
  stage: string;
  paused: string | null;
  live: boolean;
  balance: string | null;
  held: string | null;
  heldInGoals: string;
  l1: string | null;
  spent: string;
  taps: SeenTap[];
  problem: { kind: string; message: string } | null;
  opening: unknown;
  closing: unknown;
  nodePubkey: string | null;
  protection: string;
}

/** The pay page's own state, as its session holds it. */
const state = (page: Page): Promise<Seen | null> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue?.state;
    if (!st) return null;
    return {
      stage: st.stage as string,
      paused: (st.info?.paused ?? null) as string | null,
      live: !!st.info,
      balance: st.channel ? String(st.channel.balance) : null,
      held: st.channel ? String(st.channel.held) : null,
      heldInGoals: String(st.heldInGoals),
      l1: st.wallet.l1 === null ? null : String(st.wallet.l1),
      spent: String(st.spent),
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, why: t.why ?? null, hash: t.hash ?? null, attempts: t.attempts ?? null, goalId: t.goalId ?? null })),
      problem: st.problem,
      opening: st.opening,
      closing: st.closing,
      nodePubkey: st.nodePubkey as string | null,
      protection: st.protection as string,
    };
  });
const stageIs = (page: Page, want: string, ms = 120_000) => until(`the pay page to reach "${want}"`, async () => (await state(page))?.stage === want, ms, 100);
/** A screenshot once the page's short animations (a sheet sliding in, a card popping) have ended, or after 600 ms. */
const shot = async (page: Page, name: string) => {
  await page
    .evaluate(() => {
      const short = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
      return Promise.race([Promise.all(short.map((a) => a.finished.catch(() => undefined))), new Promise((r) => setTimeout(r, 600))]).then(() => undefined);
    })
    .catch(() => undefined);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
};
const balance = async (page: Page) => BigInt((await state(page))!.balance ?? "0");
const card = (page: Page, id: string) => page.locator(`.card[data-effect="${id}"]`);
const fee = (amount: bigint) => (amount * 5n + 99n) / 100n;
const WAVE = CKB / 10n;
const SHOUT = CKB / 5n;
const SONG = CKB / 5n;
const SLIMES = CKB / 10n;
/**
 * Text-to-speech in headless Chromium, which has no voices: one voice, and each message "reads"
 * for 2 s with the events a real voice sends. What it read is kept in window.__said.
 */
const FAKE_SPEECH = `(() => {
  const said = [];
  window.__said = said;
  const synth = {
    speaking: false,
    current: null,
    getVoices() { return [{ name: "Test voice", lang: "en-US", default: true, localService: true }]; },
    addEventListener() {},
    pause() {},
    resume() {},
    speak(u) {
      const rec = { text: u.text, at: Date.now() };
      said.push(rec);
      synth.current = u;
      setTimeout(() => { synth.speaking = true; if (u.onstart) u.onstart({}); }, 30);
      u.__timer = setTimeout(() => { synth.speaking = false; synth.current = null; rec.endedAt = Date.now(); if (u.onend) u.onend({}); }, 2000);
    },
    cancel() {
      const u = synth.current;
      if (!u) return;
      clearTimeout(u.__timer);
      synth.speaking = false;
      synth.current = null;
      if (u.onend) u.onend({});
    },
  };
  Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = function (text) {
    this.text = text; this.voice = null; this.lang = ""; this.rate = 1; this.pitch = 1; this.volume = 1;
    this.onstart = null; this.onend = null; this.onerror = null;
  };
})();`;
const HAT = CKB / 4n;
const SHAKE = CKB / 10n;

try {
  // ---- 1. The streamer's side: the overlay in "OBS" ---------------------------------------------
  step("1. The streamer's overlay page connects to the cue agent and VTube Studio");
  const overlay = await streamerCtx.newPage();
  watch(overlay, "overlay");
  // What OBS's browser source gives a page.
  await overlay.addInitScript(() => {
    (window as any).obsstudio = { pluginVersion: "33.0.3" };
  });
  await overlay.addInitScript(FAKE_SPEECH);
  const goOnAir = (active: boolean) => overlay.evaluate((a) => window.dispatchEvent(new CustomEvent("obsSourceActiveChanged", { detail: { active: a } })), active);
  await overlay.goto(s.overlayUrl());
  // The test model lacks one effect's hotkey on purpose, so the overlay's last line is about that.
  await until("the overlay to reach VTube Studio", async () => /VTube Studio ready|no hotkey for/.test(await overlay.locator("#hint").innerText()), 30_000);
  const hint = await overlay.locator("#hint").innerText();
  check("off air, the overlay page shows the streamer its setup state", hint.includes("Connected as Demo Streamer"), hint);
  check("and names the effect the avatar has no hotkey for", hint.includes("This model has no hotkey for: Backflip"), hint);
  check("and that it has a voice to read viewers' messages with", hint.includes("Read aloud ready · 1 voice"), hint);
  check("and that it can play the streamer's songs", hint.includes("Song requests ready · 3 songs"), hint);
  await until("the overlay page to sign in to the game", async () => (await overlay.locator("#hint").innerText()).includes("Game ready"), 15_000);
  check("and that it signed in to the streamer's game with the key from its URL's fragment", (await overlay.locator("#hint").innerText()).includes("Game ready · Slime Garden · 4 actions"), await overlay.locator("#hint").innerText());
  await until("the overlay page to sign in to OBS", async () => (await overlay.locator("#hint").innerText()).includes("OBS ready"), 15_000);
  check("the overlay page signed in to OBS with the password from its URL's fragment", s.obs.signIns.ok >= 1 && s.obs.signIns.failed === 0, s.obs.signIns);
  await shot(overlay, "overlay-setup");
  await goOnAir(true);
  check("on air, the setup text is hidden from the stream", await overlay.locator("#hint").isHidden());

  // ---- 2. A viewer arrives ----------------------------------------------------------------------
  step("2. A viewer opens the streamer's link");
  const pay = viewerCtx.pages()[0] ?? (await viewerCtx.newPage());
  watch(pay, "pay");
  // A run that stopped before its withdrawal left a wallet with a channel in this profile. Close
  // that channel, then forget the old wallet and the cached files, so every run starts as a new
  // viewer does and none strands money on the hub.
  await pay.goto(s.payUrl());
  // A profile with no wallet in it stops at "signin" and starts nothing.
  await until("an earlier wallet, if there is one, to start", async () => ["signin", "setup", "opening", "ready", "blocked"].includes((await state(pay))?.stage ?? ""), 90_000);
  if (["opening", "ready"].includes((await state(pay))!.stage)) {
    console.log("  (a channel from an earlier run is still open: withdrawing it first)");
    await stageIs(pay, "ready", CHAIN_MS);
    await until("held taps to clear", async () => (await state(pay))!.held === "0", 60_000);
    await pay.locator('[data-action="withdraw"]').click();
    await stageIs(pay, "setup", CHAIN_MS);
  }
  await pay.goto("about:blank");
  const cdp = await viewerCtx.newCDPSession(pay);
  await cdp.send("Storage.clearDataForOrigin", { origin: s.relay.url, storageTypes: "all" });
  await cdp.send("Network.clearBrowserCache");
  await cdp.detach();
  consoleProblems.length = 0;

  const arrive = Date.now();
  await pay.goto(`${s.payUrl()}#ckbKey=${viewerKey}`);
  await until("the streamer's effects to show", async () => (await pay.locator(".card[data-effect]").count()) >= 4, 30_000);
  result.effectsVisibleMs = Date.now() - arrive;
  check("the effects and prices show before the wallet has started", (await card(pay, "wave").innerText()).includes("0.1"), await card(pay, "wave").innerText());
  check("the key from the link is taken out of the address bar", !pay.url().includes("ckbKey"), pay.url());
  check("the page is cross-origin isolated (the wallet needs it)", await pay.evaluate(() => crossOriginIsolated));
  await until("the wallet to start", async () => ["setup", "opening", "ready", "blocked"].includes((await state(pay))?.stage ?? ""), 90_000);
  result.walletStartedMs = Date.now() - arrive;
  const first = (await state(pay))!;
  check("the wallet started in the page", first.stage !== "blocked" && !!first.nodePubkey, first.problem);
  check("it is a new wallet, with no channel yet", first.stage === "setup", first.stage);
  await stageIs(pay, "setup", 120_000);
  await until("the wallet's L1 balance", async () => (await state(pay))!.l1 !== null, 20_000);
  // On a first testnet run the hub's channel to the streamer's node has to confirm before the stream is live.
  await until("the stream to be live", async () => (await state(pay))!.paused === null && (await state(pay))!.live, testnet ? CHAIN_MS : 180_000);
  check("without a wallet the effects can't be tapped", await card(pay, "wave").isDisabled());
  await shot(pay, "pay-setup");

  // ---- 3. Setting up the wallet -----------------------------------------------------------------
  step("3. The viewer brings 300 CKB and the wallet opens its channel to the hub");
  const l1Before = BigInt((await state(pay))!.l1!);
  check("the wallet shows what its address holds on the chain", l1Before > 400n * CKB, { l1: l1Before });
  // A person reads the page before pressing the button. A Fiber node bans a peer whose gossip it has
  // rejected four times, which takes about 30 s; a wallet set up to reject the address this hub
  // announces would have lost the hub by now, and the button would spin for ten minutes.
  await until("40 s since the wallet started", () => Date.now() - arrive > 40_000, CHAIN_MS, 250);
  const peers = await pay.evaluate(async () => ((await (window as any).crowdcue.node.rpc.listPeers()) as Array<{ pubkey: string }>).map((p) => p.pubkey));
  check("after 40 s of reading the page, the wallet is still connected to the hub", peers.includes(s.H.pubkey), peers);
  const openStart = Date.now();
  await pay.locator('[data-action="open"]').click();
  await stageIs(pay, "opening", 20_000);
  await shot(pay, "pay-opening");
  await stageIs(pay, "ready", CHAIN_MS);
  result.channelOpenMs = Date.now() - openStart;
  await until("the balance to show", async () => (await state(pay))!.balance !== null, 10_000);
  const opened = await balance(pay);
  check("the balance is what was brought minus the 100 CKB deposit", opened === 200n * CKB, { balance: opened });
  const hubSide = (await s.H.rpc.listChannels({ pubkey: (await state(pay))!.nodePubkey! })).find((c) => c.state.state_name === "ChannelReady");
  check("the hub accepted a private channel from this wallet", !!hubSide && !hubSide.is_public, hubSide && { is_public: hubSide.is_public });
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 10_000);
  {
    const usd = await card(pay, "wave").locator(".card-usd").innerText();
    check("each card gives the price in approximate dollars too, at the hub's CKB price", /^≈ [\d.]+¢$/.test(usd), usd);
    const terms = await pay.locator(".effects .terms").allInnerTexts();
    check("the terms say the streamer gets the whole price and the hub adds 5% on top", terms.some((t) => t.includes("gets the whole price; the hub adds 5% on top")), terms);
    check("the terms name the price the ≈ figures use, and what it means on testnet", terms.some((t) => t.includes("1 CKB ≈ $0.00124 on 17 Dec")), terms);
  }
  await shot(pay, "pay-ready");
  if (s.watch) {
    await until("the wallet's link to the watchtower", async () => (await state(pay))!.protection === "ok", 20_000);
    await until("W to have the channel", () => s.watch!.stats().forwarded > 0 && s.watch!.stats().queued === 0, 20_000);
    const w = s.watch.stats();
    check("the wallet registered its channel with the watchtower W, through the watch proxy", w.channels >= 1 && w.upstream === "up" && w.refused === 0 && w.sockets === 1, w);
  }

  // ---- 4. A tap that fires ----------------------------------------------------------------------
  step("4. A tap fires on stream and is charged");
  {
    const s0 = await settledBalance(s.S.rpc, s.H.pubkey);
    const fired0 = s.vts.triggered.length;
    const tapAt = Date.now();
    await card(pay, "wave").click();
    await until("the tap to show as fired", async () => (await state(pay))!.taps[0]?.phase === "fired", 30_000, 20);
    result.tapToFiredMs = Date.now() - tapAt;
    check("the card and the list say Fired", (await pay.locator('.tap[data-phase="fired"]').count()) === 1 && (await card(pay, "wave").getAttribute("data-state")) === "fired");
    await shot(pay, "pay-fired");
    await until("VTube Studio to run the hotkey", () => s.vts.triggered.length === fired0 + 1, 5000);
    check("VTube Studio ran the Wave hotkey", s.vts.triggered.at(-1)?.name === "Wave");
    await until("the alert on the overlay", async () => (await overlay.locator(".alert").count()) >= 1, 5000);
    check("the overlay shows the alert, without naming the viewer", (await overlay.locator(".alert").first().innerText()).includes("from a viewer"), await overlay.locator(".alert").first().innerText());
    await shot(overlay, "overlay-alert");
    await until("the balance to drop", async () => (await balance(pay)) === opened - WAVE - fee(WAVE), 10_000);
    check("the wallet was charged the price plus 5%, to the shannon", (await balance(pay)) === opened - WAVE - fee(WAVE), { before: opened, after: await balance(pay) });
    check("the streamer's node received exactly the price", (await settledBalance(s.S.rpc, s.H.pubkey)) - s0 === WAVE);
    await pay.locator(".tap .link").first().click();
    await until("the receipt check", async () => (await pay.locator(".receipt-check.ok").count()) === 1, 5000);
    check("the receipt is checked in the browser against the payment hash", (await pay.locator(".receipt-check").innerText()).includes("Checked in this browser"));
    const receipt = await pay.locator(".receipt").innerText();
    check("the receipt says the streamer got the whole price, and what it came to in dollars", receipt.includes("(the whole price)") && /In dollars\s*≈ [\d.]+¢/.test(receipt), receipt);
    await shot(pay, "pay-receipt");
    await pay.locator(".tap .link").first().click();
  }

  // ---- 5. A tap that doesn't fire ---------------------------------------------------------------
  step("5. VTube Studio refuses the next effect: not charged");
  {
    const before = await balance(pay);
    const fired0 = s.vts.triggered.length;
    s.vts.failNext.push(200);
    await card(pay, "wave").click();
    await until("the tap to end", async () => ["fired", "not_charged"].includes((await state(pay))!.taps[0]?.phase ?? ""), 30_000, 20);
    const tap = (await state(pay))!.taps[0]!;
    check("the tap ended not charged, with the reason", tap.phase === "not_charged" && tap.why?.kind === "released" && tap.why?.reason === "vts_queue_full", tap);
    const row = await pay.locator(".tap").first().innerText();
    check('the page says "Didn\'t fire, not charged" and why', row.includes("Didn't fire, not charged") && row.includes("Too many effects at once"), row);
    check("it says how soon the hold was released", /hold released [\d.]+ s after the tap/.test(row), row);
    const tally = await pay.locator(".tally").innerText();
    check("Your taps adds up what fired and what didn't, and what stayed in the wallet", (await pay.locator(".tally").getAttribute("data-tally")) === "1:1" && tally.includes("1 didn't fire") && tally.includes("stayed in your wallet"), tally);
    await shot(pay, "pay-not-charged");
    await new Promise((r) => setTimeout(r, 600));
    check("the balance is unchanged and nothing ran in VTube Studio", (await balance(pay)) === before && s.vts.triggered.length === fired0, { before, after: await balance(pay) });
  }

  // ---- 6. What the page shows around the edges --------------------------------------------------
  step("6. Cooldown, an unavailable effect, off air");
  {
    const before = await balance(pay);
    await card(pay, "hat").click();
    await until("the hat to fire", async () => (await state(pay))!.taps[0]?.phase === "fired", 30_000, 20);
    await until("the cooldown to show", async () => (await card(pay, "hat").innerText()).includes("Ready in"), 5000);
    check("an effect on cooldown counts down and can't be tapped", await card(pay, "hat").isDisabled(), await card(pay, "hat").innerText());
    check("an effect the avatar has no hotkey for is shown as unavailable", (await card(pay, "backflip").isDisabled()) && (await card(pay, "backflip").innerText()).includes("Unavailable"));
    await until("the balance after the hat", async () => (await balance(pay)) === before - HAT - fee(HAT), 10_000);
    await card(pay, "shake").click();
    await until("the shake to fire", async () => (await state(pay))!.taps[0]?.phase === "fired", 30_000, 20);
    check("an OBS effect fires from the page: OBS turned the webcam's Shake filter on", s.obs.filter("Webcam", "Shake")!.enabled);
    await until("the balance after the shake", async () => (await balance(pay)) === before - HAT - fee(HAT) - SHAKE - fee(SHAKE), 10_000);

    await goOnAir(false);
    await until("the page to show the pause", async () => (await state(pay))!.paused === "off_air", 15_000);
    check("off air: the page says so and every effect is off", (await pay.locator(".banner-paused").innerText()).includes("isn't on air") && (await card(pay, "wave").isDisabled()), await pay.locator(".banner-paused").innerText());
    await shot(pay, "pay-paused");
    await goOnAir(true);
    await until("the stream to be live again", async () => (await state(pay))!.paused === null, 15_000);
    await until("the cards to come back", async () => card(pay, "wave").isEnabled(), 5000);
    check("back on air, effects can be tapped again", true);
  }

  // ---- 7. Several quick taps --------------------------------------------------------------------
  step("7. Five quick taps on three effects");
  {
    const before = await balance(pay);
    const n0 = (await state(pay))!.taps.length;
    const fired0 = s.vts.triggered.length;
    for (const id of ["wave", "blush", "spin", "cheer", "wave"]) {
      await card(pay, id).click();
      await new Promise((r) => setTimeout(r, 120));
    }
    await until("all five to end", async () => (await state(pay))!.taps.slice(0, (await state(pay))!.taps.length - n0).every((t) => t.phase === "fired" || t.phase === "not_charged") && (await state(pay))!.taps.length === n0 + 5, 40_000, 50);
    const five = (await state(pay))!.taps.slice(0, 5);
    const firedTaps = five.filter((t) => t.phase === "fired");
    // The relay allows a viewer a burst of 4 taps, then 2 a second: the fifth may be told to slow down, which costs nothing.
    check("each tap ended fired or not charged", five.every((t) => t.phase === "fired" || t.why?.kind === "refused"), five);
    const prices: Record<string, bigint> = { wave: WAVE, blush: (CKB * 15n) / 100n, spin: CKB / 5n, cheer: CKB / 20n };
    const owed = firedTaps.reduce((a, t) => a + prices[t.effectId]! + fee(prices[t.effectId]!), 0n);
    await until("the balance to settle", async () => (await balance(pay)) === before - owed, 10_000);
    check("the wallet paid for exactly the taps that fired", (await balance(pay)) === before - owed, { fired: firedTaps.length, owed });
    const hotkeys = firedTaps.filter((t) => t.effectId !== "cheer").length;
    await until("VTube Studio to run them", () => s.vts.triggered.length === fired0 + hotkeys, 10_000);
    check("VTube Studio ran one hotkey per fired hotkey tap", s.vts.triggered.length === fired0 + hotkeys);
    result.quickTaps = { fired: firedTaps.length, refused: five.length - firedTaps.length };
  }

  // ---- 7b. A message read out on stream -------------------------------------------------------------
  step("7b. A message read out on stream, after the streamer approves it");
  {
    const before = await balance(pay);
    const n0 = (await state(pay))!.taps.length;
    await card(pay, "shout").click();
    const composer = pay.locator('.composer[data-composer="shout"]');
    await composer.waitFor({ timeout: 5000 });
    check("a message effect opens a box to write in, with its terms, instead of tapping", (await composer.innerText()).includes("You're charged only if yours is read on stream") && (await state(pay))!.taps.length === n0, await composer.innerText());
    const box = composer.locator("textarea");
    await box.fill("visit spam.com");
    const problem = await composer.locator(".composer-problem").innerText();
    check("a link is caught as it is typed, and Send is off", problem === "Messages can't contain links" && (await composer.locator(".composer-send").isDisabled()), problem);
    await box.fill("Hello from the browser!");
    const send = await composer.locator(".composer-send").innerText();
    check("Send shows the price with the hub's fee", send.includes("0.21") && (await composer.locator(".composer-count").innerText()) === "23/150", send);
    await shot(pay, "pay-composer");
    await composer.locator(".composer-send").click();
    const item = await until("the message to wait for review", async () => (await s.review.list()).messages.find((m) => m.message === "Hello from the browser!"), 30_000, 100);
    await until("the card to say it waits for approval", async () => (await card(pay, "shout").innerText()).includes("Awaiting approval"), 10_000, 100);
    const waiting = await card(pay, "shout").innerText();
    const row = await pay.locator(".tap").first().innerText();
    check("the card and the activity list say it waits for the streamer's approval, with the time left", /Awaiting approval · \d:\d\d/.test(waiting) && /Waiting for the streamer to approve · \d:\d\d left/.test(row), { waiting, row });
    check("the activity list quotes the message", (await pay.locator(".tap .tap-message").first().innerText()) === "Hello from the browser!");
    check("nothing has been read yet", (await overlay.evaluate("window.__said.length")) === 0);
    await shot(pay, "pay-message-waiting");
    check("the streamer approves it", (await s.review.approve(item.hash)) === 200);
    await until("the overlay to show the caption", async () => (await overlay.locator("#caption .caption-text").count()) === 1, 15_000, 50);
    const said = (await overlay.evaluate("window.__said.map((x) => x.text)")) as string[];
    check("the overlay reads it aloud and shows it as a caption", (await overlay.locator("#caption .caption-text").innerText()) === "Hello from the browser!" && said.includes("Hello from the browser!"), said);
    await shot(overlay, "overlay-caption");
    await until("the tap to show as read", async () => (await state(pay))!.taps[0]?.phase === "fired", 30_000, 50);
    check("the page says it was read on stream", (await pay.locator(".tap").first().innerText()).includes("Read on stream"), await pay.locator(".tap").first().innerText());
    await until("the balance to drop", async () => (await balance(pay)) === before - SHOUT - fee(SHOUT), 10_000);
    check("charged the price plus 5% once reading began, to the shannon", (await balance(pay)) === before - SHOUT - fee(SHOUT), { before, after: await balance(pay) });
    await until("the caption to go", () => overlay.locator("#caption").isHidden(), 10_000, 100);
    check("the caption leaves when the reading ends", true);
  }

  // ---- 7c. A song request -------------------------------------------------------------------------
  step("7c. A song request, played on stream by the overlay's audio player");
  {
    const before = await balance(pay);
    const n0 = (await state(pay))!.taps.length;
    const fetched: Array<{ url: string; status: number }> = [];
    overlay.on("response", (r) => void (r.url().includes("/overlay/music/") && fetched.push({ url: r.url(), status: r.status() })));
    const overlayState = () => overlay.evaluate("window.crowdcueOverlay.state()") as Promise<{ playing: string | null; music: { available: boolean } }>;
    check("the overlay page says it can play songs", (await overlayState()).music.available === true);
    await card(pay, "song").click();
    const picker = pay.locator('.picker[data-picker="song"]');
    await picker.waitFor({ timeout: 5000 });
    const listed = await picker.innerText();
    check("a song request opens the streamer's list, with its terms, instead of tapping", (await picker.locator(".picker-song").count()) === 3 && listed.includes("Night drive") && listed.includes("Crowdcue test tones") && listed.includes("0:04") && listed.includes("You're charged only if yours starts playing on stream") && (await state(pay))!.taps.length === n0, listed);
    check("Request stays off until a song is picked", await picker.locator(".composer-send").isDisabled());
    const seen = (await pay.evaluate(`(() => { const r = document.querySelector('.picker[data-picker="song"]').getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: innerHeight, scrollY: Math.round(scrollY) }; })()`)) as { top: number; bottom: number; height: number; scrollY: number };
    check("the list scrolls fully into view, Request included", seen.top >= 0 && seen.bottom <= seen.height, JSON.stringify(seen));
    await picker.locator('[data-song="night-drive"]').click();
    const req = await picker.locator(".composer-send").innerText();
    check("picked: the song is marked, and Request shows the price with the hub's fee", req.includes("0.21") && !(await picker.locator(".composer-send").isDisabled()) && ((await picker.locator('[data-song="night-drive"]').getAttribute("class")) ?? "").includes("picked"), req);
    await shot(pay, "pay-song-picker");
    await picker.locator(".composer-send").click();
    check("the list closes once the request is sent", await picker.isHidden());
    await until("the overlay to show the song playing", async () => (await overlayState()).playing === "Night drive — Crowdcue test tones", 15_000, 50);
    check("the overlay page fetched the song from the agent, with its token, and is playing it", fetched.some((f) => f.url.includes("/overlay/music/song/night-drive?token=") && (f.status === 200 || f.status === 206)), fetched.map((f) => ({ ...f, url: f.url.replace(/token=[^&]+/, "token=…") })));
    await shot(overlay, "overlay-now-playing");
    await until("the tap to show as played", async () => (await state(pay))!.taps[0]?.phase === "fired", 30_000, 50);
    const row = await pay.locator(".tap").first().innerText();
    check("the activity list names the song and says it played on stream", (await pay.locator(".tap .tap-song").first().innerText()) === "♪ Night drive — Crowdcue test tones" && row.includes("Played on stream"), row);
    await until("the balance to drop", async () => (await balance(pay)) === before - SONG - fee(SONG), 10_000);
    check("charged the price plus 5% once the song was playing, to the shannon", (await balance(pay)) === before - SONG - fee(SONG), { before, after: await balance(pay) });
    await until("the song to end", async () => (await overlayState()).playing === null, 15_000, 100);
    check("the now-playing card leaves when the song ends", true);
  }

  // ---- 7d. The streamer's game ----------------------------------------------------------------------
  step("7d. A tap that drops slimes into the streamer's game");
  {
    const before = await balance(pay);
    const game = await streamerCtx.newPage();
    watch(game, "game");
    await game.goto(s.garden.url);
    await until("the game page to draw the garden", async () => (await game.evaluate("window.__garden() !== null")) === true, 10_000);
    const sent0 = s.garden.state().sent.slimes;
    await card(pay, "slimes").click();
    await until("the tap to show as fired", async () => (await state(pay))!.taps[0]?.effectId === "slimes" && (await state(pay))!.taps[0]?.phase === "fired", 30_000, 50);
    check("the game dropped three slimes before the tap fired", s.garden.state().sent.slimes === sent0 + 3, s.garden.state().sent);
    await until("the game page to show them", async () => ((await game.evaluate("window.__garden().slimes.length")) as number) >= 3, 5000, 50);
    check("the game's own page shows the slimes and who sent them", ((await game.evaluate("window.__garden().banner?.text ?? ''")) as string).includes("3 slimes from a viewer"));
    await game.waitForTimeout(900);
    await shot(game, "game-slimes");
    await until("the balance to drop", async () => (await balance(pay)) === before - SLIMES - fee(SLIMES), 10_000);
    check("charged the price plus 5% once the game said so, to the shannon", (await balance(pay)) === before - SLIMES - fee(SLIMES), { before, after: await balance(pay) });
    await game.close();
  }

  // ---- 8. A goal and a vote ---------------------------------------------------------------------
  step("8. The viewer pledges to a goal that is reached, then to a vote that falls short");
  {
    const agentPost = async (path: string, body?: unknown) =>
      (await fetch(`${s.agent.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${s.overlayToken}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).status;
    const goal = (id: string) => pay.locator(`.goal[data-goal="${id}"]`);
    const pledgesTo = async (id: string) => (await state(pay))!.taps.filter((t) => t.goalId === id);
    const overlayStatus = async () => (await overlay.locator("#goals .goal-status").allInnerTexts()).join(" | ");
    const amounts = { suggested: [(CKB / 10n).toString(), (CKB / 4n).toString()], minPledge: (CKB / 20n).toString(), maxPledge: CKB.toString(), durationMs: 600_000, mode: "refundable" };
    /** Presses the page's buttons: the option (a vote), the amount, Pledge. Returns ms from the press to "Held". */
    const pledge = async (id: string, amount: bigint, option?: string): Promise<number> => {
      const n = (await pledgesTo(id)).length;
      if (option) await goal(id).locator(`[data-option="${option}"]`).click();
      await goal(id).locator(`[data-amount="${amount}"]`).click();
      const at = Date.now();
      await goal(id).locator('[data-action="pledge"]').click();
      await until("the pledge to be held", async () => {
        const p = await pledgesTo(id);
        return p.length === n + 1 && p[0]!.phase === "held";
      }, 30_000, 20);
      return Date.now() - at;
    };

    // The agent keeps its journal between runs, so each run names its goals afresh.
    const GOAL_ID = `hatrain-${t0.toString(36)}`;
    const VOTE_ID = `nextgame-${t0.toString(36)}`;

    // A goal: 0.3 CKB for Hat rain, with Wave as its reward. The viewer pledges 0.1, then 0.25.
    const before = await balance(pay);
    const fired0 = s.vts.triggered.length;
    check("the streamer starts a goal", (await agentPost("/goals", { id: GOAL_ID, kind: "goal", title: "Hat rain", target: ((CKB * 3n) / 10n).toString(), options: [{ id: "go", label: "Hat rain" }], rewardEffectId: "wave", ...amounts })) === 201);
    await until("the goal on the pay page", async () => (await goal(GOAL_ID).count()) === 1, 15_000);
    check("an open goal is listed above any that have ended", (await pay.locator(".goal").first().getAttribute("data-goal")) === GOAL_ID, await pay.locator(".goal").evaluateAll((els) => els.map((e) => `${e.getAttribute("data-goal")}:${e.getAttribute("data-phase")}`)));
    await until("the goal on the overlay", async () => (await overlay.locator("#goals .goal").count()) === 1, 15_000);
    check("the pay page shows the goal and what it's for", /Hat rain/.test(await goal(GOAL_ID).innerText()) && /Wave fires/.test(await goal(GOAL_ID).innerText()), (await goal(GOAL_ID).innerText()).slice(0, 300));
    const pledgeToHeldMs = await pledge(GOAL_ID, CKB / 10n);
    const row = await goal(GOAL_ID).locator(".goal-pledge-row").first().innerText();
    check('the pledge shows as "Held"', /You: 0\.1 CKB/.test(row) && row.includes("Held"), row);
    check("the wallet says how much is held in goals", (await state(pay))!.heldInGoals === String(CKB / 10n + fee(CKB / 10n)) && (await pay.locator(".wallet").innerText()).includes("held in goals"), (await state(pay))!.heldInGoals);
    const heldAt = Date.now();
    await until("the page's goal total to count it", async () => /^0\.1 of 0\.3 CKB · 1 pledge$/.test((await goal(GOAL_ID).locator(".goal-numbers").innerText()).trim()), 10_000, 50);
    check("within 1.5 s the goal's total on the page counts the pledge", Date.now() - heldAt < 1500, { ms: Date.now() - heldAt });
    await until("the overlay's bar to move", async () => (await overlay.locator("#goals .goal-amount").first().innerText()).startsWith("0.1"), 10_000);
    check("the overlay's goal bar shows 0.1 of 0.3", (await overlay.locator("#goals .goal-amount").first().innerText()).includes("0.3"), await overlay.locator("#goals .goal-amount").first().innerText());
    // The card's entrance animation runs once; a card that keeps restarting it stays invisible on stream.
    await new Promise((r) => setTimeout(r, 1200));
    const look = await overlay.locator("#goals .goal").first().evaluate((e) => ({ opacity: getComputedStyle(e).opacity, running: e.getAnimations().filter((a) => a.playState === "running").length, top: Math.round(e.getBoundingClientRect().top) }));
    check("on the overlay, the open goal's card is fully shown, at the top of the screen", look.opacity === "1" && look.running === 0 && look.top < 60, look);
    await shot(pay, "pay-goal-held");
    await pledge(GOAL_ID, CKB / 4n);
    await until("the overlay's bar to fill", async () => (await overlay.locator("#goals .goal-amount").first().innerText()).startsWith("0.35"), 10_000);
    await shot(overlay, "overlay-goal");
    const closeAt = Date.now();
    check("the streamer closes it", (await agentPost(`/goals/${GOAL_ID}/close`)) === 202);
    await until("both pledges to be charged", async () => (await pledgesTo(GOAL_ID)).every((p) => p.phase === "fired"), 30_000, 20);
    const closeToChargedMs = Date.now() - closeAt;
    const rows = await goal(GOAL_ID).locator(".goal-pledge-row").allInnerTexts();
    check('both pledges say "Charged"', rows.length === 2 && rows.every((r) => r.includes("Charged")), rows);
    check("Wave, the reward, ran once in VTube Studio", s.vts.triggered.length === fired0 + 1 && s.vts.triggered.at(-1)?.name === "Wave", s.vts.triggered.slice(fired0).map((t) => t.name));
    const owed = CKB / 10n + fee(CKB / 10n) + CKB / 4n + fee(CKB / 4n);
    await until("the balance after the goal", async () => (await balance(pay)) === before - owed, 10_000);
    check("the wallet paid both pledges plus 5%, to the shannon", (await balance(pay)) === before - owed, { before, after: await balance(pay), owed });
    await until("the overlay to say it was reached", async () => (await overlayStatus()).includes("Reached! Wave fired"), 10_000);
    check("the overlay says it was reached and the reward fired", true);
    const overlayProof = await overlay.locator("#goals .goal-proof").first().getAttribute("data-url").catch(() => null);
    const overlayQr = await overlay.locator("#goals .goal-proof svg").first().getAttribute("aria-label").catch(() => null);
    check("the ended goal's card on the overlay has a code for its proof page", !!overlayProof && overlayProof.endsWith(`/goal/${GOAL_ID}`) && overlayQr === `QR code for ${overlayProof}`, { overlayProof, overlayQr });
    await shot(overlay, "overlay-goal-reached");
    await until("the page to check the goal's signed record", async () => (await goal(GOAL_ID).locator("[data-check]").count()) === 1, 20_000);
    const record = await goal(GOAL_ID).locator("[data-check]").innerText();
    check("the page checked the signed record: S signed it, H's count matches, both pledges are in it", record.includes("counted by the hub") && record.includes("your 2 pledges are in it"), record);
    await shot(pay, "pay-goal-charged");
    // "The record" opens the goal's public proof page, with this wallet's pledges named after the # (never sent to a server).
    const proofHref = await goal(GOAL_ID).locator('[data-link="proof"]').first().getAttribute("href");
    check("the record links to the goal's proof page, naming this wallet's pledges after the #", !!proofHref && proofHref.includes(`/goal/${GOAL_ID}#mine=0x`), proofHref);
    // The same page: locally the relay names itself "localhost" and the pay page "127.0.0.1", so compare the port and path.
    const samePage = (x: string | null, y: string | null) => !!x && !!y && new URL(x).port === new URL(y).port && new URL(x).pathname === new URL(y).pathname;
    check("the overlay's code opens the same proof page as the viewer's link", samePage(overlayProof, proofHref), { overlayProof, proofHref });
    // Opened where there is no wallet, as anyone would: the proof page checks the record in the browser.
    const proof = await streamerCtx.newPage();
    await proof.goto(proofHref!);
    await until("the proof page's verdict", async () => (await proof.locator("[data-verdict]").count()) === 1, 15_000);
    const proofSays = { verdict: await proof.locator("[data-verdict]").getAttribute("data-verdict"), checks: await proof.locator("[data-check]").evaluateAll((els) => els.map((e) => `${e.getAttribute("data-check")}=${e.getAttribute("data-ok")}`)), mine: await proof.locator("tr.is-mine").count() };
    check("the proof page, without a wallet, finds the record holds: all five checks pass and both pledges are marked as this wallet's", proofSays.verdict === "holds" && proofSays.checks.length === 5 && proofSays.checks.every((c) => c.endsWith("=true")) && proofSays.mine === 2, proofSays);
    await shot(proof, "proof-goal");
    await proof.close();

    // A vote with a minimum of 1 CKB. The viewer's 0.1 to Horror isn't enough, so nothing is picked.
    const beforeVote = await balance(pay);
    const fired1 = s.vts.triggered.length;
    check("the streamer starts a vote", (await agentPost("/goals", { id: VOTE_ID, kind: "vote", title: "Next game", target: CKB.toString(), options: [{ id: "cozy", label: "Cozy farm", emoji: "🌾", effectId: "cheer" }, { id: "horror", label: "Horror", emoji: "👻", effectId: "spin" }], ...amounts })) === 201);
    await until("the vote on the pay page", async () => (await goal(VOTE_ID).count()) === 1, 15_000);
    check("until an option is chosen, the vote's button asks for one", (await goal(VOTE_ID).locator('[data-action="pledge"]').innerText()).includes("Choose an option"));
    await goal(VOTE_ID).locator('[data-option="horror"]').click();
    check("the button names the option", (await goal(VOTE_ID).locator('[data-action="pledge"]').innerText()).includes("to Horror"), await goal(VOTE_ID).locator('[data-action="pledge"]').innerText());
    await pledge(VOTE_ID, CKB / 10n, "horror");
    await shot(pay, "pay-vote-held");
    check("the streamer closes it", (await agentPost(`/goals/${VOTE_ID}/close`)) === 202);
    await until("the pledge to end", async () => (await pledgesTo(VOTE_ID))[0]?.phase === "not_charged", 30_000, 20);
    const p = (await pledgesTo(VOTE_ID))[0]!;
    check("the pledge was released because no option reached the minimum", p.why?.kind === "pledge_released" && p.why.reason === "missed", p);
    const vrow = await goal(VOTE_ID).locator(".goal-pledge-row").first().innerText();
    check('the page says "Released, not charged" and why', vrow.includes("Released, not charged") && vrow.includes("reach its target"), vrow);
    await new Promise((r) => setTimeout(r, 500));
    check("the balance is unchanged and no effect ran", (await balance(pay)) === beforeVote && s.vts.triggered.length === fired1, { before: beforeVote, after: await balance(pay) });
    await until("the overlay to say so", async () => (await overlayStatus()).includes("No option reached the minimum"), 10_000);
    check("the overlay says no option reached the minimum and every pledge was released", true);
    await new Promise((r) => setTimeout(r, 1200));
    const cardsShown = await overlay.locator("#goals .goal").evaluateAll((els) => els.map((e) => ({ opacity: getComputedStyle(e).opacity, title: e.querySelector(".goal-title")?.textContent })));
    check("the ended vote's card is fully shown, and so is every other card on screen", cardsShown.some((c) => c.title === "Next game") && cardsShown.every((c) => c.opacity === "1"), cardsShown);
    await shot(overlay, "overlay-vote-missed");
    await until("the page to check the vote's signed record", async () => (await goal(VOTE_ID).locator("[data-check]").count()) === 1, 20_000);
    const vrecord = await goal(VOTE_ID).locator("[data-check]").innerText();
    check("the vote's signed record checks out too", vrecord.includes("counted by the hub") && vrecord.includes("your pledge is in it"), vrecord);
    await shot(pay, "pay-vote-released");
    check("nothing is left held in goals", (await state(pay))!.heldInGoals === "0", (await state(pay))!.heldInGoals);
    result.goal = { pledgeToHeldMs, closeToChargedMs };
  }

  // ---- 9. The watch proxy restarts --------------------------------------------------------------
  if (s.watch) {
    step("9. The watch proxy in front of W restarts mid-session");
    const before = s.watch.stats().forwarded;
    proxyDown = true;
    await s.stopWatchProxy();
    await until("the page to notice", async () => (await state(pay))!.protection === "offline", 30_000, 100);
    const banner = await pay.locator("[data-protection]").innerText();
    check("with the proxy gone, the page pauses paid taps and says why", banner.includes("paused") && (await card(pay, "wave").isDisabled()), banner);
    await shot(pay, "pay-protection-offline");
    const backAt = Date.now();
    await s.startWatchProxyAgain();
    await until("the page's node to make a new socket", async () => (await state(pay))!.protection === "ok", 60_000, 100);
    result.protectionBackMs = Date.now() - backAt;
    proxyDown = false;
    check("when it is back, the page restarts its node on a new socket, and taps resume", s.watch!.stats().sockets === 1 && (await card(pay, "wave").isEnabled()), { ...s.watch!.stats(), ms: result.protectionBackMs });
    const fired0 = (await state(pay))!.taps.filter((t) => t.phase === "fired").length;
    await card(pay, "cheer").click();
    await until("a tap on the new socket to fire", async () => (await state(pay))!.taps.filter((t) => t.phase === "fired").length === fired0 + 1, 30_000, 20);
    await until("W to hear about it", () => s.watch!.stats().forwarded > 0 && s.watch!.stats().queued === 0, 20_000);
    check("and W hears about the channel's new state again", s.watch!.stats().forwarded > 0 && s.watch!.stats().refused === 0, { before, after: s.watch!.stats() });
  }

  // ---- 10. A second tab, and coming back --------------------------------------------------------
  step("10. A second tab, then a reload");
  {
    const second = await viewerCtx.newPage();
    await second.goto(s.payUrl());
    await until("the second tab to decide", async () => ["blocked", "ready", "setup"].includes((await state(second))?.stage ?? ""), 60_000);
    const st = (await state(second))!;
    check("a second tab doesn't start a second wallet on the same data", st.stage === "blocked" && st.problem?.kind === "other_tab", st.problem);
    check("it says what to do", (await second.locator(".wallet-problem").innerText()).includes("another tab"));
    await shot(second, "pay-other-tab");

    // Moving the wallet to the second tab, then back. A page that is reloading has no state to read.
    const seen = (page: Page) => state(page).catch(() => null);
    const kept = await balance(pay);
    const take = second.locator('[data-action="take-tab"]');
    check("the second tab offers to use the wallet there instead", await take.isVisible(), await second.locator(".wallet-problem").innerText());
    const movedAt = Date.now();
    await take.click();
    await until("the first tab to let go", async () => (await seen(pay))?.problem?.kind === "moved_tab", 30_000, 50);
    await until("the second tab to run the wallet", async () => (await seen(second))?.stage === "ready" && (await seen(second))?.balance !== null, 90_000, 100);
    result.tabMoveMs = Date.now() - movedAt;
    check("one click moves the wallet to the second tab, with the same balance", (await balance(second)) === kept, { kept, there: await balance(second), ms: result.tabMoveMs });
    const movedText = await pay.locator(".wallet-problem").innerText();
    check("the first tab says where the wallet went and offers it back", movedText.includes("another tab") && (await pay.locator('[data-action="take-tab"]').isVisible()), movedText);
    await shot(pay, "pay-moved-tab");
    await until("the cards to be tappable in the second tab", async () => card(second, "wave").isEnabled(), 30_000);
    const firedThere = (await seen(second))!.taps.filter((t) => t.phase === "fired").length;
    await card(second, "wave").click();
    await until("a tap in the second tab to fire", async () => (await seen(second))!.taps.filter((t) => t.phase === "fired").length === firedThere + 1, 30_000, 20);
    check("taps fire from the second tab", true);
    await until("held taps to clear in the second tab", async () => (await seen(second))?.held === "0", 30_000);
    const left = await balance(second);
    const backAt = Date.now();
    await pay.locator('[data-action="take-tab"]').click();
    await until("the second tab to let go", async () => (await seen(second))?.problem?.kind === "moved_tab", 30_000, 50);
    await until("the first tab to run the wallet again", async () => (await seen(pay))?.stage === "ready" && (await seen(pay))?.balance !== null, 90_000, 100);
    result.tabBackMs = Date.now() - backAt;
    check("and one click brings it back, with the balance the second tab left", (await balance(pay)) === left, { left, back: await balance(pay), ms: result.tabBackMs });
    await second.close();

    const before = await balance(pay);
    const reloadAt = Date.now();
    await pay.reload();
    await stageIs(pay, "ready", 90_000);
    await until("the balance after the reload", async () => (await state(pay))!.balance !== null, 10_000);
    result.returningViewerReadyMs = Date.now() - reloadAt;
    check("after a reload the wallet is back with the same balance", (await balance(pay)) === before, { before, after: await balance(pay) });
    await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000);
    await card(pay, "cheer").click();
    await until("a tap after the reload to fire", async () => (await state(pay))!.taps[0]?.phase === "fired", 30_000, 20);
    check("and taps fire again", true);
    await pay.locator('[data-action="details"]').click();
    const sheet = await pay.locator(".sheet").innerText();
    check("the receipts from before the reload are still in this browser", /\d+ fired taps kept/.test(sheet), sheet.slice(0, 200));
    check(
      "the details show the channel and the transaction that opened it, how long a payment can stay locked, and who holds the money",
      /your channel with the hub/i.test(sheet) && /Opened by/.test(sheet) && /within a day at most/.test(sheet) && /Non-custodial in normal operation; force-closed balances are recovered by the operator's watchtower/.test(sheet),
      sheet.slice(Math.max(0, sheet.toLowerCase().indexOf("your channel")), Math.max(0, sheet.toLowerCase().indexOf("your channel")) + 400),
    );
    await shot(pay, "pay-details");
    await pay.keyboard.press("Escape");
  }

  // ---- 11. A phone-sized screen -----------------------------------------------------------------
  step("11. The same page on a phone-sized screen");
  {
    await pay.setViewportSize({ width: 390, height: 844 });
    await new Promise((r) => setTimeout(r, 300));
    const overflow = await pay.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check("nothing runs off the side", overflow <= 0, { overflow });
    await shot(pay, "pay-phone");
    await pay.setViewportSize({ width: 1280, height: 860 });
  }

  // ---- 12. Withdrawing --------------------------------------------------------------------------
  step("12. The viewer withdraws");
  {
    // The wallet shows a tap's effect on the channel a moment after the tap ends: read once nothing is held.
    await until("held taps to clear", async () => (await state(pay))!.held === "0", 30_000);
    const l1 = BigInt((await state(pay))!.l1!);
    const left = await balance(pay);
    const at = Date.now();
    await pay.locator('[data-action="withdraw"]').click();
    await stageIs(pay, "setup", CHAIN_MS);
    result.withdrawMs = Date.now() - at;
    await until("the money to arrive on the chain", async () => BigInt((await state(pay))!.l1 ?? "0") > l1, testnet ? CHAIN_MS : 60_000);
    result.withdrawOnChainMs = Date.now() - at;
    const back = BigInt((await state(pay))!.l1!) - l1;
    // Balance plus the 100 CKB deposit, less the closing transaction's fee.
    check("the balance and the deposit came back to the wallet's address", back > left + 100n * CKB - CKB / 100n && back <= left + 100n * CKB, { back, expectedAbout: left + 100n * CKB });
    const hubChannels = (await s.H.rpc.listChannels({ pubkey: (await state(pay))!.nodePubkey! })).filter((c) => c.state.state_name === "ChannelReady");
    check("the hub has no channel left with this wallet", hubChannels.length === 0);
    result.session = { opened: opened.toString(), returned: back.toString() };
  }

  step("13. Afterwards");
  check("the browser blocked nothing and no page threw", consoleProblems.length === 0, { consoleProblems, refusedWhileProxyDown });
  const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
  check("the agent logged no charged-without-fire and no fire-without-charge", anomalies.length === 0, anomalies);
} catch (e) {
  check("the run completed", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  for (const [i, p] of viewerCtx.pages().entries()) await p.screenshot({ path: join(OUT, `failure-${i}.png`) }).catch(() => undefined);
} finally {
  await viewerCtx.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await s.stop().catch(() => undefined);
}

const failed = checks.filter((c) => !c.ok);
result.checks = checks;
result.pass = failed.length === 0;
result.durationMs = Date.now() - t0;
const out = join(OUT, "browser-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
