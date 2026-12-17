/**
 * Records the demo video's raw footage against the hosted services: the always-on stage (a
 * stand-in streamer) in one browser, a new viewer's phone in another, both recorded by Playwright.
 * Nothing is staged: every tap is a real Fiber payment on CKB testnet through the hosted hub.
 *
 *   pnpm --filter @crowdcue/e2e exec tsx src/record-demo.ts <out dir>
 *
 * Writes <out dir>/stage.webm, <out dir>/phone.webm and <out dir>/events.json (each event's time in
 * ms from the moment both recordings started). tools/e2e/src/cut-demo.ts turns those into the video.
 * Needs the stage's node's dock key (CROWDCUE_DOCK_KEY, else .testnet/demo.env) to close the goal early.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GoalView } from "@crowdcue/protocol";
import { chromium, type Page } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const OUT = resolve(process.argv[2] ?? join(ROOT, ".video"));
const HUB = (process.env.CROWDCUE_HOSTED_URL ?? "https://hub-production-eded20a3.up.railway.app").replace(/\/$/, "");
const SLUG = process.env.CROWDCUE_HOSTED_SLUG ?? "demo";
const STREAMER = (process.env.CROWDCUE_STREAMER_URL ?? "https://streamer-production-8f3d64b3.up.railway.app").replace(/\/$/, "");
const STAGE = (process.env.CROWDCUE_STAGE_URL ?? "https://stage-production-c713218c.up.railway.app").replace(/\/$/, "");

function dockKey(): string {
  if (process.env.CROWDCUE_DOCK_KEY) return process.env.CROWDCUE_DOCK_KEY;
  const file = join(ROOT, ".testnet/demo.env");
  const m = existsSync(file) ? readFileSync(file, "utf8").match(/^CROWDCUE_DOCK_KEY=(.+)$/m) : null;
  if (!m) throw new Error("set CROWDCUE_DOCK_KEY");
  return m[1]!.trim();
}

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

interface Tap { phase: string; effectId: string; sponsored: boolean; goalId?: string }
const state = (page: Page) =>
  page.evaluate(() => {
    const st = (window as any).crowdcue.state;
    return {
      stage: st.stage as string, paused: (st.info?.paused ?? null) as string | null,
      balance: st.channel ? String(st.channel.balance) : null, budget: !!st.budget,
      left: (st.account?.sponsored?.left ?? 0) as number,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, sponsored: !!t.sponsored, ...(t.goalId ? { goalId: t.goalId } : {}) })) as Tap[],
    };
  });
const ended = (t?: Tap) => !!t && ["fired", "not_charged", "failed"].includes(t.phase);
const goals = async () => (await (await fetch(`${STREAMER}/goals`)).json()) as GoalView[];
const dock = async (path: string) => (await fetch(`${STREAMER}${path}`, { method: "POST", headers: { authorization: `Bearer ${dockKey()}` } })).status;

mkdirSync(OUT, { recursive: true });
const events: Array<{ at: number; what: string; detail?: unknown }> = [];
let t0 = 0;
const mark = (what: string, detail?: unknown) => {
  events.push({ at: Date.now() - t0, what, ...(detail === undefined ? {} : { detail }) });
  console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s  ${what}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

const browser = await chromium.launch();
const stageCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5, recordVideo: { dir: OUT, size: { width: 1920, height: 1080 } } });
const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, recordVideo: { dir: OUT, size: { width: 780, height: 1688 } } });
const stagePage = await stageCtx.newPage();
const phone = await phoneCtx.newPage();
t0 = Date.now();
let failed: string | null = null;
try {
  const cdp = await phoneCtx.newCDPSession(phone);
  await cdp.send("WebAuthn.enable", { enableUI: false } as never);
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } } as never);
  await phone.goto("about:blank");
  await stagePage.goto(STAGE);
  await until("the stage to be live", async () => (await stagePage.locator("#offline").isHidden()) && (await stagePage.locator("#qr").isVisible()), 30_000);
  mark("stage");
  await sleep(4000);

  const tap = async (effect: string) => {
    const n = (await state(phone)).taps.length;
    await phone.locator(`.card[data-effect="${effect}"]`).scrollIntoViewIfNeeded();
    await phone.locator(`.card[data-effect="${effect}"]`).click();
    await until(`the ${effect} tap to end`, async () => { const t = (await state(phone)).taps; return t.length > n && ended(t[0]); }, 60_000, 50);
    return (await state(phone)).taps[0]!;
  };

  // 1. A new viewer arrives from the stage's QR code.
  mark("open-pay");
  await phone.goto(`${HUB}/s/${SLUG}`);
  await until("the stream to show live", async () => (await state(phone)).paused === null, 60_000);
  await until("a free card", async () => (await phone.locator('.card[data-free="yes"]').count()) >= 1, 15_000);
  await sleep(2500);
  const free = await phone.locator('.card[data-free="yes"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-effect")!));
  const pick = (prefer: string[]) => prefer.find((p) => free.includes(p)) ?? free[0]!;

  // 2. The first tap: a passkey, a free tap, fired.
  const first = pick(["wave", "hat", "spin"]);
  mark("tap-first", { effect: first });
  const t1 = await tap(first);
  mark("tap-first-ended", t1);
  await sleep(3500);

  // 3. The stage's VTube Studio refuses the next hotkey: not charged.
  mark("refuse");
  await stagePage.locator("#refuse").click();
  await sleep(1500);
  const second = pick(["hat", "spin", "blush", "wave"]);
  mark("tap-refused", { effect: second });
  const t2 = await tap(second);
  mark("tap-refused-ended", t2);
  await sleep(4000);

  // 4. The rest of the free taps while the treasury opens the viewer's channel.
  const more = ["spin", "hat", "blush", "confetti", "tomato", "wave"].filter((e) => free.includes(e) && e !== first);
  for (let i = 0; i < 6 && (await state(phone)).left > 0 && (await state(phone)).stage !== "ready"; i++) {
    const e = more[i % Math.max(1, more.length)] ?? first;
    mark("tap-free", { effect: e });
    const t = await tap(e);
    mark("tap-free-ended", t);
    await sleep(3000);
  }
  mark("funding-wait");
  const funded = await until(
    "the funded wallet",
    async () => {
      // The treasury funds 5 channels per IP address a day; past that the page says so and never funds.
      if (await phone.getByText("can't set up more wallets").count()) return "limit" as const;
      const st = await state(phone);
      return st.stage === "ready" && st.balance !== null ? ("ready" as const) : null;
    },
    8 * 60_000,
    1000,
  );
  if (funded === "limit") throw new Error("the treasury's daily limit for this IP address is used up: record again after 00:00 UTC, or from another network");
  mark("funded", { balance: (await state(phone)).balance });
  await sleep(3000);

  // 5. A limit, then a paid tap from the viewer's own channel.
  const allow = phone.locator('[data-action="allow"]').first();
  await allow.scrollIntoViewIfNeeded();
  await sleep(1200);
  mark("allow");
  await allow.click();
  await until("the limit", async () => (await state(phone)).budget, 5000);
  await sleep(2000);
  for (let i = 0; i < 6 && (await state(phone)).left > 0; i++) await tap(more[i % Math.max(1, more.length)] ?? first);
  const paidEffect = pick(["headbang", "spin", "hat"]);
  const all = await phone.locator(".card[data-effect]").evaluateAll((els) => els.map((e) => e.getAttribute("data-effect")!));
  const paidId = all.includes("headbang") ? "headbang" : paidEffect;
  mark("tap-paid", { effect: paidId });
  const t3 = await tap(paidId);
  mark("tap-paid-ended", t3);
  await sleep(3500);

  // 6. The details: the channel, its funding transaction, who holds the money.
  const details = phone.locator('[data-action="details"]').first();
  await details.scrollIntoViewIfNeeded();
  await sleep(800);
  mark("details");
  await details.click();
  await sleep(1500);
  await phone.mouse.wheel(0, 500);
  await sleep(3500);
  await phone.mouse.wheel(0, 500);
  await sleep(3000);
  mark("details-done");
  await phone.locator('.sheet-back button[aria-label="Close"]').first().click().catch(() => phone.keyboard.press("Escape"));
  await until("the details closed", async () => (await phone.locator(".sheet-back").count()) === 0, 5000).catch(() => phone.keyboard.press("Escape"));
  await phone.evaluate(() => window.scrollTo({ top: 0 }));

  // 7. A refundable goal: the whole target pledged, closed, boss mode, charged.
  mark("goal-wait");
  const g = await until("an open goal with 90 s to run", async () => (await goals()).find((x) => x.phase === "open" && x.endsAt - Date.now() > 90_000), 10 * 60_000, 3000);
  const target = BigInt(g.target!);
  const box = phone.locator(`.goal[data-goal="${g.id}"]`);
  await until("the goal on the page", async () => (await box.count()) === 1, 30_000);
  await box.scrollIntoViewIfNeeded();
  await sleep(2500);
  mark("pledge", { goal: g.id, target: String(target) });
  await box.locator(`[data-amount="${target}"]`).click();
  await sleep(600);
  await box.locator('[data-action="pledge"]').click();
  await until("the pledge held", async () => (await state(phone)).taps.find((t) => t.goalId === g.id)?.phase === "held", 60_000, 100);
  mark("pledge-held");
  await sleep(5000);
  mark("goal-close");
  await dock(`/goals/${g.id}/close`);
  await until("the pledge charged", async () => (await state(phone)).taps.find((t) => t.goalId === g.id)?.phase === "fired", 60_000, 100);
  mark("goal-charged");
  await until("the signed record checked", async () => (await box.locator("[data-check]").count()) === 1, 60_000, 500).catch(() => undefined);
  await box.scrollIntoViewIfNeeded().catch(() => undefined);
  mark("goal-record");
  await sleep(6000);

  // 8. Withdraw to the wallet's own address.
  const withdraw = phone.locator('[data-action="withdraw"]').first();
  await withdraw.scrollIntoViewIfNeeded();
  await sleep(1200);
  mark("withdraw");
  await withdraw.click();
  await phone.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await until("the channel closed", async () => (await state(phone)).stage === "setup", 8 * 60_000, 1000);
  mark("withdrawn");
  await phone.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await sleep(6000);
  mark("end");
} catch (e) {
  failed = (e as Error).message;
  mark("error", failed);
} finally {
  const stageVideo = stagePage.video();
  const phoneVideo = phone.video();
  await stageCtx.close();
  await phoneCtx.close();
  if (stageVideo) renameSync(await stageVideo.path(), join(OUT, "stage.webm"));
  if (phoneVideo) renameSync(await phoneVideo.path(), join(OUT, "phone.webm"));
  writeFileSync(join(OUT, "events.json"), `${JSON.stringify({ recordedAt: new Date(t0).toISOString(), stage: STAGE, hub: HUB, slug: SLUG, error: failed, events }, null, 2)}\n`);
  await browser.close();
  console.log(failed ? `FAILED: ${failed}` : `Recorded to ${OUT}`);
  process.exit(failed ? 1 : 0);
}
