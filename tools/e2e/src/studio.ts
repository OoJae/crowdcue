/**
 * M5, the streamer's studio, end to end on the local devnet: the page the cue agent serves at
 * /studio/, in Chromium with a passkey (a virtual authenticator with PRF), while the devnet's
 * viewer node taps with real Fiber payments.
 *
 *   pnpm e2e:studio            (devnet B must be running: pnpm devnet:b:start)
 *
 *   1. Setup: a wrong code is refused; the right one plus a new passkey opens the studio.
 *   2. Signed in: the setup checks, staying signed in, signing out and back in with the passkey alone.
 *   3. Live: a tap shows charged; a goal started from the studio shows on the relay.
 *   4. Review: a message approved in the studio is read and charged; one skipped is released.
 *   5. Stream-safe hides names, messages and the dock link.
 *   6. The OBS dock: its link signs in alone, can approve, can't manage passkeys, and stops working
 *      when a new link is made.
 *   7. Effects: Fire test (one that fires, one that can't), then the editor: a new price that
 *      viewers pay and a stale one refused, an effect added and one removed, one a goal needs kept,
 *      a list that doesn't check out refused, the list kept over a restart, and back to the config.
 *   8. The fired log, a second passkey, and removing the first (its session ends).
 *   9. End stream: refused while a goal is open; a message still waiting is released; viewers'
 *      pages say the stream has ended; this stream's log; a restart stays ended; cash-out to a
 *      fresh address closes the streamer's channels on chain; Go live, a fresh channel, a tap fires.
 *
 * Writes docs/m5/studio-e2e.json and screenshots in docs/m5/.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { FIRED_LOG_HEADER } from "@crowdcue/agent";
import { addressOf, lockOf } from "@crowdcue/keys";
import type { StreamerInfo } from "@crowdcue/protocol";
import { RelayClient, type TapRecord, Viewer, memoryStore, openHubChannel, whyText } from "@crowdcue/viewer";
import { type Page, chromium } from "playwright";
import { CKB, ROOT, type Stack, onChainCkb, startStack, until } from "./stack.ts";

const verbose = process.argv.includes("--verbose");
const headed = process.argv.includes("--headed");
// CROWDCUE_SHOT_DIR and CROWDCUE_SHOT_SCALE: sharper screenshots elsewhere, e.g. for the demo film.
const OUT = process.env.CROWDCUE_SHOT_DIR ?? join(ROOT, "docs/m5");
const SHOT_SCALE = Number(process.env.CROWDCUE_SHOT_SCALE ?? 1);
mkdirSync(OUT, { recursive: true });

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  checks.push({ name, ok, ...(detail !== undefined ? { detail: typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n         ${checks.at(-1)!.detail}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);

const t0 = Date.now();
/** A port nothing listens on: the agent keeps it across the restart in step 7, so the studio page does too. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
/** The hub's CKB price, for the studio's "≈" figures. */
const PRICE = { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) };
const s: Stack = await startStack({ verbose, agentPort: await freePort(), ckbPrice: PRICE });
const { V, H } = s;
const relay = new RelayClient(s.relay.url);
const viewer = new Viewer({ rpc: V.rpc, relay, store: memoryStore() });
let info!: StreamerInfo;
const refresh = async () => (info = (await viewer.streamer(s.slug)).info);
// Passkeys need a domain name: localhost, not 127.0.0.1.
const agentUrl = s.agent.url.replace("127.0.0.1", "localhost");
const STUDIO = `${agentUrl}/studio/`;
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString() };

const browser = await chromium.launch({ headless: !headed });
const problems: string[] = [];
function watch(page: Page, who: string): void {
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    // Refusals the test asks for on purpose show as failed loads.
    if (/Failed to load resource: the server responded with a status of (400|401|403|404|409)/.test(m.text())) return;
    problems.push(`${who}: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => problems.push(`${who}: uncaught ${e.message}`));
}

interface Seen {
  stage: string;
  role: string | null;
  notice: { kind: string; text: string } | null;
  busy: string | null;
  owners: Array<{ label: string; publicKey: string }> | null;
  dockUrl: string | null;
  streamSafe: boolean;
  passkeys: boolean;
  live: { fired: number; notCharged: number; earned: string; review: number; taps: number; goals: Array<{ id: string; title: string; phase: string; result?: string }>; effects: Array<[string, string]>; hotkeys: string[] } | null;
  effects: { source: string; list: Array<[string, string]> } | null;
  effectIssues: string[] | null;
  tests: Record<string, { state: string; result?: { ok: boolean; ms?: number; reason?: string } }>;
  stream: { phase: string; startedAt: number; endedAt?: number; fired: number; notCharged: number; earned: string; viewers: number } | null;
  paused: string | null;
  cashout: { ownAddress: string | null; open: { channels: number; amount: string; inFlight: number }; last: { to: string; own: boolean; channels: Array<{ id: string; amount: string; state: string; tx: string | null }> } | null } | null;
}
const st = (page: Page): Promise<Seen | null> =>
  page.evaluate(`(() => {
    const s = window.studio && window.studio.state;
    if (!s) return null;
    return {
      stage: s.stage, role: s.role, notice: s.notice, busy: s.busy, owners: s.owners, dockUrl: s.dockUrl, streamSafe: s.streamSafe, passkeys: s.passkeys,
      live: s.live ? { fired: s.live.day.fired, notCharged: s.live.day.notCharged, earned: s.live.day.earned, review: s.live.review.length, taps: s.live.taps.length, goals: s.live.goals.map((g) => ({ id: g.id, title: g.title, phase: g.phase, result: g.result })), effects: s.live.effects.map((e) => [e.id, e.price]), hotkeys: ((s.live.overlay.vts && s.live.overlay.vts.hotkeys) || []).map((h) => h.name) } : null,
      effects: s.effects ? { source: s.effects.source, list: s.effects.effects.map((e) => [e.id, e.price]) } : null,
      effectIssues: s.effectIssues, tests: s.tests,
      stream: s.live ? s.live.stream : null, paused: s.live ? s.live.status.paused : null, cashout: s.cashout,
    };
  })()`) as Promise<Seen | null>;
const stageIs = (page: Page, stage: string, ms = 15_000) => until(`the studio to show ${stage}`, async () => ((await st(page))?.stage === stage ? true : null), ms, 50);
const shot = (page: Page, name: string) => page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });

/** A passkey authenticator with PRF in this page's browser context, as Touch ID or a password manager would be. */
async function withPasskeys(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false } as never);
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  } as never);
}

const pendingTaps: Array<Promise<TapRecord>> = [];
const say = (message: string, seen: TapRecord[] = []) => {
  const p = viewer.tap(info, "shout", (t) => void seen.push({ ...t }), { message });
  pendingTaps.push(p);
  return p;
};
/** VTube Studio runs a hotkey a few frames after it accepts it: wait for the stand-in to have run `name` since `from`. */
const ran = (name: string, from: number) => until(`VTube Studio to run ${name}`, () => (s.vts.triggered.slice(from).some((t) => t.name === name) ? true : null), 3000, 20).catch(() => false);
const reviewItem = (page: Page, text: string) => page.locator("[data-review]").filter({ hasText: text });

try {
  // ---- 0. A viewer that can pay ------------------------------------------------------------------
  step("0. The devnet's viewer node has a channel to the hub");
  if (!(await V.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) await V.rpc.connectPeer({ address: H.address });
  await openHubChannel(V.rpc, relay, (await relay.registerViewer(V.pubkey)).hub, { fundingAmount: 1000n * CKB });
  await until("the streamer to take taps", async () => (await refresh()).paused === null, 60_000);
  check("the streamer takes taps", info.paused === null);

  // ---- 1. Setup ----------------------------------------------------------------------------------
  step("1. Setting up the studio: the setup code once, and a passkey");
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: SHOT_SCALE });
  const page = await ctx.newPage();
  watch(page, "studio");
  await withPasskeys(page);
  const res = await page.goto(STUDIO);
  check("the agent serves the studio at /studio/", res?.status() === 200);
  check("the studio can't be framed, and sends no referrer", res?.headers()["x-frame-options"] === "DENY" && res?.headers()["referrer-policy"] === "no-referrer", res?.headers());
  await stageIs(page, "setup");
  check("a new studio asks to be set up, with passkeys on (localhost is a domain name)", (await st(page))?.passkeys === true);
  await shot(page, "studio-setup");

  await page.fill('[data-input="setup-code"]', "not-the-setup-code-0000");
  await page.fill('[data-input="device"]', "Test Mac");
  await page.click('[data-action="setup"]');
  await until("the wrong code to be refused", async () => (await st(page))?.notice ?? null, 15_000, 50);
  const refused = (await st(page))!;
  check("a wrong setup code is refused, in words", refused.stage === "setup" && refused.notice?.text === "That isn't this agent's setup code.", refused.notice);

  const setupAt = Date.now();
  await page.fill('[data-input="setup-code"]', ` ${s.overlayToken} `);
  await page.click('[data-action="setup"]');
  await until("the studio to open", async () => ((await st(page))?.live ? true : null), 20_000, 50);
  result.setupMs = Date.now() - setupAt;
  const opened = (await st(page))!;
  check("the right code and a new passkey open the studio, as its owner", opened.stage === "ready" && opened.role === "owner", { stage: opened.stage, role: opened.role });
  check("the setup code isn't kept in the browser", !(await page.evaluate(`JSON.stringify(Object.assign({}, localStorage))`) as string).includes(s.overlayToken));
  await until("the device list", async () => ((await st(page))?.owners?.length ? true : null), 10_000, 50);
  check("the passkey is listed under this device's name", (await st(page))!.owners!.map((o) => o.label).join() === "Test Mac", (await st(page))!.owners);

  // ---- 2. Signed in ------------------------------------------------------------------------------
  step("2. The setup checks, staying signed in, and signing in with the passkey alone");
  await until("the setup checks to go green", async () => ((await page.locator("[data-check].ok").count()) >= 4 ? true : null), 15_000, 100);
  const checkRows = JSON.parse((await page.evaluate(`JSON.stringify([...document.querySelectorAll("[data-check]")].map((e) => [e.getAttribute("data-check"), e.className, e.querySelector(".check-text").textContent]))`)) as string) as Array<[string, string, string]>;
  check("relay, hub channel, overlay and VTube Studio show connected", ["Relay", "Hub channel", "Overlay", "VTube Studio"].every((n) => checkRows.some(([name, cls]) => name === n && cls === "ok")), checkRows);
  check("the status pill says it takes effects", (await page.locator('[data-status="taking"]').count()) === 1);

  await page.reload();
  await stageIs(page, "ready");
  check("a reload stays signed in, with no passkey prompt", (await st(page))?.role === "owner");

  await page.click('[data-action="sign-out"]');
  await stageIs(page, "signin");
  check("signing out forgets this browser's session", !((await page.evaluate(`localStorage.getItem("crowdcue.studio.token.v1")`)) as string | null));
  const signInBody = page.waitForRequest((r) => r.url().endsWith("/studio/api/session") && r.method() === "POST");
  await page.click('[data-action="sign-in"]');
  await stageIs(page, "ready");
  check("the passkey alone signs in again (no setup code sent)", !(await signInBody).postData()?.includes("setupCode"));

  // ---- 3. Live: a tap, and a goal started here ---------------------------------------------------
  step("3. A tap shows charged; a goal started from the studio opens everywhere");
  const fired0 = (await st(page))!.live!.fired;
  const wave = await viewer.tap(info, "wave");
  check("the viewer's tap fired", wave.phase === "fired", wave.why);
  await until("the studio to show the tap charged", async () => ((await page.locator(`[data-tap="${wave.hash}"][data-state="settled"]`).count()) === 1 ? true : null), 10_000, 50);
  const afterWave = (await st(page))!.live!;
  check("the tap shows as fired and charged, and the 24 h count went up", afterWave.fired === fired0 + 1, { fired0, fired: afterWave.fired });
  check("the earnings tile counts its price", BigInt(afterWave.earned) >= BigInt(info.effects.find((e) => e.id === "wave")!.price), afterWave.earned);
  const dayUsd = page.locator('[data-usd="day"]');
  const dayUsdSays = { text: (await dayUsd.count()) ? await dayUsd.innerText() : null, title: (await dayUsd.count()) ? await dayUsd.getAttribute("title") : null };
  check("under it, about how many dollars that is, at the hub's dated price", /^≈ (\$[\d,]+\.\d\d|[\d.]+¢|under 0\.001¢)$/.test(dayUsdSays.text ?? "") && (dayUsdSays.title ?? "").includes("1 CKB ≈ $0.00124 on 17 Dec"), dayUsdSays);

  await page.click('[data-action="new-goal"]');
  await page.fill('[data-input="goal-title"]', "Studio hat rain");
  await page.fill('[data-input="goal-target"]', "0.5");
  await page.fill('[data-input="goal-minutes"]', "3");
  await page.click('[data-action="start-goal"]');
  const goal = await until("the goal to show open", async () => (await st(page))?.live?.goals.find((g) => g.title === "Studio hat rain" && g.phase === "open"), 10_000, 50);
  check("the goal form closes once the goal is open", (await page.locator('[data-form="goal"]').count()) === 0);
  const onRelay = await until("the relay to show the goal", async () => (await relay.goals(s.slug)).goals.find((g) => g.id === goal.id), 10_000, 50);
  check("viewers see it: the relay lists it with its target and reward", onRelay.target === (CKB / 2n).toString() && !!onRelay.reward, onRelay);

  // ---- 4. Review ---------------------------------------------------------------------------------
  step("4. Messages: approved in the studio is read and charged; skipped is released");
  const seenA: TapRecord[] = [];
  const said0 = s.overlay!.speech.said.length;
  const approvedTap = say("Hello from the studio test", seenA);
  await until("the message to wait in the studio", async () => ((await reviewItem(page, "Hello from the studio test").count()) === 1 ? true : null), 20_000, 50);
  check("the message waits under To approve, from an unnamed viewer", (await reviewItem(page, "Hello from the studio test").innerText()).includes("from a viewer"));
  check("nothing is read while it waits", s.overlay!.speech.said.length === said0);
  const waitingTap = page.locator("[data-tap]").filter({ hasText: "Hello from the studio test" }).first();
  await until("the taps list to show it", async () => ((await waitingTap.count()) ? true : null), 10_000, 50);
  check("the taps list says it waits for the streamer", (await waitingTap.innerText()).includes("Waiting for you to approve"), await waitingTap.innerText());
  await shot(page, "studio-live");
  await reviewItem(page, "Hello from the studio test").locator('[data-action="approve"]').click();
  const approved = await approvedTap;
  check("approved in the studio: read on stream and charged", approved.phase === "fired" && s.overlay!.speech.said.some((x) => x.text.includes("Hello from the studio test")), { phase: approved.phase, why: approved.why });
  await until("the review list to empty", async () => ((await st(page))?.live?.review === 0 ? true : null), 10_000, 50);

  // ---- 5. Stream-safe, then skip -----------------------------------------------------------------
  step("5. Stream-safe hides what viewers wrote; a skipped message isn't charged");
  await page.check('[data-input="stream-safe"]');
  const skippedTap = say("Please skip this one");
  await until("the second message to wait", async () => ((await st(page))?.live?.review === 1 ? true : null), 20_000, 50);
  const body = page.locator("[data-review-body]");
  check("stream-safe blurs a message until pointed at", (await body.getAttribute("class"))?.includes("masked") === true);
  check("stream-safe hides the dock link", (await page.inputValue('[data-input="dock-url"]')).startsWith("••••"));
  await page.locator("[data-review]").locator('[data-action="skip"]').click();
  const skipped = await skippedTap;
  check("skipped in the studio: released, not charged", skipped.phase === "not_charged" && skipped.why?.kind === "released" && skipped.why.reason === "skipped", skipped.why);
  await until("the studio to show it not charged", async () => ((await page.locator(`[data-tap="${skipped.hash}"][data-state="released"]`).count()) === 1 ? true : null), 10_000, 50);
  check("the taps list says why", (await page.locator(`[data-tap="${skipped.hash}"]`).innerText()).includes("You skipped it"));
  await page.uncheck('[data-input="stream-safe"]');
  await page.reload();
  await stageIs(page, "ready");
  check("stream-safe stays off after a reload, as it was left", (await st(page))?.streamSafe === false);

  // ---- 6. The OBS dock ---------------------------------------------------------------------------
  step("6. The OBS dock");
  const dockUrl = await until("the dock link", async () => (await st(page))?.dockUrl ?? null, 10_000, 50);
  check("the dock link is the studio's address with its key after #", dockUrl.startsWith(`${STUDIO}#dock=`), dockUrl);
  const dockKey = decodeURIComponent(dockUrl.split("#dock=")[1]!);
  const dockCtx = await browser.newContext({ viewport: { width: 380, height: 820 }, deviceScaleFactor: SHOT_SCALE });
  const dock = await dockCtx.newPage();
  watch(dock, "dock");
  await dock.goto(dockUrl);
  await stageIs(dock, "ready");
  check("the dock link signs in alone, as the dock", (await st(dock))?.role === "dock" && (await dock.locator('[data-view="dock"]').count()) === 1);
  check("the key leaves the dock's address bar", !dock.url().includes("dock="), dock.url());
  check("the dock has no device controls", (await dock.locator('[data-panel="devices"]').count()) === 0);
  const ownersByDock = await fetch(`${s.agent.url}/studio/api/owners`, { headers: { authorization: `Bearer ${dockKey}` } });
  check("the dock's key can't list or change passkeys", ownersByDock.status === 403, ownersByDock.status);
  await dock.reload();
  await stageIs(dock, "ready");
  check("the dock's own Refresh keeps it signed in", (await st(dock))?.role === "dock");

  const fromDock = say("Approved from the dock");
  await until("the message to wait in the dock", async () => ((await reviewItem(dock, "Approved from the dock").count()) === 1 ? true : null), 20_000, 50);
  await shot(dock, "studio-dock");
  await reviewItem(dock, "Approved from the dock").locator('[data-action="approve"]').click();
  check("approved from the dock: read and charged", (await fromDock).phase === "fired");

  await dock.locator('[data-goal] [data-action="cancel-goal"]').first().click();
  await until("the goal to end cancelled", async () => (await st(page))?.live?.goals.find((g) => g.id === goal.id && g.phase === "ended") ?? null, 15_000, 100);
  check("the dock can call a goal off: every pledge released", (await st(page))!.live!.goals.find((g) => g.id === goal.id)?.result === "cancelled");
  check("the studio says so", (await page.locator(`[data-goal="${goal.id}"] [data-goal-line]`).innerText()) === "Cancelled: every pledge released");

  const vtsBefore = s.vts.triggered.length;
  await dock.locator('[data-effect="wave"] [data-action="test-effect"]').click();
  const dockTest = await until("the dock's test to answer", async () => ((await st(dock))?.tests.wave?.state === "done" ? (await st(dock))!.tests.wave! : null), 15_000, 50);
  check("Test in the dock fires the effect on stream, with nothing charged", dockTest.result?.ok === true && (await ran("Wave", vtsBefore)), { test: dockTest, triggered: s.vts.triggered.slice(vtsBefore).map((t) => t.name) });

  await page.click('[data-action="new-dock"]');
  await until("a new dock link", async () => ((await st(page))?.dockUrl !== dockUrl ? true : null), 10_000, 50);
  await stageIs(dock, "dock_denied", 10_000);
  check("a new dock link stops the old one", (await st(dock))?.stage === "dock_denied");
  await dockCtx.close();

  // ---- 7. Effects: Fire test and the editor --------------------------------------------------------
  step("7. Fire test, and the effect editor applied live");
  const before7 = (await st(page))!.live!;
  const triggered0 = s.vts.triggered.length;
  await page.locator('[data-effect="wave"] [data-action="test-effect"]').click();
  const waveTest = await until("the wave test to answer", async () => ((await st(page))?.tests.wave?.state === "done" ? (await st(page))!.tests.wave! : null), 15_000, 50);
  result.testFireMs = waveTest.result?.ms;
  check("Test fires the effect on the overlay, which triggers the model's hotkey", waveTest.result?.ok === true && (await ran("Wave", triggered0)), waveTest);
  check("the studio says it fired, and how fast", /^Fired on the overlay in \d+ ms/.test(await page.locator('[data-effect="wave"] [data-test-line]').innerText()), await page.locator('[data-effect="wave"] [data-test-line]').innerText());
  const after7 = (await until("the live view to catch up", async () => (await st(page))?.live ?? null, 5000, 50));
  check("a test is no tap: nothing charged, nothing in the taps list", after7.fired === before7.fired && after7.taps === before7.taps, { before: [before7.fired, before7.taps], after: [after7.fired, after7.taps] });
  const triggered1 = s.vts.triggered.length;
  await page.locator('[data-effect="backflip"] [data-action="test-effect"]').click();
  await until("the backflip test to answer", async () => ((await st(page))?.tests.backflip?.state === "done" ? true : null), 15_000, 50);
  const flipLine = await page.locator('[data-effect="backflip"] [data-test-line]').innerText();
  check("an effect the model can't run says why, and nothing fires", flipLine === "Didn't fire: Your model has no such hotkey" && s.vts.triggered.length === triggered1, flipLine);

  await page.click('[data-action="edit-effects"]');
  await until("the editor to load", async () => ((await st(page))?.effects ? true : null), 10_000, 50);
  check("the editor opens on the config file's effects", (await st(page))!.effects!.source === "config" && (await page.locator("[data-ecard]").count()) === (await st(page))!.effects!.list.length);
  const card = (id: string) => page.locator(`[data-ecard="${id}"]`);
  const open = async (id: string) => {
    if ((await card(id).locator("details").getAttribute("open")) === null) await card(id).locator("summary").click();
  };
  // A list that doesn't check out is refused before anything is sent.
  await open("spin");
  await card("spin").locator('[data-input="effect-price"]').fill("a lot");
  let puts = 0;
  page.on("request", (r) => void (r.method() === "PUT" && r.url().endsWith("/studio/api/effects") && puts++));
  await page.click('[data-action="save-effects"]');
  await until("the problem to show", async () => ((await page.locator("[data-effect-issues]").count()) ? true : null), 5000, 50);
  check("a price that isn't a number is refused in words, and nothing is sent", (await page.locator("[data-effect-issues]").innerText()).includes("effect spin: the price is an amount of CKB, like 0.5") && puts === 0, await page.locator("[data-effect-issues]").innerText());
  await page.click('[data-action="discard-effects"]');

  // wave costs 0.3 now; Wink is new, on the Blush hotkey; tomato goes.
  await open("wave");
  await card("wave").locator('[data-input="effect-price"]').fill("0.3");
  await page.click('[data-action="add-effect"]');
  await card("new-effect").locator('[data-input="effect-name"]').fill("Wink");
  await card("wink").locator('[data-input="effect-emoji"]').fill("😉");
  await card("wink").locator('[data-input="effect-price"]').fill("0.05");
  await card("wink").locator('[data-input="effect-kind"]').selectOption("vts.hotkey");
  const offered = await card("wink").locator('[data-input="target-hotkey"] option').allInnerTexts();
  check("the hotkey picker offers the loaded model's hotkeys", ["Wave", "Hat", "Blush", "Spin"].every((h) => offered.includes(h)), offered);
  await card("wink").locator('[data-input="target-hotkey"]').selectOption({ label: "Blush" });
  await open("tomato");
  await card("tomato").locator('[data-action="remove-effect"]').click();
  await page.evaluate("window.scrollTo(0, 0)");
  await shot(page, "studio-editor");
  const oldInfo = info;
  await page.click('[data-action="save-effects"]');
  await until("the save", async () => ((await st(page))?.effects?.source === "studio" ? true : null), 10_000, 50);
  check("saved: the studio says so, and keeps the list over the config file", (await st(page))!.notice?.text === "Saved. The overlay and viewers' pages have the new effects now.", (await st(page))!.notice);
  await until("the relay to show the new list", async () => {
    const i = await refresh();
    return i.effects.some((e) => e.id === "wink") && !i.effects.some((e) => e.id === "tomato") ? i : null;
  }, 10_000, 100);
  check("viewers' pages get the new list at once: the new price, the new effect, the removed one gone", info.effects.find((e) => e.id === "wave")?.price === ((CKB * 3n) / 10n).toString() && info.effects.find((e) => e.id === "wink")?.price === (CKB / 20n).toString() && !info.effects.some((e) => e.id === "tomato"), info.effects.map((e) => [e.id, e.price]));

  const stale = await viewer.tap(oldInfo, "wave");
  check("a tap from a page that still shows the old price is refused, and costs nothing", stale.phase === "not_charged" && stale.why?.kind === "refused" && stale.why.error === "price_changed" && !stale.hash, stale.why);
  check("the viewer is told why", whyText(stale.why!) === "The streamer just changed this effect's price; check it and tap again", whyText(stale.why!));
  const removed = await viewer.tap(oldInfo, "tomato");
  check("a tap of the removed effect is refused: it no longer exists", removed.phase === "not_charged" && removed.why?.kind === "refused" && removed.why.error === "unknown_effect", removed.why);
  const repriced = await viewer.tap(info, "wave");
  check("a tap at the new price fires, and the viewer pays the new price", repriced.phase === "fired" && repriced.amount === ((CKB * 3n) / 10n).toString(), { phase: repriced.phase, amount: repriced.amount, why: repriced.why });
  const blush0 = s.vts.triggered.length;
  const wink = await viewer.tap(info, "wink");
  check("the new effect can be tapped at once, and runs its hotkey", wink.phase === "fired" && (await ran("Blush", blush0)), { phase: wink.phase, why: wink.why, ran: s.vts.triggered.slice(blush0).map((t) => t.name) });

  // An effect a goal still has to fire can't be removed.
  await page.click('[data-action="close-editor"]');
  await page.click('[data-action="new-goal"]');
  await page.fill('[data-input="goal-title"]', "Hat goal");
  await page.selectOption('[data-input="goal-reward"]', "hat");
  await page.click('[data-action="start-goal"]');
  const hatGoal = await until("the hat goal to open", async () => (await st(page))?.live?.goals.find((g) => g.title === "Hat goal" && g.phase === "open"), 10_000, 50);
  await page.click('[data-action="edit-effects"]');
  await open("hat");
  await card("hat").locator('[data-action="remove-effect"]').click();
  await page.click('[data-action="save-effects"]');
  await until("the refusal", async () => ((await st(page))?.notice?.kind === "bad" ? true : null), 10_000, 50);
  check("removing an effect an open goal will fire is refused, saying which goal", (await st(page))!.notice?.text === "“Hat” fires when “Hat goal” ends, so it can't be removed yet. End or call off that goal first.", (await st(page))!.notice);
  check("and nothing changed", (await refresh()).effects.some((e) => e.id === "hat"));
  await page.click('[data-action="discard-effects"]');
  await page.click('[data-action="close-editor"]');
  await page.locator(`[data-goal="${hatGoal.id}"] [data-action="cancel-goal"]`).click();
  await until("the hat goal to end", async () => (await st(page))?.live?.goals.find((g) => g.id === hatGoal.id && g.phase === "ended") ?? null, 15_000, 100);

  // The agent keeps the list over a restart.
  await s.crashAgent();
  await s.startAgentAgain();
  await until("the studio to reach the agent again", async () => ((await st(page))?.live && (await st(page))!.live!.effects.some(([id]) => id === "wink") && !(await page.locator('[data-banner="offline"]').count()) ? true : null), 30_000, 200);
  check("after a restart the agent still has the studio's list, and the studio stays signed in", (await st(page))!.stage === "ready" && (await st(page))!.live!.effects.find(([id]) => id === "wave")?.[1] === ((CKB * 3n) / 10n).toString() && !(await st(page))!.live!.effects.some(([id]) => id === "tomato"));
  await until("the relay to have the agent back", async () => ((await refresh()).paused === null && info.effects.some((e) => e.id === "wink") ? true : null), 60_000, 200);
  check("and so do viewers' pages", info.effects.find((e) => e.id === "wave")?.price === ((CKB * 3n) / 10n).toString());

  // Back to the config file's effects.
  await page.click('[data-action="edit-effects"]');
  await until("the editor to load", async () => ((await st(page))?.effects?.source === "studio" ? true : null), 10_000, 50);
  page.once("dialog", (d) => void d.accept());
  await page.click('[data-action="reset-effects"]');
  await until("the reset", async () => ((await st(page))?.effects?.source === "config" ? true : null), 10_000, 50);
  await until("the relay to show the config file's list", async () => ((await refresh()).effects.some((e) => e.id === "tomato") ? true : null), 10_000, 100);
  check("“Use the config file's” brings back its list, for viewers too", info.effects.find((e) => e.id === "wave")?.price === (CKB / 10n).toString() && !info.effects.some((e) => e.id === "wink"));
  await page.click('[data-action="close-editor"]');

  // ---- 8. Fired log and passkeys -----------------------------------------------------------------
  step("8. The fired log; a second passkey; removing the first ends its session");
  const [download] = await Promise.all([page.waitForEvent("download"), page.click('[data-action="fired-log"]')]);
  const csv = readFileSync((await download.path())!, "utf8");
  const lines = csv.trim().split("\n");
  check("the fired log downloads as CSV, one row per charged tap", lines[0] === FIRED_LOG_HEADER && lines.some((l) => l.includes(wave.hash!)) && lines.some((l) => l.includes(approved.hash!)), lines.slice(0, 4));
  check("a tap after a price change is logged at the price it was paid", lines.find((l) => l.includes(repriced.hash!))?.split(",")[3] === "0.3", lines.find((l) => l.includes(repriced.hash!)));
  check("a skipped message isn't in it", !csv.includes(skipped.hash!));
  check("the file is named for the streamer", download.suggestedFilename() === `crowdcue-${s.slug}-fired.csv`, download.suggestedFilename());

  await page.fill('form:has([data-action="add-passkey"]) input', "Second key");
  await page.click('[data-action="add-passkey"]');
  await until("two passkeys", async () => ((await st(page))?.owners?.length === 2 ? true : null), 15_000, 50);
  check("a second passkey is added without the setup code", (await st(page))!.owners!.map((o) => o.label).sort().join() === "Second key,Test Mac");

  await page.locator('[data-owner="Test Mac"] [data-action="remove-owner"]').click();
  await stageIs(page, "signin");
  check("removing the passkey this browser signed in with ends its session", (await st(page))?.notice?.text === "You were signed out. Sign in again.", (await st(page))?.notice);
  await page.click('[data-action="sign-in"]');
  await stageIs(page, "ready");
  const left = await until("the device list", async () => (await st(page))?.owners ?? null, 10_000, 50);
  check("the second passkey signs in; only it is left", left.map((o) => o.label).join() === "Second key", left);

  // ---- 9. End stream, cash out, go live ----------------------------------------------------------
  step("9. End stream, this stream's log, cash-out on chain, and live again");
  await page.click('[data-action="new-goal"]');
  await page.fill('[data-input="goal-title"]', "Last goal");
  await page.click('[data-action="start-goal"]');
  const lastGoal = await until("the last goal to open", async () => (await st(page))?.live?.goals.find((g) => g.title === "Last goal" && g.phase === "open"), 10_000, 50);
  const streamPanel = page.locator('[data-panel="stream"]');
  check("End stream waits for an open goal: the button is off, and says which goal", (await page.locator('[data-action="end-stream"]').isDisabled()) && (await streamPanel.innerText()).includes("Close or call off “Last goal” first"), await streamPanel.innerText());
  const endByApi = await fetch(`${s.agent.url}/studio/api/stream/end`, { method: "POST", headers: { authorization: `Bearer ${await page.evaluate("localStorage.getItem('crowdcue.studio.token.v1')")}` } });
  check("and the agent refuses it too", endByApi.status === 409 && ((await endByApi.json()) as { error: string }).error === "goal_open");
  await page.locator(`[data-goal="${lastGoal.id}"] [data-action="cancel-goal"]`).click();
  await until("the last goal to end", async () => (await st(page))?.live?.goals.find((g) => g.id === lastGoal.id && g.phase === "ended") ?? null, 15_000, 100);

  const stillWaiting: TapRecord[] = [];
  const waitingAtEnd = say("Still waiting at the end", stillWaiting);
  await until("the message to wait", async () => ((await reviewItem(page, "Still waiting at the end").count()) === 1 ? true : null), 20_000, 50);
  const hubChannelsBefore = (await H.rpc.listChannels({ pubkey: s.S.pubkey })).length;
  await page.click('[data-action="end-stream"]');
  check("End stream asks first, saying what happens to taps", (await page.locator('[data-confirm="end-stream"]').innerText()).includes("the ones still waiting are released, not charged"));
  await page.click('[data-action="confirm-end-stream"]');
  await until("the stream to end", async () => ((await st(page))?.stream?.phase === "ended" ? true : null), 15_000, 50);
  const atEnd = await waitingAtEnd;
  check("a message still waiting for approval is released, not charged", atEnd.phase === "not_charged" && atEnd.why?.kind === "released" && atEnd.why.reason === "draining", atEnd.why);
  check("the studio says the stream ended", (await page.locator('[data-status="ended"]').innerText()).includes("Stream ended") && (await streamPanel.getAttribute("data-phase")) === "ended");
  await until("the relay to say so", async () => ((await refresh()).paused === "ended" ? true : null), 10_000, 100);
  check("viewers' pages say the stream has ended", whyText({ kind: "refused", error: "paused", paused: info.paused! }) === "The stream has ended");
  const late = await viewer.tap(info, "wave");
  check("a tap after the end is refused before any payment", late.phase === "not_charged" && late.why?.kind === "refused" && late.why.paused === "ended", late.why);
  const ended = (await st(page))!;
  check("this stream's summary counts what it charged", ended.stream!.fired === ended.live!.fired && ended.stream!.earned === ended.live!.earned && ended.stream!.viewers === 1 && ended.stream!.endedAt! >= ended.stream!.startedAt, ended.stream);
  check("no new goal can start until Go live", (await page.locator('[data-action="new-goal"]').count()) === 0);

  const [streamLog] = await Promise.all([page.waitForEvent("download"), page.click('[data-action="stream-log"]')]);
  const streamLines = readFileSync((await streamLog.path())!, "utf8").trim().split("\n");
  check("this stream's log has one row per tap it charged", streamLines[0] === FIRED_LOG_HEADER && streamLines.length - 1 === ended.stream!.fired && streamLines.some((l) => l.includes(repriced.hash!)), { rows: streamLines.length - 1, fired: ended.stream!.fired });
  check("named for the streamer and the day", streamLog.suggestedFilename() === `crowdcue-${s.slug}-${new Date(ended.stream!.startedAt).toISOString().slice(0, 10)}.csv`, streamLog.suggestedFilename());

  // A restart doesn't go live by itself, and the hub opens nothing for an ended stream.
  await s.crashAgent();
  await s.startAgentAgain();
  await until("the studio to reach the agent again", async () => ((await st(page))?.live && !(await page.locator('[data-banner="offline"]').count()) ? true : null), 30_000, 200);
  await until("the relay to have the agent back", async () => ((await refresh().catch(() => null))?.paused === "ended" ? true : null), 30_000, 200).catch(() => null);
  check("after a restart the stream is still ended, for the studio and for viewers", (await st(page))?.stream?.phase === "ended" && (await refresh()).paused === "ended", { studio: (await st(page))?.stream?.phase, relay: info.paused });
  check("and the hub opened no channel meanwhile", (await H.rpc.listChannels({ pubkey: s.S.pubkey })).length === hubChannelsBefore);

  // Cash out to an address the test just made.
  const freshLock = lockOf(randomBytes(32));
  const fresh = addressOf(freshLock, "dev");
  const cash = await until("the cash-out panel", async () => ((await st(page))?.cashout?.open.channels ? (await st(page))!.cashout! : null), 15_000, 100);
  const takings = BigInt(cash.open.amount);
  const channelsToClose = cash.open.channels;
  const cashUsd = await until("the cash-out's dollars", async () => ((await page.locator('[data-usd="cashout"]').count()) ? await page.locator('[data-usd="cashout"]').innerText() : null), 10_000, 100).catch(() => null);
  check("the cash-out says about how many dollars the channels hold", !!cashUsd && cashUsd.startsWith("≈ "), cashUsd);
  const own = (await s.S.rpc.nodeInfo()).default_funding_lock_script;
  check("the cash-out offers the node's own address", cash.ownAddress === addressOf(own as never, "dev"), cash.ownAddress);
  await shot(page, "studio-stream-ended");
  await page.click('[data-input="cashout-other"]');
  await page.fill('[data-input="cashout-to"]', addressOf(freshLock, "mainnet"));
  await page.click('[data-action="cash-out"]');
  await until("the refusal", async () => ((await st(page))?.notice?.kind === "bad" ? true : null), 10_000, 50);
  check("a mainnet address is refused on a test network", (await st(page))!.notice?.text === "That's a mainnet address, and this node is on a test network.", (await st(page))!.notice);
  await page.fill('[data-input="cashout-to"]', fresh);
  const cashT0 = Date.now();
  await page.click('[data-action="cash-out"]');
  await until("the cash-out to start", async () => ((await st(page))?.cashout?.last ? true : null), 15_000, 50);
  const started = (await st(page))!.cashout!.last!;
  check("cash-out closes every channel from the hub, to the address given", started.to === fresh && !started.own && started.channels.length === channelsToClose && started.channels.every((c) => c.state !== "failed"), started);
  const onChain = await until("the takings on chain at the fresh address", async () => {
    const got = await onChainCkb(freshLock.args);
    return got > 0n ? got : null;
  }, 90_000, 500);
  result.cashout = { channels: channelsToClose, takings: takings.toString(), onChain: onChain.toString(), ms: Date.now() - cashT0 };
  // Each channel returns what the streamer took on it plus the 100 CKB their node put in to accept it, less its share of the fee.
  const reserve = BigInt(channelsToClose) * 100n * CKB;
  check("on chain: the takings plus the CKB the node put in to accept each channel, less a fee under 0.01 CKB", onChain <= takings + reserve && onChain > takings + reserve - CKB / 100n, { onChain, takings, reserve });
  await until("the studio to show the channels closed", async () => ((await st(page))?.cashout?.last?.channels.every((c) => c.state === "closed") ? true : null), 60_000, 500);
  check("the studio shows each close on chain with its transaction", (await page.locator('[data-cashout-channel="closed"]').count()) === channelsToClose && (await page.locator("[data-cashout-tx]").count()) === channelsToClose);
  await shot(page, "studio-cashout");

  // Go live: the hub opens a fresh channel to the streamer's node, and taps fire again.
  await page.click('[data-action="go-live"]');
  await until("the studio to be live", async () => ((await st(page))?.stream?.phase === "live" ? true : null), 10_000, 50);
  check("Go live starts a new stream, its counts from zero", (await st(page))!.stream!.fired === 0 && (await st(page))!.stream!.earned === "0");
  const reopenT0 = Date.now();
  await until("viewers to be able to tap again", async () => ((await refresh()).paused === null ? true : null), 120_000, 500);
  result.reopenMs = Date.now() - reopenT0;
  const afresh = await viewer.tap(info, "wave");
  check("after Go live the hub opens a fresh channel and a tap fires", afresh.phase === "fired", { phase: afresh.phase, why: afresh.why, reopenMs: result.reopenMs });
  await until("the new stream to count it", async () => ((await st(page))?.stream?.fired === 1 ? true : null), 10_000, 100);
  check("the new stream counts it", (await st(page))!.stream!.fired === 1);

  check("no errors in the studio's or the dock's console", problems.length === 0, problems);
  await ctx.close();
} catch (e) {
  check("the run finished", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  for (const [i, c] of browser.contexts().entries()) for (const [j, p] of c.pages().entries()) await p.screenshot({ path: join(OUT, `studio-failure-${i}-${j}.png`) }).catch(() => undefined);
} finally {
  await Promise.allSettled(pendingTaps);
  await browser.close();
  await s.stop();
}

const failed = checks.filter((c) => !c.ok);
result.finishedAt = new Date().toISOString();
result.checks = checks;
writeFileSync(join(OUT, "studio-e2e.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
process.exit(failed.length ? 1 : 0);
