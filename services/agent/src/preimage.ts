import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Hex } from "@crowdcue/fiber-rpc";

/**
 * Each effect invoice's preimage is derived, not stored: P = HMAC-SHA256(seed, "fx" || id).
 * The journal then holds only ids and hashes, so a leaked journal can't be used to claim a held
 * payment. The seed never appears on stream or in logs.
 */
export function effectPreimage(seed: Uint8Array, id: string): Hex {
  if (seed.length < 32) throw new Error("seed must be at least 32 bytes");
  return `0x${createHmac("sha256", seed).update("fx").update(id).digest("hex")}`;
}

/** A pledge's preimage: P = HMAC-SHA256(seed, "pl" || goal id || "|" || index). Derived, like an effect's. */
export function pledgePreimage(seed: Uint8Array, goalId: string, index: number): Hex {
  if (seed.length < 32) throw new Error("seed must be at least 32 bytes");
  return `0x${createHmac("sha256", seed).update("pl").update(goalId).update("|").update(String(index)).digest("hex")}`;
}

/** The payment hash fnn checks at settle time for `hash_algorithm: "sha256"`. */
export function sha256Hash(preimage: Hex): Hex {
  return `0x${createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}`;
}

export const newInvoiceId = (): string => randomBytes(16).toString("hex");

export function parseSeed(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!/^[0-9a-f]{64,}$/i.test(h) || h.length % 2) throw new Error("seed must be at least 32 bytes of hex");
  return Uint8Array.from(Buffer.from(h, "hex"));
}
