/**
 * M2 probe: the fnn behaviours the onboarding code relies on, checked on the local devnet.
 *
 *  A. node_info.pubkey is the compressed public key of the node's `fiber/sk`.
 *  B. The hub can pay the streamer's hold invoice itself (a free tap): held until S settles, and a
 *     cancelled one comes back as Failed.
 *  C. open_channel_with_external_funding, step by step: when the call returns, what both sides list
 *     before and after the signature, whether the channel id is the same on both sides, and what
 *     the slot is left with.
 *  D. shutdown_channel with a close_script other than the channel's shutdown_script.
 *  E. An open that is never signed: abandon_channel on the opener, and what the hub is left with.
 *
 * Uses the watchtower role's node as the opener (it has no channels), and closes what it opens.
 * Run on devnet B:  CROWDCUE_DEVNET=.devnet-b CROWDCUE_PORT_SHIFT=100 pnpm --filter @crowdcue/spikes exec tsx src/probe-m2.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hex as CkbHex, type JsonRpcTransaction, ccc, checkFundingTx, devClient, lockArgsFromPrivateKey, randomPrivateKey, secp256k1Lock, signFundingTx, waitCommitted } from "@crowdcue/ckb";
import { CROWDCUE, type Channel, type Hex, type Script, ckb, fromHex, toHex } from "@crowdcue/fiber-rpc";
import { nodePubkeyOf } from "@crowdcue/keys";
import { CKB_RPC, DEVNET, ensureConnected, loadNode, lockCapacity, newPreimage, writeResult } from "./devnet.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const only = new Set((process.env.ONLY ?? "A,B,C,D,E").split(","));
const out: Record<string, unknown> = { date: new Date().toISOString(), network: "local devnet B, fnn 0.10.1" };
const keys = JSON.parse(readFileSync(join(DEVNET, "keys.json"), "utf8")) as Record<string, { privateKey: CkbHex; args: CkbHex }>;
const dep = JSON.parse(readFileSync(join(DEVNET, "deployment.json"), "utf8")) as { secp256k1DepGroup: { txHash: CkbHex }; fiberScripts: Array<{ name: string; script: { code_hash: CkbHex } }> };
const fundingLockCodeHash = dep.fiberScripts.find((s) => s.name === "FundingLock")!.script.code_hash;
const client = devClient(CKB_RPC, { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash });
const rpcScript = (x: ccc.Script): Script => ({ code_hash: x.codeHash as Script["code_hash"], hash_type: "type", args: x.args as Script["args"] });
const H = await loadNode("hub");
const S = await loadNode("streamer");
const O = await loadNode("watchtower");
const states = async (who: typeof H, peer: string) =>
  [...(await who.rpc.listChannels({ pubkey: peer, only_pending: true }).catch(() => [])), ...(await who.rpc.listChannels({ pubkey: peer }).catch(() => []))].map((c: Channel) => ({
    id: c.channel_id,
    state: c.state.state_name,
    flags: (c.state as { state_flags?: unknown }).state_flags ?? null,
    acceptor: c.is_acceptor,
    local: fromHex(c.local_balance).toString(),
  }));
const uniq = <T extends { id: string }>(xs: T[]) => [...new Map(xs.map((x) => [x.id, x])).values()];

// ---- A ------------------------------------------------------------------------------------------
if (only.has("A")) {
  const sk = readFileSync(join(DEVNET, "nodes", "watchtower", "fiber", "sk"));
  out.A = { skBytes: sk.length, derived: nodePubkeyOf(new Uint8Array(sk)), nodeInfo: O.pubkey, same: nodePubkeyOf(new Uint8Array(sk)) === O.pubkey };
  console.log("A", out.A);
}

// ---- B ------------------------------------------------------------------------------------------
if (only.has("B")) {
  const run = async (end: "settle" | "cancel") => {
    const { preimage, hash } = newPreimage();
    const inv = await S.rpc.newInvoice({ amount: toHex(1_000_000n), currency: "Fibd", payment_hash: hash, hash_algorithm: "sha256", allow_trampoline_routing: true, expiry: toHex(600n), final_expiry_delta: CROWDCUE.TLC_EXPIRY_DELTA });
    const t0 = performance.now();
    let sendError: string | null = null;
    const sent = await H.rpc.sendPayment({ invoice: inv.invoice_address }).catch((e: unknown) => {
      sendError = e instanceof Error ? e.message : String(e);
      return null;
    });
    const r: Record<string, unknown> = { end, sendError, sentStatus: sent?.status ?? null };
    if (!sent) return r;
    for (let i = 0; i < 100; i++) {
      const st = (await S.rpc.getInvoice(hash)).status;
      if (st === "Received") {
        r.receivedMs = Math.round(performance.now() - t0);
        break;
      }
      await sleep(50);
    }
    r.hubWhileHeld = (await H.rpc.getPayment(hash)).status;
    if (end === "settle") await S.rpc.settleInvoice(hash, preimage);
    else await S.rpc.cancelInvoice(hash);
    for (let i = 0; i < 200; i++) {
      const p = await H.rpc.getPayment(hash);
      if (p.status !== "Inflight" && p.status !== "Created") {
        r.hubEnd = p.status;
        r.hubFee = fromHex(p.fee).toString();
        r.failedError = p.failed_error ?? null;
        r.endMs = Math.round(performance.now() - t0);
        break;
      }
      await sleep(50);
    }
    return r;
  };
  out.B = [await run("settle"), await run("cancel")];
  console.log("B", JSON.stringify(out.B));
}

// ---- C, D, E: external funding ------------------------------------------------------------------
const FUNDING = ckb(300n);
const SLOT = FUNDING + ckb(1n) + ckb(62n);
async function fundSlot(): Promise<{ key: CkbHex; lock: ccc.Script }> {
  const key = randomPrivateKey();
  const lock = secp256k1Lock(lockArgsFromPrivateKey(key));
  const treasury = new ccc.SignerCkbPrivateKey(client, keys.treasury!.privateKey);
  const tx = ccc.Transaction.from({ outputs: [{ lock, capacity: SLOT }] });
  await tx.completeInputsByCapacity(treasury);
  await tx.completeFeeBy(treasury, 1000);
  await waitCommitted(client, (await treasury.sendTransaction(tx)) as CkbHex);
  return { key, lock };
}
/** Accepts the opener's request on the hub after `delayMs`, as the relay's accept loop would. */
function acceptLater(delayMs: number) {
  let stop = false;
  const done = (async () => {
    await sleep(delayMs);
    while (!stop) {
      for (const c of await H.rpc.listChannels({ pubkey: O.pubkey, only_pending: true }).catch(() => [])) {
        if (!(c.is_acceptor && c.state.state_name === "NegotiatingFunding" && fromHex(c.local_balance) === 0n)) continue;
        await H.rpc.acceptChannel({ temporary_channel_id: c.channel_id, funding_amount: CROWDCUE.ACCEPT_CKB_FUNDING, max_tlc_number_in_flight: CROWDCUE.VIEWER_MAX_TLC_IN_FLIGHT }).catch(() => undefined);
      }
      await sleep(150);
    }
  })();
  return async () => {
    stop = true;
    await done;
  };
}

if (only.has("C") || only.has("D")) {
  await ensureConnected(O, H);
  const slot = await fundSlot();
  const ownerKey = randomPrivateKey();
  const ownerLock = secp256k1Lock(lockArgsFromPrivateKey(ownerKey));
  const elsewhere = secp256k1Lock(lockArgsFromPrivateKey(randomPrivateKey()));
  const c: Record<string, unknown> = { slotCkb: Number(SLOT) / 1e8 };
  const stopAccept = acceptLater(4000);
  const t0 = performance.now();
  // What the opener lists while the hub hasn't accepted yet.
  const early = (async () => {
    await sleep(2000);
    return { opener: uniq(await states(O, H.pubkey)), hub: uniq(await states(H, O.pubkey)) };
  })();
  const opened = await O.rpc.openChannelWithExternalFunding({ pubkey: H.pubkey, funding_amount: toHex(FUNDING), public: false, shutdown_script: rpcScript(ownerLock), funding_lock_script: rpcScript(slot.lock) });
  c.openReturnedAfterMs = Math.round(performance.now() - t0);
  c.beforeAccept = await early;
  await stopAccept();
  c.channelId = opened.channel_id;
  c.beforeSignature = { opener: uniq(await states(O, H.pubkey)), hub: uniq(await states(H, O.pubkey)) };
  c.sameIdOnHub = (c.beforeSignature as { hub: Array<{ id: string }> }).hub.some((x) => x.id === opened.channel_id);
  const unsigned = opened.unsigned_funding_tx as JsonRpcTransaction;
  const check = await checkFundingTx(client, unsigned, { slotLock: slot.lock, fundingLockCodeHash, maxSlotSpend: FUNDING + ckb(1n) });
  c.check = check.ok ? { ok: true, slotSpendCkb: Number(check.slotSpend) / 1e8 } : check;
  c.outputs = (unsigned.outputs as Array<{ capacity: string; lock: { code_hash: string; args: string } }>).map((o) => ({
    ckb: Number(BigInt(o.capacity)) / 1e8,
    to: o.lock.args === slot.lock.args ? "slot (change)" : o.lock.args === keys.hub!.args ? "hub (change)" : o.lock.code_hash === fundingLockCodeHash ? "channel" : "other",
  }));
  const signed = await signFundingTx(new ccc.SignerCkbPrivateKey(client, slot.key), unsigned);
  const t1 = performance.now();
  const submitted = await O.rpc.submitSignedFundingTx(opened.channel_id, signed);
  c.fundingTxHash = submitted.funding_tx_hash;
  c.afterSubmit = { opener: uniq(await states(O, H.pubkey)), hub: uniq(await states(H, O.pubkey)) };
  // Submitting the same signed transaction again (a page that reloaded and doesn't know it got through).
  c.submitAgain = await O.rpc.submitSignedFundingTx(opened.channel_id, signed).then(
    () => "accepted",
    (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300),
  );
  let ready: Channel | undefined;
  for (let i = 0; i < 120 && !ready; i++) {
    ready = (await O.rpc.listChannels({ pubkey: H.pubkey })).find((x) => x.channel_id === opened.channel_id && x.state.state_name === "ChannelReady");
    if (!ready) await sleep(500);
  }
  c.readyAfterSubmitMs = Math.round(performance.now() - t1);
  c.ready = !!ready;
  c.openerBalanceCkb = ready ? Number(fromHex(ready.local_balance)) / 1e8 : null;
  c.slotLeftCkb = Number(await lockCapacity(slot.lock.args)) / 1e8;
  out.C = c;
  console.log("C", JSON.stringify(c, null, 1));

  if (ready && only.has("D")) {
    const d: Record<string, unknown> = {};
    d.shutdown = await O.rpc.shutdownChannel({ channel_id: opened.channel_id, close_script: rpcScript(elsewhere), fee_rate: toHex(1000n) }).then(
      () => "accepted",
      (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 400),
    );
    for (let i = 0; i < 80; i++) {
      d.elsewhereCkb = Number(await lockCapacity(elsewhere.args)) / 1e8;
      d.ownerCkb = Number(await lockCapacity(ownerLock.args)) / 1e8;
      if ((d.elsewhereCkb as number) > 0 || (d.ownerCkb as number) > 0) break;
      await sleep(500);
    }
    d.openerAfter = uniq(await states(O, H.pubkey));
    out.D = d;
    console.log("D", JSON.stringify(d, null, 1));
  }
}

if (only.has("E")) {
  await ensureConnected(O, H);
  const slot = await fundSlot();
  const ownerLock = secp256k1Lock(lockArgsFromPrivateKey(randomPrivateKey()));
  const e: Record<string, unknown> = {};
  const stopAccept = acceptLater(0);
  const opened = await O.rpc.openChannelWithExternalFunding({ pubkey: H.pubkey, funding_amount: toHex(FUNDING), public: false, shutdown_script: rpcScript(ownerLock), funding_lock_script: rpcScript(slot.lock) });
  await stopAccept();
  e.before = { opener: uniq(await states(O, H.pubkey)), hub: uniq(await states(H, O.pubkey)) };
  e.abandon = await O.rpc.abandonChannel(opened.channel_id as Hex).then(
    () => "accepted",
    (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400),
  );
  await sleep(1500);
  e.after = { opener: uniq(await states(O, H.pubkey)), hub: uniq(await states(H, O.pubkey)) };
  // A second open from the same slot straight away: nothing of the first was signed, so its cells are free.
  const stop2 = acceptLater(0);
  const again = await O.rpc.openChannelWithExternalFunding({ pubkey: H.pubkey, funding_amount: toHex(FUNDING), public: false, shutdown_script: rpcScript(ownerLock), funding_lock_script: rpcScript(slot.lock) }).then(
    (r) => r,
    (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400),
  );
  await stop2();
  e.secondOpen = typeof again === "string" ? again : "returned an unsigned transaction";
  if (typeof again !== "string") {
    e.secondAbandon = await O.rpc.abandonChannel(again.channel_id as Hex).then(
      () => "accepted",
      (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400),
    );
  }
  await sleep(1500);
  e.end = { opener: uniq(await states(O, H.pubkey)), hub: uniq(await states(H, O.pubkey)) };
  e.slotLeftCkb = Number(await lockCapacity(slot.lock.args)) / 1e8;
  out.E = e;
  console.log("E", JSON.stringify(e, null, 1));
}

console.log("wrote", writeResult("probe-m2-onboarding", out));
