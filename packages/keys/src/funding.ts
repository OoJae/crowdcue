/**
 * Which Fiber channel an on-chain funding cell belongs to, from the two funding keys alone.
 *
 * fnn locks a channel's funding cell with its funding-lock script, whose args are the CKB hash of
 * the MuSig2 (BIP-327) aggregate of both parties' funding keys, sorted by their compressed bytes
 * (`channel_data_funding_tx_lock` in fnn's watchtower store). A viewer's node sends both keys to
 * the watchtower when it registers a channel, so the watch proxy can name every funding cell its
 * viewers' channels use without asking the hub, the party that force-closed them.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { SECP256K1_N, fromHex, toHex } from "./index.js";

const enc = new TextEncoder();
const Point = secp256k1.Point;

function taggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const t = sha256(enc.encode(tag));
  const h = sha256.create().update(t).update(t);
  for (const p of parts) h.update(p);
  return h.digest();
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const bigintOf = (b: Uint8Array) => BigInt(toHex(b));

/** BIP-327 KeyAgg over compressed keys, in the order given: the aggregate key's x coordinate (32 bytes). */
export function musig2KeyAgg(keys: Uint8Array[]): Uint8Array {
  if (keys.length === 0) throw new Error("no keys");
  const L = taggedHash("KeyAgg list", ...keys);
  const second = keys.find((k) => !sameBytes(k, keys[0]!));
  let Q = Point.ZERO;
  for (const k of keys) {
    const a = second && sameBytes(k, second) ? 1n : bigintOf(taggedHash("KeyAgg coefficient", L, k)) % SECP256K1_N;
    Q = Q.add(Point.fromBytes(k).multiply(a));
  }
  if (Q.equals(Point.ZERO)) throw new Error("aggregate key is infinity");
  return Q.toBytes(true).slice(1);
}

/** The args of a channel's funding-lock script (`0x` + 20 bytes), from its two funding keys (hex, with or without 0x). */
export function fundingLockArgs(fundingKeyA: string, fundingKeyB: string): `0x${string}` {
  const keys = [fromHex(fundingKeyA), fromHex(fundingKeyB)];
  for (const k of keys) if (k.length !== 33) throw new Error("a funding key is 33 bytes, compressed");
  keys.sort((a, b) => {
    for (let i = 0; i < 33; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return 0;
  });
  return toHex(blake2b(musig2KeyAgg(keys), { dkLen: 32, personalization: enc.encode("ckb-default-hash") }).slice(0, 20));
}
