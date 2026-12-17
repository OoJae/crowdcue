/**
 * Drill: W, the watchtower, is down when a viewer arrives, opens a channel and taps. Later the
 * viewer's storage is wiped and H force-closes: W must still return everything.
 *
 *   pnpm drill:wdown             (devnet B running, `pnpm -r build` done)
 *
 * Spike 3: fiber-js opens its socket to the watchtower once, in start(), and never again. Started
 * with W down, a node's channels were never watched. The watch proxy is what the node talks to now.
 *   1. W stops. A viewer opens a channel and taps three effects. The page's protection is on (its
 *      socket to the proxy is up); the proxy journals every update and waits for W.
 *   2. W starts. The proxy hands it everything, in order.
 *   3. The browser closes and its profile is deleted. H force-closes the channel.
 *   4. W settles the viewer's share, and the sweep pays it to the viewer's lock.
 * Writes docs/m4/drill-watchtower-down.json.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { CKB, DEVNET, devKeys, onChainCkb, startStack, until } from "../../e2e/src/stack.ts";
import { Report, ckbTip, devnetNode, state, tap, viewerWithChannel } from "./lib.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const r = new Report("watchtower-down");
const viewer = devKeys().browser2;
const wKey = devKeys().watchtower;
if (!viewer || !wKey) {
  console.error(`${DEVNET}/keys.json has no browser2 or watchtower key: this drill runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
const RESERVE = 100n * CKB;
const W = devnetNode("watchtower");
const s = await startStack({ verbose, pay: true, dataDir: join(DEVNET, "drill-agent"), sweep: { pollMs: 500 } });
const profile = join(DEVNET, "drill-wdown-profile");
rmSync(profile, { recursive: true, force: true });
let error: unknown;
try {
  if (!s.watch?.sweeper) throw new Error("the stack has no watch proxy with a sweep");
  const sweeper = s.watch.sweeper;
  // An earlier run that stopped half way may have left a settlement to return: let it go out first.
  const tip = await ckbTip();
  await until("the sweep to catch up with the chain", () => sweeper.stats().scannedTo > tip && sweeper.stats().inFlight === 0 && sweeper.stats().owed === "0", 120_000, 250);

  r.step("1. W is down; a viewer opens a channel and taps three effects");
  await W.stop();
  r.check("W is down", !W.alive());
  const forwardedBefore = s.watch.stats().forwarded;
  const ctx = await chromium.launchPersistentContext(profile, { headless: !headed });
  // viewerWithChannel waits for W to have the channel; with W down, wait for the proxy instead.
  const pay = ctx.pages()[0] ?? (await ctx.newPage());
  await pay.goto(`${s.payUrl()}#ckbKey=${viewer.privateKey}`);
  await until("the stream to be live and the L1 balance known", async () => {
    const x = await state(pay);
    return x?.stage === "setup" && x.live && x.l1 !== null;
  }, 180_000, 200);
  await pay.locator('[data-action="open"]').click();
  await until("the channel to be ready", async () => (await state(pay))?.stage === "ready", 240_000, 200);
  await until("the wallet's protection to be on", async () => (await state(pay))?.protection === "ok", 30_000, 100);
  const phases = [await tap(pay, "wave"), await tap(pay, "cheer"), await tap(pay, "wave")];
  r.check("three taps fired, with W down the whole time", phases.every((p) => p === "fired") && !W.alive(), phases);
  await until("nothing held", async () => (await state(pay))!.held === "0", 30_000);
  const st = s.watch.stats();
  r.check("the page's protection is on: its socket to the proxy is up", (await state(pay))!.protection === "ok");
  r.check(`the proxy holds the channel's updates for W (${st.queued} waiting) and W has none of them`, st.upstream === "down" && st.queued > 0 && st.forwarded === forwardedBefore, st);
  const node = (await state(pay))!.nodePubkey!;
  const balance = BigInt((await state(pay))!.balance!);
  const channel = (await s.H.rpc.listChannels({ pubkey: node as never })).find((c) => c.state.state_name === "ChannelReady");
  if (!channel) throw new Error("the hub has no ready channel with the viewer");

  r.step("2. W starts; the proxy hands it everything");
  const upAt = Date.now();
  await W.start();
  await until("the proxy to hand W everything", () => s.watch!.stats().upstream === "up" && s.watch!.stats().queued === 0, 60_000, 100);
  r.result.catchUpMs = Date.now() - upAt;
  r.check(`${r.result.catchUpMs} ms after W started, it has every update (${s.watch.stats().forwarded - forwardedBefore} forwarded)`, s.watch.stats().refused === 0, s.watch.stats());

  r.step("3. The browser closes, its storage is deleted, and H force-closes");
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
  r.check("the wallet's profile, IndexedDB and all, is gone", !existsSync(profile));
  const viewerL1Before = await onChainCkb(viewer.args);
  const wBefore = await onChainCkb(wKey.args);
  const closeAt = Date.now();
  await s.H.rpc.shutdownChannel({ channel_id: channel.channel_id, force: true });

  r.step("4. W settles the viewer's share, and the sweep returns it");
  const back = await until("the sweep to return it", () => sweeper.recoveredFor(viewer.args).find((x) => x.channelId === channel.channel_id && x.status === "returned"), 240_000, 250);
  r.result.closeToReturnedMs = Date.now() - closeAt;
  const viewerL1After = await until("the viewer's lock to show it", async () => {
    const now = await onChainCkb(viewer.args);
    return now > viewerL1Before ? now : null;
  }, 30_000, 250);
  const got = viewerL1After - viewerL1Before;
  const lost = balance + RESERVE - got;
  r.result.recovery = { owed: back.amount, viewerGot: got, lostToFees: lost, sweepTx: back.sweepTx };
  r.check(`W settled the viewer's latest balance, from after all three taps, and it was back on their lock ${(r.result.closeToReturnedMs as number) / 1000} s after the close`, BigInt(back.amount) <= balance + RESERVE && balance + RESERVE - BigInt(back.amount) < CKB / 10_000n, { owed: back.amount, side: balance + RESERVE });
  r.check("the viewer lost only transaction fees, under 0.0001 CKB", lost >= 0n && lost < CKB / 10_000n, { lost });
  const wAfter = await until("W's float to settle", async () => ((await onChainCkb(wKey.args)) === wBefore ? true : null), 30_000, 250).catch(() => null);
  r.check("W's own float is just as it was", wAfter === true, { before: wBefore, after: await onChainCkb(wKey.args) });
} catch (e) {
  error = e;
}
// Never leave the devnet without its watchtower.
if (!W.alive()) await W.start().catch((e) => console.error(`W didn't start again: ${e}`));
await s.stop();
process.exit(r.finish(error) ? 0 : 1);
