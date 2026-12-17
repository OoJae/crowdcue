/**
 * `pnpm demo`, used the way the README tells a person to use it, with a script in place of the person.
 *
 *   pnpm e2e:demo
 *
 * Starts `pnpm demo` and reads the links it prints. Opens the overlay link in one headless page and
 * the new-viewer link in a fresh phone profile with a passkey that can hold a wallet (Chromium's
 * virtual authenticator, with PRF). Then it does what the README describes and checks both the pages
 * and what the demo prints:
 *   1. the first tap makes the passkey, and the effect fires free;
 *   2. `fail`, then a tap: the stand-in VTube Studio refuses the hotkey and the viewer isn't charged;
 *   3. the local treasury funds the wallet's channel, the viewer sets a limit, uses the rest of the
 *      free taps, and a paid tap fires, charged from the channel;
 *   4. `status`, then `quit`, which stops the demo cleanly.
 *
 * Needs what `pnpm demo` needs (`pnpm build`, `pnpm devnet:b:init`), plus Playwright's Chromium.
 * Variables: CROWDCUE_DEMO_RECORD, where to write the record (docs/m6/demo.json).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, type Page } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const RECORD = resolve(ROOT, process.env.CROWDCUE_DEMO_RECORD ?? "docs/m6/demo.json");

interface Check { name: string; ok: boolean; detail?: unknown }
const result: { startedAt: string; chain: "local"; checks: Check[]; timings: Record<string, number>; taps?: unknown; error?: string; durationMs?: number; pass?: boolean } = {
  startedAt: new Date().toISOString(),
  chain: "local",
  checks: [],
  timings: {},
};
const check = (name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${!ok && detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, fn: () => boolean | Promise<boolean>, ms: number, every = 250): Promise<void> {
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

// ---- The demo, as a person starts it ---------------------------------------------------------
const lines: string[] = [];
let demo: ChildProcess | null = null;
let exited: number | null = null;
function start(): ChildProcess {
  // Its own process group, so a failed run can stop the demo and everything it started.
  const child = spawn("pnpm", ["demo"], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let partial = "";
  const read = (chunk: Buffer) => {
    partial += chunk.toString();
    const parts = partial.split("\n");
    partial = parts.pop() ?? "";
    for (const l of parts) {
      lines.push(l);
      if (process.env.CROWDCUE_DEMO_VERBOSE) console.log(`  | ${l}`);
    }
  };
  child.stdout!.on("data", read);
  child.stderr!.on("data", read);
  child.on("exit", (code) => {
    exited = code ?? -1;
  });
  return child;
}
const type = (text: string) => demo!.stdin!.write(`${text}\n`);
/** The index of the first line after `from` that matches, once one does. */
async function printed(re: RegExp, ms: number, from = 0): Promise<number> {
  let at = -1;
  await until(`the demo to print ${re}`, () => {
    at = lines.findIndex((l, i) => i >= from && re.test(l));
    if (at < 0 && exited !== null) throw new Error(`the demo exited (${exited}) before printing ${re}:\n${lines.slice(-30).join("\n")}`);
    return at >= 0;
  }, ms, 100).catch((e) => {
    if (exited !== null) throw new Error(`the demo exited (${exited}):\n${lines.slice(-30).join("\n")}`);
    throw new Error(`${(e as Error).message}; the demo's last lines:\n${lines.slice(-30).join("\n")}`);
  });
  return at;
}
const link = (label: string) => {
  const l = lines.find((x) => x.includes(`${label}   `));
  const m = l?.match(/(https?:\/\/\S+)/);
  return m ? m[1]! : null;
};

// ---- The viewer's page ----------------------------------------------------------------------
interface Tap { phase: string; effectId: string; sponsored: boolean; reason: string | null }
interface Seen { stage: string; paused: string | null; keys: { source: string | null }; sponsoredLeft: number | null; balance: string | null; budget: unknown; taps: Tap[] }
const state = (page: Page): Promise<Seen> =>
  page.evaluate(() => {
    const st = (window as any).crowdcue.state;
    return {
      stage: st.stage,
      paused: st.info?.paused ?? null,
      keys: { source: st.keys.source },
      sponsoredLeft: st.account?.sponsored?.left ?? null,
      balance: st.channel ? String(st.channel.balance) : null,
      budget: st.budget ? { limit: String(st.budget.limit), spent: String(st.budget.spent) } : null,
      taps: st.taps.map((t: any) => ({ phase: t.phase, effectId: t.effectId, sponsored: !!t.sponsored, reason: t.why?.reason ?? null })),
    };
  });
const ended = (t?: Tap) => !!t && ["fired", "not_charged", "failed"].includes(t.phase);
async function tap(page: Page, effect: string): Promise<{ tap: Tap; ms: number }> {
  const n = (await state(page)).taps.length;
  const at = Date.now();
  await page.locator(`.card[data-effect="${effect}"]`).click();
  await until(`the ${effect} tap to end`, async () => {
    const t = (await state(page)).taps;
    return t.length > n && ended(t[0]);
  }, 60_000, 50);
  return { tap: (await state(page)).taps[0]!, ms: Date.now() - at };
}

const t0 = Date.now();
let browser: Browser | null = null;
try {
  browser = await chromium.launch();
  demo = start();
  await printed(/^\s*Type a command and press Enter:/, 5 * 60_000);
  result.timings.startToLinksMs = Date.now() - t0;
  const overlayUrl = link("1. Overlay");
  const viewerUrl = link("2. A new viewer");
  check("the demo printed the overlay's link and a new viewer's link", !!overlayUrl && !!viewerUrl, { overlayUrl, viewerUrl });
  if (!overlayUrl || !viewerUrl) throw new Error("no links");

  // "Add it to OBS as a Browser source … or just open it in a browser tab."
  const overlay = await (await browser.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
  await overlay.goto(overlayUrl);

  // "Open it in Chrome or Safari … and tap an effect."
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pay = await ctx.newPage();
  const cdp = await ctx.newCDPSession(pay);
  await cdp.send("WebAuthn.enable", { enableUI: false } as never);
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  } as never);
  const arrive = Date.now();
  await pay.goto(viewerUrl);
  await until("the sign-in stage", async () => (await state(pay)).stage === "signin", 30_000);
  await until("the stream to show live (the overlay connected)", async () => (await state(pay)).paused === null, 60_000);
  await until("a card marked free", async () => (await pay.locator('.card[data-effect="wave"][data-free="yes"]').count()) === 1, 15_000).catch(() => undefined);
  check("the viewer page shows the effects, live, with Wave free for a new viewer", (await pay.locator('.card[data-effect="wave"][data-free="yes"]').count()) === 1);

  // 1. The first tap.
  let mark = lines.length;
  const first = await tap(pay, "wave");
  result.timings.firstTapToFiredMs = first.ms;
  result.timings.pageToFirstFireMs = Date.now() - arrive;
  check("the first tap made a passkey and fired, free", first.tap.phase === "fired" && first.tap.sponsored && (await state(pay)).keys.source === "passkey", first.tap);
  await printed(/FIRED\s+👋 Wave/, 10_000, mark).then(() => undefined, () => undefined);
  check("the terminal printed it as FIRED", lines.slice(mark).some((l) => /FIRED\s+👋 Wave/.test(l)));
  check("the stand-in VTube Studio ran the Wave hotkey", lines.slice(mark).some((l) => l.includes("VTube Studio ran the hotkey “Wave”")));
  await until("the alert on the overlay", async () => (await overlay.locator(".alert").count()) >= 1, 5000).catch(() => undefined);
  check("the overlay showed the alert", (await overlay.locator(".alert").count()) >= 1);

  // 2. `fail`: VTube Studio refuses the next hotkey.
  mark = lines.length;
  type("fail");
  await printed(/ok: the next hotkey is refused/, 5000, mark);
  const refused = await tap(pay, "wave");
  check("after `fail`, the tap ends not charged", refused.tap.phase === "not_charged", refused.tap);
  await printed(/not charged\s+👋 Wave/, 10_000, mark).then(() => undefined, () => undefined);
  check("the terminal printed it as not charged", lines.slice(mark).some((l) => /not charged\s+👋 Wave/.test(l)));

  // 3. The funded channel, a limit, the rest of the free taps, a paid tap.
  const openFrom = Date.now();
  await until("the funded wallet", async () => (await state(pay)).stage === "ready", 3 * 60_000, 500);
  await until("the balance", async () => (await state(pay)).balance !== null, 15_000);
  result.timings.channelReadyMs = Date.now() - openFrom;
  result.timings.pageToFundedWalletMs = Date.now() - arrive;
  check("the local treasury funded the wallet's channel", BigInt((await state(pay)).balance!) > 0n, { balance: (await state(pay)).balance });
  const allow = pay.locator('[data-action="allow"]').first();
  await allow.scrollIntoViewIfNeeded();
  await allow.click();
  await until("the limit", async () => (await state(pay)).budget !== null, 5000);
  check("the viewer chose a spending limit", true, (await state(pay)).budget);
  for (let i = 0; i < 10 && ((await state(pay)).sponsoredLeft ?? 0) > 0; i++) {
    await tap(pay, "wave");
    await sleep(300);
  }
  check("the free taps ran out", (await state(pay)).sponsoredLeft === 0, { left: (await state(pay)).sponsoredLeft });
  const before = BigInt((await state(pay)).balance!);
  mark = lines.length;
  const paid = await tap(pay, "wave");
  result.timings.paidTapToFiredMs = paid.ms;
  check("a paid tap fired", paid.tap.phase === "fired" && !paid.tap.sponsored, paid.tap);
  await until("the balance to drop", async () => BigInt((await state(pay)).balance!) < before, 15_000).catch(() => undefined);
  const after = BigInt((await state(pay)).balance!);
  check("the wallet's channel paid for it", after < before, { before: String(before), after: String(after) });
  check("the terminal printed it as FIRED, with the price", lines.slice(mark).some((l) => /FIRED\s+👋 Wave\s+\+0\.1 CKB/.test(l)));
  result.taps = (await state(pay)).taps.reverse();

  // 4. `status`, then `quit`.
  mark = lines.length;
  type("status");
  const at = await printed(/^\s+this run\s+\d+ fired/, 10_000, mark);
  const run = lines[at]!.match(/(\d+) fired .* (\d+) not charged/);
  const fired = (result.taps as Tap[]).filter((t) => t.phase === "fired").length;
  check("`status` counts the taps the page saw", !!run && Number(run[1]) === fired && Number(run[2]) === 1, { line: lines[at]!.trim(), pageFired: fired });
  mark = lines.length;
  type("quit");
  await printed(/^Done\. This run:/, 60_000, mark);
  await until("the demo to exit", () => exited !== null, 30_000);
  check("`quit` stopped the demo cleanly", exited === 0, { exit: exited });
} catch (e) {
  result.error = (e as Error).message;
  console.log(`ERROR ${result.error}`);
} finally {
  result.durationMs = Date.now() - t0;
  result.pass = !result.error && result.checks.every((c) => c.ok);
  mkdirSync(dirname(RECORD), { recursive: true });
  writeFileSync(RECORD, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`${result.pass ? "PASS" : "FAIL"}: ${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks in ${(result.durationMs / 1000).toFixed(1)} s. Wrote ${RECORD}`);
  await browser?.close();
  if (demo && exited === null && demo.pid) {
    try {
      process.kill(-demo.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  process.exit(result.pass ? 0 : 1);
}
