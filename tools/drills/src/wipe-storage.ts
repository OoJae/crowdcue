/**
 * Drill: the browser wipes the wallet's storage, the hub force-closes, and W gets the money back.
 *
 *   pnpm drill:wipe          (devnet B running, `pnpm -r build` done)
 *
 * Safari deletes a site's storage after 7 days without a visit; a viewer can clear it by hand. The
 * wallet's node keeps its channel state there, so with it gone the viewer's node can never close or
 * settle the channel itself. Here:
 *   1. A viewer opens a channel from its own key and taps three effects. Its node registers the
 *      channel with W through the watch proxy.
 *   2. The browser closes and its profile, IndexedDB and all, is deleted.
 *   3. H force-closes the channel, as its idle-channel policy would.
 *   4. W settles the viewer's share to W's own lock, and the proxy's sweep pays it on to the
 *      viewer's lock: their balance and deposit, less two transaction fees, with no one doing anything.
 * Writes docs/m4/drill-wipe-storage.json.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { CKB, DEVNET, devKeys, onChainCkb, startStack, until } from "../../e2e/src/stack.ts";
import { Report, ckbTip, state, tap, viewerWithChannel } from "./lib.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const r = new Report("wipe-storage");
const viewer = devKeys().browser2;
const w = devKeys().watchtower;
if (!viewer || !w) {
  console.error(`${DEVNET}/keys.json has no browser2 or watchtower key: this drill runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
const RESERVE = 100n * CKB;

const s = await startStack({ verbose, pay: true, dataDir: join(DEVNET, "drill-agent"), sweep: { pollMs: 500 } });
const profile = join(DEVNET, "drill-wipe-profile");
rmSync(profile, { recursive: true, force: true });
let error: unknown;
try {
  if (!s.watch?.sweeper) throw new Error("the stack has no watch proxy with a sweep");
  // An earlier run that stopped half way may have left a settlement to return: let it go out first.
  const sw = s.watch.sweeper;
  const tip = await ckbTip();
  await until("the sweep to catch up with the chain", () => sw.stats().scannedTo > tip && sw.stats().inFlight === 0 && sw.stats().owed === "0", 120_000, 250);
  r.result.leftoversReturned = sw.stats().returned;

  r.step("1. A viewer opens a channel, taps three effects, and its node registers the channel with W");
  const ctx = await chromium.launchPersistentContext(profile, { headless: !headed });
  const pay = await viewerWithChannel(s, ctx, viewer.privateKey);
  const node = (await state(pay))!.nodePubkey!;
  const phases = [await tap(pay, "wave"), await tap(pay, "cheer"), await tap(pay, "wave")];
  r.check("three taps fired", phases.every((p) => p === "fired"), phases);
  await until("nothing held", async () => (await state(pay))!.held === "0", 30_000);
  const balance = BigInt((await state(pay))!.balance!);
  const channel = (await s.H.rpc.listChannels({ pubkey: node as never })).find((c) => c.state.state_name === "ChannelReady");
  if (!channel) throw new Error("the hub has no ready channel with the viewer");
  await until("W to have the channel's latest state", () => s.watch!.stats().queued === 0 && s.watch!.stats().upstream === "up", 20_000);
  r.check("the channel is registered with W through the proxy, and W has every update", s.watch.stats().channels >= 1 && s.watch.stats().refused === 0, s.watch.stats());
  r.result.channel = { id: channel.channel_id, viewerBalance: balance };

  r.step("2. The browser closes, and its storage is deleted");
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
  r.check("the wallet's profile, IndexedDB and all, is gone", !existsSync(profile));
  const viewerL1Before = await onChainCkb(viewer.args);
  const wBefore = await onChainCkb(w.args);

  r.step("3. The hub force-closes the channel");
  const closeAt = Date.now();
  await s.H.rpc.shutdownChannel({ channel_id: channel.channel_id, force: true });
  await until("the hub to see the channel closed", async () => {
    const c = (await s.H.rpc.listChannels({ pubkey: node as never, include_closed: true })).find((x) => x.channel_id === channel.channel_id);
    return c && c.state.state_name === "Closed";
  }, 120_000, 500);
  r.result.hubSeesClosedMs = Date.now() - closeAt;

  r.step("4. W settles the viewer's share and the sweep pays it back to the viewer's lock");
  const sweeper = s.watch.sweeper;
  const seen = await until("W's settlement to be found", () => sweeper.recoveredFor(viewer.args).find((x) => x.channelId === channel.channel_id), 180_000, 250);
  r.result.closeToSettlementFoundMs = Date.now() - closeAt;
  const back = await until("the sweep to commit", () => sweeper.recoveredFor(viewer.args).find((x) => x.channelId === channel.channel_id && x.status === "returned"), 120_000, 250);
  r.result.closeToReturnedMs = Date.now() - closeAt;
  const log = (await (await fetch(`${s.watch.url}/sweeps`)).json()) as {
    sweeps: Array<{ sweepTx: string; payTo: string; paid: string; fee: string; status: string; settlements: string[] }>;
    recovered: Array<{ settlementTx: string; amount: string; status: string }>;
  };
  const sweep = log.sweeps.find((x) => x.sweepTx === back.sweepTx)!;
  const viewerL1After = await until("the viewer's lock to show it", async () => {
    const now = await onChainCkb(viewer.args);
    return now > viewerL1Before ? now : null;
  }, 30_000, 250);
  const got = viewerL1After - viewerL1Before;
  const lost = balance + RESERVE - got;
  r.result.recovery = { settlementTx: seen.settlementTx, sweepTx: back.sweepTx, owed: back.amount, paid: sweep.paid, sweepFee: sweep.fee, viewerGot: got, lostToFees: lost };
  r.check("W settled the viewer's whole side: their balance plus their 100 CKB deposit, less W's fee", BigInt(back.amount) <= balance + RESERVE && balance + RESERVE - BigInt(back.amount) < CKB / 10_000n, { owed: back.amount, side: balance + RESERVE });
  r.check("the sweep paid it to the viewer's own lock, with no one doing anything", got === BigInt(sweep.paid) && sweep.payTo === viewer.args && sweep.status === "done", { got, sweep });
  r.check("the viewer lost only the two transaction fees, under 0.0001 CKB", lost >= 0n && lost < CKB / 10_000n, { lost });
  const wAfter = await until("W's change to be on chain", async () => {
    const now = await onChainCkb(w.args);
    return now === wBefore ? now : null;
  }, 30_000, 250).catch(() => null);
  r.check("W's own float is just as it was", wAfter === wBefore, { before: wBefore, after: await onChainCkb(w.args) });
  r.check("the public log shows the settlement, the sweep and where it went", log.recovered.some((x) => x.settlementTx === seen.settlementTx && x.status === "returned") && sweep.settlements.includes(seen.settlementTx));
} catch (e) {
  error = e;
} finally {
  await s.stop();
}
process.exit(r.finish(error) ? 0 : 1);
