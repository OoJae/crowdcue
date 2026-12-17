/**
 * Spike 10: how the cue agent learns that an effect was paid.
 *
 *  push:  `subscribe_store_changes` over S's RPC WebSocket. fnn publishes every store write,
 *         including PutCkbInvoiceStatus{Received}. A failed send drops the subscriber silently
 *         (rpc/pubsub.rs), and nothing is replayed.
 *  sweep: poll get_invoice for every open hold invoice every 2 s (the agent's backstop).
 *
 * Measures, for N hold-invoice payments V -> H -> S:
 *   - detection latency (payment sent -> agent knows "Received") for push and for the sweep
 *   - loss: Received transitions the subscription never delivered
 *   - a subscriber reconnect in the middle of a burst: events during the gap are lost; the sweep
 *     must still find them
 */
import {
  CROWDCUE,
  type Channel,
  ckb,
  fromHex,
  maxFeeForHubHop,
  toHex,
  waitPayment,
  type Hex,
} from "@crowdcue/fiber-rpc";
import { hubHint, loadAll, newPreimage, openAndAccept, stats, writeResult } from "./devnet.js";

const N = Number(process.env.N ?? 200);
const SWEEP_MS = 2000;
const AMOUNT = ckb(1n) / 100n; // 0.01 CKB
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { V, H, S } = await loadAll();
const wsUrl = `ws://${S.config.rpc.listening_addr}`;

const ready = (cs: Channel[], pred: (c: Channel) => boolean) => cs.find((c) => c.state.state_name === "ChannelReady" && !c.funding_udt_type_script && pred(c));
const vh = ready(await V.rpc.listChannels({ pubkey: H.pubkey }), (c) => !c.is_one_way && fromHex(c.local_balance) > ckb(50n));
let hs = ready(await H.rpc.listChannels({ pubkey: S.pubkey }), (c) => c.is_one_way && fromHex(c.local_balance) > ckb(50n));
if (!vh) throw new Error("run spike1 first (needs a funded V<->H channel)");
hs ??= await openAndAccept({ opener: H, acceptor: S, fundingAmount: ckb(1000n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, oneWay: true, feeMillionths: 50_000n, acceptorMaxTlc: 125n });
const hint = hubHint(hs, H.pubkey);

const preimages = new Map<Hex, Hex>();
const settled = new Set<Hex>();
function settle(h: Hex) {
  if (settled.has(h)) return;
  settled.add(h);
  const p = preimages.get(h);
  if (p) S.rpc.settleInvoice(h, p).catch(() => undefined);
}

// ---- push: store-change subscription ------------------------------------------------------------
const pushedAt = new Map<Hex, number>();
let events = 0;
let ws: WebSocket;
function subscribe(): Promise<void> {
  return new Promise((resolve, reject) => {
    ws = new WebSocket(wsUrl);
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "subscribe_store_changes", params: [] }));
    ws.onerror = (e) => reject(e);
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === 1) return resolve();
      const ev = msg.params?.result;
      if (!ev) return;
      events++;
      const put = ev.PutCkbInvoiceStatus;
      if (put && put.invoice_status === "Received" && !pushedAt.has(put.payment_hash)) {
        pushedAt.set(put.payment_hash, performance.now());
        settle(put.payment_hash); // the agent acts on the first signal it gets
      }
    };
  });
}
await subscribe();

// ---- sweep: poll open invoices every 2 s --------------------------------------------------------
const open = new Set<Hex>();
const sweptAt = new Map<Hex, number>();
let sweeping = true;
const sweeper = (async () => {
  while (sweeping) {
    const t0 = performance.now();
    await Promise.all(
      [...open].map(async (h) => {
        const inv = await S.rpc.getInvoice(h).catch(() => null);
        // "Paid" means push already got it settled; the sweep would still have seen it this tick.
        if ((inv?.status === "Received" || inv?.status === "Paid") && !sweptAt.has(h)) {
          sweptAt.set(h, performance.now());
          open.delete(h);
          if (inv.status === "Received") settle(h); // backstop for anything push missed
        }
      }),
    );
    await sleep(Math.max(0, SWEEP_MS - (performance.now() - t0)));
  }
})();

// ---- payments -----------------------------------------------------------------------------------
const sentAt = new Map<Hex, number>();
let sendRetries = 0;
const reconnectAt = Math.floor(N / 2);
let gap = null as { closedAt: number; reopenedAt: number } | null;
for (let i = 0; i < N; i++) {
  if (i === reconnectAt) {
    // Subscriber drops mid-burst and comes back 1.5 s later; payments keep flowing meanwhile.
    const closedAt = performance.now();
    ws!.close();
    void sleep(1500).then(async () => {
      await subscribe();
      gap = { closedAt, reopenedAt: performance.now() };
    });
  }
  const { preimage, hash } = newPreimage();
  preimages.set(hash, preimage);
  const inv = await S.rpc.newInvoice({
    amount: toHex(AMOUNT),
    currency: "Fibd",
    payment_hash: hash,
    hash_algorithm: "sha256",
    expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
    final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
    allow_trampoline_routing: true,
  });
  open.add(hash);
  sentAt.set(hash, performance.now());
  for (let attempt = 0; ; attempt++) {
    try {
      await V.rpc.sendPayment({
        invoice: inv.invoice_address,
        hop_hints: [hint],
        max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
        max_fee_amount: toHex(maxFeeForHubHop(AMOUNT)),
        tlc_expiry_limit: CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT,
      });
      break;
    } catch (e) {
      if (attempt >= 5 || !/no path found/.test(String(e))) throw e;
      sendRetries++;
      await sleep(200 * (attempt + 1));
    }
  }
  await sleep(25); // ~40 taps/s offered
}
// Let the sweep catch up, then settle everything (we only measure detection here).
for (let t = 0; t < 30 && open.size > 0; t++) await sleep(500);
sweeping = false;
await sweeper;
for (const h of preimages.keys()) settle(h);
const finals = await Promise.all([...preimages.keys()].map((h) => waitPayment(V.rpc, h, { timeoutMs: 60_000 }).then((p) => p.status).catch(() => "Timeout")));
ws!.close();

const hashes = [...sentAt.keys()];
const lat = (m: Map<Hex, number>) => hashes.filter((h) => m.has(h)).map((h) => m.get(h)! - sentAt.get(h)!);
const missedByPush = hashes.filter((h) => !pushedAt.has(h));
const inGap = gap ? missedByPush.filter((h) => sentAt.get(h)! >= gap!.closedAt - 2000 && sentAt.get(h)! <= gap!.reopenedAt + 500).length : 0;
const summary = {
  spike: 10,
  date: new Date().toISOString(),
  payments: N,
  offeredRatePerS: 40,
  sweepIntervalMs: SWEEP_MS,
  push: { detected: pushedAt.size, missed: missedByPush.length, missedAroundReconnect: inGap, latencyMs: stats(lat(pushedAt)), totalEventsSeen: events },
  sweep: { detected: sweptAt.size, missed: hashes.filter((h) => !sweptAt.has(h)).length, latencyMs: stats(lat(sweptAt)) },
  reconnectGapMs: gap ? gap.reopenedAt - gap.closedAt : null,
  sendRetriesNoPath: sendRetries,
  finalPaymentStatuses: finals.reduce<Record<string, number>>((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {}),
};
console.log(JSON.stringify(summary, null, 2));
console.log("wrote", writeResult("spike-10-store-changes", summary));
