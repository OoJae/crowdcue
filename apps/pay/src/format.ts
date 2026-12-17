/** How the pay page writes amounts, hashes and waits. */

/**
 * An amount in its smallest unit as a decimal number: `amount("10500000", 8)` is "0.105".
 * Trailing zeros go, but never the digits themselves: a price is shown exactly.
 * `maxDecimals` cuts (rounding down) for balances, where the last shannon doesn't matter.
 */
export function amount(value: bigint | string, decimals: number, maxDecimals = decimals): string {
  let v = typeof value === "string" ? BigInt(value) : value;
  const negative = v < 0n;
  if (negative) v = -v;
  const unit = 10n ** BigInt(decimals);
  const whole = (v / unit).toLocaleString("en-US");
  let frac = decimals ? (v % unit).toString().padStart(decimals, "0").slice(0, Math.max(0, maxDecimals)) : "";
  frac = frac.replace(/0+$/, "");
  return `${negative ? "−" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** What amounts are counted in: a symbol, and how many decimals its smallest unit has. */
export interface Unit {
  symbol: string;
  decimals: number;
}

/** Currencies written with a sign in front ("$1.50") rather than a name after ("1.5 CKB"). */
const SIGNS: Record<string, string> = { USD: "$" };

/** The unit's sign if it is written with one ("$"), else null. */
export const signOf = (unit: Unit): string | null => SIGNS[unit.symbol] ?? null;

/**
 * An amount as a figure in its unit: "$0.10" for test dollars, always with cents; "0.1" for CKB,
 * whose name goes after it (see `money`).
 */
export function figure(value: bigint | string, unit: Unit, maxDecimals = unit.decimals): string {
  const sign = signOf(unit);
  if (!sign) return amount(value, unit.decimals, maxDecimals);
  const cents = Math.min(2, unit.decimals);
  const text = amount(value, unit.decimals, Math.max(cents, Math.min(maxDecimals, unit.decimals)));
  const negative = text.startsWith("−");
  const [whole, frac = ""] = (negative ? text.slice(1) : text).split(".");
  return `${negative ? "−" : ""}${sign}${whole}${cents ? `.${frac.padEnd(cents, "0")}` : ""}`;
}

/** An amount with its unit: "$0.10", "0.1 CKB". */
export const money = (value: bigint | string, unit: Unit, maxDecimals = unit.decimals): string => (signOf(unit) ? figure(value, unit, maxDecimals) : `${amount(value, unit.decimals, maxDecimals)} ${unit.symbol}`);

/** The hub's price of 1 CKB in dollars (HubInfo.ckbPrice), and when it was taken. */
export interface CkbPrice {
  usd: number;
  at: number;
}

/**
 * Dollars for a sentence: "$1.20" from a dollar up, cents below it ("2.5¢", "0.031¢"), to two
 * significant figures, since micro-payments are the point.
 */
export function dollars(usd: number): string {
  if (usd >= 0.995) return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const c = usd * 100;
  if (c <= 0) return "0¢";
  if (c < 0.001) return "under 0.001¢";
  return `${Number(c.toPrecision(2))}¢`;
}

/**
 * A CKB amount in approximate dollars at the hub's price: "≈ 0.031¢". Null for any other unit, or
 * when the hub gives no price. Display only: every charge is exact CKB.
 */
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

/** `0x3fa9…c41e` */
export function shortHash(hash: string, head = 6, tail = 4): string {
  return hash.length <= head + tail + 3 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/** A wait, to the second while it is short: "4s", "1m 05s", "12m". */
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

/** The hub's fee in millionths as a percentage: 50000 is "5%", 12500 is "1.25%". */
export function percent(millionths: number): string {
  return `${Number((millionths / 10_000).toFixed(4))}%`;
}

/** Rows as a CSV file's text. Values with a comma, quote or line break are quoted. */
export function csv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]!);
  const cell = (v: unknown) => {
    const s = v === undefined || v === null ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${[cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n")}\n`;
}
