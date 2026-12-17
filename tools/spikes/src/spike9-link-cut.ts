/**
 * Spike 9: the H<->S link under stress.
 *
 *  Part 1, link cut: 5 effects are held (Received, not yet settled). S drops its connection to H
 *   for 20 s while viewers keep tapping. Measure: how taps fail during the cut, whether any
 *   channel force-closes, time to reconnect, and whether the held effects still settle after.
 *  Part 2, admission overflow: a burst of payments as fast as the viewer channels allow, all
 *   funnelled through the single H->S link. fnn's default peer_message_policy is a token bucket
 *   (one message per 5 ms, burst 400); 20 violations ban the peer for 10 minutes. Count the
 *   disconnect/ban log lines on H and S and the payment outcome.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  CROWDCUE,
  type Channel,
  ckb,
  fromHex,
  maxFeeForHubHop,
  toHex,
  waitInvoiceStatus,
  waitPayment,
  type Hex,
} from "@crowdcue/fiber-rpc";
import { DEVNET, type DevNode, hubHint, loadAll, newPreimage, openAndAccept, stats, writeResult } from "./devnet.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { V, H, S } = await loadAll();
const AMOUNT = ckb(1n) / 100n;
const BURST = Number(process.env.BURST ?? 600);
const BURST_CONCURRENCY = Number(process.env.BURST_CONCURRENCY ?? 60);

const ready = (cs: Channel[], pred: (c: Channel) => boolean) => cs.filter((c) => c.state.state_name === "ChannelReady" && !c.funding_udt_type_script && pred(c));
let hs = ready(await H.rpc.listChannels({ pubkey: S.pubkey }), (c) => c.is_one_way && fromHex(c.local_balance) > ckb(100n))[0];
hs ??= await openAndAccept({ opener: H, acceptor: S, fundingAmount: ckb(2000n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, oneWay: true, feeMillionths: 50_000n, acceptorMaxTlc: 125n });
const hint = hubHint(hs, H.pubkey);

const logCount = (role: string, needle: string) => {
  try {
    return Number(execFileSync("grep", ["-c", needle, join(DEVNET, "logs", `${role}.log`)]).toString().trim());
  } catch {
    return 0;
  }
};
const POLICY_LINES = [
  "Disconnecting Fiber peer after ingress admission overflow",
  "Disconnecting peer after repeated Fiber message rate-limit violations",
  "Temporarily banning peer after repeated invalid Fiber messages",
];
const policyCounts = () => Object.fromEntries(["hub", "streamer", "viewer"].map((r) => [r, POLICY_LINES.map((l) => logCount(r, l))]));
const connected = async (a: DevNode, b: DevNode) => (await a.rpc.listPeers()).some((p) => p.pubkey === b.pubkey);
const closedOrClosing = async () =>
  (await H.rpc.listChannels({ include_closed: true })).filter((c) => !["ChannelReady", "NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment", "AwaitingTxSignatures", "AwaitingChannelReady"].includes(c.state.state_name)).length;

async function tap(hold: boolean): Promise<{ hash: Hex; preimage: Hex; sentAt: number }> {
  const { preimage, hash } = newPreimage();
  const inv = await S.rpc.newInvoice({
    amount: toHex(AMOUNT),
    currency: "Fibd",
    ...(hold ? { payment_hash: hash } : { payment_preimage: preimage }),
    hash_algorithm: "sha256",
    expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
    final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
    allow_trampoline_routing: true,
  });
  const sentAt = performance.now();
  await V.rpc.sendPayment({
    invoice: inv.invoice_address,
    hop_hints: [hint],
    max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
    max_fee_amount: toHex(maxFeeForHubHop(AMOUNT)),
    tlc_expiry_limit: CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT,
  });
  return { hash, preimage, sentAt };
}

// ---- Part 1: link cut ----------------------------------------------------------------------------
const closedBefore = await closedOrClosing();
const held = [];
for (let i = 0; i < 5; i++) held.push(await tap(true));
await Promise.all(held.map((t) => waitInvoiceStatus(S.rpc, t.hash, ["Received"], { timeoutMs: 30_000 })));

const cutAt = performance.now();
await S.rpc.disconnectPeer(H.pubkey);
// S or H may redial on their own; sample the link so the report says how long it was really down.
const linkSamples: Array<{ ms: number; up: boolean }> = [];
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    linkSamples.push({ ms: performance.now() - cutAt, up: (await connected(S, H).catch(() => false)) && (await connected(H, S).catch(() => false)) });
    await sleep(250);
  }
})();
const duringCut: Array<{ status: string; ms: number; error?: string | null }> = [];
for (let i = 0; i < 10; i++) {
  try {
    const t = await tap(false);
    const p = await waitPayment(V.rpc, t.hash, { intervalMs: 100, timeoutMs: 15_000 }).catch(() => null);
    duringCut.push({ status: p?.status ?? "Timeout", ms: performance.now() - t.sentAt, error: p?.failed_error });
  } catch (e) {
    duringCut.push({ status: "RpcError", ms: 0, error: e instanceof Error ? e.message : String(e) });
  }
  await sleep(1000);
}
while (performance.now() - cutAt < 20_000) await sleep(200);
sampling = false;
await sampler;
const firstUp = linkSamples.find((x) => x.up);
const reconnectStart = performance.now();
await S.rpc.connectPeer({ address: H.p2pAddr }).catch(() => undefined);
let reconnectMs: number | null = null;
for (let i = 0; i < 300; i++) {
  if ((await connected(S, H)) && (await connected(H, S))) {
    reconnectMs = performance.now() - reconnectStart;
    break;
  }
  await sleep(100);
}
// Held effects: settle now, they must all reach Success on V.
await Promise.all(held.map((t) => S.rpc.settleInvoice(t.hash, t.preimage)));
const heldOutcome = await Promise.all(held.map((t) => waitPayment(V.rpc, t.hash, { intervalMs: 100, timeoutMs: 60_000 }).then((p) => p.status).catch(() => "Timeout")));
const after = await tap(false);
const afterOutcome = await waitPayment(V.rpc, after.hash, { intervalMs: 100, timeoutMs: 30_000 }).then((p) => p.status).catch(() => "Timeout");
const linkCut = {
  cutSeconds: 20,
  linkSamplesDuringCut: linkSamples.length,
  linkUpSamplesDuringCut: linkSamples.filter((x) => x.up).length,
  autoRedialMs: firstUp ? firstUp.ms : null,
  tapsDuringCut: duringCut.length,
  outcomesDuringCut: duringCut.reduce<Record<string, number>>((a, d) => ((a[d.status] = (a[d.status] ?? 0) + 1), a), {}),
  failLatencyMs: stats(duringCut.filter((d) => d.status === "Failed").map((d) => d.ms)),
  errorsDuringCut: [...new Set(duringCut.map((d) => d.error).filter(Boolean))],
  reconnectMs,
  heldEffectsAfterReconnect: heldOutcome.reduce<Record<string, number>>((a, s) => ((a[s] = (a[s] ?? 0) + 1), a), {}),
  firstTapAfterReconnect: afterOutcome,
  channelsClosedOrClosing: { before: closedBefore, after: await closedOrClosing() },
};
console.log("link cut:", JSON.stringify(linkCut, null, 2));

// ---- Part 2: admission overflow -------------------------------------------------------------------
const policyBefore = policyCounts();
const disconnects: string[] = [];
let watching = true;
const watcher = (async () => {
  let wasUp = true;
  while (watching) {
    const up = (await connected(H, S).catch(() => false)) && (await connected(V, H).catch(() => false));
    if (wasUp && !up) disconnects.push(new Date().toISOString());
    wasUp = up;
    await sleep(100);
  }
})();
const results: Array<{ status: string; ms: number; error?: string | null }> = [];
const t0 = performance.now();
let next = 0;
await Promise.all(
  Array.from({ length: BURST_CONCURRENCY }, async () => {
    while (next < BURST) {
      next++;
      try {
        const t = await tap(false);
        const p = await waitPayment(V.rpc, t.hash, { intervalMs: 50, timeoutMs: 60_000 }).catch(() => null);
        results.push({ status: p?.status ?? "Timeout", ms: performance.now() - t.sentAt, error: p?.failed_error });
      } catch (e) {
        results.push({ status: "RpcError", ms: 0, error: e instanceof Error ? e.message.slice(0, 160) : String(e) });
      }
    }
  }),
);
const wallMs = performance.now() - t0;
watching = false;
await watcher;
const policyAfter = policyCounts();
const ok = results.filter((r) => r.status === "Success").length;
const overflow = {
  burst: BURST,
  concurrency: BURST_CONCURRENCY,
  wallMs,
  successPerSecond: ok / (wallMs / 1000),
  outcomes: results.reduce<Record<string, number>>((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {}),
  latencyMs: stats(results.filter((r) => r.status === "Success").map((r) => r.ms)),
  errors: [...new Set(results.map((r) => r.error).filter(Boolean))].slice(0, 8),
  linkDropsObserved: disconnects.length,
  policyLogLines: { lines: POLICY_LINES, before: policyBefore, after: policyAfter },
  stillConnectedAfter: { hubStreamer: await connected(H, S), viewerHub: await connected(V, H) },
  channelsClosedOrClosing: await closedOrClosing(),
};
console.log("overflow:", JSON.stringify(overflow, null, 2));
console.log("wrote", writeResult("spike-09-link-cut", { spike: 9, date: new Date().toISOString(), linkCut, overflow }));
