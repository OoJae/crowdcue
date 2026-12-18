/**
 * Records the demo film's footage against the hosted services, at film quality: the always-on stage
 * and a new viewer's phone, each as a high-bitrate H.264 file from Chromium's screencast, plus sharp
 * stills (stage at 2x, phone at 3x) at every moment the film cuts to. Every tap is a real Fiber
 * payment on CKB testnet through the hosted hub, as in record-demo.ts, with a missed goal added.
 *
 *   pnpm --filter @crowdcue/e2e exec tsx src/film-capture.ts <out dir>
 *
 * Writes <out>/stage.mp4, <out>/phone.mp4, <out>/stills/*.png and <out>/events.json (each event's
 * time in seconds from the first frame of both videos). Needs the stage node's dock key
 * (CROWDCUE_DOCK_KEY, else .testnet/demo.env) to close the reached goal early; never printed.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GoalView } from "@crowdcue/protocol";
import { chromium, type BrowserContext, type Page } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const OUT = resolve(process.argv[2] ?? join(ROOT, "film/captures/live"));
const HUB = "https://crowdcue.up.railway.app";
const SLUG = "demo";
const STREAMER = "https://streamer-production-8f3d64b3.up.railway.app";
const STAGE = "https://crowdcue-stage.up.railway.app";
const FPS = 30;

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

/** A page's screencast, written at a steady frame rate (the latest frame, repeated) into ffmpeg. */
class Recorder {
  private latest: Buffer | null = null;
  private ff: ChildProcessWithoutNullStreams | null = null;
  private timer: NodeJS.Timeout | null = null;
  private written = 0;
  constructor(private page: Page, private ctx: BrowserContext, private file: string, private max: { w: number; h: number }) {}
  private looping = false;
  private loop: Promise<void> | null = null;
  async start() {
    // Chromium's headless screencast sends frames at CSS-pixel size whatever the device scale, so
    // grab real screenshots back to back instead: device pixels at 17-30 a second.
    this.looping = true;
    this.loop = (async () => {
      while (this.looping) {
        try {
          this.latest = await this.page.screenshot({ type: "jpeg", quality: 90 });
        } catch {
          await sleep(30);
        }
      }
    })();
  }
  ready() { return this.latest !== null; }
  run(t0: number) {
    this.ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(FPS), "-i", "-",
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "15", "-pix_fmt", "yuv420p", "-movflags", "+faststart", this.file]);
    this.ff.stderr.on("data", (d) => process.stderr.write(`[ffmpeg ${this.file}] ${d}`));
    const tick = () => {
      // Catch up to wall time so the file's clock matches events.json.
      const due = Math.floor(((Date.now() - t0) / 1000) * FPS);
      while (this.written <= due && this.latest) { this.ff!.stdin.write(this.latest); this.written++; }
    };
    this.timer = setInterval(tick, 1000 / FPS / 2);
  }
  async stop() {
    this.looping = false;
    await this.loop;
    if (this.timer) clearInterval(this.timer);
    if (!this.ff) return;
    const done = new Promise((r) => this.ff!.on("close", r));
    this.ff.stdin.end();
    await done;
  }
}

interface Tap { phase: string; effectId: string; sponsored: boolean; goalId?: string }
const state = (page: Page) =>
  page.evaluate(() => {
    const st = (window as any).crowdcue.state;
    return {
      stage: st.stage as string, paused: (st.info?.paused ?? null) as string | null,
      balance: st.channel ? String(st.channel.balance) : null, fundingTx: (st.channel?.fundingTx ?? null) as string | null, budget: !!st.budget,
      left: (st.account?.sponsored?.left ?? 0) as number,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, sponsored: !!t.sponsored, ...(t.goalId ? { goalId: t.goalId } : {}) })) as Tap[],
    };
  });
const ended = (t?: Tap) => !!t && ["fired", "not_charged", "failed"].includes(t.phase);
const goals = async () => (await (await fetch(`${STREAMER}/goals`)).json()) as GoalView[];
const dock = async (path: string) => (await fetch(`${STREAMER}${path}`, { method: "POST", headers: { authorization: `Bearer ${dockKey()}` } })).status;

mkdirSync(join(OUT, "stills"), { recursive: true });
const events: Array<{ at: number; what: string; detail?: unknown }> = [];
let t0 = Date.now();
const mark = (what: string, detail?: unknown) => {
  const at = Math.round((Date.now() - t0) / 100) / 10;
  events.push({ at, what, ...(detail === undefined ? {} : { detail }) });
  writeFileSync(join(OUT, "events.json"), `${JSON.stringify({ stage: STAGE, hub: HUB, slug: SLUG, events }, null, 2)}\n`);
  console.log(`${at.toFixed(1).padStart(7)} s  ${what}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

// Two browsers, so the two screenshot loops run side by side. FILM_STILLS=0 skips the stills,
// FILM_SKIP_MISS=1 the missed goal (five minutes of waiting).
const STILLS = process.env.FILM_STILLS !== "0";
const SKIP_MISS = process.env.FILM_SKIP_MISS === "1";
const launchArgs = { args: ["--enable-gpu-rasterization", "--force-color-profile=srgb"] };
const browser = await chromium.launch(launchArgs);
const phoneBrowser = await chromium.launch(launchArgs);
const stageCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: Number(process.env.FILM_STAGE_SCALE ?? 1.5) });
const phoneCtx = await phoneBrowser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: Number(process.env.FILM_PHONE_SCALE ?? 2),
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1" });
const stagePage = await stageCtx.newPage();
const phone = await phoneCtx.newPage();
const stageRec = new Recorder(stagePage, stageCtx, join(OUT, "stage.mp4"), { w: 2560, h: 1440 });
const phoneRec = new Recorder(phone, phoneCtx, join(OUT, "phone.mp4"), { w: 1170, h: 2532 });
let shot = 0;
const still = async (name: string, which: "phone" | "stage" | "both" = "phone") => {
  if (!STILLS) return mark(`moment ${name}`);
  shot++;
  const n = String(shot).padStart(2, "0");
  if (which !== "stage") await phone.screenshot({ path: join(OUT, "stills", `${n}-phone-${name}.png`) }).catch(() => undefined);
  if (which !== "phone") await stagePage.screenshot({ path: join(OUT, "stills", `${n}-stage-${name}.png`) }).catch(() => undefined);
  mark(`still ${n} ${name}`);
};

let failed: string | null = null;
try {
  const cdp = await phoneCtx.newCDPSession(phone);
  await cdp.send("WebAuthn.enable", { enableUI: false } as never);
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } } as never);
  await phone.goto(`${HUB}/streamers`);
  await stagePage.goto(STAGE);
  await until("the stage to be live", async () => (await stagePage.locator("#offline").isHidden()) && (await stagePage.locator("#qr").isVisible()), 30_000);
  await stageRec.start();
  await phoneRec.start();
  await until("first frames", async () => stageRec.ready() && phoneRec.ready(), 15_000);
  t0 = Date.now();
  stageRec.run(t0);
  phoneRec.run(t0);
  mark("start");
  await sleep(3000);
  await still("stage-live", "stage");

  const tap = async (effect: string) => {
    const n = (await state(phone)).taps.length;
    await phone.locator(`.card[data-effect="${effect}"]`).scrollIntoViewIfNeeded();
    await sleep(400);
    await phone.locator(`.card[data-effect="${effect}"]`).click();
    await until(`the ${effect} tap to be held`, async () => { const t = (await state(phone)).taps; return t.length > n && t[0]!.phase === "held"; }, 20_000, 30).catch(() => undefined);
    const heldAt = Date.now();
    await until(`the ${effect} tap to end`, async () => { const t = (await state(phone)).taps; return t.length > n && ended(t[0]); }, 60_000, 30);
    return { ...(await state(phone)).taps[0]!, heldMs: Date.now() - heldAt };
  };

  // 1. A new viewer arrives from the stage's QR code.
  mark("open-pay");
  await phone.goto(`${HUB}/s/${SLUG}`);
  await until("the stream to show live", async () => (await state(phone)).paused === null, 60_000);
  await until("a free card", async () => (await phone.locator('.card[data-free="yes"]').count()) >= 1, 15_000);
  await sleep(2500);
  await still("pay-arrive");
  const free = await phone.locator('.card[data-free="yes"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-effect")!));
  mark("free-cards", free);
  const pick = (prefer: string[]) => prefer.find((p) => free.includes(p)) ?? free[0]!;

  // 2. The first tap: a passkey, a free tap, fired.
  const first = pick(["wave", "spin", "hat"]);
  mark("tap-first", { effect: first });
  const t1 = await tap(first);
  mark("tap-first-ended", t1);
  await sleep(600);
  await still("first-fired", "both");
  await sleep(3000);

  // 3. The stage refuses the next hotkey: not charged.
  mark("refuse");
  await stagePage.locator("#refuse").click();
  await sleep(1500);
  const second = pick(["spin", "hat", "blush", "wave"]);
  mark("tap-refused", { effect: second });
  const t2 = await tap(second);
  mark("tap-refused-ended", t2);
  await sleep(600);
  await still("not-charged", "both");
  await sleep(3500);

  // 4. The rest of the free taps while the treasury opens the viewer's channel.
  const more = ["hat", "confetti", "blush", "tomato", "headbang", "spin", "wave"].filter((e) => free.includes(e) && e !== first);
  for (let i = 0; i < 6 && (await state(phone)).left > 0 && (await state(phone)).stage !== "ready"; i++) {
    const e = more[i % Math.max(1, more.length)] ?? first;
    mark("tap-free", { effect: e });
    const t = await tap(e);
    mark("tap-free-ended", t);
    await sleep(600);
    await still(`free-${e}`, "both");
    await sleep(2500);
  }
  mark("funding-wait");
  let lastShot = 0;
  const funded = await until(
    "the funded wallet",
    async () => {
      if (await phone.getByText("can't set up more wallets").count()) return "limit" as const;
      const st = await state(phone);
      if (Date.now() - lastShot > 15_000) { lastShot = Date.now(); await phone.evaluate(() => window.scrollTo({ top: 0 })); await still(`opening-${st.stage}`); }
      return st.stage === "ready" && st.balance !== null ? ("ready" as const) : null;
    },
    9 * 60_000,
    1000,
  );
  if (funded === "limit") throw new Error("the treasury's daily limit for this IP address is used up");
  const ready = await state(phone);
  mark("funded", { balance: ready.balance, fundingTx: ready.fundingTx });
  await phone.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await sleep(1500);
  await still("wallet-ready");
  await sleep(1500);

  // 5. A limit, then paid taps from the viewer's own channel.
  const allow = phone.locator('[data-action="allow"]').first();
  if (await allow.count()) {
    await allow.scrollIntoViewIfNeeded();
    await sleep(1200);
    await still("limit-ask");
    mark("allow");
    await allow.click();
    await until("the limit", async () => (await state(phone)).budget, 5000);
    await sleep(2000);
  }
  for (let i = 0; i < 6 && (await state(phone)).left > 0; i++) await tap(more[i % Math.max(1, more.length)] ?? first);
  const all = await phone.locator(".card[data-effect]").evaluateAll((els) => els.map((e) => e.getAttribute("data-effect")!));
  const paidId = all.includes("hat") ? "hat" : all.includes("headbang") ? "headbang" : all[0]!;
  await phone.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await sleep(1500);
  mark("tap-paid", { effect: paidId });
  const t3 = await tap(paidId);
  mark("tap-paid-ended", t3);
  await sleep(600);
  await still("paid-fired", "both");
  await sleep(3000);
  const second2 = all.includes("confetti") ? "confetti" : all.includes("spin") ? "spin" : paidId;
  mark("tap-paid-2", { effect: second2 });
  const t4 = await tap(second2);
  mark("tap-paid-2-ended", t4);
  await sleep(600);
  await still("paid-2-fired", "both");
  await sleep(2500);

  // 6. Receipts and the details: the channel, its funding transaction, who holds the money.
  const details = phone.locator('[data-action="details"]').first();
  await details.scrollIntoViewIfNeeded();
  await sleep(800);
  await still("taps-list");
  mark("details");
  await details.click();
  await sleep(1500);
  await still("details-1");
  await phone.mouse.wheel(0, 500);
  await sleep(2500);
  await still("details-2");
  await phone.mouse.wheel(0, 500);
  await sleep(2500);
  await still("details-3");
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
  await still("goal-open", "both");
  mark("pledge", { goal: g.id, target: String(target) });
  await box.locator(`[data-amount="${target}"]`).click();
  await sleep(600);
  await box.locator('[data-action="pledge"]').click();
  await until("the pledge held", async () => (await state(phone)).taps.find((t) => t.goalId === g.id)?.phase === "held", 60_000, 100);
  mark("pledge-held");
  await sleep(1200);
  await still("goal-held", "both");
  await sleep(4000);
  mark("goal-close");
  await dock(`/goals/${g.id}/close`);
  await until("the pledge charged", async () => (await state(phone)).taps.find((t) => t.goalId === g.id)?.phase === "fired", 60_000, 100);
  mark("goal-charged", { goal: g.id });
  await sleep(500);
  await still("goal-charged", "both");
  await until("the signed record checked", async () => (await box.locator("[data-check]").count()) === 1, 60_000, 500).catch(() => undefined);
  await box.scrollIntoViewIfNeeded().catch(() => undefined);
  mark("goal-record");
  await sleep(1500);
  await still("goal-record");
  await sleep(4000);

  // 8. A goal that misses: the smallest pledge, the stage's bots stop short, every pledge released.
  if (!SKIP_MISS) {
  mark("miss-wait");
  const m = await until("the next open goal", async () => (await goals()).find((x) => x.phase === "open" && x.id !== g.id && x.endsAt - Date.now() > 60_000), 10 * 60_000, 3000);
  const mbox = phone.locator(`.goal[data-goal="${m.id}"]`);
  await until("the next goal on the page", async () => (await mbox.count()) === 1, 30_000);
  await mbox.scrollIntoViewIfNeeded();
  await sleep(2000);
  const amounts = await mbox.locator("[data-amount]").evaluateAll((els) => els.map((e) => e.getAttribute("data-amount")!));
  const small = amounts.map((a) => BigInt(a)).sort((a, b) => (a < b ? -1 : 1))[0]!;
  mark("miss-pledge", { goal: m.id, amount: String(small), endsAt: m.endsAt });
  await mbox.locator(`[data-amount="${small}"]`).click();
  await sleep(600);
  await mbox.locator('[data-action="pledge"]').click();
  await until("the small pledge held", async () => (await state(phone)).taps.find((t) => t.goalId === m.id)?.phase === "held", 60_000, 100);
  await sleep(1000);
  await still("miss-held", "both");
  mark("miss-running");
  await until("the goal to end", async () => (await state(phone)).taps.find((t) => t.goalId === m.id && ended(t)), 8 * 60_000, 500);
  mark("miss-released", { goal: m.id, phase: (await state(phone)).taps.find((t) => t.goalId === m.id)?.phase });
  await mbox.scrollIntoViewIfNeeded().catch(() => undefined);
  await sleep(800);
  await still("miss-released", "both");
  await sleep(5000);
  }

  // 9. Withdraw to the wallet's own address.
  const withdraw = phone.locator('[data-action="withdraw"]').first();
  await withdraw.scrollIntoViewIfNeeded();
  await sleep(1200);
  await still("withdraw-ask");
  mark("withdraw");
  await withdraw.click();
  await sleep(1500);
  await still("withdrawing");
  await phone.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await until("the channel closed", async () => (await state(phone)).stage === "setup", 8 * 60_000, 1000);
  mark("withdrawn");
  await phone.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await sleep(1500);
  await still("withdrawn");
  await sleep(4000);
  mark("end");
} catch (e) {
  failed = (e as Error).message;
  mark("error", failed);
  await still("error", "both");
} finally {
  await stageRec.stop();
  await phoneRec.stop();
  await stageCtx.close();
  await phoneCtx.close();
  await browser.close();
  await phoneBrowser.close();
  console.log(failed ? `FAILED: ${failed}` : `Recorded to ${OUT}`);
  process.exit(failed ? 1 : 0);
}
