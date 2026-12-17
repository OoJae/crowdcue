/**
 * Spike 3b: what happens to viewer protection when the browser node's link to W breaks.
 *
 * fiber-js forwards channel events to W as they happen (event_handler.rs: create_watch_channel on
 * funding, update_* on every commitment / revocation). A failed forward is logged and dropped;
 * nothing is replayed after a reconnect or a node restart.
 *
 *  D2  W down (RPC port closed) when the viewer's node starts.
 *  E2  W restarts mid-session; the page then restarts its fiber node (same keys, same IndexedDB)
 *      and the viewer taps once more; then tab closed + wiped, H force-closes. Recovered by W?
 *  E3  Same as E2 without the extra tap. Recovered by W?
 */
import { randomBytes } from "node:crypto";
import { CROWDCUE, type Hex, ckb, fromHex, waitChannelReady } from "@crowdcue/fiber-rpc";
import { type BrowserNode, browserConfig, devKeys, launchBrowserNode, startHarness } from "./browser.js";
import { hubHint, loadAll, lockCapacity, openAndAccept, writeResult } from "./devnet.js";
import { CKB, hubToStreamer, log, pay, quiescent, sleep, startWatchtower, stopWatchtower, sweep, waitPeer, waitWatchtowerSettlement } from "./recovery.js";

const keys = devKeys();
const { H, S } = await loadAll();
const h = await startHarness(5181);
const hint = hubHint(await hubToStreamer(H, S), H.pubkey);
const forwardErrors = (B: BrowserNode) => B.logs.filter((l) => /Failed to forward event to standalone watchtower/.test(l)).length;
const watchtowerLines = (B: BrowserNode) => [...new Set(B.logs.filter((l) => /watchtower/i.test(l)).map((l) => l.replace(/%c|color:.*$/g, "").trim().slice(0, 220)))].slice(0, 6);

async function restartNode(B: BrowserNode, args: Record<string, unknown>) {
  await B.page.evaluate(() => (window as any).cc.stop());
  await B.page.evaluate((a) => (window as any).cc.start(a), args);
}

async function closeAndRecover(B: BrowserNode, channelId: Hex, viewerArgs: string) {
  const onB = await quiescent(B, H.pubkey, channelId);
  const bLocal = fromHex(onB.local_balance);
  const wBefore = await lockCapacity(keys.watchtower!.args);
  await B.context.close();
  await H.rpc.shutdownChannel({ channel_id: channelId, force: true });
  const settled = await waitWatchtowerSettlement(wBefore, 4 * 60_000);
  const swept = settled.delta > 0n ? await sweep(settled.delta, viewerArgs) : null;
  return { bLocalCkb: CKB(bLocal), watchtowerSettledCkb: CKB(settled.delta), msToSettlement: settled.firstRiseMs, recovered: settled.delta > 0n, sweepFeeCkb: swept ? CKB(swept.fee) : null };
}

async function openWithTap(B: BrowserNode) {
  const ch = await openAndAccept({ opener: B, acceptor: H, fundingAmount: ckb(500n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, acceptorMaxTlc: 20n });
  await waitChannelReady(H.rpc, B.pubkey, (c) => c.channel_id === ch.channel_id);
  await pay(B, S, hint, ckb(10n));
  return ch.channel_id;
}

const { config, spec } = browserConfig(H.p2pAddr);

// ---- D2: W down at start() ---------------------------------------------------------------------
log("D2: W stopped (port closed); starting a viewer node");
await stopWatchtower();
let d2: Record<string, unknown>;
{
  const t0 = Date.now();
  try {
    const B = await launchBrowserNode(h, { name: "browser2", fiberKey: randomBytes(32).toString("hex"), ckbKey: keys.browser2!.privateKey, config, spec });
    d2 = { started: true, startMs: Date.now() - t0 };
    await waitPeer(B, H);
    const channelId = await openWithTap(B);
    d2.forwardErrorsWhileWDown = forwardErrors(B);
    await startWatchtower();
    await pay(B, S, hint, ckb(10n)); // first update after W is back
    d2.forwardErrorsAfterWBack = forwardErrors(B) - (d2.forwardErrorsWhileWDown as number);
    d2.watchtowerLogLines = watchtowerLines(B);
    d2.recovery = await closeAndRecover(B, channelId, keys.browser2!.args);
  } catch (e) {
    d2 = { started: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 400), ms: Date.now() - t0 };
    await startWatchtower();
  }
}
log(`D2: ${JSON.stringify(d2)}`);

// ---- E2 / E3: W restart mid-session, then a node restart, with / without a later tap -------------
async function restartScenario(name: "browser4" | "browser1", tapAfterNodeRestart: boolean) {
  const fiberKey = randomBytes(32).toString("hex");
  const startArgs = { config, spec, fiberKey, ckbKey: keys[name]!.privateKey, dbPrefix: `/${name}-e`, logLevel: "info" };
  const B = await launchBrowserNode(h, { name, fiberKey, ckbKey: keys[name]!.privateKey, config, spec, dbPrefix: `/${name}-e` });
  await waitPeer(B, H);
  const channelId = await openWithTap(B);
  log(`${name}: channel ${channelId.slice(0, 10)} open, 1 tap; restarting W`);
  await stopWatchtower();
  await sleep(1000);
  await startWatchtower();
  await pay(B, S, hint, ckb(10n)); // this update cannot reach W (dead socket)
  const errsBeforeNodeRestart = forwardErrors(B);
  await restartNode(B, startArgs);
  await waitPeer(B, H, 30_000);
  await waitChannelReady(B.rpc, H.pubkey, (c) => c.channel_id === channelId, { timeoutMs: 60_000 });
  if (tapAfterNodeRestart) await pay(B, S, hint, ckb(10n));
  const errsAfter = forwardErrors(B) - errsBeforeNodeRestart;
  log(`${name}: node restarted${tapAfterNodeRestart ? ", 1 more tap" : ""}; wiping + force-closing`);
  const recovery = await closeAndRecover(B, channelId, keys[name]!.args);
  return { tapAfterNodeRestart, forwardErrorsBeforeNodeRestart: errsBeforeNodeRestart, forwardErrorsAfterNodeRestart: errsAfter, recovery };
}
const e2 = await restartScenario("browser4", true);
log(`E2: ${JSON.stringify(e2)}`);
const e3 = await restartScenario("browser1", false);
log(`E3: ${JSON.stringify(e3)}`);

console.log("wrote", writeResult("spike-03b-watchtower-link", { spike: "3b", date: new Date().toISOString(), d2, e2, e3 }));
await h.close();
