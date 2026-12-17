/** The sweep's view of CKB, through a CKB node's RPC (with its indexer on), and W's key to sign with. */
import { type Hex, JsonRpcTransformers, ccc, devClient, lockArgsFromPrivateKey } from "@crowdcue/ckb";
import { type ChainTx, type OutPoint, SECP256K1_BLAKE160, type Script, type SweepChain, type TxStatus } from "./sweep.js";

export interface SweepChainConfig {
  chain: "dev" | "testnet" | "mainnet";
  ckbRpcUrl: string;
  /** Dev chains only: genesis dep-group transaction, whose output 0 is the secp256k1 dep group. */
  secp256k1DepGroupTxHash?: string | undefined;
  /** W's CKB key: the one W's fnn settles with, so the sweep spends what W settled. */
  privateKey: string;
  /** Shannons per 1000 bytes. */
  feeRate?: number;
  /** Dev chains only: the xUDT script and its code cell, so the sweep can return tokens (testnet and mainnet know theirs). */
  xudt?: { codeHash: string; hashType: string; outPoint: { txHash: string; index: number } } | undefined;
}

type RpcScript = { code_hash: string; hash_type: string; args: string };
type RpcOutPoint = { tx_hash: string; index: string };
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const fromRpcScript = (s: RpcScript): Script => ({ codeHash: s.code_hash, hashType: s.hash_type, args: s.args });
const toRpcScript = (s: Script): RpcScript => ({ code_hash: s.codeHash, hash_type: s.hashType, args: s.args });
const fromRpcOutPoint = (o: RpcOutPoint): OutPoint => ({ txHash: o.tx_hash, index: Number(o.index) });
const toRpcOutPoint = (o: OutPoint): RpcOutPoint => ({ tx_hash: o.txHash, index: hex(o.index) });

export function rpcSweepChain(config: SweepChainConfig, fetchFn: typeof fetch = fetch): SweepChain {
  if (config.chain === "dev" && !config.secp256k1DepGroupTxHash) throw new Error("sweep.secp256k1DepGroupTxHash is needed on a dev chain");
  const client: ccc.Client =
    config.chain === "dev"
      ? devClient(config.ckbRpcUrl, {
          secp256k1DepGroupTxHash: config.secp256k1DepGroupTxHash as Hex,
          ...(config.xudt ? { xudt: { codeHash: config.xudt.codeHash as Hex, hashType: config.xudt.hashType as ccc.HashType, outPoint: { txHash: config.xudt.outPoint.txHash as Hex, index: config.xudt.outPoint.index } } } : {}),
        })
      : config.chain === "mainnet"
        ? new ccc.ClientPublicMainnet({ url: config.ckbRpcUrl })
        : new ccc.ClientPublicTestnet({ url: config.ckbRpcUrl });
  const signer = new ccc.SignerCkbPrivateKey(client, config.privateKey);
  const lock: Script = { ...SECP256K1_BLAKE160, args: lockArgsFromPrivateKey(config.privateKey as Hex) };
  const feeRate = config.feeRate ?? 1000;

  let id = 0;
  async function rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetchFn(config.ckbRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), { code: body.error.code });
    return body.result as T;
  }
  const searchKey = (filter?: Record<string, unknown>) => ({ script: toRpcScript(lock), script_type: "lock", script_search_mode: "exact", ...(filter ? { filter } : {}) });

  return {
    lock,
    tip: async () => Number(await rpc<string>("get_tip_block_number", [])),

    async txsPayingW(from, to) {
      const out: Array<{ txHash: string; block: number }> = [];
      let after: string | null = null;
      for (;;) {
        type Page = { objects: Array<{ tx_hash: string; block_number: string; cells: Array<[string, string]> }>; last_cursor: string };
        const page: Page = await rpc<Page>("get_transactions", [{ ...searchKey({ block_range: [hex(from), hex(to + 1)] }), group_by_transaction: true }, "asc", "0x64", after]);
        for (const o of page.objects) if (o.cells.some(([io]) => io === "output")) out.push({ txHash: o.tx_hash, block: Number(o.block_number) });
        if (page.objects.length < 100) return out;
        after = page.last_cursor;
      }
    },

    async tx(hash) {
      type R = { transaction: { hash: string; inputs: Array<{ previous_output: RpcOutPoint }>; outputs: Array<{ capacity: string; lock: RpcScript; type: RpcScript | null }>; outputs_data: string[] } | null; tx_status: { status: TxStatus; block_number: string | null } };
      const r = await rpc<R | null>("get_transaction", [hash]);
      if (!r || !r.transaction) return r ? { tx: { hash, inputs: [], outputs: [] }, status: r.tx_status.status, block: null } : null;
      const tx: ChainTx = {
        hash,
        inputs: r.transaction.inputs.map((i) => fromRpcOutPoint(i.previous_output)),
        outputs: r.transaction.outputs.map((o, i) => ({ capacity: BigInt(o.capacity), lock: fromRpcScript(o.lock), type: o.type ? fromRpcScript(o.type) : null, data: r.transaction!.outputs_data[i] ?? "0x" })),
      };
      return { tx, status: r.tx_status.status, block: r.tx_status.block_number ? Number(r.tx_status.block_number) : null };
    },

    async isLive(op) {
      const r = await rpc<{ status: string }>("get_live_cell", [toRpcOutPoint(op), false]);
      return r.status === "live";
    },

    async plainCellsOfW() {
      const out: Array<{ outPoint: OutPoint; capacity: bigint }> = [];
      let after: string | null = null;
      for (;;) {
        type Page = { objects: Array<{ out_point: RpcOutPoint; output: { capacity: string } }>; last_cursor: string };
        const page: Page = await rpc<Page>("get_cells", [searchKey({ script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"] }), "asc", "0x64", after]);
        for (const o of page.objects) out.push({ outPoint: fromRpcOutPoint(o.out_point), capacity: BigInt(o.output.capacity) });
        if (page.objects.length < 100 || out.length >= 1000) return out;
        after = page.last_cursor;
      }
    },

    async canCarry(type) {
      const xudt = await client.getKnownScript(ccc.KnownScript.XUdt).catch(() => null);
      return !!xudt && xudt.codeHash === type.codeHash && xudt.hashType === type.hashType;
    },

    async build(inputs, outputs, feeFrom) {
      const script = (s: Script) => ({ codeHash: s.codeHash, hashType: s.hashType as ccc.HashType, args: s.args });
      let tx = ccc.Transaction.from({
        inputs: inputs.map((o) => ({ previousOutput: { txHash: o.txHash, index: o.index } })),
        outputs: outputs.map((o) => ({ lock: script(o.lock), ...(o.type ? { type: script(o.type) } : {}), capacity: o.capacity })),
        outputsData: outputs.map((o) => o.data ?? "0x"),
      });
      // A token sweep spends a token cell and makes one: the token script's code goes in the cell deps.
      if (outputs.some((o) => o.type)) await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
      // Cell deps and the witness placeholder, so the size (and so the fee) is the signed size.
      tx = await signer.prepareTransaction(tx);
      const fee = tx.estimateFee(feeRate);
      const from = tx.outputs[feeFrom];
      if (!from) throw new Error(`no output ${feeFrom} to take the fee from`);
      from.capacity -= fee;
      const signed = await signer.signOnlyTransaction(tx);
      return { txHash: signed.hash(), tx: JsonRpcTransformers.transactionFrom(signed), fee };
    },

    async send(tx) {
      try {
        return await rpc<string>("send_transaction", [tx, "passthrough"]);
      } catch (e) {
        // Already in the pool: as good as sent.
        if (e instanceof Error && /Duplicated|already exist/i.test(e.message)) return ccc.Transaction.from(JsonRpcTransformers.transactionTo(tx as never)).hash();
        throw e;
      }
    },
  };
}
