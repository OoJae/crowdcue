/**
 * Spike 11 (devnet part): 60 held pledges on one H->S goals channel.
 *  - goal A: 60 pledges held, then settle-all  -> all Success on V
 *  - goal B: 60 pledges held, then cancel-all  -> all Failed on V, V balance unchanged
 *  - pledge TLC expiries on V->H and H->S (expected ~11 h / ~7 h with limit 14 h, final 3 h)
 *  - real fnn error strings for the idempotency cases, checked against invoiceTerminal()
 * Deviation for the spike only: one viewer node sends all 60 pledges, so it uses a dedicated
 * V<->H channel accepted with max_tlc_number_in_flight 125 (production viewers get 20).
 * The one-minute auto-fail race needs release timings (overnight run) and is not covered here.
 */
import { createHmac, createHash, randomBytes } from "node:crypto";
import {
  CROWDCUE,
  type Channel,
  type Hex,
  bytesToHex,
  ckb,
  fromHex,
  heldTlcs,
  invoiceTerminal,
  liveTlcs,
  maxFeeForHubHop,
  toHex,
  waitInvoiceStatus,
  waitPayment,
} from "@crowdcue/fiber-rpc";
import { ROUTE, hubFeeCharged, hubHint, loadAll, openAndAccept, payRoute, stats, writeResult } from "./devnet.js";

const PLEDGES = Number(process.env.PLEDGES ?? 60);
const AMOUNT = ckb(1n) / 4n; // 0.25 CKB pledge
const seed = randomBytes(32);
const pledgePreimage = (goal: string, i: number): { preimage: Hex; hash: Hex } => {
  const p = createHmac("sha256", seed).update(`${goal}|${i}`).digest();
  return { preimage: bytesToHex(p), hash: bytesToHex(createHash("sha256").update(p).digest()) };
};

const { V, H, S } = await loadAll();
const ckbReady = (cs: Channel[], pred: (c: Channel) => boolean) =>
  cs.find((c) => c.state.state_name === "ChannelReady" && !c.funding_udt_type_script && pred(c));

// Dedicated goals channel H->S (one-way, 5%), and a high-TLC V<->H load channel for this spike.
let goals = ckbReady(await H.rpc.listChannels({ pubkey: S.pubkey }), (c) => c.is_one_way && fromHex(c.local_balance) > ckb(400n));
if (!goals) {
  goals = await openAndAccept({ opener: H, acceptor: S, fundingAmount: ckb(500n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, oneWay: true, feeMillionths: 50_000n, acceptorMaxTlc: 125n });
}
// Find a V<->H channel the hub accepted with >= PLEDGES TLC capacity: we can't read that limit,
// so open a fresh one per run (cheap on devnet).
const load = await openAndAccept({ opener: V, acceptor: H, fundingAmount: ckb(500n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, acceptorMaxTlc: 125n });
console.log(`goals channel ${goals.channel_id.slice(0, 10)}, load channel ${load.channel_id.slice(0, 10)}`);
const hint = hubHint(goals, H.pubkey);
const retries: Array<{ goal: string; i: number; attempt: number; error?: string | null }> = [];
const vBalNow = async () =>
  (await V.rpc.listChannels({ pubkey: H.pubkey })).filter((c) => !c.funding_udt_type_script).reduce((a, c) => a + fromHex(c.local_balance), 0n);
/**
 * Balance after quiescence: no live TLCs on V's CKB channels and two equal reads 500 ms apart.
 * pending_tlcs also lists removed leftovers (RemoveAckConfirmed) whose balance is already applied,
 * so only live TLCs count.
 */
const vBal = async () => {
  let prev = -1n;
  for (let i = 0; i < 60; i++) {
    const chans = (await V.rpc.listChannels({ pubkey: H.pubkey })).filter((c) => !c.funding_udt_type_script);
    const pending = chans.reduce((a, c) => a + liveTlcs(c).length, 0);
    const bal = chans.reduce((a, c) => a + fromHex(c.local_balance), 0n);
    if (pending === 0 && bal === prev) return bal;
    prev = pending === 0 ? bal : -1n;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("V channels did not quiesce");
};

async function holdPledges(goal: string) {
  const goalEnd = Date.now() + 3 * 60_000;
  const hashes: Hex[] = [];
  for (let i = 0; i < PLEDGES; i++) {
    const { hash } = pledgePreimage(goal, i);
    const inv = await S.rpc.newInvoice({
      amount: toHex(AMOUNT),
      currency: "Fibd",
      payment_hash: hash,
      hash_algorithm: "sha256",
      expiry: toHex(Math.ceil((goalEnd + 120_000 - Date.now()) / 1000)),
      final_expiry_delta: CROWDCUE.PLEDGE_FINAL_EXPIRY_DELTA,
      allow_trampoline_routing: true,
      description: `${goal} pledge ${i}`,
    });
    // Client behaviour: a transient "no path found" (router's 0.95^pending penalty from this
    // payer's own in-flight payments) is retried after a short backoff, never silently dropped.
    for (let attempt = 0; ; attempt++) {
      await V.rpc.sendPayment({
        invoice: inv.invoice_address,
        ...payRoute(AMOUNT, H.pubkey, hint, "pledge"),
      });
      await new Promise((r) => setTimeout(r, 40));
      const p = await V.rpc.getPayment(hash);
      if (p.status !== "Failed") break;
      retries.push({ goal, i, attempt, error: p.failed_error });
      if (attempt >= 5) throw new Error(`pledge ${i} failed after retries: ${p.failed_error}`);
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
    hashes.push(hash);
  }
  const t0 = performance.now();
  await Promise.all(hashes.map((h) => waitInvoiceStatus(S.rpc, h, ["Received"], { intervalMs: 50, timeoutMs: 60_000 })));
  const allHeldMs = performance.now() - t0;
  // Hub's independent count: pending TLCs on the goals channel for these hashes.
  // Over trampoline H picks the H->S channel, so the hub counts across all its channels to S.
  const hsAll = (await H.rpc.listChannels({ pubkey: S.pubkey })).filter((c) => !c.funding_udt_type_script);
  const hsNow = { ...hsAll[0]!, pending_tlcs: hsAll.flatMap((c) => c.pending_tlcs) };
  const vhTlcs = (await V.rpc.listChannels({ pubkey: H.pubkey })).flatMap((c) => c.pending_tlcs);
  const set = new Set(hashes);
  const now = Date.now();
  // The hub counts only committed TLCs; pending_tlcs also carries removed leftovers from earlier goals.
  const hubCount = heldTlcs(hsNow).filter((t) => set.has(t.payment_hash)).length;
  const hsLeftovers = hsNow.pending_tlcs.length - liveTlcs(hsNow).length;
  const hsExp = heldTlcs(hsNow).filter((t) => set.has(t.payment_hash)).map((t) => Number(fromHex(t.expiry) - BigInt(now)) / 3.6e6);
  const vhExp = vhTlcs.filter((t) => set.has(t.payment_hash)).map((t) => Number(fromHex(t.expiry) - BigInt(now)) / 3.6e6);
  return { hashes, allHeldMs, hubCount, hsPendingTlcsRaw: hsNow.pending_tlcs.length, hsRemovedLeftovers: hsLeftovers, expiryHours: { vh: stats(vhExp), hs: stats(hsExp) } };
}

async function resolveAll(goal: string, hashes: Hex[], settle: boolean) {
  const t0 = performance.now();
  await Promise.all(
    hashes.map((h, i) => (settle ? S.rpc.settleInvoice(h, pledgePreimage(goal, i).preimage) : S.rpc.cancelInvoice(h).then(() => undefined))),
  );
  const pays = await Promise.all(hashes.map((h) => waitPayment(V.rpc, h, { intervalMs: 50, timeoutMs: 60_000 })));
  return { ms: performance.now() - t0, statuses: pays.reduce<Record<string, number>>((a, p) => ((a[p.status] = (a[p.status] ?? 0) + 1), a), {}) };
}

// Goal A: hit -> settle all
const balA0 = await vBal();
const A = await holdPledges("goalA");
console.log(`goal A: ${PLEDGES} held in ${A.allHeldMs.toFixed(0)} ms, hub count ${A.hubCount}, expiry h vh p50 ${A.expiryHours.vh.p50.toFixed(2)} hs p50 ${A.expiryHours.hs.p50.toFixed(2)}`);
const Ares = await resolveAll("goalA", A.hashes, true);
console.log(`goal A settle-all: ${JSON.stringify(Ares)}`);
const balA1 = await vBal();

// Goal B: miss -> cancel all
const B = await holdPledges("goalB");
console.log(`goal B: ${PLEDGES} held, hub count ${B.hubCount}`);
const balB0held = await vBalNow(); // while held (not quiesced by design)
const Bres = await resolveAll("goalB", B.hashes, false);
await new Promise((r) => setTimeout(r, 500));
const balB1 = await vBal();
console.log(`goal B cancel-all: ${JSON.stringify(Bres)}; V balance before holds ${balA1}, after cancel ${balB1}`);

// Error strings (real fnn messages) for idempotency handling.
const probe = async (label: string, f: () => Promise<unknown>) => {
  try {
    await f();
    return { label, ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { label, error: msg, classifiedAs: invoiceTerminal(e) };
  }
};
const { preimage: op, hash: oh } = pledgePreimage("probe", 0);
await S.rpc.newInvoice({ amount: toHex(AMOUNT), currency: "Fibd", payment_hash: oh, hash_algorithm: "sha256", expiry: toHex(60), final_expiry_delta: CROWDCUE.PLEDGE_FINAL_EXPIRY_DELTA, allow_trampoline_routing: true });
const errorProbes = [
  await probe("settle while Open (no TLC)", () => S.rpc.settleInvoice(oh, op)),
  await probe("settle twice (Paid)", () => S.rpc.settleInvoice(A.hashes[0]!, pledgePreimage("goalA", 0).preimage)),
  await probe("cancel after Paid", () => S.rpc.cancelInvoice(A.hashes[0]!)),
  await probe("cancel twice (Cancelled)", () => S.rpc.cancelInvoice(B.hashes[0]!)),
  await probe("settle after Cancelled", () => S.rpc.settleInvoice(B.hashes[0]!, pledgePreimage("goalB", 0).preimage)),
];
console.log(JSON.stringify(errorProbes, null, 2));

const expectedA = BigInt(PLEDGES) * (AMOUNT + hubFeeCharged(AMOUNT));
const summary = {
  spike: 11,
  date: new Date().toISOString(),
  pledges: PLEDGES,
  goalA_hit: { allHeldMs: A.allHeldMs, hubCount: A.hubCount, hsPendingTlcsRaw: A.hsPendingTlcsRaw, hsRemovedLeftovers: A.hsRemovedLeftovers, expiryHours: A.expiryHours, settleAll: Ares, vBalanceDelta: balA0 - balA1, expectedDelta: expectedA },
  goalB_miss: { hubCount: B.hubCount, hsPendingTlcsRaw: B.hsPendingTlcsRaw, hsRemovedLeftovers: B.hsRemovedLeftovers, cancelAll: Bres, vBalanceWhileHeld: balB0held, vBalanceAfterCancel: balB1, releasedExactly: balB1 === balA1 },
  errorProbes,
  retries: { count: retries.length, distinctPledges: new Set(retries.map((r) => `${r.goal}:${r.i}`)).size, errors: [...new Set(retries.map((r) => r.error))] },
  stuck: { A: PLEDGES - (Ares.statuses.Success ?? 0), B: PLEDGES - (Bres.statuses.Failed ?? 0) },
};
console.log(JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
console.log("wrote", writeResult(ROUTE === "hint" ? "spike-11-goals" : "spike-11-goals-trampoline", { route: ROUTE, ...summary }));
