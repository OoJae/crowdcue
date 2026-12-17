/**
 * CKB addresses (RFC 21) and the locks they name, for the pay page (a viewer's withdraw address)
 * and the cue agent (where a streamer's cash-out goes).
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { bech32, bech32m } from "bech32";
import { fromHex, toHex } from "./index.js";

/** secp256k1-blake160 sighash, the same on every CKB chain. */
export const SECP256K1_CODE_HASH = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8" as const;
/** secp256k1-blake160 multisig, the same on every CKB chain. */
export const MULTISIG_CODE_HASH = "0x5c5069eb0857efc65e1bca0c07df34c31663b3622fd3876c876320fc9634e2a8" as const;

/** The single-key lock: what a wallet key, and a node's own funding lock, are. */
export interface LockScript {
  code_hash: `0x${string}`;
  hash_type: "type";
  args: `0x${string}`;
}

/** Any lock an address can name. */
export interface AnyScript {
  code_hash: `0x${string}`;
  hash_type: "type" | "data" | "data1" | "data2";
  args: `0x${string}`;
}

export type CkbNetwork = "mainnet" | "testnet";

const HASH_TYPES: Record<number, AnyScript["hash_type"]> = { 0: "data", 1: "type", 2: "data1", 4: "data2" };
const HASH_TYPE_BYTE: Record<AnyScript["hash_type"], number> = { data: 0, type: 1, data1: 2, data2: 4 };

/** The secp256k1-blake160 lock for a key: args = blake160(compressed public key). */
export function lockOf(ckbKey: Uint8Array): LockScript {
  const pubkey = secp256k1.getPublicKey(ckbKey, true);
  const hash = blake2b(pubkey, { dkLen: 32, personalization: new TextEncoder().encode("ckb-default-hash") });
  return { code_hash: SECP256K1_CODE_HASH, hash_type: "type", args: toHex(hash.slice(0, 20)) };
}

/** The full-format address of a lock: `ckt…` on testnet and dev chains, `ckb…` on mainnet. */
export function addressOf(lock: AnyScript, chain: "dev" | "testnet" | "mainnet"): string {
  const payload = new Uint8Array([0x00, ...fromHex(lock.code_hash), HASH_TYPE_BYTE[lock.hash_type], ...fromHex(lock.args)]);
  return bech32m.encode(chain === "mainnet" ? "ckb" : "ckt", bech32m.toWords(payload), 1023);
}

/**
 * The lock a CKB address names, and which network it is for. Reads the full format (RFC 21, what
 * every current wallet shows) and the older short format for single-key and multisig locks.
 * Throws an Error with words for a person when the text isn't an address.
 */
export function lockFromAddress(address: string): { lock: AnyScript; network: CkbNetwork } {
  const text = address.trim();
  const bad = () => new Error("That isn't a CKB address.");
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32m.decode(text, 1023);
  } catch {
    try {
      decoded = bech32.decode(text, 1023);
    } catch {
      throw bad();
    }
  }
  const network = decoded.prefix === "ckb" ? "mainnet" : decoded.prefix === "ckt" ? "testnet" : null;
  if (!network) throw bad();
  let data: Uint8Array;
  try {
    data = Uint8Array.from(bech32m.fromWords(decoded.words));
  } catch {
    throw bad();
  }
  if (data[0] === 0x00 && data.length >= 34) {
    const hashType = HASH_TYPES[data[33]!];
    if (!hashType) throw bad();
    return { lock: { code_hash: toHex(data.slice(1, 33)), hash_type: hashType, args: toHex(data.slice(34)) }, network };
  }
  if (data[0] === 0x01 && data.length === 22 && (data[1] === 0x00 || data[1] === 0x01)) {
    return { lock: { code_hash: data[1] === 0x00 ? SECP256K1_CODE_HASH : MULTISIG_CODE_HASH, hash_type: "type", args: toHex(data.slice(2)) }, network };
  }
  throw new Error("That address uses a format Crowdcue doesn't read. Use the full address your wallet shows.");
}

/** Do two locks name the same owner? (Hex compared without regard to case.) */
export function sameLock(a: AnyScript, b: AnyScript): boolean {
  return a.code_hash.toLowerCase() === b.code_hash.toLowerCase() && a.hash_type === b.hash_type && a.args.toLowerCase() === b.args.toLowerCase();
}
