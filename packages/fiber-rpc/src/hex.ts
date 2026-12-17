/**
 * fnn serialises every integer (u64/u128) as a 0x-prefixed lowercase hex string
 * (serde U64Hex/U128Hex). JSON numbers are rejected. Amounts can exceed 2^53,
 * so we use bigint end to end.
 */
export type HexNum = `0x${string}`;
export type Hex = `0x${string}`;

export function toHex(value: bigint | number): HexNum {
  const v = typeof value === "number" ? BigInt(value) : value;
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError(`toHex: unsafe integer ${value}; pass a bigint`);
  }
  if (v < 0n) throw new RangeError(`toHex: negative value ${v}`);
  return `0x${v.toString(16)}`;
}

export function fromHex(value: string): bigint {
  if (!/^0x[0-9a-fA-F]+$/.test(value)) throw new TypeError(`fromHex: not a 0x hex number: ${value}`);
  return BigInt(value);
}

/** Like fromHex but returns a JS number; throws if it would lose precision. */
export function fromHexNumber(value: string): number {
  const v = fromHex(value);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`fromHexNumber: ${value} exceeds 2^53`);
  return Number(v);
}

export function isHex32(value: string): value is Hex {
  return /^0x[0-9a-f]{64}$/.test(value);
}

export function bytesToHex(bytes: Uint8Array): Hex {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s as Hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new TypeError(`hexToBytes: bad hex ${hex}`);
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// ---- Units ----------------------------------------------------------------
// Invoice `expiry` is in SECONDS. final_expiry_delta, tlc_expiry_limit,
// tlc_expiry_delta (channel and hop hint) are in MILLISECONDS.

export const SECOND_MS = 1_000n;
export const MINUTE_MS = 60n * SECOND_MS;
export const HOUR_MS = 60n * MINUTE_MS;
export const DAY_MS = 24n * HOUR_MS;

export const hoursMs = (h: number | bigint): bigint => BigInt(h) * HOUR_MS;
export const minutesMs = (m: number | bigint): bigint => BigInt(m) * MINUTE_MS;

/** 1 CKB = 10^8 shannons. */
export const SHANNONS_PER_CKB = 100_000_000n;
export const ckb = (n: number | bigint): bigint =>
  typeof n === "number" ? BigInt(Math.round(n * 1e8)) : n * SHANNONS_PER_CKB;
