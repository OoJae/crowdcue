import { createHmac } from "node:crypto";
import { type Hex, type JsonRpcTransaction, ccc, checkFundingTx, devClient, lockArgsFromPrivateKey, secp256k1Lock, signFundingTx, txHashOf } from "@crowdcue/ckb";
import type { Script } from "@crowdcue/fiber-rpc";
import { SECP256K1_N } from "@crowdcue/keys";
import type { RelayConfig } from "./config.js";
import type { TreasuryChain } from "./treasury.js";

type Config = Pick<NonNullable<RelayConfig["treasury"]>, "privateKey" | "chain" | "ckbRpcUrl" | "secp256k1DepGroupTxHash" | "fundingLockCodeHash" | "udt">;

const toCcc = (s: Script): ccc.Script => ccc.Script.from({ codeHash: s.code_hash, hashType: s.hash_type, args: s.args });
const fromCcc = (s: ccc.Script): Script => ({ code_hash: s.codeHash as Script["code_hash"], hash_type: s.hashType as Script["hash_type"], args: s.args as Script["args"] });

/**
 * The key of slot `index`: HMAC-SHA256 of a label under the treasury's key, so one secret is all an
 * operator keeps and the slots come back the same after a restart.
 */
export function deriveSlotKey(treasuryKey: string, index: number): Hex {
  for (let counter = 0; counter < 256; counter++) {
    const k = createHmac("sha256", Buffer.from(treasuryKey.slice(2), "hex")).update(`crowdcue/treasury-slot/v1/${index}/${counter}`).digest();
    const n = BigInt(`0x${k.toString("hex")}`);
    if (n > 0n && n < SECP256K1_N) return `0x${k.toString("hex")}`;
  }
  throw new Error("no valid slot key in 256 attempts");
}

/** The treasury's view of a real chain, through a CKB node's RPC. */
export function cccTreasuryChain(config: Config): TreasuryChain {
  const client: ccc.Client =
    config.chain === "dev"
      ? devClient(config.ckbRpcUrl, { secp256k1DepGroupTxHash: (config.secp256k1DepGroupTxHash ?? "0x") as Hex })
      : config.chain === "mainnet"
        ? new ccc.ClientPublicMainnet({ url: config.ckbRpcUrl })
        : new ccc.ClientPublicTestnet({ url: config.ckbRpcUrl });
  if (config.chain === "dev" && !config.secp256k1DepGroupTxHash) throw new Error("treasury.secp256k1DepGroupTxHash is needed on a dev chain");
  const signer = (key: string) => new ccc.SignerCkbPrivateKey(client, key);
  const udt = config.udt ? { type: toCcc(config.udt.script as Script), cellDep: { outPoint: { txHash: config.udt.cellDep.txHash, index: config.udt.cellDep.index }, depType: "code" as const } } : null;
  const udtOf = async (lock: ccc.Script): Promise<bigint> => {
    if (!udt) return 0n;
    let total = 0n;
    // Straight from the indexer, as getBalanceSingle reads CKB: ccc's cache would count a cell this
    // client just sent (not yet on chain) and one a viewer's funding transaction already spent.
    for await (const cell of client.findCellsOnChain({ script: lock, scriptType: "lock", scriptSearchMode: "exact", filter: { script: udt.type }, withData: true })) total += ccc.udtBalanceFrom(cell.outputData);
    return total;
  };

  return {
    lockOf: (key) => fromCcc(secp256k1Lock(lockArgsFromPrivateKey(key as Hex))),
    slotKey: (index) => deriveSlotKey(config.privateKey, index),
    capacity: (lock) => client.getBalanceSingle(toCcc(lock)),
    udtBalance: (lock) => udtOf(toCcc(lock)),

    async check(tx, policy) {
      let unsigned: JsonRpcTransaction;
      let txHash: string;
      try {
        unsigned = tx as JsonRpcTransaction;
        txHash = txHashOf(unsigned);
      } catch (e) {
        return { ok: false, reason: `not a transaction (${e instanceof Error ? e.message : e})` };
      }
      if (policy.udtSpend !== undefined && !udt) return { ok: false, reason: "this treasury funds no token" };
      const r = await checkFundingTx(client, unsigned, {
        slotLock: toCcc(policy.slotLock),
        fundingLockCodeHash: config.fundingLockCodeHash as Hex,
        maxSlotSpend: policy.maxSlotSpend,
        // The slot's token cells are guarded either way: a CKB grant may spend none of them.
        ...(policy.udtSpend !== undefined && udt ? { udt: { type: udt.type, maxSlotSpend: policy.udtSpend } } : {}),
      });
      return r.ok ? { ok: true, txHash, slotSpend: r.slotSpend } : r;
    },

    sign: (slotKey, tx) => signFundingTx(signer(slotKey), tx as JsonRpcTransaction),

    async txStatus(hash) {
      const res = await client.getTransactionNoCache(hash);
      if (!res || res.status === "unknown") return "unknown";
      if (res.status === "committed" || res.status === "rejected") return res.status;
      return "pending";
    },

    async pay(fromKey, outputs, tokens = []) {
      const from = signer(fromKey);
      const tx = ccc.Transaction.from({ outputs: outputs.map((o) => ({ lock: toCcc(o.lock), capacity: o.capacity })) });
      if (tokens.length) {
        if (!udt) throw new Error("this treasury has no token to pay");
        tx.addCellDeps(udt.cellDep);
        // Each token output gets the capacity its cell occupies (ccc works it out from the data).
        for (const t of tokens) tx.addOutput({ lock: toCcc(t.lock), type: udt.type }, ccc.numLeToBytes(t.amount, 16));
        await tx.completeInputsByUdt(from, udt.type);
        const change = (await tx.getInputsUdtBalance(client, udt.type)) - tx.getOutputsUdtBalance(udt.type);
        if (change > 0n) tx.addOutput({ lock: (await from.getRecommendedAddressObj()).script, type: udt.type }, ccc.numLeToBytes(change, 16));
      }
      await tx.completeInputsByCapacity(from);
      await tx.completeFeeBy(from, 1000);
      return from.sendTransaction(tx);
    },

    async rotate(key) {
      const from = signer(key);
      const { script: lock } = await from.getRecommendedAddressObj();
      const tx = ccc.Transaction.from({ outputs: [] });
      // The token cells, if any, become one token cell; otherwise one plain cell. Either way it takes all the CKB.
      const tokens = udt ? await tx.completeInputsAll(from, { script: udt.type, outputDataLenRange: [16, 0x7fffffff] }) : 0;
      if (udt && tokens) {
        tx.addCellDeps(udt.cellDep);
        tx.addOutput({ lock, type: udt.type }, ccc.numLeToBytes(await tx.getInputsUdtBalance(client, udt.type), 16));
      } else tx.addOutput({ lock }, "0x");
      if (tokens + (await tx.completeInputsAll(from)) === 0) return null;
      await tx.completeFeeChangeToOutput(from, 0, 1000);
      return from.sendTransaction(tx);
    },
  };
}
