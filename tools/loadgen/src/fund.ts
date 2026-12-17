/** CKB for many wallets at once: one transaction from a funder's key, an output per wallet. */
import { type Hex, ccc, devClient, secp256k1Lock, waitCommitted } from "@crowdcue/ckb";

export interface Chain {
  kind: "dev" | "testnet";
  ckbRpcUrl: string;
  /** The dev chain's secp256k1 dep group (its genesis transaction). Testnet's is built in. */
  secp256k1DepGroupTxHash?: Hex;
}

export const clientFor = (c: Chain): ccc.Client =>
  c.kind === "testnet" ? new ccc.ClientPublicTestnet({ url: c.ckbRpcUrl }) : devClient(c.ckbRpcUrl, { secp256k1DepGroupTxHash: c.secp256k1DepGroupTxHash ?? "0x" });

/** CKB held on chain by the default lock with these args, in shannons, from the chain's indexer. */
export async function balanceOf(c: Chain, args: Hex): Promise<bigint> {
  const res = await fetch(c.ckbRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params: [{ script: { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args }, script_type: "lock" }] }),
  });
  const body = (await res.json()) as { result?: { capacity: string } | null; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return BigInt(body.result?.capacity ?? "0x0");
}

/**
 * Sends each wallet its amount in one transaction and waits for it to be committed. Wallets are
 * batched (`perTx` outputs a transaction) so one transaction stays well under the block limit.
 */
export async function fund(c: Chain, funderKey: Hex, to: Array<{ args: Hex; amount: bigint }>, opts: { perTx?: number; timeoutMs?: number } = {}): Promise<Hex[]> {
  if (!to.length) return [];
  const client = clientFor(c);
  const signer = new ccc.SignerCkbPrivateKey(client, funderKey);
  const perTx = opts.perTx ?? 60;
  const hashes: Hex[] = [];
  for (let i = 0; i < to.length; i += perTx) {
    const tx = ccc.Transaction.from({ outputs: to.slice(i, i + perTx).map((t) => ({ lock: secp256k1Lock(t.args), capacity: t.amount })) });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, 1000);
    const hash = (await signer.sendTransaction(tx)) as Hex;
    await waitCommitted(client, hash, opts.timeoutMs ?? (c.kind === "testnet" ? 300_000 : 60_000));
    hashes.push(hash);
  }
  return hashes;
}
