/**
 * Spike 11c, after the restart: the Mac rebooted at 11:22 UTC on 14 Dec with spike 11c's effect
 * still held (15.4 h in, 3.3 h before the H->S TLC's expiry), and every node stayed down through
 * both expiries. This watches what fnn does with that payment once the nodes come back: who fails
 * it, who force-closes, and where the money ends up. Every 30 s it appends one JSON line to
 * .devnet/logs/spike11c-restart.jsonl; it stops when V's payment is final and both channels have
 * been quiet for 10 minutes, or after MAX_MIN minutes.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { type Channel, fromHex, liveTlcs } from "@crowdcue/fiber-rpc";
import { DEVNET, loadAll, writeResult } from "./devnet.js";
import { log, sleep } from "./recovery.js";

const PREFIX = process.env.HASH_PREFIX ?? "0x83eaa02cc0";
const MAX_MIN = Number(process.env.MAX_MIN ?? 90);
const jsonl = join(DEVNET, "logs", "spike11c-restart.jsonl");
const { V, H, S } = await loadAll();
const t0 = Date.now();

const all = async (node: typeof V, peer: string) => (await node.rpc.listChannels({ pubkey: peer, include_closed: true }).catch(() => [] as Channel[]));
const findTlc = (cs: Channel[]) => {
  for (const c of cs) for (const t of liveTlcs(c)) if (t.payment_hash.startsWith(PREFIX)) return { channelId: c.channel_id, hash: t.payment_hash, expiry: Number(fromHex(t.expiry)), status: t.status };
  return null;
};

// The channels the held payment used: from the TLCs if they are still there, else the only channel to each peer.
const vh0 = findTlc(await all(V, H.pubkey));
const hs0 = findTlc(await all(S, H.pubkey));
const hash = (vh0?.hash ?? hs0?.hash ?? null) as `0x${string}` | null;
log(`after restart: V->H TLC ${vh0 ? `found, expired ${((t0 - vh0.expiry) / 3.6e6).toFixed(2)} h ago` : "gone"}; H->S TLC ${hs0 ? `found, expired ${((t0 - hs0.expiry) / 3.6e6).toFixed(2)} h ago` : "gone"}`);
const vhId = vh0?.channelId ?? (await all(V, H.pubkey))[0]?.channel_id ?? null;
const hsId = hs0?.channelId ?? (await all(H, S.pubkey))[0]?.channel_id ?? null;

const state = async (node: typeof V, peer: string, id: string | null) => (id ? ((await all(node, peer)).find((c) => c.channel_id === id)?.state ?? null) : null);
const balances = async (node: typeof V, peer: string, id: string | null) => {
  const c = id ? (await all(node, peer)).find((x) => x.channel_id === id) : undefined;
  return c ? { local: Number(fromHex(c.local_balance)) / 1e8, remote: Number(fromHex(c.remote_balance)) / 1e8 } : null;
};

const changes: Array<Record<string, unknown>> = [];
let prev = "";
for (;;) {
  const now = Date.now();
  const inv = hash ? await S.rpc.getInvoice(hash).catch((e) => ({ status: `error: ${String(e).slice(0, 80)}` })) : { status: "unknown hash" };
  const pay = hash ? await V.rpc.getPayment(hash).catch((e) => ({ status: `error: ${String(e).slice(0, 80)}`, failed_error: null })) : { status: "unknown hash", failed_error: null };
  const snap = {
    at: new Date(now).toISOString(),
    minutes: +((now - t0) / 60_000).toFixed(1),
    invoice: (inv as { status: string }).status,
    payment: (pay as { status: string }).status,
    paymentError: (pay as { failed_error?: string | null }).failed_error ?? null,
    vhTlc: findTlc(await all(V, H.pubkey))?.status ?? null,
    hsTlcAtS: findTlc(await all(S, H.pubkey))?.status ?? null,
    hsTlcAtH: findTlc(await all(H, S.pubkey))?.status ?? null,
    vhChannelAtV: await state(V, H.pubkey, vhId),
    vhChannelAtH: await state(H, V.pubkey, vhId),
    hsChannelAtH: await state(H, S.pubkey, hsId),
    hsChannelAtS: await state(S, H.pubkey, hsId),
    vhBalanceAtV: await balances(V, H.pubkey, vhId),
    hsBalanceAtS: await balances(S, H.pubkey, hsId),
  };
  appendFileSync(jsonl, `${JSON.stringify(snap)}\n`);
  const key = JSON.stringify({ ...snap, at: 0, minutes: 0 });
  if (key !== prev) {
    changes.push(snap);
    log(`change: ${JSON.stringify(snap)}`);
    prev = key;
  }
  const final = snap.payment === "Success" || snap.payment === "Failed";
  const moving = [snap.vhChannelAtV, snap.hsChannelAtH, snap.hsChannelAtS].some((st) => st !== null && st.state_name !== "ChannelReady" && st.state_name !== "Closed");
  const quietFor = now - Date.parse(changes.at(-1)!.at as string);
  if ((final && !moving && quietFor > 10 * 60_000) || now - t0 > MAX_MIN * 60_000) break;
  await sleep(30_000);
}

console.log(
  "wrote",
  writeResult("spike-11c-after-restart", {
    spike: "11c (after restart)",
    note: "The host rebooted at about 11:22 UTC on 2026-12-14 with the effect held 15.4 h; every node was down through both TLC expiries.",
    hashPrefix: PREFIX,
    hash,
    restartedAt: new Date(t0).toISOString(),
    ended: new Date().toISOString(),
    tlcsAtRestart: { vh: vh0, hs: hs0 },
    channels: { vh: vhId, hs: hsId },
    changes,
  }),
);
