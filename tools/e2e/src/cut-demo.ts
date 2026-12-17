/**
 * Cuts the demo video from record-demo.ts's footage: the stage and the phone side by side, a
 * caption under the stage for each step, and the long waits (the channel opening on testnet, the
 * withdrawal reaching the chain) cut short with a caption saying how long they really took.
 *
 *   pnpm --filter @crowdcue/e2e exec tsx src/cut-demo.ts <footage dir> <out.mp4>
 *
 * Needs ffmpeg. Captions are drawn by Chromium (this ffmpeg may lack drawtext) and laid over.
 *
 * An optional edits.json in the footage folder trims one take without changing the script:
 *   { "end": { "goal": 261.9 }, "drop": ["withdraw"] }
 * "end" ends a step's segment earlier (seconds into the footage); "drop" leaves a step out. A
 * dropped withdrawal is described on the closing card instead, and says it isn't shown.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const DIR = resolve(process.argv[2] ?? ".video");
const OUT = resolve(process.argv[3] ?? join(DIR, "crowdcue-demo.mp4"));
const rec = JSON.parse(readFileSync(join(DIR, "events.json"), "utf8")) as { events: Array<{ at: number; what: string; detail?: any }> };
const at = (what: string, nth = 0) => {
  const e = rec.events.filter((x) => x.what === what)[nth];
  if (!e) throw new Error(`no event ${what}`);
  return e.at / 1000;
};
const has = (what: string) => rec.events.some((x) => x.what === what);
const secs = (a: string, b: string) => Math.round(at(b) - at(a));

const edits = (() => {
  try {
    return JSON.parse(readFileSync(join(DIR, "edits.json"), "utf8")) as { end?: Record<string, number>; drop?: string[] };
  } catch {
    return {};
  }
})();
const dropped = (step: string) => edits.drop?.includes(step) ?? false;

interface Seg { from: number; to: number; caption: string }
const segs: Seg[] = [];
const seg = (from: number, to: number, caption: string, step?: string) => {
  if (step && dropped(step)) return;
  const end = step !== undefined ? edits.end?.[step] : undefined;
  segs.push({ from: Math.max(0, from), to: end !== undefined ? Math.min(to, end) : to, caption });
};

seg(at("stage"), at("stage") + 4, "Left: the stage, a stand-in streamer that is always live. Its VTube Studio is a stand-in that speaks the real API.\nRight: a viewer's phone, a browser that has never seen Crowdcue.");
seg(Math.max(at("open-pay") - 0.3, at("tap-first") - 3.5), at("tap-first") + 0.2, "The viewer opens the pay page from the stage's QR code.");
seg(at("tap-first") + 0.2, at("tap-first-ended") + 3, "First tap: a passkey becomes the wallet (no sign-up, no seed phrase). The tap is free.\nThe streamer's node holds the payment until the overlay confirms the effect ran.");
seg(at("refuse") - 0.3, at("tap-refused") + 0.2, "Now the stage's VTube Studio is told to refuse the next hotkey…");
seg(at("tap-refused") + 0.2, at("tap-refused-ended") + 3.5, "…so the streamer's node cancels the payment. Nothing is charged, and the viewer keeps the free tap\n(“Too many effects at once” is what VTube Studio answered).");
if (has("tap-free")) seg(at("tap-free") - 0.3, Math.min(at("tap-free-ended") + 2.5, at("funding-wait")), "More free taps. Meanwhile the operator's treasury opens the viewer's own Fiber channel to the hub.");
seg(at("funded") - 1.5, at("funded") + 3, `${secs("open-pay", "funded")} s after the page opened: the channel is open on CKB testnet. It closes only to the viewer's own address.`);
seg(at("allow") - 0.3, at("tap-paid-ended") + 3, "The viewer sets a spending limit once. This tap is paid from their own channel, through the hub, to the streamer's node.");
seg(at("details"), at("details-done"), "Details: the channel, the transaction that opened it, how long a payment can stay locked, and who holds the money.");
seg(at("pledge") - 0.3, at("pledge-held") + 3.5, "A refundable crowd goal: Boss mode for everyone. The pledge is held in the viewer's channel, not spent.");
seg(at("goal-close") - 0.3, at("goal-record") + 4, "The goal is reached: Boss mode fires, and only then is the pledge charged.\nThe page checks the streamer's signed record against the hub's own count.", "goal");
seg(at("withdraw") - 0.3, at("end"), "Withdraw: the wallet and the hub sign a cooperative close, and what's left goes back to the viewer's own address on chain\n(about 15–20 s on testnet).", "withdraw");

const W = 1920, H = 1080;
const work = join(DIR, "cut");
mkdirSync(work, { recursive: true });

// Captions, the frame and the title and end cards, drawn by Chromium.
const css = `body{margin:0;font-family:-apple-system,"Helvetica Neue",Helvetica,Arial,sans-serif;color:#f3f4f6}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: W, height: H } });
const shot = async (html: string, file: string, transparent = false) => {
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body${transparent ? ' style="background:transparent"' : ""}>${html}</body></html>`);
  await page.screenshot({ path: file, omitBackground: transparent });
};
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>");
await shot(`<div style="width:${W}px;height:${H}px;background:#101218;position:relative">
  <div style="position:absolute;left:48px;top:62px;font-size:26px;color:#9ca3af">The stage <span style="color:#6b7280">(stand-in streamer, hosted)</span></div>
  <div style="position:absolute;left:1438px;top:26px;font-size:26px;color:#9ca3af">A viewer's phone</div>
  <div style="position:absolute;right:48px;bottom:24px;font-size:20px;color:#6b7280">CKB testnet · test money · real Fiber payments</div></div>`, join(work, "frame.png"));
for (const [i, s] of segs.entries()) {
  await shot(`<div style="width:1344px;height:150px;display:flex;align-items:center"><div style="font-size:31px;line-height:1.35">${esc(s.caption)}</div></div>`, join(work, `cap-${i}.png`), true);
}
const card = (body: string) => `<div style="width:${W}px;height:${H}px;background:#101218;display:flex;flex-direction:column;justify-content:center;padding:0 160px;box-sizing:border-box">${body}</div>`;
await shot(card(`<div style="font-size:84px;font-weight:700">Crowdcue</div>
  <div style="font-size:44px;margin-top:24px;line-height:1.3">Viewers pay per tap for effects on stream,<br>and are charged only if the effect fired.</div>
  <div style="font-size:30px;margin-top:48px;color:#9ca3af;line-height:1.5">Each tap is a Fiber hold invoice from the streamer's own node, settled only after the overlay confirms.<br>Recorded ${new Date(JSON.parse(readFileSync(join(DIR, "events.json"), "utf8")).recordedAt).toISOString().slice(0, 10)} on CKB testnet, with test money. Nothing below is sped up; long waits are cut and say so.</div>`), join(work, "title.png"));
await shot(card(`<div style="font-size:56px;font-weight:700">Try it</div>
  <div style="font-size:38px;margin-top:28px;line-height:1.6">stage-production-c713218c.up.railway.app<br><span style="color:#9ca3af">Status, read live from the hub's node:</span> hub-production-eded20a3.up.railway.app/status</div>
  <div style="font-size:30px;margin-top:48px;color:#9ca3af;line-height:1.5">Stand-ins: the stage's VTube Studio and OBS speak their real APIs.<br>Real: the Fiber nodes, channels, payments, holds and goal records, on CKB testnet.<br>Not tried yet: a pilot streamer, and a real stream on Twitch, YouTube and Kick.</div>${
    dropped("withdraw")
      ? `<div style="font-size:30px;margin-top:36px;color:#9ca3af;line-height:1.5">Not shown: Withdraw. The wallet and the hub sign a cooperative close, and what's left goes back<br>to the viewer's own address on chain, about 15–20 s on testnet.</div>`
      : ""
  }`), join(work, "end.png"));
await browser.close();

const ff = (args: string[]) => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${args.join(" ").slice(0, 200)}`);
};
const enc = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30", "-preset", "medium", "-crf", "20"];
const parts: string[] = [];
const still = (png: string, seconds: number, name: string) => {
  const out = join(work, name);
  ff(["-loop", "1", "-t", String(seconds), "-i", png, "-vf", `scale=${W}:${H},fps=30`, ...enc, out]);
  parts.push(out);
};
still(join(work, "title.png"), 6, "p-title.mp4");
for (const [i, s] of segs.entries()) {
  const out = join(work, `p-${i}.mp4`);
  const d = (s.to - s.from).toFixed(3);
  ff([
    "-loop", "1", "-t", d, "-i", join(work, "frame.png"),
    "-ss", s.from.toFixed(3), "-t", d, "-i", join(DIR, "stage.webm"),
    "-ss", s.from.toFixed(3), "-t", d, "-i", join(DIR, "phone.webm"),
    "-loop", "1", "-t", d, "-i", join(work, `cap-${i}.png`),
    "-filter_complex",
    // Playwright draws each page at its viewport size in the top left of the recorded frame: crop to it.
      "[1:v]fps=30,crop=1280:720:0:0,scale=1344:756:flags=lanczos,setpts=PTS-STARTPTS[s];[2:v]fps=30,crop=390:844:0:0,scale=434:940:flags=lanczos,setpts=PTS-STARTPTS[p];" +
      "[0:v][s]overlay=48:104:shortest=1[a];[a][p]overlay=1438:70:shortest=1[b];[b][3:v]overlay=48:880:shortest=1,fps=30[v]",
    "-map", "[v]", "-t", d, ...enc, out,
  ]);
  parts.push(out);
}
still(join(work, "end.png"), 8, "p-end.mp4");
writeFileSync(join(work, "list.txt"), parts.map((p) => `file '${p}'`).join("\n") + "\n");
ff(["-f", "concat", "-safe", "0", "-i", join(work, "list.txt"), "-c", "copy", "-movflags", "+faststart", OUT]);
const total = 6 + 8 + segs.reduce((a, s) => a + (s.to - s.from), 0);
console.log(`Wrote ${OUT}: ${segs.length} steps, about ${Math.round(total)} s`);
