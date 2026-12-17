/**
 * Who the streamer is to their own studio: a key their passkey derives on the studio's site.
 *
 * The studio is served by the streamer's cue agent. At setup the streamer proves they hold the
 * agent's setup code once and registers a public key; after that a passkey on any of their devices
 * signs in by signing a nonce the agent made up. The key comes from the passkey's PRF output, so
 * nothing secret is stored in the browser, and a passkey made for one site gives nothing at another.
 *
 * The signed text starts with its own fixed line, so a studio sign-in can't pass as a viewer's
 * sign-in, a goal statement or a CKB transaction.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { deriveSecp256k1Key, fromHex, toHex } from "./index.js";
import { publicKeyOf } from "./identity.js";

const enc = new TextEncoder();
const STUDIO_SALT = enc.encode("crowdcue/studio/v1");

export interface StudioChallenge {
  /** The streamer, and their Fiber node: a signature made for one studio is no use at another. */
  slug: string;
  node: string;
  /** The site the studio page is on, as the browser reports it (the request's Origin). */
  origin: string;
  nonce: string;
}

export function studioAuthMessage(c: StudioChallenge): Uint8Array {
  return enc.encode(`crowdcue studio sign-in v1\nslug: ${c.slug}\nnode: ${c.node}\norigin: ${c.origin}\nnonce: ${c.nonce}\n`);
}

/** The studio key for a passkey's 32-byte PRF output: the same on every device with that passkey. */
export async function deriveStudioKey(prfOutput: Uint8Array, slug: string): Promise<{ secretKey: Uint8Array; publicKey: `0x${string}` }> {
  if (prfOutput.length !== 32) throw new Error(`PRF output must be 32 bytes, got ${prfOutput.length}`);
  const secretKey = await deriveSecp256k1Key(prfOutput, STUDIO_SALT, enc.encode(`slug:${slug}`));
  return { secretKey, publicKey: toHex(publicKeyOf(secretKey)) };
}

/** 64 bytes, r then s. */
export function signStudioAuth(secretKey: Uint8Array, c: StudioChallenge): `0x${string}` {
  return toHex(secp256k1.sign(studioAuthMessage(c), secretKey));
}

/** True if `signature` over the challenge was made by `publicKey`'s secret key. Never throws. */
export function verifyStudioAuth(publicKey: string, c: StudioChallenge, signature: string): boolean {
  try {
    return secp256k1.verify(fromHex(signature), studioAuthMessage(c), fromHex(publicKey));
  } catch {
    return false;
  }
}
