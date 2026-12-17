/**
 * Drill: H, the hub's fnn, stops while a viewer's pledge is held, and starts again.
 *
 *   pnpm drill:hub               (devnet B running, `pnpm -r build` done)
 *
 *   1. A viewer on the pay page has a channel and a pledge held in a goal.
 *   2. H stops (SIGTERM) for 15 s. A tap tried meanwhile ends "not charged", and nothing is spent.
 *   3. H starts on the same data. The streamer's node dials it again, and so does the viewer's page
 *      (fiber-js alone gives up if the hub is down when it first redials). H's channels are all
 *      still there, and it still holds the pledge.
 *   4. The goal closes: H counts the pledge, the pledge is charged, and taps fire again.
 * Writes docs/m4/drill-restart-hub.json.
 */
import { join } from "node:path";
import { chromium } from "playwright";
import { CKB, DEVNET, devKeys, startStack, until } from "../../e2e/src/stack.ts";
import { Report, card, devnetNode, goals, hubChannelOf, pledgeEnd, tap, view, viewerWithChannel } from "./lib.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const r = new Report("restart-hub");
const viewer = devKeys().browser4;
if (!viewer) {
  console.error(`${DEVNET}/keys.json has no browser4 key: this drill runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
const PLEDGE = CKB / 2n;
const DOWN_MS = 15_000;
const hub = devnetNode("hub");
const s = await startStack({ verbose, pay: true, dataDir: join(DEVNET, "drill-agent") });
const g = goals(s);
const goalId = `hub-${Date.now().toString(36)}`;
const peersOfH = async () => new Set((await s.H.rpc.listPeers()).map((p) => p.pubkey as string));
let error: unknown;
try {
  await g.cancelLeftovers();
  r.step("1. A viewer has a channel and a pledge held");
  const ctx = await chromium.launchPersistentContext(join(DEVNET, "drill-hub-profile"), { headless: !headed });
  const pay = await viewerWithChannel(s, ctx, viewer.privateKey);
  const node = (await view(pay)).nodePubkey!;
  const channel = (await s.H.rpc.listChannels({ pubkey: node as never })).find((c) => c.state.state_name === "ChannelReady")!;
  await g.start(goalId, PLEDGE);
  const hash = await g.pledge(pay, goalId, PLEDGE);
  r.check("the pledge is held", true, { hash });
  const channelsBefore = (await s.H.rpc.listChannels()).filter((c) => c.state.state_name === "ChannelReady").map((c) => c.channel_id).sort();
  const balanceBefore = (await view(pay)).balance;

  r.step(`2. H stops for ${DOWN_MS / 1000} s`);
  const stoppedAt = Date.now();
  await hub.stop();
  r.check("H is down", !hub.alive());
  const n = (await view(pay)).taps.filter((t) => !t.goalId).length;
  if (await card(pay, "wave").isEnabled()) {
    await card(pay, "wave").click();
    const during = await until("the tap tried while H is down to end", async () => {
      const t = (await view(pay)).taps.filter((x) => !x.goalId);
      return t.length > n && ["fired", "not_charged"].includes(t[0]!.phase) ? t[0]! : null;
    }, 60_000, 100);
    r.check("a tap tried while H is down ends not charged", during.phase === "not_charged", during);
  } else {
    r.check("while H is down the page doesn't offer paid taps", true, await view(pay));
  }
  await until("H's downtime", () => Date.now() - stoppedAt >= DOWN_MS, DOWN_MS + 5000, 200);

  r.step("3. H starts again on the same data");
  const startedAt = Date.now();
  await hub.start();
  await until("H's RPC", async () => (await s.H.rpc.nodeInfo().then(() => true).catch(() => null)), 30_000, 200);
  const channelsAfter = (await s.H.rpc.listChannels()).filter((c) => c.state.state_name === "ChannelReady").map((c) => c.channel_id).sort();
  r.check("H has every channel it had, ready", JSON.stringify(channelsAfter) === JSON.stringify(channelsBefore), { before: channelsBefore.length, after: channelsAfter.length });
  const sBack = await until("the streamer's node to find H", async () => ((await peersOfH()).has(s.S.pubkey) ? Date.now() - startedAt : null), 120_000, 250);
  r.check(`the streamer's node is H's peer again ${(sBack / 1000).toFixed(1)} s after H started`, true);
  const vBack = await until("the viewer's node to find H", async () => ((await peersOfH()).has(node) ? Date.now() - startedAt : null), 120_000, 250);
  r.result.reconnect = { streamerMs: sBack, viewerMs: vBack };
  r.check(`the viewer's page has its node with H again ${(vBack / 1000).toFixed(1)} s after H started, with no one touching it`, true);
  const held = (await hubChannelOf(s, node, channel.channel_id))?.pending_tlcs.length ?? 0;
  r.check("H still holds the viewer's pledge", held === 1, { held });
  r.check("the viewer's balance didn't move", (await view(pay)).balance === balanceBefore, { before: balanceBefore, now: (await view(pay)).balance });

  r.step("4. The goal closes; taps fire again");
  if ((await g.close(goalId)) !== 202) throw new Error("the agent wouldn't close the goal");
  r.check("the pledge is charged", (await pledgeEnd(pay, goalId)) === "fired");
  const log = (await (await fetch(`${s.relay.url}/api/s/${s.slug}/goals/${goalId}/log`)).json()) as { count?: { count: number } };
  r.check("H's count of the goal, after its restart, has the pledge", log.count?.count === 1, log.count);
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000);
  const t = await tap(pay, "wave");
  r.check("the next tap fires", t === "fired", t);
  await until("nothing held on the channel", async () => (await view(pay)).held === "0", 30_000, 100);
  const c = await hubChannelOf(s, node, channel.channel_id);
  r.check("the viewer's channel is open, with nothing pending", c?.state.state_name === "ChannelReady" && c.pending_tlcs.length === 0, { state: c?.state.state_name });
  await ctx.close();
} catch (e) {
  error = e;
}
// Never leave the devnet without its hub.
if (!hub.alive()) await hub.start().catch((e) => console.error(`H didn't start again: ${e}`));
await s.stop();
process.exit(r.finish(error) ? 0 : 1);
