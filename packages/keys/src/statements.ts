/**
 * Statements Crowdcue's operators sign for the public goal log:
 *  - "goal outcome": S's account of every pledge a goal held and what happened to it;
 *  - "hub count": H's own count of those pledges, taken before S settled or released any.
 *
 * What is signed is the SHA-256 of a text that starts with a fixed line naming the kind, then the
 * statement's canonical JSON. A signature over one kind can't pass as the other, nor as a viewer's
 * sign-in or a CKB transaction (which is signed over a blake2b hash of its own bytes).
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromHex, SECP256K1_N, toHex } from "./index.js";
import { publicKeyOf } from "./identity.js";

export type StatementKind = "goal outcome" | "hub count";

const enc = new TextEncoder();

export function statementMessage(kind: StatementKind, canonicalJson: string): Uint8Array {
  return enc.encode(`crowdcue ${kind} v1\n${canonicalJson}`);
}

/** 64 bytes, r then s. */
export function signStatement(secretKey: Uint8Array, kind: StatementKind, canonicalJson: string): `0x${string}` {
  return toHex(secp256k1.sign(statementMessage(kind, canonicalJson), secretKey));
}

/** True if `signature` over the statement was made by `publicKey`'s secret key. Never throws. */
export function verifyStatement(publicKey: string, kind: StatementKind, canonicalJson: string, signature: string): boolean {
  try {
    return secp256k1.verify(fromHex(signature), statementMessage(kind, canonicalJson), fromHex(publicKey));
  } catch {
    return false;
  }
}

/** sha256 of a statement's canonical JSON, as 0x hex: how a goal outcome names the hub count it was decided with. */
export function statementDigest(canonicalJson: string): `0x${string}` {
  return toHex(sha256(enc.encode(canonicalJson)));
}

/**
 * A signing key derived from a long-lived secret and a label, so one secret can back several keys
 * that never collide: HMAC-SHA256(secret, label [, counter]), the first value that is a valid key.
 */
export function labelledKey(secret: Uint8Array, label: string): { secretKey: Uint8Array; publicKey: `0x${string}` } {
  for (let i = 0; ; i++) {
    const k = hmac(sha256, secret, enc.encode(i === 0 ? label : `${label}#${i}`));
    const n = BigInt(toHex(k));
    if (n > 0n && n < SECP256K1_N) return { secretKey: k, publicKey: toHex(publicKeyOf(k)) };
  }
}

/**
 * The secret part of a viewer's watchtower URL: HMAC-SHA256(secret, "crowdcue/watch/v2|<node pubkey>|<pay-to lock args>"),
 * 20 bytes as hex. The relay and the watch proxy share `secret`, so only the relay can hand a viewer
 * the URL its node registers its channels through, and the proxy can check it without asking anyone.
 * The lock args are where the watchtower's sweep sends a force-closed channel's money back to: the
 * relay vouches for them here, from the CKB key the viewer signed in with.
 */
export function watchToken(secret: string, nodePubkey: string, payToLockArgs: string): string {
  const msg = `crowdcue/watch/v2|${nodePubkey.toLowerCase()}|${payToLockArgs.toLowerCase()}`;
  return toHex(hmac(sha256, enc.encode(secret), enc.encode(msg)).slice(0, 20)).slice(2);
}
