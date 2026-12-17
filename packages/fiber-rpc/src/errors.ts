/**
 * fnn returns JSON-RPC errors whose only reliable discriminator is the message
 * string (invoice/store.rs L39-69, rpc/utils.rs L112-121 in v0.10.1).
 */
export class FiberRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`);
    this.name = "FiberRpcError";
  }
  get rpcMessage(): string {
    return this.message.slice(this.method.length + 2);
  }
}

export class FiberTransportError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    message: string,
  ) {
    super(`${method}: HTTP ${status}: ${message}`);
    this.name = "FiberTransportError";
  }
  /** fnn's RPC returns 429 above ~100 concurrent calls (#1742). */
  get retryable(): boolean {
    return this.status === 429 || this.status === 502 || this.status === 503 || this.status === 0;
  }
}

/**
 * Outcome of settle_invoice / cancel_invoice when it errors.
 * - "already_settled": the invoice is Paid; a settle is done, a cancel is impossible.
 * - "already_cancelled": the invoice is Cancelled.
 * - "not_received": settle attempted while still Open (no TLC arrived) -> treat as nothing to settle.
 * - "expired": the invoice expired before any TLC arrived.
 * - "has_preimage": cancel refused because the preimage is already known (it will settle).
 */
export type InvoiceTerminal =
  | "already_settled"
  | "already_cancelled"
  | "not_received"
  | "expired"
  | "has_preimage";

const TERMINAL_PATTERNS: Array<[RegExp, InvoiceTerminal]> = [
  [/invoice is already paid/i, "already_settled"],
  [/can not be canceled, current status: Paid/i, "already_settled"],
  [/invoice is already cancelled/i, "already_cancelled"],
  [/can not be canceled, current status: Cancelled/i, "already_cancelled"],
  [/invoice is still open/i, "not_received"],
  [/invoice is already expired/i, "expired"],
  [/can not be canceled because payment preimage already exists/i, "has_preimage"],
];

/** Classify a settle/cancel error as a terminal (idempotent) outcome, or null if it is a real failure. */
export function invoiceTerminal(err: unknown): InvoiceTerminal | null {
  const msg = err instanceof Error ? err.message : String(err);
  for (const [re, kind] of TERMINAL_PATTERNS) if (re.test(msg)) return kind;
  return null;
}
