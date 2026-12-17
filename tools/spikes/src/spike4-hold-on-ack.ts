/**
 * Spike 4: "charged only if it fired".
 * Effects are HOLD invoices on S. When S sees Received it "fires" the effect (simulated overlay),
 * then settles on ack or cancels on failure/timeout.
 *  - Baseline: N regular invoices (S holds the preimage, auto-settles) -> latency to Success.
 *  - Hold-on-ack: N hold invoices settled immediately on (simulated) ack -> added p50.
 *  - Failure injection: TAPS taps, FAIL_RATE forced failures -> cancel. Every failed effect must be
 *    Failed on V (not charged), every fired one Success, and V's balance must move by exactly
 *    sum(fired amounts + fees).
 * Pass: <= 300 ms added at p50 and 0 charged-but-not-fired.
 */
import { CROWDCUE, ckb, fromHex, liveTlcs, maxFeeForHubHop, toHex, waitInvoiceStatus, waitPayment, type Channel } from "@crowdcue/fiber-rpc";
import { ROUTE, hubHint, loadAll, newPreimage, payRoute, stats, writeResult } from "./devnet.js";

const N = Number(process.env.N ?? 100);
const TAPS = Number(process.env.TAPS ?? 500);
const FAIL_RATE = Number(process.env.FAIL_RATE ?? 0.2);
const AMOUNT = ckb(1n) / 10n; // 0.1 CKB per tap

const { V, H, S } = await loadAll();
const ready = (cs: Channel[], pred: (c: Channel) => boolean) => cs.find((c) => c.state.state_name === "ChannelReady" && !c.funding_udt_type_script && pred(c));
const vh = ready(await V.rpc.listChannels({ pubkey: H.pubkey }), (c) => !c.is_one_way);
const hs = ready(await H.rpc.listChannels({ pubkey: S.pubkey }), (c) => c.is_one_way);
if (!vh || !hs) throw new Error("run spike1 first to open V<->H and H->S CKB channels");
const hint = hubHint(hs, H.pubkey);
const payBase = payRoute(AMOUNT, H.pubkey, hint, "effect");
const invBase = {
  amount: toHex(AMOUNT),
  currency: "Fibd" as const,
  hash_algorithm: "sha256" as const,
  expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
  final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
  allow_trampoline_routing: true,
};
/**
 * V's balance across all its CKB channels to H, read once nothing is in flight (two equal reads
 * 500 ms apart, no live TLCs). Over trampoline, V's router may use any of them.
 */
const vBalance = async () => {
  let prev = -1n;
  for (;;) {
    const cs = (await V.rpc.listChannels({ pubkey: H.pubkey })).filter((c) => !c.funding_udt_type_script);
    const bal = cs.reduce((a, c) => a + fromHex(c.local_balance), 0n);
    if (cs.every((c) => liveTlcs(c).length === 0) && bal === prev) return bal;
    prev = bal;
    await new Promise((r) => setTimeout(r, 500));
  }
};

// --- Baseline: regular invoices ------------------------------------------------
const baseline: number[] = [];
for (let i = 0; i < N; i++) {
  const { preimage } = newPreimage();
  const inv = await S.rpc.newInvoice({ ...invBase, payment_preimage: preimage });
  const t0 = performance.now();
  const r = await V.rpc.sendPayment({ ...payBase, invoice: inv.invoice_address });
  const p = await waitPayment(V.rpc, r.payment_hash, { intervalMs: 10 });
  if (p.status === "Success") baseline.push(performance.now() - t0);
}
console.log("baseline (regular invoice) ms:", stats(baseline));

// --- Hold-on-ack, always acked --------------------------------------------------
const held: number[] = [];
for (let i = 0; i < N; i++) {
  const { preimage, hash } = newPreimage();
  const inv = await S.rpc.newInvoice({ ...invBase, payment_hash: hash });
  const t0 = performance.now();
  await V.rpc.sendPayment({ ...payBase, invoice: inv.invoice_address });
  await waitInvoiceStatus(S.rpc, hash, ["Received"], { intervalMs: 10 });
  await S.rpc.settleInvoice(hash, preimage); // ack arrived instantly
  const p = await waitPayment(V.rpc, hash, { intervalMs: 10 });
  if (p.status === "Success") held.push(performance.now() - t0);
}
console.log("hold-on-ack (instant ack) ms:", stats(held));

// --- Failure injection ----------------------------------------------------------
const startBal = await vBalance();
let fired = 0, failed = 0, chargedNotFired = 0, firedNotCharged = 0, errors = 0;
let firedCost = 0n;
const cancelLatency: number[] = [];
for (let i = 0; i < TAPS; i++) {
  const { preimage, hash } = newPreimage();
  const willFail = (i * 7919) % 100 < FAIL_RATE * 100; // deterministic spread
  try {
    const inv = await S.rpc.newInvoice({ ...invBase, payment_hash: hash });
    await V.rpc.sendPayment({ ...payBase, invoice: inv.invoice_address });
    await waitInvoiceStatus(S.rpc, hash, ["Received"], { intervalMs: 10 });
    const t0 = performance.now();
    if (willFail) await S.rpc.cancelInvoice(hash);
    else await S.rpc.settleInvoice(hash, preimage);
    const p = await waitPayment(V.rpc, hash, { intervalMs: 10 });
    if (willFail) {
      failed++;
      cancelLatency.push(performance.now() - t0);
      if (p.status === "Success") chargedNotFired++;
    } else {
      fired++;
      if (p.status !== "Success") firedNotCharged++;
      else firedCost += AMOUNT + fromHex(p.fee);
    }
  } catch (e) {
    errors++;
    console.log(`#${i} error: ${e instanceof Error ? e.message : e}`);
  }
}
await new Promise((r) => setTimeout(r, 1000));
const endBal = await vBalance();
const balanceDelta = startBal - endBal;

const summary = {
  spike: 4,
  date: new Date().toISOString(),
  network: "local devnet (fnn 0.10.1 release)",
  amountShannons: AMOUNT,
  baselineMs: stats(baseline),
  holdOnAckMs: stats(held),
  addedP50Ms: stats(held).p50 - stats(baseline).p50,
  failureInjection: { taps: TAPS, fired, failed, errors, chargedNotFired, firedNotCharged, cancelToFailedMs: stats(cancelLatency) },
  balanceCheck: { expectedDelta: firedCost, actualDelta: balanceDelta, exact: balanceDelta === firedCost },
  pass: stats(held).p50 - stats(baseline).p50 <= 300 && chargedNotFired === 0 && balanceDelta === firedCost,
};
console.log(JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
console.log("wrote", writeResult(ROUTE === "hint" ? "spike-04-hold-on-ack" : "spike-04-hold-on-ack-trampoline", { route: ROUTE, ...summary }));
