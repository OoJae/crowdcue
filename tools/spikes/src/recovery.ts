/** Shared pieces for the watchtower recovery spikes (3, 3b). */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ccc, devClient, secp256k1Lock, waitCommitted, type Hex as CkbHex } from "@crowdcue/ckb";
import { CROWDCUE, type Channel, ckb, fromHex, liveTlcs, maxFeeForHubHop, toHex, waitPayment } from "@crowdcue/fiber-rpc";
import { devKeys } from "./browser.js";
import { CKB_RPC, DEVNET, ROOT, type DevNode, hubHint, lockCapacity, newPreimage, openAndAccept } from "./devnet.js";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const CKB = (x: bigint) => Number(x) / 1e8;
export const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const keys = devKeys();
const dep = JSON.parse(readFileSync(join(DEVNET, "deployment.json"), "utf8")) as { secp256k1DepGroup: { txHash: CkbHex }; nodes: Record<string, { rpc: number }> };

export async function waitPeer(B: DevNode, H: DevNode, timeoutMs = 20_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await B.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) return Date.now() - t0;
    await sleep(200);
  }
  throw new Error("browser node never peered with H");
}

export async function hubToStreamer(H: DevNode, S: DevNode): Promise<Channel> {
  const hs = (await H.rpc.listChannels({ pubkey: S.pubkey })).find(
    (c) => c.state.state_name === "ChannelReady" && c.is_one_way && !c.funding_udt_type_script && fromHex(c.local_balance) > ckb(200n),
  );
  return hs ?? openAndAccept({ opener: H, acceptor: S, fundingAmount: ckb(1000n), acceptFunding: CROWDCUE.CKB_CHANNEL_RESERVE, oneWay: true, feeMillionths: 50_000n, acceptorMaxTlc: 125n });
}

export async function pay(B: DevNode, S: DevNode, hint: ReturnType<typeof hubHint>, amount: bigint) {
  const { preimage, hash } = newPreimage();
  const inv = await S.rpc.newInvoice({
    amount: toHex(amount),
    currency: "Fibd",
    payment_preimage: preimage,
    hash_algorithm: "sha256",
    expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
    final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
    allow_trampoline_routing: true,
  });
  await B.rpc.sendPayment({
    invoice: inv.invoice_address,
    hop_hints: [hint],
    max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
    max_fee_amount: toHex(maxFeeForHubHop(amount)),
    tlc_expiry_limit: CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT,
  });
  const p = await waitPayment(B.rpc, hash, { intervalMs: 100, timeoutMs: 30_000 });
  if (p.status !== "Success") throw new Error(`payment failed: ${p.failed_error}`);
}

export async function quiescent(node: DevNode, peer: string, channelId: string): Promise<Channel> {
  for (let i = 0; i < 100; i++) {
    const c = (await node.rpc.listChannels({ pubkey: peer as never })).find((x) => x.channel_id === channelId);
    if (c && liveTlcs(c).length === 0) return c;
    await sleep(200);
  }
  throw new Error("channel did not quiesce");
}

/** Wait until W's lock capacity rises above `before` and then holds steady for 15 s. */
export async function waitWatchtowerSettlement(before: bigint, timeoutMs: number) {
  const t0 = Date.now();
  let last = before;
  let stableSince = 0;
  let firstRiseMs: number | null = null;
  while (Date.now() - t0 < timeoutMs) {
    const now = await lockCapacity(keys.watchtower!.args);
    if (now !== last) {
      if (firstRiseMs === null && now > before) firstRiseMs = Date.now() - t0;
      last = now;
      stableSince = Date.now();
    } else if (firstRiseMs !== null && Date.now() - stableSince > 15_000) {
      return { delta: last - before, firstRiseMs, settledMs: stableSince - t0 };
    }
    await sleep(1000);
  }
  return { delta: last - before, firstRiseMs, settledMs: null };
}

type NodeRole = "viewer" | "hub" | "streamer" | "watchtower";
const portOpen = (role: NodeRole) => {
  try {
    execFileSync("nc", ["-z", "127.0.0.1", String(dep.nodes[role]!.rpc)], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Stop one devnet fnn node (by its pid file) and wait until its RPC port is really closed. */
export async function stopNode(role: NodeRole) {
  // Wait for the process itself to exit, not just the port: a restart while the old process still
  // holds the store's LOCK file dies with "Resource temporarily unavailable".
  execFileSync(
    "bash",
    ["-c", `source infra/devnet/lib.sh; f="$dev/${role}.pid"; [ -f "$f" ] || exit 0; p="$(cat "$f")"; kill "$p" 2>/dev/null; for i in $(seq 1 150); do kill -0 "$p" 2>/dev/null || break; sleep 0.2; done; kill -0 "$p" 2>/dev/null && kill -9 "$p"; rm -f "$f"`],
    { cwd: ROOT },
  );
  for (let i = 0; i < 100 && portOpen(role); i++) await sleep(200);
  if (portOpen(role)) throw new Error(`${role} RPC port still open after stop`);
}

/** Start any stopped devnet node again and wait for this one's RPC port. */
export async function startNode(role: NodeRole) {
  execFileSync("bash", ["-c", "source infra/devnet/lib.sh; start_nodes"], { cwd: ROOT });
  for (let i = 0; i < 150 && !portOpen(role); i++) await sleep(200);
  if (!portOpen(role)) throw new Error(`${role} RPC port did not open`);
}

export const stopWatchtower = () => stopNode("watchtower");
export const startWatchtower = () => startNode("watchtower");

/** Sweep-back: W pays `amount` to a viewer's own secp256k1 address. */
export async function sweep(amount: bigint, toArgs: string) {
  const client = devClient(CKB_RPC, { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash });
  const w = new ccc.SignerCkbPrivateKey(client, keys.watchtower!.privateKey);
  const tx = ccc.Transaction.from({ outputs: [{ lock: secp256k1Lock(toArgs as CkbHex), capacity: amount }] });
  await tx.completeInputsByCapacity(w);
  await tx.completeFeeBy(w, 1000);
  const fee = await tx.getFee(client);
  const hash = await w.sendTransaction(tx);
  await waitCommitted(client, hash as CkbHex);
  return { txHash: hash, fee };
}
