/**
 * Who a viewer is to the relay: the CKB key their passkey derives.
 *
 * The relay sponsors a viewer's first taps and funds their channel, so it needs to tell viewers
 * apart without accounts. A viewer proves they hold their CKB key by signing a nonce the relay
 * made up; the key's lock args (the same 20 bytes that make their CKB address) are their id.
 *
 * What is signed is the SHA-256 of a text that starts with a fixed line. A CKB transaction is
 * signed over a blake2b hash of its own bytes, so a signature made here can never be replayed as
 * one that moves the viewer's CKB.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { fromHex, toHex } from "./index.js";

const enc = new TextEncoder();
const CKB_HASH = enc.encode("ckb-default-hash");

/** The compressed public key (33 bytes) of a secp256k1 secret key. */
export function publicKeyOf(secretKey: Uint8Array): Uint8Array {
  return secp256k1.getPublicKey(secretKey, true);
}

/** The args of the secp256k1-blake160 lock for a public key: the first 20 bytes of its CKB hash. */
export function lockArgsOf(publicKey: Uint8Array): `0x${string}` {
  return toHex(blake2b(publicKey, { dkLen: 32, personalization: CKB_HASH }).slice(0, 20));
}

/** A Fiber node's public key as `node_info` reports it (hex, no 0x), from the key the node is started with. */
export function nodePubkeyOf(fiberSecretKey: Uint8Array): string {
  return toHex(publicKeyOf(fiberSecretKey)).slice(2);
}

export interface AuthChallenge {
  /** The hub this relay runs beside: a signature made for one Crowdcue deployment is no use at another. */
  hub: string;
  /** The viewer's Fiber node, which the relay will fund a channel for. */
  node: string;
  nonce: string;
}

/** The text a viewer signs to start a session with the relay. */
export function authMessage(c: AuthChallenge): Uint8Array {
  return enc.encode(`crowdcue viewer sign-in v1\nhub: ${c.hub}\nnode: ${c.node}\nnonce: ${c.nonce}\n`);
}

/** Signs the challenge with the viewer's CKB key. 64 bytes: r and s. */
export function signAuth(ckbSecretKey: Uint8Array, c: AuthChallenge): `0x${string}` {
  return toHex(secp256k1.sign(authMessage(c), ckbSecretKey));
}

/** True if `signature` over the challenge was made by `publicKey`'s secret key. Never throws. */
export function verifyAuth(publicKey: string, c: AuthChallenge, signature: string): boolean {
  try {
    return secp256k1.verify(fromHex(signature), authMessage(c), fromHex(publicKey));
  } catch {
    return false;
  }
}

/** SHA-256 of a passkey's credential id, as 0x hex: what the relay keeps instead of the id itself. */
export async function credentialTag(rawId: Uint8Array): Promise<`0x${string}`> {
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", rawId as BufferSource)));
}

/**
 * Proof that the viewer runs a node: the node's own key signs the same nonce, naming the viewer's
 * CKB key. The relay keeps a node as one of a viewer's devices only with this proof, so nobody can
 * claim someone else's node (and ask the hub to close that node's channel) by naming it.
 */
export interface NodeProof {
  hub: string;
  /** The viewer's CKB public key, 0x hex. */
  viewer: string;
  nonce: string;
}

/** The text a viewer's node signs. A different first line from sign-in's, so neither stands in for the other. */
export function nodeProofMessage(c: NodeProof): Uint8Array {
  return enc.encode(`crowdcue viewer node v1\nhub: ${c.hub}\nviewer: ${c.viewer}\nnonce: ${c.nonce}\n`);
}

/** Signs the proof with the node's Fiber key. 64 bytes: r and s. */
export function signNodeProof(fiberSecretKey: Uint8Array, c: NodeProof): `0x${string}` {
  return toHex(secp256k1.sign(nodeProofMessage(c), fiberSecretKey));
}

/** True if the node whose public key is `nodePubkey` (hex as node_info gives it, no 0x) signed the proof. Never throws. */
export function verifyNodeProof(nodePubkey: string, c: NodeProof, signature: string): boolean {
  try {
    return secp256k1.verify(fromHex(signature), nodeProofMessage(c), fromHex(nodePubkey));
  } catch {
    return false;
  }
}
