import { ckb, hoursMs, toHex } from "./hex.js";

/**
 * Crowdcue's pinned Fiber parameters (docs/research/verification/synthesis.md §2).
 * Expiries are pinned so that the router's random padding R = k*4h is forced to k = 1.
 */
export const CROWDCUE = {
  /** Effect hold invoice: final TLC delta 4 h. Must be >= 160 min (v0.10.1 code minimum). */
  EFFECT_FINAL_EXPIRY_DELTA: toHex(hoursMs(4)), // 0xdbba00
  /** Pledge hold invoice: final TLC delta 3 h. */
  PLEDGE_FINAL_EXPIRY_DELTA: toHex(hoursMs(3)), // 0xa4cb80
  /** tlc_expiry_limit for effect payments (k=1 window: 12 h <= L < 20 h). */
  EFFECT_TLC_EXPIRY_LIMIT: toHex(hoursMs(15)), // 0x337f980
  /** tlc_expiry_limit for pledge payments (k=1 window: 11 h <= L < 19 h). */
  PLEDGE_TLC_EXPIRY_LIMIT: toHex(hoursMs(14)), // 0x3010b00
  /**
   * tlc_expiry_limit for trampoline payments through H (spike 9b), effects and pledges alike.
   * Trampoline needs max(final_delta, 160 min) + 3 x 4 h + 160 min inside (limit - 4 h random reserve):
   * effects 4 h + 14 h 40 m + 4 h = 22 h 40 m, pledges 21 h 40 m. Measured with 24 h on an effect:
   * V->H TLC 22.67 h, H->S TLC 18.67 h.
   */
  TRAMPOLINE_TLC_EXPIRY_LIMIT: toHex(hoursMs(24)), // 0x5265c00
  /** Unpaid effect invoices expire after 10 min (seconds). */
  EFFECT_INVOICE_EXPIRY_S: toHex(600), // 0x258
  /** Channel / hop-hint tlc_expiry_delta: keep the 4 h default everywhere (#1841). */
  TLC_EXPIRY_DELTA: toHex(hoursMs(4)),
  /** Hub forwarding fee on H->S channels: 5% = 50,000 millionths. Fixed at open (private channels cannot be updated). */
  HUB_FEE_MILLIONTHS: toHex(50_000), // 0xc350
  /** Payer's max_fee_rate is per THOUSAND: 60 = 6% (covers the 5% hub fee). */
  MAX_FEE_RATE_PER_THOUSAND: toHex(60), // 0x3c
  /** Per-viewer in-flight TLC cap the hub accepts on V<->H. */
  VIEWER_MAX_TLC_IN_FLIGHT: toHex(20), // 0x14
  /** Max fnn allows. The app caps the goals channel at 60. */
  STREAMER_MAX_TLC_IN_FLIGHT: toHex(125), // 0x7d
  GOALS_CHANNEL_APP_CAP: 60,
  /** Reserve per side: CKB channel 100 CKB; UDT channel (32-byte args) 181 CKB. */
  CKB_CHANNEL_RESERVE: ckb(100n),
  UDT_CHANNEL_RESERVE_32B_ARGS: ckb(181n),
  /** Acceptor funding for a CKB channel must include the reserve. */
  ACCEPT_CKB_FUNDING: toHex(ckb(100n)), // 0x2540be400
} as const;

/** ceil(amount * 5%) + 1, the payer's max_fee_amount for a single hub hop on a hop-hinted route. */
export function maxFeeForHubHop(amount: bigint): bigint {
  return (amount * 5n + 99n) / 100n + 1n;
}

/**
 * The hub fee for a trampoline payment through H: exactly ceil(amount * 5%). In trampoline mode the
 * payer pays max_fee_amount in full, so pass this as max_fee_amount; one shannon less fails with
 * FeeInsufficient (spike 9b).
 */
export function trampolineHubFee(amount: bigint): bigint {
  return (amount * 5n + 99n) / 100n;
}
