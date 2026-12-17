import { type Hex, fromHex, fromHexNumber } from "./hex.js";
import type { CkbInvoice, Pubkey, Script } from "./types.js";

/**
 * Invoice attributes as fnn 0.10.1 returns them from `new_invoice` / `parse_invoice`:
 * one single-key object each, e.g. `{ "payee_public_key": "02…" }`, `{ "expiry_time": "0x258" }`.
 */
export function invoiceAttr<T = unknown>(invoice: Pick<CkbInvoice, "data">, key: string): T | undefined {
  for (const a of invoice.data.attrs) if (key in a) return a[key] as T;
  return undefined;
}

/** The node the invoice pays. The pay page compares this to the streamer's pinned key. */
export const invoicePayee = (invoice: Pick<CkbInvoice, "data">): Pubkey | undefined => invoiceAttr<string>(invoice, "payee_public_key");

/**
 * When the invoice stops being payable, in ms since epoch: timestamp (ms) + expiry_time (seconds).
 * An invoice with no expiry_time never expires (fiber-types invoice.rs `is_expired`), so this
 * returns Infinity for it.
 */
export function invoiceExpiresAt(invoice: Pick<CkbInvoice, "data">): number {
  const expiry = invoiceAttr<string>(invoice, "expiry_time");
  if (!expiry) return Number.POSITIVE_INFINITY;
  return fromHexNumber(invoice.data.timestamp) + Number(fromHex(expiry)) * 1000;
}

export const invoiceAllowsTrampoline = (invoice: Pick<CkbInvoice, "data">): boolean =>
  (invoiceAttr<string[]>(invoice, "feature") ?? []).some((f) => f.startsWith("TRAMPOLINE_ROUTING"));

const HASH_TYPE_BYTE: Record<Script["hash_type"], number> = { data: 0, type: 1, data1: 2, data2: 4 };

/** A CKB script in molecule encoding, which is how an invoice carries its `udt_script` attribute. */
export function scriptToMolecule(script: Script): Hex {
  const args = script.args.slice(2);
  const le32 = (n: number) => [0, 8, 16, 24].map((shift) => ((n >>> shift) & 0xff).toString(16).padStart(2, "0")).join("");
  const argsBytes = args.length / 2;
  const total = 16 + 32 + 1 + 4 + argsBytes;
  return `0x${le32(total)}${le32(16)}${le32(48)}${le32(49)}${script.code_hash.slice(2)}${HASH_TYPE_BYTE[script.hash_type].toString(16).padStart(2, "0")}${le32(argsBytes)}${args}`.toLowerCase() as Hex;
}

/** The token the invoice is priced in, molecule-encoded; undefined for a CKB invoice. Compare with `scriptToMolecule`. */
export const invoiceUdtScript = (invoice: Pick<CkbInvoice, "data">): Hex | undefined => invoiceAttr<Hex>(invoice, "udt_script");
