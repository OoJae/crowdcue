import type { Hex, HexNum } from "./hex.js";

/** Fiber RPC types for fnn v0.10.1 (crates/fiber-lib/src/rpc/README.md). Numbers are 0x-hex strings. */

export type Pubkey = string; // secp256k1 compressed, hex WITHOUT 0x prefix (node_info.pubkey)
export type Hash256 = Hex;

export interface Script {
  code_hash: Hex;
  hash_type: "type" | "data" | "data1" | "data2";
  args: Hex;
}

export interface OutPoint {
  tx_hash: Hex;
  index: HexNum;
}

export interface CellDep {
  out_point: OutPoint;
  dep_type: "code" | "dep_group";
}

export type Currency = "Fibb" | "Fibt" | "Fibd";
export type HashAlgorithm = "ckb_hash" | "sha256";

export type CkbInvoiceStatus = "Open" | "Cancelled" | "Expired" | "Received" | "Paid";
export type PaymentStatus = "Created" | "Inflight" | "Success" | "Failed";

export type ChannelStateName =
  | "NegotiatingFunding"
  | "CollaboratingFundingTx"
  | "SigningCommitment"
  | "AwaitingTxSignatures"
  | "AwaitingChannelReady"
  | "ChannelReady"
  | "ShuttingDown"
  | "Closed"
  | "Stale";

export interface ChannelState {
  state_name: ChannelStateName;
  state_flags?: unknown;
}

export interface Htlc {
  id: HexNum;
  amount: HexNum;
  payment_hash: Hash256;
  expiry: HexNum; // ms since epoch
  forwarding_channel_id?: Hash256 | null;
  forwarding_tlc_id?: HexNum | null;
  status: TlcStatus;
}

/** fiber-json-types OutboundTlcStatus (v0.10.1). */
export type OutboundTlcStatus = "LocalAnnounced" | "Committed" | "RemoteRemoved" | "RemoveWaitPrevAck" | "RemoveWaitAck" | "RemoveAckConfirmed";
/** fiber-json-types InboundTlcStatus (v0.10.1). */
export type InboundTlcStatus = "RemoteAnnounced" | "AnnounceWaitPrevAck" | "AnnounceWaitAck" | "Committed" | "LocalRemoved" | "RemoveAckConfirmed";
export type TlcStatus = { Outbound: OutboundTlcStatus } | { Inbound: InboundTlcStatus };

export interface Channel {
  channel_id: Hash256;
  is_public: boolean;
  is_acceptor: boolean;
  is_one_way: boolean;
  channel_outpoint: OutPoint | null;
  pubkey: Pubkey;
  funding_udt_type_script: Script | null;
  state: ChannelState;
  local_balance: HexNum;
  offered_tlc_balance: HexNum;
  remote_balance: HexNum;
  received_tlc_balance: HexNum;
  pending_tlcs: Htlc[];
  latest_commitment_transaction_hash: Hex | null;
  created_at: HexNum;
  enabled: boolean;
  tlc_expiry_delta: HexNum;
  tlc_fee_proportional_millionths: HexNum;
  shutdown_transaction_hash: Hex | null;
  failure_detail?: string | null;
}

export interface InvoiceAttr {
  [key: string]: unknown;
}

export interface CkbInvoice {
  currency: Currency;
  amount: HexNum | null;
  signature: string | null;
  data: {
    timestamp: HexNum;
    payment_hash: Hash256;
    attrs: InvoiceAttr[];
  };
}

export interface NodeInfo {
  version: string;
  commit_hash: string;
  pubkey: Pubkey;
  features: string[];
  node_name: string | null;
  addresses: string[];
  chain_hash: Hash256;
  open_channel_auto_accept_min_ckb_funding_amount: HexNum;
  auto_accept_channel_ckb_funding_amount: HexNum;
  default_funding_lock_script: Script;
  tlc_expiry_delta: HexNum;
  tlc_min_value: HexNum;
  tlc_fee_proportional_millionths: HexNum;
  channel_count: HexNum;
  pending_channel_count: HexNum;
  peers_count: HexNum;
  udt_cfg_infos: unknown;
}

export interface HopHint {
  pubkey: Pubkey;
  channel_outpoint: OutPoint;
  fee_rate: HexNum;
  tlc_expiry_delta: HexNum;
}

export interface PaymentResult {
  payment_hash: Hash256;
  /** Present on success. Note: fiber-js's TypeScript type omits it, the WASM returns it. */
  payment_preimage?: Hash256 | null;
  status: PaymentStatus;
  created_at: HexNum;
  last_updated_at: HexNum;
  failed_error?: string | null;
  fee: HexNum;
  custom_records?: Record<string, Hex> | null;
  /** Only populated in debug builds of fnn. Never rely on it. */
  routers?: unknown[];
}

export interface PeerInfo {
  pubkey: Pubkey;
  address: string;
}

// ---- Params ----------------------------------------------------------------

export interface OpenChannelParams {
  pubkey: Pubkey;
  funding_amount: HexNum;
  public?: boolean;
  one_way?: boolean;
  funding_udt_type_script?: Script;
  shutdown_script?: Script;
  commitment_delay_epoch?: HexNum;
  commitment_fee_rate?: HexNum;
  funding_fee_rate?: HexNum;
  tlc_expiry_delta?: HexNum;
  tlc_min_value?: HexNum;
  tlc_fee_proportional_millionths?: HexNum;
  max_tlc_value_in_flight?: HexNum;
  max_tlc_number_in_flight?: HexNum;
}

export interface AcceptChannelParams {
  temporary_channel_id: Hash256;
  funding_amount: HexNum;
  shutdown_script?: Script;
  max_tlc_value_in_flight?: HexNum;
  max_tlc_number_in_flight?: HexNum;
  tlc_min_value?: HexNum;
  tlc_fee_proportional_millionths?: HexNum;
  tlc_expiry_delta?: HexNum;
}

export interface OpenChannelWithExternalFundingParams {
  pubkey: Pubkey;
  funding_amount: HexNum;
  /** Defaults to TRUE in fnn. Always pass false for viewer channels. */
  public: boolean;
  funding_udt_type_script?: Script;
  shutdown_script: Script;
  funding_lock_script: Script;
  funding_lock_script_cell_deps?: CellDep[];
  commitment_delay_epoch?: HexNum;
  commitment_fee_rate?: HexNum;
  funding_fee_rate?: HexNum;
  tlc_expiry_delta?: HexNum;
  tlc_min_value?: HexNum;
  tlc_fee_proportional_millionths?: HexNum;
  max_tlc_value_in_flight?: HexNum;
  max_tlc_number_in_flight?: HexNum;
}

export interface NewInvoiceParams {
  amount: HexNum;
  description?: string;
  currency: Currency;
  /** Mutually exclusive with payment_hash. */
  payment_preimage?: Hash256;
  /** Set this (without a preimage) to create a HOLD invoice. */
  payment_hash?: Hash256;
  /** Seconds, relative to the invoice timestamp. */
  expiry?: HexNum;
  fallback_address?: string;
  /** Milliseconds. Valid range in v0.10.1 code: 160 min .. 14 days (docs saying 16 h are stale). */
  final_expiry_delta?: HexNum;
  udt_type_script?: Script;
  hash_algorithm?: HashAlgorithm;
  allow_mpp?: boolean;
  allow_trampoline_routing?: boolean;
}

export interface InvoiceResult {
  invoice_address: string;
  invoice: CkbInvoice;
}

export interface GetInvoiceResult extends InvoiceResult {
  status: CkbInvoiceStatus;
}

export interface SendPaymentParams {
  target_pubkey?: Pubkey;
  amount?: HexNum;
  payment_hash?: Hash256;
  final_tlc_expiry_delta?: HexNum;
  /** Milliseconds. Defaults to 14 days, which lets route padding k*4h grow large; always pin it. */
  tlc_expiry_limit?: HexNum;
  invoice?: string;
  /** No effect in v0.10.1; keep app-side timers. */
  timeout?: HexNum;
  max_fee_amount?: HexNum;
  /** Per THOUSAND. 0x3c = 60 = 6%. Default 5 (0.5%). */
  max_fee_rate?: HexNum;
  max_parts?: HexNum;
  trampoline_hops?: Pubkey[];
  keysend?: boolean;
  udt_type_script?: Script;
  allow_self_payment?: boolean;
  custom_records?: Record<string, Hex>;
  hop_hints?: HopHint[];
  dry_run?: boolean;
}

export interface ShutdownChannelParams {
  channel_id: Hash256;
  close_script?: Script;
  fee_rate?: HexNum;
  force?: boolean;
}
