/**
 * Spike 3: viewer force-close recovery through the operator watchtower W.
 *
 *  A. A browser viewer B (fiber-js 0.10.1 in headless Chromium) registers with W as its standalone
 *     watchtower, opens B<->H, and pays the streamer 3 times through H.
 *  B. The tab is closed and its site data wiped (the browser context is discarded), so B's keys
 *     and channel state are gone. H force-closes B<->H. W holds B's settlement key and must settle
 *     B's share on its own; it settles to W's lock (watchtower/actor.rs, fee_provider_lock_script).
 *  C. Sweep-back: W pays B's settled share to B's own address. Pass = the viewer's wallet ends
 *     where a cooperative close would have left it, minus on-chain fees, with no manual step by B.
 *  D. W down at start(): what a viewer sees when the watchtower is unreachable.
 *  E. W restarted while B is live: do later channel updates still reach W, and is B still
 *     recoverable afterwards?
 *
 * Production mapping: the browser key is the passkey-derived key; the sweep destination is the
 * viewer's passkey address, known to watch-proxy from the viewer's registration.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ccc, devClient, secp256k1Lock, waitCommitted, type Hex as CkbHex } from "@crowdcue/ckb";
import {
  CROWDCUE,
  type Channel,
  ckb,
  fromHex,
  liveTlcs,
  maxFeeForHubHop,
  toHex,
  waitChannelReady,
  waitPayment,
} from "@crowdcue/fiber-rpc";
import { type BrowserNode, browserConfig, devKeys, launchBrowserNode, startHarness } from "./browser.js";
import { CKB_RPC, DEVNET, ROOT, type DevNode, hubHint, loadAll, lockCapacity, newPreimage, openAndAccept, tipNumber, writeResult } from "./devnet.js";

const keys = devKeys();
const dep = JSON.parse(readFileSync(join(DEVNET, "deployment.json"), "utf8")) as { secp256k1DepGroup: { txHash: CkbHex } };
const { H, S } = await loadAll();
const h = await startHarness();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CKB = (x: bigint) => Number(x) / 1e8;
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

async function waitPeer(B: DevNode, timeoutMs = 20_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await B.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) return Date.now() - t0;
    await sleep(200);
  }
  throw new Error("browser node never peered with H");
}

async function hubToStreamer(): Promise<Channel> {
  const hs = (await H.rpc.listChannels({ pubkey: S.pubkey })).find(
    (c) => c.state.state_name === "ChannelReady" && c.is_one_way && !c.funding_udt_type_script && fromHex(c.local_balance) > ckb(200n),
  );
  return hs ?? openAndAccept({ opener: H, acceptor: S, fundingAmount: ckb(1000n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, oneWay: true, feeMillionths: 50_000n, acceptorMaxTlc: 125n });
}

async function pay(B: DevNode, hint: ReturnType<typeof hubHint>, amount: bigint) {
  const { preimage, hash } = newPreimage();
  const inv = await S.rpc.newInvoice({
    amount: toHex(amount),
    currency: "Fibd",
    payment_preimage: preimage,
    hash_algorithm: "sha256",
    expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
    final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
    allow_trampoline_routing: true,
  });
  await B.rpc.sendPayment({
    invoice: inv.invoice_address,
    hop_hints: [hint],
    max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
    max_fee_amount: toHex(maxFeeForHubHop(amount)),
    tlc_expiry_limit: CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT,
  });
  const p = await waitPayment(B.rpc, hash, { intervalMs: 100, timeoutMs: 30_000 });
  if (p.status !== "Success") throw new Error(`payment failed: ${p.failed_error}`);
}

/** Channel as seen from B, once no TLC is moving. */
async function quiescent(node: DevNode, peer: string, channelId: string): Promise<Channel> {
  for (let i = 0; i < 100; i++) {
    const c = (await node.rpc.listChannels({ pubkey: peer as never })).find((x) => x.channel_id === channelId);
    if (c && liveTlcs(c).length === 0) return c;
    await sleep(200);
  }
  throw new Error("channel did not quiesce");
}

const wtLogMatches = (needle: string) => {
  try {
    return Number(execFileSync("grep", ["-c", needle, join(DEVNET, "logs", "watchtower.log")]).toString().trim());
  } catch {
    return 0;
  }
};

/** Wait until W's lock capacity rises above `before` and holds steady for 15 s. */
async function waitWatchtowerSettlement(before: bigint, timeoutMs: number) {
  const t0 = Date.now();
  let last = before;
  let stableSince = 0;
  let firstRiseMs: number | null = null;
  while (Date.now() - t0 < timeoutMs) {
    const now = await lockCapacity(keys.watchtower!.args);
    if (now !== last) {
      if (firstRiseMs === null && now > before) firstRiseMs = Date.now() - t0;
      last = now;
      stableSince = Date.now();
    } else if (firstRiseMs !== null && Date.now() - stableSince > 15_000) {
      return { delta: last - before, firstRiseMs, settledMs: stableSince - t0 };
    }
    await sleep(1000);
  }
  return { delta: last - before, firstRiseMs, settledMs: null };
}

function devnetLib(fn: "stop_watchtower" | "start_nodes") {
  const script =
    fn === "stop_watchtower"
      ? `source infra/devnet/lib.sh; f="$dev/watchtower.pid"; kill "$(cat "$f")"; rm -f "$f"`
      : `source infra/devnet/lib.sh; start_nodes`;
  return execFileSync("bash", ["-c", script], { cwd: ROOT }).toString();
}

async function sweep(amount: bigint, toArgs: string) {
  const client = devClient(CKB_RPC, { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash });
  const w = new ccc.SignerCkbPrivateKey(client, keys.watchtower!.privateKey);
  const tx = ccc.Transaction.from({ outputs: [{ lock: secp256k1Lock(toArgs as CkbHex), capacity: amount }] });
  await tx.completeInputsByCapacity(w);
  await tx.completeFeeBy(w, 1000);
  const fee = await tx.getFee(client);
  const hash = await w.sendTransaction(tx);
  await waitCommitted(client, hash as CkbHex);
  return { txHash: hash, fee };
}

/**
 * A + B + C for one browser viewer. `beforeClose` runs while B is live (used by phase E).
 * Returns the viewer's wallet accounting end to end.
 */
async function recoveryRun(name: "browser1" | "browser3", opts: { payments: number; beforeClose?: (B: BrowserNode, hint: ReturnType<typeof hubHint>) => Promise<unknown> }) {
  const viewerArgs = keys[name]!.args;
  const wallet0 = await lockCapacity(viewerArgs);
  const { config, spec } = browserConfig(H.p2pAddr);
  const B = await launchBrowserNode(h, { name, fiberKey: randomBytes(32).toString("hex"), ckbKey: keys[name]!.privateKey, config, spec });
  const peerMs = await waitPeer(B);
  const funding = ckb(500n);
  const wtBefore = wtLogMatches("create_watch_channel") + wtLogMatches("CreateChannel");
  const bh = await openAndAccept({ opener: B, acceptor: H, fundingAmount: funding, acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, acceptorMaxTlc: 20n });
  await waitChannelReady(H.rpc, B.pubkey, (c) => c.channel_id === bh.channel_id);
  log(`${name}: peered in ${peerMs} ms, channel ${bh.channel_id.slice(0, 10)} ready`);
  const wallet1 = await lockCapacity(viewerArgs);
  const hint = hubHint(await hubToStreamer(), H.pubkey);
  const amount = ckb(10n);
  for (let i = 0; i < opts.payments; i++) await pay(B, hint, amount);
  const extra = opts.beforeClose ? await opts.beforeClose(B, hint) : null;
  const onB = await quiescent(B, H.pubkey, bh.channel_id);
  const onH = await quiescent(H, B.pubkey, bh.channel_id);
  const bLocal = fromHex(onB.local_balance);
  log(`${name}: paid ${opts.payments}x 10 CKB; B local ${CKB(bLocal)} CKB, H sees remote ${CKB(fromHex(onH.remote_balance))} CKB`);
  const wtAfterOpen = wtLogMatches("create_watch_channel") + wtLogMatches("CreateChannel");

  // B: tab closed + site data wiped, then the hub force-closes.
  const wBefore = await lockCapacity(keys.watchtower!.args);
  await B.context.close();
  const forceTip = await tipNumber();
  const tForce = Date.now();
  await H.rpc.shutdownChannel({ channel_id: bh.channel_id, force: true });
  log(`${name}: tab closed + storage wiped; H force-closed at block ${forceTip}; waiting for W`);
  const settled = await waitWatchtowerSettlement(wBefore, 10 * 60_000);
  log(`${name}: W lock +${CKB(settled.delta)} CKB (first rise ${settled.firstRiseMs} ms after force-close)`);

  // C: sweep-back to the viewer's own address.
  let sweepRes: { txHash: string; fee: bigint } | null = null;
  if (settled.delta > 0n) sweepRes = await sweep(settled.delta, viewerArgs);
  const wallet2 = await lockCapacity(viewerArgs);
  const paidOut = BigInt(opts.payments) * (amount + maxFeeForHubHop(amount) - 1n);
  // What a cooperative close would have returned: B's local balance (and B's reserve is part of it on
  // close). Compare the wallet against "start - paid out" to get the true end-to-end loss.
  const loss = wallet0 - paidOut - wallet2;
  return {
    viewer: name,
    channelId: bh.channel_id,
    browserPeerMs: peerMs,
    watchtowerLogCreateLines: { before: wtBefore, after: wtAfterOpen },
    fundingCkb: CKB(funding),
    paymentsCkb: CKB(paidOut),
    bLocalAtCloseCkb: CKB(bLocal),
    walletCkb: { start: CKB(wallet0), afterOpen: CKB(wallet1), afterSweep: CKB(wallet2) },
    forceClose: { atBlock: forceTip, msToFirstWatchtowerSettlement: settled.firstRiseMs, msToSettled: settled.settledMs, elapsedMs: Date.now() - tForce },
    watchtowerSettledCkb: CKB(settled.delta),
    sweep: sweepRes ? { txHash: sweepRes.txHash, feeCkb: CKB(sweepRes.fee) } : null,
    endToEndLossCkb: CKB(loss),
    recovered: settled.delta > 0n,
    extra,
    browserWarnings: B.logs.filter((l) => /WARN|ERROR|panic/.test(l)).map((l) => l.replace(/%c/g, "").slice(0, 200)).slice(0, 12),
  };
}

// ---- A/B/C: baseline recovery ------------------------------------------------------------------
const baseline = await recoveryRun("browser1", { payments: 3 });
console.log(JSON.stringify(baseline, null, 2));

// ---- D: W down at start() ----------------------------------------------------------------------
log("D: stopping W, starting a browser node that points at it");
devnetLib("stop_watchtower");
await sleep(1000);
let wDown: { started: boolean; error?: string; ms: number };
{
  const t0 = Date.now();
  try {
    const { config, spec } = browserConfig(H.p2pAddr);
    const B2 = await launchBrowserNode(h, { name: "browser2", fiberKey: randomBytes(32).toString("hex"), ckbKey: keys.browser2!.privateKey, config, spec });
    wDown = { started: true, ms: Date.now() - t0 };
    await B2.context.close();
  } catch (e) {
    wDown = { started: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 400), ms: Date.now() - t0 };
  }
}
log(`D: ${JSON.stringify(wDown)}`);
devnetLib("start_nodes");
await sleep(2000);

// ---- E: W restarted while the viewer is live ----------------------------------------------------
log("E: W restart while browser3 is live, then more payments, then wipe + force-close");
const restartDuringSession = await recoveryRun("browser3", {
  payments: 1,
  beforeClose: async (B, hint) => {
    devnetLib("stop_watchtower");
    await sleep(1500);
    devnetLib("start_nodes");
    await sleep(3000);
    // These updates happen after W's socket dropped.
    await pay(B, hint, ckb(10n));
    await pay(B, hint, ckb(10n));
    await sleep(2000);
    return {
      paymentsAfterWatchtowerRestart: 2,
      forwardErrors: B.logs.filter((l) => /Failed to forward event to standalone watchtower/.test(l)).length,
    };
  },
});
console.log(JSON.stringify(restartDuringSession, null, 2));

const summary = {
  spike: 3,
  date: new Date().toISOString(),
  network: "local devnet (tools/devnet; ckb 0.202.0, fnn 0.10.1 release, fiber-js 0.10.1 in headless Chromium)",
  baseline,
  watchtowerDownAtStart: wDown,
  watchtowerRestartedDuringSession: restartDuringSession,
};
console.log("wrote", writeResult("spike-03-watchtower-recovery", summary));
await h.close();
