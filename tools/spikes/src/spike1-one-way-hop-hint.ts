/**
 * Spike 1: hop-hinted payment V -> H -> S where H -> S is a PRIVATE ONE-WAY channel
 * opened by H with a 5% fee, paying a HOLD invoice issued by S and settled by S.
 *
 * Untested upstream (fiber v0.10.1 only tests one-way where the opener is the payer).
 * Pass: 50/50 succeed and the dry_run fee equals ceil(5%).
 * Also records: per-stage latency and the actual TLC expiries on both hops (feeds spike 11).
 */
import { CROWDCUE, ckb, fromHex, maxFeeForHubHop, toHex, waitInvoiceStatus, waitPayment, type Channel } from "@crowdcue/fiber-rpc";
import { hubHint, loadAll, newPreimage, openAndAccept, stats, udtScript, writeResult } from "./devnet.js";

const N = Number(process.env.N ?? 50);
const UDT_NAME = process.env.UDT; // e.g. XUDT -> run over UDT channels (spike 12 payment check)
// CKB mode: 1 CKB per effect. UDT mode: 10,000 units = $0.01 of a 6-decimal test-USD.
const AMOUNT = UDT_NAME ? 10_000n : ckb(1n);

const { V, H, S } = await loadAll();
const udt = UDT_NAME ? udtScript(H, UDT_NAME) : undefined;
const sameAsset = (c: Channel) => (udt ? c.funding_udt_type_script?.code_hash === udt.code_hash : !c.funding_udt_type_script);
console.log(`V=${V.pubkey.slice(0, 12)} H=${H.pubkey.slice(0, 12)} S=${S.pubkey.slice(0, 12)}`);

const findReady = async (from: typeof V, to: typeof V, pred: (c: Channel) => boolean) =>
  (await from.rpc.listChannels({ pubkey: to.pubkey })).find((c) => c.state.state_name === "ChannelReady" && pred(c));

// V <-> H: private two-way (production uses external funding; that is spike 7).
let vh = await findReady(V, H, (c) => !c.is_one_way && sameAsset(c));
if (!vh) {
  console.log("opening V<->H (private, two-way)...");
  vh = await openAndAccept({ opener: V, acceptor: H, fundingAmount: udt ? 1_000_000n : ckb(1000n), acceptFunding: udt ? 0n : CROWDCUE.CKB_CHANNEL_RESERVE, acceptorMaxTlc: 20n, udt });
}
// H -> S: private one-way, 5% fee set at open.
let hs = await findReady(H, S, (c) => c.is_one_way && sameAsset(c));
if (!hs) {
  console.log("opening H->S (private, one-way, fee 0xc350)...");
  hs = await openAndAccept({
    opener: H,
    acceptor: S,
    fundingAmount: udt ? 1_000_000n : ckb(1000n),
    acceptFunding: udt ? 0n : CROWDCUE.CKB_CHANNEL_RESERVE,
    udt,
    oneWay: true,
    feeMillionths: 50_000n,
    acceptorMaxTlc: 125n,
  });
}
console.log(`V<->H ${vh.channel_id.slice(0, 10)} one_way=${vh.is_one_way} public=${vh.is_public}`);
console.log(`H->S  ${hs.channel_id.slice(0, 10)} one_way=${hs.is_one_way} public=${hs.is_public} fee=${fromHex(hs.tlc_fee_proportional_millionths)}`);

const hint = hubHint(hs, H.pubkey);
const results: any[] = [];
let ok = 0;
let dryRunFee: bigint | null = null;

for (let i = 0; i < N; i++) {
  const { preimage, hash } = newPreimage();
  const t0 = performance.now();
  const inv = await S.rpc.newInvoice({
    amount: toHex(AMOUNT),
    currency: "Fibd",
    udt_type_script: udt,
    payment_hash: hash,
    hash_algorithm: "sha256",
    expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
    final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
    allow_trampoline_routing: true,
    description: `spike1 #${i}`,
  });
  const payParams = {
    invoice: inv.invoice_address,
    hop_hints: [hint],
    max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
    max_fee_amount: toHex(maxFeeForHubHop(AMOUNT)),
    tlc_expiry_limit: CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT,
  };
  const r: any = { i, hash };
  try {
    if (i === 0) {
      const dry = await V.rpc.sendPayment({ ...payParams, dry_run: true });
      dryRunFee = fromHex(dry.fee);
      console.log(`dry_run fee = ${dryRunFee} shannons (expected ceil(5%) = ${(AMOUNT * 5n + 99n) / 100n})`);
    }
    const t1 = performance.now();
    await V.rpc.sendPayment(payParams);
    await waitInvoiceStatus(S.rpc, hash, ["Received"], { intervalMs: 20, timeoutMs: 30_000 });
    const t2 = performance.now();
    if (i < 3) {
      // Record the real TLC expiries on both hops while the TLC is held.
      const now = Date.now();
      const vhNow = (await V.rpc.listChannels({ pubkey: H.pubkey })).find((c) => c.channel_id === vh!.channel_id)!;
      const hsNow = (await H.rpc.listChannels({ pubkey: S.pubkey })).find((c) => c.channel_id === hs!.channel_id)!;
      const hrs = (tlcs: Channel["pending_tlcs"]) =>
        tlcs.filter((t) => t.payment_hash === hash).map((t) => Number(fromHex(t.expiry) - BigInt(now)) / 3_600_000);
      r.expiryHoursVH = hrs(vhNow.pending_tlcs);
      r.expiryHoursHS = hrs(hsNow.pending_tlcs);
      console.log(`  held TLC expiries: V->H ${r.expiryHoursVH.map((h: number) => h.toFixed(2))} h, H->S ${r.expiryHoursHS.map((h: number) => h.toFixed(2))} h`);
    }
    await S.rpc.settleInvoice(hash, preimage);
    const pay = await waitPayment(V.rpc, hash, { intervalMs: 20, timeoutMs: 30_000 });
    const t3 = performance.now();
    r.status = pay.status;
    r.fee = fromHex(pay.fee);
    r.preimageMatches = pay.payment_preimage === preimage;
    r.ms = { invoice: t1 - t0, payToReceived: t2 - t1, settleToSuccess: t3 - t2, total: t3 - t0 };
    if (pay.status === "Success") ok++;
    else r.error = pay.failed_error;
  } catch (e) {
    r.status = "Error";
    r.error = e instanceof Error ? e.message : String(e);
  }
  results.push(r);
  if (r.status !== "Success" || i % 10 === 0) console.log(`#${i} ${r.status} ${r.error ?? ""} ${r.ms ? r.ms.total.toFixed(0) + "ms" : ""}`);
  if (r.status === "Error" && i === 0) break;
}

const ok_ = results.filter((r) => r.status === "Success");
const summary = {
  spike: udt ? "1 (UDT) / 12" : 1,
  asset: udt ? `${UDT_NAME} ${udt.args.length / 2 - 1}-byte args` : "CKB",
  date: new Date().toISOString(),
  network: "local devnet (ckb 0.202.0, fnn 0.10.1 release, block every 1 s)",
  channels: { vh: { id: vh.channel_id, one_way: vh.is_one_way, public: vh.is_public }, hs: { id: hs.channel_id, one_way: hs.is_one_way, public: hs.is_public } },
  amountShannons: AMOUNT,
  dryRunFee,
  expectedFee: (AMOUNT * 5n + 99n) / 100n,
  successes: `${ok}/${results.length}`,
  preimageAlwaysMatches: ok_.every((r) => r.preimageMatches),
  feesSeen: [...new Set(ok_.map((r) => String(r.fee)))],
  latencyMs: {
    payToReceived: stats(ok_.map((r) => r.ms.payToReceived)),
    settleToSuccess: stats(ok_.map((r) => r.ms.settleToSuccess)),
    total: stats(ok_.map((r) => r.ms.total)),
  },
  heldExpiryHours: results.filter((r) => r.expiryHoursVH).map((r) => ({ vh: r.expiryHoursVH, hs: r.expiryHoursHS })),
  failures: results.filter((r) => r.status !== "Success"),
};
console.log(JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
console.log("wrote", writeResult(udt ? "spike-12-udt-payments" : "spike-01-one-way-hop-hint", { summary, results }));
