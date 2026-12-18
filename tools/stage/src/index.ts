/**
 * The always-on stage, so a tap on the demo streamer's pay page fires at any hour and anyone can
 * watch it happen. See stage.ts for what it runs, and server.ts for the page.
 *
 *   CROWDCUE_AGENT_URL       the streamer's node, https://…
 *   CROWDCUE_OVERLAY_TOKEN   its overlay token (secret: whoever holds it confirms that effects fired)
 *   CROWDCUE_DOCK_KEY        optional: its OBS dock key, to start a goal whenever none is open
 *   CROWDCUE_GOAL_GAP_MIN    minutes between one goal ending and the next starting (default 1)
 *   CROWDCUE_PAY_URL         optional: the pay page, if the node doesn't say
 *   CROWDCUE_STAGE_BOTS      optional: how many test bots pledge to each goal (tools/loadgen stage-bots.ts), for the page to say so
 *   CROWDCUE_STAGE_BOTS_FILL the share of the target they fill (default 0.6)
 *   PORT                     default 8080
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { STAGE_GOAL } from "./effects.ts";
import { goalLoop } from "./goals.ts";
import { startServer } from "./server.ts";
import { Stage } from "./stage.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) {
    console.error(`${k} is required`);
    process.exit(2);
  }
  return v;
};
const log = (msg: string, fields?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...fields }));

const agentUrl = need("CROWDCUE_AGENT_URL").replace(/\/$/, "");
// A judge who arrives between goals sees "next goal in m:ss", so the wait is kept short.
const gapMs = Number(process.env.CROWDCUE_GOAL_GAP_MIN ?? 1) * 60_000;
const stage = new Stage({ agentUrl, overlayToken: need("CROWDCUE_OVERLAY_TOKEN"), ...(process.env.CROWDCUE_PAY_URL ? { payUrl: process.env.CROWDCUE_PAY_URL } : {}), ...(process.env.CROWDCUE_DOCK_KEY ? { goalGapMs: gapMs } : {}), ...(Number(process.env.CROWDCUE_STAGE_BOTS) > 0 ? { bots: { count: Number(process.env.CROWDCUE_STAGE_BOTS), fillTo: Number(process.env.CROWDCUE_STAGE_BOTS_FILL ?? 0.6) } } : {}) });
let was = "";
stage.on((e) => {
  // Only real changes: while the node is down the overlay retries every few seconds.
  const c = e.type === "state" ? e.state.connection : null;
  if (c && c !== "connecting" && c !== was) {
    was = c;
    log("overlay", { connection: c, streamer: e.type === "state" ? (e.state.streamer?.slug ?? null) : null });
  }
  if (e.type === "tap") log("tap", { id: e.tap.id, effect: e.tap.effectId, outcome: e.tap.outcome, ...(e.tap.reason ? { reason: e.tap.reason } : {}) });
});
await stage.start();

// The page sits beside this file in the repo, and in /app/public in the image.
const here = dirname(fileURLToPath(import.meta.url));
const pagePath = [join(here, "../public/index.html"), join(here, "public/index.html")].find((p) => existsSync(p));
if (!pagePath) throw new Error("public/index.html not found");
const port = Number(process.env.PORT ?? 8080);
// The demo video, when one was put beside the page before the image was built.
const demoPath = [join(dirname(pagePath), "demo.mp4")].find((p) => existsSync(p));
await startServer({ stage, pagePath, ...(demoPath ? { demoPath } : {}), port });
log("stage up", { port, agent: agentUrl });

if (process.env.CROWDCUE_DOCK_KEY) {
  const loop = goalLoop({ agentUrl, key: process.env.CROWDCUE_DOCK_KEY, spec: STAGE_GOAL, gapMs, log });
  setTimeout(() => void loop.tick(), 5000).unref();
}

const quit = () => {
  log("stopping");
  void stage.stop().finally(() => process.exit(0));
};
process.on("SIGTERM", quit);
process.on("SIGINT", quit);
