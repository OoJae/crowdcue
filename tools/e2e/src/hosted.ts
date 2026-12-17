/**
 * A new viewer's path on the hosted services, on CKB testnet: nothing local but two browser pages.
 *
 *   pnpm e2e:hosted
 *
 * One headless page loads the streamer's OBS overlay (on-screen alerts only, no VTube Studio). A
 * fresh phone profile with a passkey that can hold a wallet (Chromium's virtual authenticator, with
 * PRF) opens the hosted pay page, then:
 *   1. its first tap makes the passkey, and the effect fires free on the overlay;
 *   2. the operator's treasury funds the viewer's channel (real testnet blocks);
 *   3. the viewer sets a limit, uses the rest of the free taps, and a paid tap fires, charged from
 *      the viewer's own channel;
 *   4. the viewer withdraws to the treasury's own address, so the test CKB goes back to the pool.
 *
 * Variables (defaults: the hosted hub and S0):
 *   CROWDCUE_HOSTED_URL      the relay, e.g. https://hub-production-eded20a3.up.railway.app
 *   CROWDCUE_HOSTED_SLUG     the streamer's slug (oojae)
 *   CROWDCUE_STREAMER_URL    the streamer's node, where its overlay and /health are served
 *   CROWDCUE_OVERLAY_TOKEN   the streamer's overlay token; read from .testnet/s0.env when unset
 *   CROWDCUE_HOSTED_RECORD   the record's name (hosted)
 *   CROWDCUE_STAGE_URL       a stage (tools/stage) already connected as the streamer's overlay: the
 *                            run opens no overlay of its own, and checks the stage's record instead
 * Writes docs/m6/<record>.json and screenshots in docs/m6/<record>/.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { addressOf, type AnyScript } from "@crowdcue/keys";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const OUT = join(ROOT, "docs/m6");
const RECORD = process.env.CROWDCUE_HOSTED_RECORD ?? "hosted";
if (!/^[a-z0-9-]+$/.test(RECORD)) throw new Error("CROWDCUE_HOSTED_RECORD: a-z, 0-9 and -");
const SHOTS = join(OUT, RECORD);
const HUB = (process.env.CROWDCUE_HOSTED_URL ?? "https://hub-production-eded20a3.up.railway.app").replace(/\/$/, "");
const SLUG = process.env.CROWDCUE_HOSTED_SLUG ?? "oojae";
const STREAMER = (process.env.CROWDCUE_STREAMER_URL ?? "https://fnn-production-b723404e.up.railway.app").replace(/\/$/, "");
const STAGE = process.env.CROWDCUE_STAGE_URL?.replace(/\/$/, "") ?? null;
const CKB = 100_000_000n;
const TESTNET_RPC = "https://testnet.ckbapp.dev/";

function overlayToken(): string {
  if (process.env.CROWDCUE_OVERLAY_TOKEN) return process.env.CROWDCUE_OVERLAY_TOKEN;
  const file = join(ROOT, ".testnet/s0.env");
  const m = existsSync(file) ? readFileSync(file, "utf8").match(/^CROWDCUE_OVERLAY_TOKEN=(.+)$/m) : null;
  if (!m) throw new Error("set CROWDCUE_OVERLAY_TOKEN (the streamer's overlay token)");
  return m[1]!.trim();
}

interface Check { name: string; ok: boolean; detail?: unknown }
const result: {
  startedAt: string; chain: "testnet"; relay: string; streamer: string; checks: Check[];
  timings: Record<string, number>; effects?: unknown; paidTap?: unknown; withdrawal?: unknown; error?: string; durationMs?: number; pass?: boolean;
} = { startedAt: new Date().toISOString(), chain: "testnet", relay: HUB, streamer: SLUG, checks: [], timings: {} };
const check = (name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${!ok && detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, fn: () => Promise<boolean>, ms: number, every = 250): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      /* not yet */
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

async function onChain(lock: AnyScript): Promise<bigint> {
  const res = await fetch(TESTNET_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params: [{ script: lock, script_type: "lock" }] }),
  });
  return BigInt(((await res.json()) as { result: { capacity: string } }).result.capacity);
}
const streamerHealth = async () => (await (await fetch(`${STREAMER}/health`)).json()) as { overlay: { connected: boolean }; status: { paused: string | null } };

interface Tap { phase: string; effectId: string; sponsored: boolean }
interface Seen { stage: string; paused: string | null; keys: { source: string | null }; account: { sponsored: { left: number } | null } | null; balance: string | null; budget: unknown; taps: Tap[]; problem: unknown }
const state = (page: Page): Promise<Seen> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue.state;
    return {
      stage: st.stage, paused: st.info?.paused ?? null, keys: { source: st.keys.source }, account: st.account,
      balance: st.channel ? String(st.channel.balance) : null, budget: st.budget ? { limit: String(st.budget.limit), spent: String(st.budget.spent) } : null,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, sponsored: !!t.sponsored })), problem: st.problem,
    };
  });
const ended = (t?: Tap) => !!t && ["fired", "not_charged", "failed"].includes(t.phase);
/** Taps an effect and waits for that tap to end (newest first in the page's list). */
async function tap(page: Page, effect: string): Promise<{ tap: Tap; ms: number }> {
  const n = (await state(page)).taps.length;
  const at = Date.now();
  await page.locator(`.card[data-effect="${effect}"]`).click();
  await until(`the ${effect} tap to end`, async () => { const t = (await state(page)).taps; return t.length > n && ended(t[0]); }, 60_000, 50);
  return { tap: (await state(page)).taps[0]!, ms: Date.now() - at };
}

const t0 = Date.now();
mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch();
try {
  const health = (await (await fetch(`${HUB}/api/health`)).json()) as { treasury: { lock: AnyScript } | null; sponsor: { enabled: boolean } };
  if (!health.treasury || !health.sponsor.enabled) throw new Error("this run needs the relay's free taps and treasury switched on");
  const treasuryLock = health.treasury.lock;

  // The streamer's overlay, as OBS loads it; or the stage, which is already connected as the overlay.
  const overlay = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
  await overlay.goto(STAGE ?? `${STREAMER}/overlay/?token=${encodeURIComponent(overlayToken())}`);
  await until("the overlay to reach the streamer's agent", async () => (await streamerHealth()).overlay.connected, 30_000);
  await until("the stream to be on air", async () => (await streamerHealth()).status.paused === null, 30_000);
  check("the streamer's overlay is connected and the stream is on air", true);

  // A phone that has never seen the page.
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pay = await ctx.newPage();
  const cdp = await ctx.newCDPSession(pay);
  await cdp.send("WebAuthn.enable", { enableUI: false } as never);
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  } as never);
  const arrive = Date.now();
  await pay.goto(`${HUB}/s/${SLUG}`);
  await until("the sign-in stage", async () => (await state(pay)).stage === "signin", 30_000);
  await until("the stream to show live", async () => (await state(pay)).paused === null, 60_000);
  await until("a card marked free", async () => (await pay.locator('.card[data-free="yes"]').count()) >= 1, 15_000).catch(() => undefined);
  result.timings.pageToEffectsMs = Date.now() - arrive;
  const cards = await pay.locator(".card[data-effect]").evaluateAll((els) => els.map((e) => ({ id: e.getAttribute("data-effect")!, free: e.getAttribute("data-free") === "yes" })));
  result.effects = cards;
  const free = cards.find((c) => c.free);
  check("the pay page shows the streamer's effects, live, with at least one free for a new viewer", !!free, cards);
  if (!free) throw new Error("no effect is free for a new viewer");
  await pay.screenshot({ path: join(SHOTS, "pay-arrive.png") });

  // 1. The first tap.
  const first = await tap(pay, free.id);
  result.timings.firstTapToFiredMs = first.ms;
  result.timings.pageToFirstFireMs = Date.now() - arrive;
  check("the first tap fired, free", first.tap.phase === "fired" && first.tap.sponsored, first.tap);
  check("the wallet's keys came from the passkey", (await state(pay)).keys.source === "passkey", (await state(pay)).keys);
  if (STAGE) {
    const onStage = async () => ((await (await fetch(`${STAGE}/api/state`)).json()) as { taps: Array<{ effectId: string; outcome: string }> }).taps[0];
    await until("the tap on the stage", async () => (await onStage())?.effectId === free.id, 10_000).catch(() => undefined);
    const t = await onStage();
    check("the stage ran the effect and acked it, so the tap was charged only because it fired", t?.effectId === free.id && t.outcome === "fired", t);
    await sleep(400);
  } else {
    await until("the alert on the overlay", async () => (await overlay.locator(".alert").count()) >= 1, 5000).catch(() => undefined);
    check("the overlay showed the alert", (await overlay.locator(".alert").count()) >= 1);
  }
  await overlay.screenshot({ path: join(SHOTS, "overlay-alert.png") });
  await pay.screenshot({ path: join(SHOTS, "pay-first-tap.png") });

  // 2. The treasury funds the channel.
  const openFrom = Date.now();
  await until("the funded wallet", async () => (await state(pay)).stage === "ready", 8 * 60_000, 1000);
  result.timings.fundedOpenMs = Date.now() - openFrom;
  result.timings.pageToFundedWalletMs = Date.now() - arrive;
  await until("the balance", async () => (await state(pay)).balance !== null, 15_000);
  const opened = BigInt((await state(pay)).balance!);
  check("the treasury funded the viewer's channel, which holds the funding less the 100 CKB deposit", opened > 0n, { balance: String(opened) });

  // 3. A limit, the rest of the free taps, then a paid tap.
  const allow = pay.locator('[data-action="allow"]').first();
  await allow.scrollIntoViewIfNeeded();
  await allow.click();
  await until("the limit", async () => (await state(pay)).budget !== null, 5000);
  check("the viewer set a limit", true, (await state(pay)).budget);
  let freeFired = 1;
  for (let i = 0; i < 10 && ((await state(pay)).account?.sponsored?.left ?? 0) > 0; i++) {
    if ((await tap(pay, free.id)).tap.sponsored) freeFired++;
    await sleep(1200);
  }
  check("every free tap fired", ((await state(pay)).account?.sponsored?.left ?? 0) === 0, { freeFired });
  const before = BigInt((await state(pay)).balance!);
  const paid = await tap(pay, free.id);
  result.timings.paidTapToFiredMs = paid.ms;
  check("a paid tap fired, charged from the viewer's own channel", paid.tap.phase === "fired" && !paid.tap.sponsored, paid.tap);
  await until("the balance to drop", async () => BigInt((await state(pay)).balance!) < before, 15_000).catch(() => undefined);
  const after = BigInt((await state(pay)).balance!);
  result.paidTap = { effect: free.id, before: String(before), after: String(after), charged: String(before - after), freeTapsFired: freeFired };
  check("the channel paid for it", after < before, result.paidTap);
  await pay.screenshot({ path: join(SHOTS, "pay-paid-tap.png") });

  // 4. Withdraw to the treasury's address.
  const to = addressOf(treasuryLock, "testnet");
  const left = BigInt((await state(pay)).balance!);
  const t1 = await onChain(treasuryLock);
  const wFrom = Date.now();
  await pay.locator('[data-action="withdraw-elsewhere"]').scrollIntoViewIfNeeded();
  await pay.locator('[data-action="withdraw-elsewhere"]').click();
  await pay.locator(".withdraw-to input").fill(to);
  await pay.locator('[data-action="withdraw-to"]').click();
  await until("the channel to close", async () => (await state(pay)).stage === "setup", 8 * 60_000, 1000);
  result.timings.withdrawClosedMs = Date.now() - wFrom;
  await until("the money at the treasury", async () => (await onChain(treasuryLock)) > t1, 8 * 60_000, 3000).catch(() => undefined);
  result.timings.withdrawOnChainMs = Date.now() - wFrom;
  const moved = (await onChain(treasuryLock)) - t1;
  result.withdrawal = { channelLeft: String(left), arrived: String(moved) };
  check("the balance and the deposit reached the address given", moved > left + 100n * CKB - CKB / 100n && moved <= left + 100n * CKB, result.withdrawal);
  await pay.screenshot({ path: join(SHOTS, "pay-withdrawn.png") });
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
