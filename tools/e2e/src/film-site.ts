/**
 * Film footage of the hub's site and public pages.
 *
 *   tsx src/film-site.ts scene <out dir> [clean]   the home page's 3D scene, frame by frame on a fake clock
 *   tsx src/film-site.ts stills <out dir>          sharp stills of the public pages
 *
 * "scene" steps the page's clock 1/30 s at a time and scrolls the scene along a fixed path, so the
 * take is smooth however slowly the machine draws WebGL. "clean" hides the page's copy and header,
 * leaving the 3D stage alone for the film's own type.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const HUB = "https://crowdcue.up.railway.app";
const MAINNET = "https://crowdcue-mainnet.up.railway.app";
const [mode = "stills", outArg = "film/captures/site", flag] = process.argv.slice(2);
const OUT = resolve(outArg);
mkdirSync(OUT, { recursive: true });

const easeIO = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));

if (mode === "scene") {
  const clean = flag === "clean";
  const FPS = 30;
  const browser = await chromium.launch({ args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"] });
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: Number(process.env.FILM_SCENE_SCALE ?? 1) });
  const page = await ctx.newPage();
  await page.clock.install({ time: new Date("2026-12-18T12:00:00Z") });
  await page.goto(HUB, { waitUntil: "networkidle" });
  if (clean)
    await page.addStyleTag({ content: ".site-header,.hero-copy,.hero-hint,.scene-inner,.goals,.numbers,.site-footer{opacity:0!important} .grain::before,.grain::after{opacity:0!important}" });
  // Let the lazy scene load and settle.
  for (let i = 0; i < 40; i++) {
    await page.clock.runFor(100);
    await page.waitForTimeout(60);
  }
  const gl = await page.evaluate(() => {
    const c = document.createElement("canvas").getContext("webgl2") as WebGL2RenderingContext | null;
    const ext = c?.getExtension("WEBGL_debug_renderer_info");
    return { renderer: ext ? c!.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "unknown", has3d: document.documentElement.classList.contains("has-3d") };
  });
  console.log("webgl", gl);
  const m = await page.evaluate(() => {
    const s = document.querySelector<HTMLElement>("#scene")!;
    const top = s.getBoundingClientRect().top + scrollY;
    return { top, len: Math.max(1, s.offsetHeight - innerHeight) };
  });
  // u in [-1, 0): from the top of the page to the scene's start; u in [0, 1]: the scene's progress.
  const yAt = (u: number) => (u < 0 ? (u + 1) * m.top : m.top + u * m.len);
  // [film seconds, scene progress]: a hold on the hero, then each beat, with a breath at each.
  const keys: Array<[number, number]> = [[0, -1], [2, -1], [5.5, 0.08], [9.5, 0.4], [10.5, 0.42], [13.5, 0.6], [14.3, 0.62], [17, 0.8], [17.8, 0.82], [21.5, 0.99], [23, 0.99]];
  const progressAt = (t: number) => {
    for (let i = 1; i < keys.length; i++) {
      const [t1, p1] = keys[i]!;
      const [t0, p0] = keys[i - 1]!;
      if (t <= t1) return p0 + (p1 - p0) * easeIO((t - t0) / (t1 - t0));
    }
    return keys.at(-1)![1];
  };
  const frames = join(OUT, clean ? "scene-clean-frames" : "scene-frames");
  rmSync(frames, { recursive: true, force: true });
  mkdirSync(frames, { recursive: true });
  const total = Math.round(keys.at(-1)![0] * FPS);
  for (let f = 0; f < total; f++) {
    const t = f / FPS;
    const y = yAt(progressAt(t));
    await page.evaluate((yy) => window.scrollTo(0, yy), y);
    await page.clock.runFor(1000 / FPS);
    await page.screenshot({ path: join(frames, `${String(f).padStart(4, "0")}.jpg`), type: "jpeg", quality: 95 });
    if (f % 60 === 0) console.log(`frame ${f}/${total}`);
  }
  const mp4 = join(OUT, clean ? "scene-clean.mp4" : "scene.mp4");
  const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(frames, "%04d.jpg"), "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4], { stdio: "inherit" });
  console.log(r.status === 0 ? `wrote ${mp4}` : "ffmpeg failed");
  await browser.close();
} else {
  const browser = await chromium.launch({ args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"] });
  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await desk.newPage();
  const snap = async (name: string, url: string, opts: { full?: boolean; wait?: number; scrollTo?: string } = {}) => {
    await page.goto(url, { waitUntil: "networkidle" }).catch(() => undefined);
    await page.waitForTimeout(opts.wait ?? 2500);
    if (opts.scrollTo) await page.locator(opts.scrollTo).first().scrollIntoViewIfNeeded().catch(() => undefined);
    await page.waitForTimeout(800);
    try {
      await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: !!opts.full });
      console.log("still", name);
    } catch (e) {
      console.log("still FAILED", name, (e as Error).message.split("\n")[0]);
    }
  };
  await snap("home-hero", HUB, { wait: 4000 });
  await snap("how", `${HUB}/how`, { full: true });
  await snap("streamers", `${HUB}/streamers`, { full: true });
  await snap("brand", `${HUB}/brand`, { full: true });
  await snap("status", `${HUB}/status`, { wait: 5000 });
  await snap("status-full", `${HUB}/status`, { full: true, wait: 5000 });
  await snap("mainnet-goal", `${MAINNET}/s/oojae/goal/gmxs1c1sj`, { wait: 8000 });
  await snap("mainnet-goal-full", `${MAINNET}/s/oojae/goal/gmxs1c1sj`, { full: true, wait: 8000 });
  await snap("mainnet-status", `${MAINNET}/status`, { wait: 5000 });
  await snap("template", "https://railway.com/deploy/MxXpWD", { wait: 5000 });
  await snap("template-full", "https://railway.com/deploy/MxXpWD", { full: true, wait: 5000 });
  await browser.close();
}
