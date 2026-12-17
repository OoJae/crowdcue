import { FiberRpcError, FiberTransportError } from "./errors.js";
import type {
  AcceptChannelParams,
  Channel,
  GetInvoiceResult,
  Hash256,
  InvoiceResult,
  NewInvoiceParams,
  NodeInfo,
  OpenChannelParams,
  OpenChannelWithExternalFundingParams,
  PaymentResult,
  PeerInfo,
  Pubkey,
  SendPaymentParams,
  ShutdownChannelParams,
} from "./types.js";

/**
 * Runs one JSON-RPC call somewhere other than HTTP. `params` is already the `[ {...} ]` array fnn
 * expects. The pay page passes fiber-js's `invokeCommand` here, so browser and native nodes share
 * this client. Throw to signal an RPC error; the message is all fnn gives us either way.
 */
export type FiberTransport = (method: string, params: unknown[]) => Promise<unknown>;

export interface FiberRpcOptions {
  /** Replaces HTTP. `url`, `token` and `fetch` are then unused. */
  transport?: FiberTransport;
  /** Biscuit token, sent as `Authorization: Bearer <token>`. Required when RPC is exposed beyond loopback. */
  token?: string;
  /** Max concurrent in-flight calls (fnn returns 429 above ~100; we default to 20). */
  maxConcurrency?: number;
  /** Per-call timeout in ms. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Minimal JSON-RPC 2.0 client for fnn v0.10.1 with a concurrency gate. */
export class FiberRpc {
  private nextId = 1;
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly maxConcurrency: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly url: string,
    private readonly opts: FiberRpcOptions = {},
  ) {
    this.maxConcurrency = opts.maxConcurrency ?? 20;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
  }

  private release(): void {
    this.active--;
    this.queue.shift()?.();
  }

  /** Raw call. `params` is wrapped in a one-element array, as fnn expects. */
  async call<T>(method: string, params?: object): Promise<T> {
    await this.acquire();
    try {
      if (this.opts.transport) {
        try {
          return (await this.opts.transport(method, params ? [params] : [])) as T;
        } catch (e) {
          const message = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
          throw new FiberRpcError(method, -32000, message);
        }
      }
      const body = JSON.stringify({ id: this.nextId++, jsonrpc: "2.0", method, params: params ? [params] : [] });
      const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
      if (this.opts.token) headers.authorization = `Bearer ${this.opts.token}`;
      let res: Response;
      try {
        res = await this.fetchImpl(this.url, { method: "POST", headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (e) {
        throw new FiberTransportError(method, 0, e instanceof Error ? e.message : String(e));
      }
      if (!res.ok) throw new FiberTransportError(method, res.status, await res.text().catch(() => ""));
      const json = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
      if (json.error) throw new FiberRpcError(method, json.error.code, json.error.message, json.error.data);
      return json.result as T;
    } finally {
      this.release();
    }
  }

  // ---- Info / peers ----------------------------------------------------------
  nodeInfo = () => this.call<NodeInfo>("node_info");
  connectPeer = (p: { address?: string; pubkey?: Pubkey; save?: boolean }) => this.call<null>("connect_peer", p);
  disconnectPeer = (pubkey: Pubkey) => this.call<null>("disconnect_peer", { pubkey });
  listPeers = () => this.call<{ peers: PeerInfo[] }>("list_peers").then((r) => r.peers);

  // ---- Channels --------------------------------------------------------------
  openChannel = (p: OpenChannelParams) => this.call<{ temporary_channel_id: Hash256 }>("open_channel", p);
  acceptChannel = (p: AcceptChannelParams) => this.call<{ channel_id: Hash256 }>("accept_channel", p);
  abandonChannel = (channel_id: Hash256) => this.call<null>("abandon_channel", { channel_id });
  listChannels = (p: { pubkey?: Pubkey; include_closed?: boolean; only_pending?: boolean } = {}) =>
    this.call<{ channels: Channel[] }>("list_channels", p).then((r) => r.channels);
  shutdownChannel = (p: ShutdownChannelParams) => this.call<null>("shutdown_channel", p);
  openChannelWithExternalFunding = (p: OpenChannelWithExternalFundingParams) =>
    this.call<{ channel_id: Hash256; unsigned_funding_tx: unknown }>("open_channel_with_external_funding", p);
  submitSignedFundingTx = (channel_id: Hash256, signed_funding_tx: unknown) =>
    this.call<{ channel_id: Hash256; funding_tx_hash: Hash256 }>("submit_signed_funding_tx", { channel_id, signed_funding_tx });

  // ---- Invoices --------------------------------------------------------------
  newInvoice = (p: NewInvoiceParams) => this.call<InvoiceResult>("new_invoice", p);
  parseInvoice = (invoice: string) => this.call<{ invoice: InvoiceResult["invoice"] }>("parse_invoice", { invoice });
  getInvoice = (payment_hash: Hash256) => this.call<GetInvoiceResult>("get_invoice", { payment_hash });
  cancelInvoice = (payment_hash: Hash256) => this.call<GetInvoiceResult>("cancel_invoice", { payment_hash });
  settleInvoice = (payment_hash: Hash256, payment_preimage: Hash256) =>
    this.call<null>("settle_invoice", { payment_hash, payment_preimage });

  // ---- Payments --------------------------------------------------------------
  sendPayment = (p: SendPaymentParams) => this.call<PaymentResult>("send_payment", p);
  getPayment = (payment_hash: Hash256) => this.call<PaymentResult>("get_payment", { payment_hash });
}
