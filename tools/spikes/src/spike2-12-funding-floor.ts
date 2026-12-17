/**
 * Spike 2 + 12: what does ACCEPTING a channel cost the acceptor's wallet?
 *  (a) S accepts a CKB one-way H->S channel           (expect 100 CKB reserve + fee share)
 *  (b) S accepts a UDT one-way H->S channel (32B args) (expect 181 CKB reserve + fee share, 0 UDT)
 *  (c) H accepts a UDT two-way V<->H channel           (hub capital per viewer: expect 181 CKB)
 * Measured as the drop in the acceptor's default-lock capacity (CKB indexer) from before
 * the open to ChannelReady. The streamer grant = sum over its channels + a >=61 CKB change cell.
 */
import { CROWDCUE, ckb, fromHex, type Script } from "@crowdcue/fiber-rpc";
import { type DevNode, loadAll, openAndAccept, udtScript, writeResult } from "./devnet.js";

const CKB_RPC = process.env.CKB_RPC ?? "http://127.0.0.1:8114";

async function ckbCall<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(CKB_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
  });
  const j = (await res.json()) as { result?: T; error?: unknown };
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result as T;
}

async function walletCkb(node: DevNode): Promise<bigint> {
  const info = await node.rpc.nodeInfo();
  const r = await ckbCall<{ capacity: string }>("get_cells_capacity", [{ script: info.default_funding_lock_script, script_type: "lock" }]);
  return fromHex(r.capacity);
}

async function measure(label: string, acceptor: DevNode, run: () => Promise<unknown>) {
  const before = await walletCkb(acceptor);
  const ch: any = await run();
  // Let the indexer catch up to the funding tx.
  await new Promise((r) => setTimeout(r, 3000));
  const after = await walletCkb(acceptor);
  const spent = before - after;
  const row = {
    label,
    acceptor: acceptor.role,
    channelId: ch.channel_id,
    oneWay: ch.is_one_way,
    udt: !!ch.funding_udt_type_script,
    acceptorCkbSpent: spent,
    acceptorCkbSpentCKB: Number(spent) / 1e8,
  };
  console.log(`${label}: acceptor ${acceptor.role} spent ${row.acceptorCkbSpentCKB} CKB`);
  return row;
}

const { V, H, S } = await loadAll();
const udt: Script = udtScript(H, process.env.UDT ?? undefined);
console.log(`UDT: ${udt.code_hash.slice(0, 12)} args=${udt.args} (${(udt.args.length - 2) / 2} bytes)`);

const rows = [];
rows.push(
  await measure("(a) S accepts CKB one-way", S, () =>
    openAndAccept({ opener: H, acceptor: S, fundingAmount: ckb(500n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, oneWay: true, feeMillionths: 50_000n }),
  ),
);
rows.push(
  await measure("(b) S accepts UDT one-way", S, () =>
    openAndAccept({ opener: H, acceptor: S, fundingAmount: 1_000_000n, acceptFunding: 0n, oneWay: true, feeMillionths: 50_000n, udt }),
  ),
);
rows.push(
  await measure("(c) H accepts UDT two-way from V", H, () =>
    openAndAccept({ opener: V, acceptor: H, fundingAmount: 1_000_000n, acceptFunding: 0n, udt, acceptorMaxTlc: 20n }),
  ),
);

const sCkb = rows[0]!.acceptorCkbSpent;
const sUdt = rows[1]!.acceptorCkbSpent;
const MIN_CHANGE = ckb(61n);
const summary = {
  spike: "2+12",
  date: new Date().toISOString(),
  udtArgsBytes: (udt.args.length - 2) / 2,
  rows,
  streamerGrant: {
    twoCkbChannelsCKB: Number(2n * sCkb + MIN_CHANGE) / 1e8,
    twoUdtChannelsCKB: Number(2n * sUdt + MIN_CHANGE) / 1e8,
    note: "2 x measured accept cost + one >=61 CKB change cell; plan estimate was ~270 / ~430 CKB",
  },
  hubCapitalPerViewerUdtCKB: rows[2]!.acceptorCkbSpentCKB,
};
console.log(JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
console.log("wrote", writeResult("spike-02-12-funding-floor", summary));
