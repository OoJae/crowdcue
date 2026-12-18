/** How the studio writes amounts, times and reasons. */
import type { PauseReason, ReleaseReason } from "@crowdcue/protocol";

/** An amount in its smallest unit as a decimal number: `amount("10500000", 8)` is "0.105". Exact. */
export function amount(value: bigint | string, decimals: number): string {
  let v = typeof value === "string" ? BigInt(value) : value;
  const negative = v < 0n;
  if (negative) v = -v;
  const unit = 10n ** BigInt(decimals);
  const whole = (v / unit).toLocaleString("en-US");
  const frac = decimals ? (v % unit).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${negative ? "−" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** What amounts are counted in. */
export interface Unit {
  symbol: string;
  decimals: number;
}
/** Currencies written with a sign in front ("$1.50") rather than a name after ("1.5 CKB"). */
const SIGNS: Record<string, string> = { USD: "$" };
export const signOf = (unit: Unit): string | null => SIGNS[unit.symbol] ?? null;

/** An amount as a figure: "$0.10" for dollars, always with cents (and a price's half cent kept); "0.1" for CKB. */
export function figure(value: bigint | string, unit: Unit): string {
  const sign = signOf(unit);
  const text = amount(value, unit.decimals);
  if (!sign) return text;
  const negative = text.startsWith("−");
  const [whole, frac = ""] = (negative ? text.slice(1) : text).split(".");
  const cents = Math.min(2, unit.decimals);
  return `${negative ? "−" : ""}${sign}${whole}${cents ? `.${frac.padEnd(cents, "0")}` : ""}`;
}

/** The hub's price of 1 CKB in dollars, and when it was taken. */
export interface CkbPrice {
  usd: number;
  at: number;
}

/** Dollars for a sentence: "$1.20" from a dollar up, cents below it ("2.5¢", "0.031¢"), to two significant figures. */
export function dollars(usd: number): string {
  if (usd >= 0.995) return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const c = usd * 100;
  if (c <= 0) return "0¢";
  if (c < 0.001) return "under 0.001¢";
  return `${Number(c.toPrecision(2))}¢`;
}

/** A CKB amount in approximate dollars at the hub's price: "≈ 1¢". Null for any other unit, or with no price. Display only. */
export function approxUsd(value: bigint | string, unit: Unit, price: CkbPrice | null | undefined): string | null {
  if (!price || unit.symbol !== "CKB" || unit.decimals !== 8) return null;
  const v = typeof value === "string" ? BigInt(value) : value;
  return `≈ ${dollars((Number(v) / 1e8) * price.usd)}`;
}

/** The price as a sentence names it: "1 CKB ≈ $0.00124 on 17 Dec". */
export function priceText(price: CkbPrice): string {
  const day = new Date(price.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return `1 CKB ≈ $${Number(price.usd.toPrecision(3))} on ${day}`;
}

/** An amount with its unit: "$0.10", "0.1 CKB". */
export const money = (value: bigint | string, unit: Unit): string => (signOf(unit) ? figure(value, unit) : `${amount(value, unit.decimals)} ${unit.symbol}`);

/** "1.5" in a unit with `decimals` -> its smallest unit, or null if it isn't a plain positive number. */
export function parseAmount(text: string, decimals: number): bigint | null {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const [whole = "0", frac = ""] = t.split(".");
  if (frac.length > decimals) return null;
  const v = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return v > 0n ? v : null;
}

/** `0x3fa9…c41e` */
export function shortHash(hash: string, head = 6, tail = 4): string {
  return hash.length <= head + tail + 3 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/** A wait: "4s", "1m 05s", "12m". */
export function wait(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 10 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${m}m`;
}

/** "just now", "12s ago", "3m ago", then the time of day. */
export function ago(at: number, now: number): string {
  const s = Math.floor((now - at) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Why the stream takes no effects, said to the streamer (viewers get PAUSE_COPY). */
export const PAUSED_FOR_STREAMER: Record<PauseReason, string> = {
  agent_offline: "The relay can't reach your agent",
  no_overlay: "The overlay isn't connected: add its URL to OBS as a Browser source",
  off_air: "The overlay's scene isn't live in OBS",
  vts_unavailable: "VTube Studio isn't connected to the overlay",
  obs_unavailable: "OBS isn't connected to the overlay",
  effects_unavailable: "None of your effects can run right now",
  draining: "Ending: finishing the taps in flight",
  ended: "You ended the stream: Go live takes taps again",
  starting: "Starting up",
};

/** Why an effect didn't fire, said to the streamer (viewers get RELEASE_COPY). */
export const RELEASE_FOR_STREAMER: Record<ReleaseReason, string> = {
  vts_offline: "VTube Studio isn't reachable from the overlay: is its API on, on port 8001?",
  vts_unauthenticated: "VTube Studio hasn't allowed the overlay yet: click Allow in VTube Studio",
  vts_queue_full: "VTube Studio's hotkey queue was full",
  vts_cooldown: "VTube Studio fired that hotkey a moment before",
  vts_no_model: "No model is loaded in VTube Studio",
  vts_hotkey_not_found: "Your model has no such hotkey",
  vts_not_found: "VTube Studio has no such expression, item or preset",
  vts_busy: "VTube Studio was busy: a menu is open, or the scene is full of items",
  vts_error: "VTube Studio refused it",
  obs_offline: "OBS isn't reachable from the overlay: is its WebSocket server on?",
  obs_unauthenticated: "The OBS password in the overlay's URL is wrong or missing",
  obs_not_found: "OBS has no such scene, source, filter or media, or it isn't in the live scene",
  obs_busy: "OBS was busy, or that was already on",
  obs_error: "OBS refused it",
  tts_unavailable: "The overlay's browser has no voice to read with",
  tts_failed: "Speech didn't start",
  player_unavailable: "The overlay can't play sound yet: click its page once, or tick “Control audio via OBS”",
  track_failed: "The song didn't start",
  game_offline: "No game is reachable from the overlay",
  game_unauthenticated: "The game refused the overlay's Game Link key",
  game_not_found: "The game doesn't offer that action right now",
  game_busy: "The game was busy",
  game_error: "The game refused it",
  sb_offline: "Streamer.bot isn't reachable from the overlay (Servers/Clients > WebSocket Server)",
  sb_unauthenticated: "The Streamer.bot password in the overlay's URL is wrong or missing",
  sb_not_found: "Streamer.bot has no action by that name, or it's turned off",
  sb_error: "Streamer.bot refused it, or didn't answer",
  unknown_target: "The overlay doesn't know this kind of effect: reload it in OBS",
  overlay_error: "The overlay hit an error",
  no_overlay: "The overlay isn't connected",
  off_air: "The overlay's scene isn't live in OBS",
  ack_timeout: "The overlay didn't answer in time",
  cooldown: "It was cooling down",
  busy: "Something else was firing or being read: try again in a moment",
  draining: "The stream ended before it fired",
  restart: "Your agent restarted",
  settle_failed: "It fired, but the payment had already been released",
  unknown_invoice: "Money arrived for an invoice your agent didn't know",
  effect_removed: "That effect isn't in your list any more",
  skipped: "You skipped it",
  review_timeout: "It wasn't approved in time",
  turn_timeout: "It waited too long for its turn",
  no_message: "The message never reached your agent",
  blocked: "The message had a word you block",
  unknown_track: "That song isn't in your list",
  sponsor_unpaid: "The hub's payment for a free tap didn't arrive",
};
