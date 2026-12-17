/**
 * Spike 11c (overnight): the expiry race when the agent is gone.
 *
 * One effect is paid over trampoline and held at S; nobody ever settles or cancels it. fnn's own
 * backstops then decide what happens near the H->S TLC's expiry (18 h 40 m for an effect):
 *   - S should fail the held TLC some time before expiry (the invoice's hold timeout);
 *   - H force-closes H->S if the TLC is still there too close to expiry;
 *   - V's payment ends Failed, or the V<->H channel is force-closed too.
 * Expected from the code: S fails it ~2 h 40 m before expiry, ~60 s before H would force-close.
 *
 * Every minute this appends one JSON line to .devnet/logs/spike11c.jsonl, and records each state
 * change. It stops when V's payment is final and both channels are stable, or after MAX_H hours.
 * Run it on a devnet nothing else will restart: `nohup pnpm spike11c &`.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { CROWDCUE, type Channel, ckb, fromHex, liveTlcs, toHex, waitInvoiceStatus } from "@crowdcue/fiber-rpc";
import { DEVNET, ROUTE, hubHint, loadAll, newPreimage, openAndAccept, payRoute, writeResult } from "./devnet.js";
import { log, sleep } from "./recovery.js";

const MAX_H = Number(process.env.MAX_H ?? 22);
const AMOUNT = ckb(1n) / 100n;
/**
 * A short run: `ROUTE=hint TLC_LIMIT_H=12` pays over a hop hint with a lower expiry limit, so the
 * H->S TLC expires hours sooner and the race near expiry comes after ~1-5 h instead of ~16 h. The
 * backstops it measures depend on the time left before expiry, not on the route.
 */
const LIMIT_H = process.env.TLC_LIMIT_H ? Number(process.env.TLC_LIMIT_H) : null;
const NAME = process.env.OUT ?? (LIMIT_H ? `spike-11c-expiry-race-${ROUTE}-${LIMIT_H}h` : "spike-11c-expiry-race");
const jsonl = join(DEVNET, "logs", LIMIT_H ? `${NAME}.jsonl` : "spike11c.jsonl");
const { V, H, S } = await loadAll();
// A V<->H channel to pay over: the one before may have been force-closed (spike 11c after the restart).
if (!(await V.rpc.listChannels({ pubkey: H.pubkey })).some((c) => c.state.state_name === "ChannelReady" && !c.is_one_way && !c.funding_udt_type_script)) {
  log("no ready V<->H CKB channel: opening one");
  await openAndAccept({ opener: V, acceptor: H, fundingAmount: ckb(1000n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, acceptorMaxTlc: 20n });
}
const hs = (await H.rpc.listChannels({ pubkey: S.pubkey })).find((c) => c.state.state_name === "ChannelReady" && c.is_one_way && !c.funding_udt_type_script);
const route = payRoute(AMOUNT, H.pubkey, ROUTE === "hint" ? (hs ? hubHint(hs, H.pubkey) : null) : null, "effect");
if (LIMIT_H) route.tlc_expiry_limit = toHex(BigInt(LIMIT_H * 3_600_000));

const { preimage: _unused, hash } = newPreimage();
await S.rpc.newInvoice({
  amount: toHex(AMOUNT),
  currency: "Fibd",
  payment_hash: hash,
  hash_algorithm: "sha256",
  expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
  final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
  allow_trampoline_routing: true,
}).then(async (inv) => {
  await V.rpc.sendPayment({ invoice: inv.invoice_address, ...route });
});
await waitInvoiceStatus(S.rpc, hash, ["Received"], { timeoutMs: 30_000 });
const t0 = Date.now();

const findTlc = (cs: Channel[]) => {
  for (const c of cs) for (const t of liveTlcs(c)) if (t.payment_hash === hash) return { channelId: c.channel_id, expiry: Number(fromHex(t.expiry)), status: t.status };
  return null;
};
const vh0 = findTlc(await V.rpc.listChannels({ pubkey: H.pubkey }));
const hs0 = findTlc(await S.rpc.listChannels({ pubkey: H.pubkey }));
if (!vh0 || !hs0) throw new Error("held TLC not found on V->H or H->S");
log(`held ${hash.slice(0, 12)}: V->H expires in ${((vh0.expiry - t0) / 3.6e6).toFixed(2)} h, H->S in ${((hs0.expiry - t0) / 3.6e6).toFixed(2)} h`);

const channelState = async (node: typeof V, peer: string, id: string) =>
  (await node.rpc.listChannels({ pubkey: peer, include_closed: true }).catch(() => [] as Channel[])).find((c) => c.channel_id === id)?.state ?? null;

const changes: Array<Record<string, unknown>> = [];
let prev = "";
let done = false;
while (!done && Date.now() - t0 < MAX_H * 3.6e6) {
  const now = Date.now();
  const inv = await S.rpc.getInvoice(hash).catch((e) => ({ status: `error: ${String(e).slice(0, 80)}` }));
  const pay = await V.rpc.getPayment(hash).catch((e) => ({ status: `error: ${String(e).slice(0, 80)}`, failed_error: null }));
  const vh = findTlc(await V.rpc.listChannels({ pubkey: H.pubkey }).catch(() => []));
  const hs = findTlc(await S.rpc.listChannels({ pubkey: H.pubkey }).catch(() => []));
  const snap = {
    at: new Date(now).toISOString(),
    hoursHeld: +((now - t0) / 3.6e6).toFixed(3),
    hoursToHsExpiry: +((hs0.expiry - now) / 3.6e6).toFixed(3),
    invoice: (inv as { status: string }).status,
    payment: (pay as { status: string }).status,
    paymentError: (pay as { failed_error?: string | null }).failed_error ?? null,
    vhTlc: vh?.status ?? null,
    hsTlc: hs?.status ?? null,
    vhChannel: await channelState(V, H.pubkey, vh0.channelId),
    hsChannel: await channelState(H, S.pubkey, hs0.channelId),
  };
  appendFileSync(jsonl, `${JSON.stringify(snap)}\n`);
  const key = JSON.stringify({ ...snap, at: 0, hoursHeld: 0, hoursToHsExpiry: 0 });
  if (key !== prev) {
    changes.push(snap);
    log(`change: ${JSON.stringify(snap)}`);
    prev = key;
  }
  const final = snap.payment === "Success" || snap.payment === "Failed";
  const midClose = [snap.vhChannel, snap.hsChannel].some((st) => st !== null && st.state_name !== "ChannelReady" && st.state_name !== "Closed");
  const quietFor = now - Date.parse(changes.at(-1)!.at as string);
  if (final && !midClose && quietFor > 10 * 60_000) done = true;
  await sleep(60_000);
}

console.log(
  "wrote",
  writeResult(NAME, {
    spike: "11c",
    tlcExpiryLimitHours: LIMIT_H,
    started: new Date(t0).toISOString(),
    ended: new Date().toISOString(),
    route: ROUTE,
    heldExpiryHours: { vh: (vh0.expiry - t0) / 3.6e6, hs: (hs0.expiry - t0) / 3.6e6 },
    channels: { vh: vh0.channelId, hs: hs0.channelId },
    changes,
  }),
);
