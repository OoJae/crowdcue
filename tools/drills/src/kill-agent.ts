/**
 * Drill: the cue agent (beside the streamer's node) is killed while a viewer's tap is firing and
 * their pledge is held, then started again.
 *
 *   pnpm drill:agent             (devnet B running, `pnpm -r build` done)
 *
 *   1. A viewer on the pay page has a channel, a pledge held in a goal, and taps an effect. VTube
 *      Studio doesn't answer, so the effect is firing: S holds the money, no ack yet.
 *   2. The agent is killed. The page greys the effects out ("paused"), and S keeps holding both payments.
 *   3. The agent starts again. It can't know whether the effect fired, so the tap is released: the
 *      viewer is not charged and nothing fires a second time. The pledge stays held.
 *   4. The goal closes: the pledge is charged and the reward fires once. The next tap fires.
 * Writes docs/m4/drill-kill-agent.json.
 */
import { join } from "node:path";
import { chromium } from "playwright";
import { CKB, DEVNET, devKeys, startStack, until } from "../../e2e/src/stack.ts";
import { Report, card, goals, hubChannelOf, pledgeEnd, tap, view, viewerWithChannel } from "./lib.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const r = new Report("kill-agent");
const viewer = devKeys().browser4;
if (!viewer) {
  console.error(`${DEVNET}/keys.json has no browser4 key: this drill runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
const PLEDGE = CKB / 2n;
const s = await startStack({ verbose, pay: true, dataDir: join(DEVNET, "drill-agent") });
const g = goals(s);
const t0 = Date.now();
const goalId = `agent-${t0.toString(36)}`;
/** VTube Studio hotkeys triggered for the Wave effect (the tap's and the goal's reward). */
const waves = () => s.vts.triggered.length;
let error: unknown;
try {
  await g.cancelLeftovers();
  r.step("1. A viewer has a channel and a pledge held; their next tap is firing when the agent dies");
  const ctx = await chromium.launchPersistentContext(join(DEVNET, "drill-agent-profile"), { headless: !headed });
  const pay = await viewerWithChannel(s, ctx, viewer.privateKey);
  const node = (await view(pay)).nodePubkey!;
  const channel = (await s.H.rpc.listChannels({ pubkey: node as never })).find((c) => c.state.state_name === "ChannelReady")!;
  r.check("a tap fires as usual", (await tap(pay, "wave")) === "fired");
  await g.start(goalId, PLEDGE);
  const pledgeHash = await g.pledge(pay, goalId, PLEDGE);
  r.check("the pledge is held", true, { hash: pledgeHash });

  s.vts.silent = true;
  const before = waves();
  const n = (await view(pay)).taps.filter((t) => !t.goalId).length;
  await card(pay, "wave").click();
  await until("the effect to be sent to VTube Studio, with no answer back", () => s.agent.engine.stats().firing === 1, 15_000, 10);
  const firing = (await view(pay)).taps.filter((t) => !t.goalId);
  r.check("the tap is paid and held, waiting for the effect", firing.length === n + 1 && firing[0]!.phase === "held", firing[0]);

  r.step("2. The agent is killed");
  const killedAt = Date.now();
  await s.crashAgent();
  await until("the page to grey the effects out", async () => (await view(pay)).paused === "agent_offline" && !(await card(pay, "wave").isEnabled()), 15_000, 50);
  r.result.pausedAfterMs = Date.now() - killedAt;
  r.check(`within ${r.result.pausedAfterMs} ms the page greys the effects out ("paused")`, true);
  const heldOnS = (await s.S.rpc.listChannels({ pubkey: s.H.pubkey as never })).reduce((a, c) => a + c.pending_tlcs.length, 0);
  r.check("the streamer's node still holds both payments (the tap and the pledge)", heldOnS === 2, { heldOnS });

  r.step("3. The agent starts again");
  s.vts.silent = false;
  const restartAt = Date.now();
  await s.startAgentAgain();
  const tapEnd = await until("the firing tap to end", async () => {
    const t = (await view(pay)).taps.filter((x) => !x.goalId)[0]!;
    return ["fired", "not_charged"].includes(t.phase) ? t : null;
  }, 30_000, 50);
  r.result.releasedAfterRestartMs = Date.now() - restartAt;
  r.check(`the tap whose effect may not have fired is released ${r.result.releasedAfterRestartMs} ms after the restart: not charged`, tapEnd.phase === "not_charged", tapEnd);
  await until("the page to take taps again", async () => (await view(pay)).paused === null && (await card(pay, "wave").isEnabled()), 15_000, 50);
  r.check("nothing fired a second time", waves() === before, { triggeredDuringTheDrill: waves() - before });
  r.check("the pledge is still held", (await g.pledgeState(pledgeHash)) === "held" && (await view(pay)).taps.find((t) => t.goalId === goalId)?.phase === "held");

  r.step("4. The goal closes, and taps work again");
  if ((await g.close(goalId)) !== 202) throw new Error("the agent wouldn't close the goal");
  r.check("the pledge is charged", (await pledgeEnd(pay, goalId)) === "fired");
  await until("the reward to fire", () => waves() === before + 1, 15_000, 50);
  r.check("the goal's reward fired once", waves() === before + 1);
  r.check("the next tap fires", (await tap(pay, "wave")) === "fired");
  await until("nothing held on the channel", async () => (await view(pay)).held === "0", 30_000, 100);
  const c = await hubChannelOf(s, node, channel.channel_id);
  r.check("the viewer's channel is open, with nothing pending", c?.state.state_name === "ChannelReady" && c.pending_tlcs.length === 0, { state: c?.state.state_name });
  r.check("the agent logged no anomaly", !s.agentLog.lines.some((l) => l.level === "anomaly"), s.agentLog.lines.filter((l) => l.level === "anomaly"));
  await ctx.close();
} catch (e) {
  error = e;
}
await s.stop();
process.exit(r.finish(error) ? 0 : 1);
