/**
 * Spike 9b: does one failed tap lock a viewer out of the streamer, and does trampoline routing fix it?
 *
 * Spike 9 showed that while S was away, H answered UnknownNextPeer. fnn's payment history
 * (history.rs) then records the H->S hint channel with fail_amount = 0, and the amount it believes
 * can pass grows only as trunc(e^(t / 30 min)) shannons, so a 1 CKB tap stays at probability 0 for
 * ~9 h. Spike 9 escaped only because held effects settled afterwards and reset the record.
 *
 * Trampoline routing (send_payment with trampoline_hops = [H]) routes only V->H; failures beyond
 * the trampoline node are not recorded against the payer's route (history.rs record_payment_fail).
 *
 *  0  baseline: 5 hint taps, 5 trampoline taps (fee, latency)
 *  1  S stopped; 1 hint tap fails; S restarted; then every 10 s for LOCKOUT_S: one hint tap and
 *     one trampoline tap
 *  2  S stopped; 1 trampoline tap fails; S restarted; trampoline taps straight away
 *  3  hold invoices over trampoline: settle -> Success, cancel -> Failed (and the next tap works);
 *     TLC expiries seen on V->H and H->S compared with the hint route
 *  4  V restarted: is the hint lockout still there (is the history persisted)?
 */
import {
  CROWDCUE,
  type Channel,
  type Hex,
  ckb,
  fromHex,
  liveTlcs,
  maxFeeForHubHop,
  toHex,
  waitInvoiceStatus,
  waitPayment,
} from "@crowdcue/fiber-rpc";
import { type DevNode, hubHint, loadAll, newPreimage, stats, writeResult } from "./devnet.js";
import { hubToStreamer, log, sleep, startNode, stopNode } from "./recovery.js";

// If anything throws while S or V is stopped, bring them back before exiting.
process.on("unhandledRejection", async (e) => {
  console.error(e);
  await startNode("streamer").catch(() => undefined);
  await startNode("viewer").catch(() => undefined);
  process.exit(1);
});
const AMOUNT = ckb(1n) / 100n; // 0.01 CKB, the size of a real effect
// Trampoline needs final_expiry_delta + 3 x 4 h + 160 min (graph.rs trampoline_forward_expiry_delta)
// inside tlc_expiry_limit minus fnn's 4 h random-padding reserve: 4 h + 14 h 40 m + 4 h = 22 h 40 m.
const TRAMPOLINE_TLC_EXPIRY_LIMIT = toHex(BigInt(Number(process.env.TRAMPOLINE_LIMIT_H ?? 24) * 3_600_000));
const LOCKOUT_S = Number(process.env.LOCKOUT_S ?? 180);
let { V, H, S } = await loadAll();
const hsChannel = await hubToStreamer(H, S);
const hint = hubHint(hsChannel, H.pubkey);
type Mode = "hint" | "trampoline";
interface Tap {
  mode: Mode;
  status: string;
  ms: number;
  feeShannons: number | null;
  error: string | null;
  hash: Hex;
  preimage: Hex;
}

async function invoice(hold = false) {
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
  return { preimage, hash, address: inv.invoice_address };
}

async function tap(mode: Mode, opts: { hold?: boolean; wait?: boolean; inv?: Awaited<ReturnType<typeof invoice>> } = {}): Promise<Tap> {
  const { preimage, hash, address } = opts.inv ?? (await invoice(opts.hold));
  const t0 = performance.now();
  try {
    await V.rpc.sendPayment({
      invoice: address,
      ...(mode === "hint" ? { hop_hints: [hint] } : { trampoline_hops: [H.pubkey] }),
      max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
      max_fee_amount: toHex(maxFeeForHubHop(AMOUNT)),
      tlc_expiry_limit: mode === "hint" ? CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT : TRAMPOLINE_TLC_EXPIRY_LIMIT,
    });
  } catch (e) {
    return { mode, status: "RpcError", ms: performance.now() - t0, feeShannons: null, error: (e instanceof Error ? e.message : String(e)).slice(0, 240), hash, preimage };
  }
  if (opts.wait === false) return { mode, status: "Sent", ms: 0, feeShannons: null, error: null, hash, preimage };
  const p = await waitPayment(V.rpc, hash, { intervalMs: 50, timeoutMs: 30_000 }).catch(() => null);
  return {
    mode,
    status: p?.status ?? "Timeout",
    ms: performance.now() - t0,
    feeShannons: p?.fee !== undefined ? Number(fromHex(p.fee)) : null,
    error: p?.failed_error ?? null,
    hash,
    preimage,
  };
}
const brief = (t: Tap) => ({ mode: t.mode, status: t.status, ms: Math.round(t.ms), fee: t.feeShannons, error: t.error });

async function waitLinkReady() {
  const t0 = performance.now();
  for (let i = 0; i < 300; i++) {
    const peers = (await H.rpc.listPeers().catch(() => [])).map((p) => p.pubkey);
    const ch = (await H.rpc.listChannels({ pubkey: S.pubkey }).catch(() => [] as Channel[])).find((c) => c.channel_id === hsChannel.channel_id);
    if (peers.includes(S.pubkey) && ch?.state.state_name === "ChannelReady" && ch.enabled) return performance.now() - t0;
    await sleep(200);
  }
  throw new Error("H<->S link did not come back");
}

async function vLive() {
  return (await V.rpc.listChannels({ pubkey: H.pubkey })).reduce((n, c) => n + liveTlcs(c).length, 0);
}

const result: Record<string, unknown> = { spike: "9b", date: new Date().toISOString(), amountCkb: 0.01, trampolineTlcExpiryLimitMs: Number(BigInt(TRAMPOLINE_TLC_EXPIRY_LIMIT)), maxFeeShannons: Number(maxFeeForHubHop(AMOUNT)), vLiveTlcsAtStart: await vLive() };

// ---- 0: baseline -------------------------------------------------------------------------------
log("0: baseline, 5 hint + 5 trampoline taps");
const base: Tap[] = [];
for (let i = 0; i < 5; i++) base.push(await tap("hint"));
for (let i = 0; i < 5; i++) base.push(await tap("trampoline"));
result.baseline = {
  hint: {
    outcomes: base.filter((t) => t.mode === "hint").map((t) => t.status),
    fee: base.filter((t) => t.mode === "hint").map((t) => t.feeShannons),
    ms: stats(base.filter((t) => t.mode === "hint" && t.status === "Success").map((t) => t.ms)),
    errors: [...new Set(base.filter((t) => t.mode === "hint" && t.error).map((t) => t.error))],
  },
  trampoline: {
    outcomes: base.filter((t) => t.mode === "trampoline").map((t) => t.status),
    fee: base.filter((t) => t.mode === "trampoline").map((t) => t.feeShannons),
    ms: stats(base.filter((t) => t.mode === "trampoline" && t.status === "Success").map((t) => t.ms)),
    errors: [...new Set(base.filter((t) => t.mode === "trampoline" && t.error).map((t) => t.error))],
  },
};
log(`0: ${JSON.stringify(result.baseline)}`);

// ---- 1: hint lockout ---------------------------------------------------------------------------
log("1: stopping S, one hint tap while it is away");
const inv1 = await invoice();
await stopNode("streamer");
const failedWhileAway = await tap("hint", { inv: inv1 });
await startNode("streamer");
({ V, H, S } = await loadAll());
const relinkMs = await waitLinkReady();
log(`1: hint tap while S away -> ${failedWhileAway.status} (${failedWhileAway.error}); S back, link ready in ${Math.round(relinkMs)} ms`);
const timeline: Array<{ t: number; hint: string; trampoline: string; hintError: string | null }> = [];
const t1 = performance.now();
while (performance.now() - t1 < LOCKOUT_S * 1000) {
  const h = await tap("hint");
  const tr = await tap("trampoline");
  timeline.push({ t: Math.round((performance.now() - t1) / 1000), hint: h.status, trampoline: tr.status, hintError: h.error });
  log(`1: +${timeline.at(-1)!.t}s hint=${h.status} trampoline=${tr.status}`);
  await sleep(10_000);
}
result.lockout = {
  hintTapWhileSAway: brief(failedWhileAway),
  relinkMs,
  timeline,
  hintSucceededAfterRelink: timeline.filter((x) => x.hint === "Success").length,
  trampolineSucceededAfterRelink: timeline.filter((x) => x.trampoline === "Success").length,
  samples: timeline.length,
};

// ---- 2: trampoline across an S outage ----------------------------------------------------------
log("2: stopping S, one trampoline tap while it is away");
const inv2 = await invoice();
await stopNode("streamer");
const trWhileAway = await tap("trampoline", { inv: inv2 });
await startNode("streamer");
({ V, H, S } = await loadAll());
const relink2 = await waitLinkReady();
const after: Tap[] = [];
for (let i = 0; i < 5; i++) after.push(await tap("trampoline"));
result.trampolineOutage = { tapWhileSAway: brief(trWhileAway), relinkMs: relink2, tapsRightAfter: after.map(brief) };
log(`2: ${JSON.stringify(result.trampolineOutage)}`);

// ---- 3: hold invoices + expiries over trampoline -----------------------------------------------
async function heldExpiries(t: Tap) {
  await waitInvoiceStatus(S.rpc, t.hash, ["Received"], { timeoutMs: 30_000 });
  const now = Date.now();
  const find = async (node: DevNode, peer: string) => {
    for (const c of await node.rpc.listChannels({ pubkey: peer })) for (const x of liveTlcs(c)) if (x.payment_hash === t.hash) return Number(fromHex(x.expiry)) - now;
    return null;
  };
  return { vToH_h: ((await find(V, H.pubkey)) ?? NaN) / 3.6e6, hToS_atS_h: ((await find(S, H.pubkey)) ?? NaN) / 3.6e6 };
}
log("3: hold invoices over trampoline (settle, cancel) and expiries");
const heldT = await tap("trampoline", { hold: true, wait: false });
const expT = await heldExpiries(heldT);
await S.rpc.settleInvoice(heldT.hash, heldT.preimage);
const settled = await waitPayment(V.rpc, heldT.hash, { intervalMs: 50, timeoutMs: 30_000 });
const heldH = await tap("hint", { hold: true, wait: false }).catch(() => null);
const expH = heldH && heldH.status === "Sent" ? await heldExpiries(heldH).catch(() => null) : null;
if (heldH && heldH.status === "Sent") await S.rpc.cancelInvoice(heldH.hash).catch(() => undefined);
const cancelT = await tap("trampoline", { hold: true, wait: false });
await waitInvoiceStatus(S.rpc, cancelT.hash, ["Received"], { timeoutMs: 30_000 });
await S.rpc.cancelInvoice(cancelT.hash);
const cancelled = await waitPayment(V.rpc, cancelT.hash, { intervalMs: 50, timeoutMs: 30_000 });
const afterCancel = await tap("trampoline");
result.holdOverTrampoline = {
  settle: { status: settled.status, fee: settled.fee !== undefined ? Number(fromHex(settled.fee)) : null },
  cancel: { status: cancelled.status, error: cancelled.failed_error ?? null },
  nextTapAfterCancel: brief(afterCancel),
  expiriesHours: { trampoline: expT, hint: expH ?? "hint route locked out, not measured" },
};
log(`3: ${JSON.stringify(result.holdOverTrampoline)}`);

// ---- 4: does a restart of V clear the hint lockout? --------------------------------------------
log("4: restarting V, then a hint tap");
await stopNode("viewer");
await startNode("viewer");
({ V, H, S } = await loadAll());
for (let i = 0; i < 100 && !(await V.rpc.listPeers().catch(() => [])).some((p) => p.pubkey === H.pubkey); i++) await sleep(200);
for (let i = 0; i < 100; i++) {
  const ready = (await V.rpc.listChannels({ pubkey: H.pubkey }).catch(() => [] as Channel[])).filter((c) => c.state.state_name === "ChannelReady" && c.enabled);
  if (ready.length > 0) break;
  await sleep(200);
}
const hintAfterRestart = await tap("hint");
const trAfterRestart = await tap("trampoline");
result.afterViewerRestart = { hint: brief(hintAfterRestart), trampoline: brief(trAfterRestart) };
log(`4: ${JSON.stringify(result.afterViewerRestart)}`);
result.vLiveTlcsAtEnd = await vLive();

console.log("wrote", writeResult("spike-09b-route-lockout", result));
