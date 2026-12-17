/**
 * CKB helpers built on CCC.
 * - keys: lock args from a secp256k1 private key
 * - clients for custom chains (devnet) via KnownScript overrides
 * - code-cell deployment (data2 scripts referenced by out point)
 * - test-USD: xUDT with 32-byte args = issuer lock hash, no flags (owner mode mint)
 */
import { ccc } from "@ckb-ccc/core";
import { TESTNET_SCRIPTS } from "@ckb-ccc/core/advanced";

export { ccc };
export { JsonRpcTransformers } from "@ckb-ccc/core/advanced";

export type Hex = `0x${string}`;

/** Well-known secp256k1-blake160 sighash code hash; identical on every CKB chain (genesis type id). */
export const SECP256K1_BLAKE160_CODE_HASH: Hex = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";

export function randomPrivateKey(): Hex {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return ccc.hexFrom(b) as Hex;
}

/** blake160(compressed pubkey): the args of a secp256k1-blake160 sighash lock. */
export function lockArgsFromPrivateKey(privateKey: Hex): Hex {
  const signer = new ccc.SignerCkbPrivateKey(placeholderClient(), privateKey);
  return ccc.hashCkb(signer.publicKey).slice(0, 42) as Hex;
}

export function secp256k1Lock(args: Hex): ccc.Script {
  return ccc.Script.from({ codeHash: SECP256K1_BLAKE160_CODE_HASH, hashType: "type", args });
}

let placeholder: ccc.Client | undefined;
function placeholderClient(): ccc.Client {
  placeholder ??= new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:1" });
  return placeholder;
}

export interface DevChainScripts {
  /** genesis tx #1 (dep groups) hash: secp256k1 dep group is its output 0. */
  secp256k1DepGroupTxHash: Hex;
  xudt?: { codeHash: Hex; hashType: ccc.HashTypeLike; outPoint: { txHash: Hex; index: number } };
}

/**
 * CCC client for a dev chain: testnet address prefix, secp256k1 and xUDT pointed at this chain's
 * cells. CCC's `scripts` option replaces the whole table, so start from the testnet table (other
 * entries point at cells that don't exist here and simply match nothing).
 */
export function devClient(url: string, s: DevChainScripts): ccc.Client {
  const scripts: Partial<Record<ccc.KnownScript, ccc.ScriptInfoLike>> = {
    ...TESTNET_SCRIPTS,
    [ccc.KnownScript.Secp256k1Blake160]: {
      codeHash: SECP256K1_BLAKE160_CODE_HASH,
      hashType: "type",
      cellDeps: [{ cellDep: { outPoint: { txHash: s.secp256k1DepGroupTxHash, index: 0 }, depType: "depGroup" } }],
    },
  };
  if (s.xudt) {
    scripts[ccc.KnownScript.XUdt] = {
      codeHash: s.xudt.codeHash,
      hashType: s.xudt.hashType,
      cellDeps: [{ cellDep: { outPoint: s.xudt.outPoint, depType: "code" } }],
    };
  }
  return new ccc.ClientPublicTestnet({ url, scripts });
}

export interface DeployedCode {
  name: string;
  outPoint: { txHash: Hex; index: number };
  dataHash: Hex;
  size: number;
}

/** One transaction, one output per binary, locked by the signer. Scripts reference them as data2 code. */
export async function deployCodeCells(signer: ccc.Signer, binaries: Array<{ name: string; data: Uint8Array }>): Promise<{ txHash: Hex; cells: DeployedCode[] }> {
  const { script: lock } = await signer.getRecommendedAddressObj();
  const tx = ccc.Transaction.from({
    outputs: binaries.map(() => ({ lock })),
    outputsData: binaries.map((b) => b.data),
  });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, 1000);
  const txHash = (await signer.sendTransaction(tx)) as Hex;
  return {
    txHash,
    cells: binaries.map((b, index) => ({ name: b.name, outPoint: { txHash, index }, dataHash: ccc.hashCkb(b.data) as Hex, size: b.data.length })),
  };
}

/** xUDT type script for an issuer: args = issuer lock hash (32 bytes), no flags. */
export function xudtType(codeHash: Hex, hashType: ccc.HashTypeLike, issuerLock: ccc.ScriptLike): ccc.Script {
  return ccc.Script.from({ codeHash, hashType, args: ccc.Script.from(issuerLock).hash() });
}

/** Mint xUDT in owner mode: the issuer's own input cell unlocks minting. */
export async function mintXudt(
  issuer: ccc.Signer,
  type: ccc.ScriptLike,
  xudtCellDep: { outPoint: { txHash: Hex; index: number } },
  recipients: Array<{ lock: ccc.ScriptLike; amount: bigint }>,
): Promise<Hex> {
  const tx = ccc.Transaction.from({
    outputs: recipients.map((r) => ({ lock: r.lock, type })),
    outputsData: recipients.map((r) => ccc.numLeToBytes(r.amount, 16)),
  });
  tx.addCellDeps({ outPoint: xudtCellDep.outPoint, depType: "code" });
  await tx.completeInputsByCapacity(issuer);
  await tx.completeFeeBy(issuer, 1000);
  return (await issuer.sendTransaction(tx)) as Hex;
}

/** Wait until the node reports the transaction committed. */
export async function waitCommitted(client: ccc.Client, txHash: Hex, timeoutMs = 60_000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const res = await client.getTransaction(txHash);
    if (res?.status === "committed") return;
    if (res?.status === "rejected") throw new Error(`tx ${txHash} rejected: ${res.reason ?? ""}`);
    if (Date.now() - t0 > timeoutMs) throw new Error(`tx ${txHash} not committed after ${timeoutMs} ms (status ${res?.status})`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
export * from "./funding.js";
