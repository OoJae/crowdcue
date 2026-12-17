import type { AnyScript } from "@crowdcue/keys";
import type { AgentConfig } from "./config.js";

const CKB = 100_000_000n;
/** One change cell: what a funding transaction leaves the node must be a cell of its own (61 CKB at least). */
const CHANGE_CELL = 61n * CKB;

/** The public CKB RPC (with the indexer) a network uses when the config names none. The devnet has none. */
export const defaultCkbRpc = (network: AgentConfig["network"]): string | null =>
  network === "testnet" ? "https://testnet.ckbapp.dev/" : network === "mainnet" ? "https://mainnet.ckbapp.dev/" : null;

/**
 * What the node needs in its wallet to accept the hub's channel: what it puts in (100 CKB, or the
 * 181 CKB reserve of a token channel; it comes back when the channel closes), plus one change cell
 * and a coin for the fee (spike 2 measured the first two).
 */
export const neededToAccept = (asset: AgentConfig["asset"]): bigint => (asset.kind === "udt" ? 181n : 100n) * CKB + CHANGE_CELL + CKB;

/** The CKB the node can spend: plain cells (no type, no data) under its own lock, as the indexer counts them. */
export async function spendableCkb(rpcUrl: string, lock: AnyScript, fetchFn: typeof fetch = fetch): Promise<bigint> {
  const res = await fetchFn(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "get_cells_capacity",
      params: [{ script: lock, script_type: "lock", script_search_mode: "exact", filter: { script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"] } }],
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`CKB RPC ${res.status}`);
  const body = (await res.json()) as { result?: { capacity?: string } | null; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? "CKB RPC error");
  return BigInt(body.result?.capacity ?? "0x0");
}

/**
 * The node's wallet balance for the studio, read in the background and kept for `maxAgeMs` so that
 * a studio polling every few seconds costs the CKB RPC one call per window. `read()` never waits.
 */
export class WalletWatch {
  private value: { spendable: bigint; at: number } | null = null;
  private inFlight: Promise<void> | null = null;
  private triedAt = -Infinity;
  lastError: string | null = null;

  constructor(
    private readonly d: {
      rpcUrl: string | null;
      lock: () => Promise<AnyScript | null>;
      maxAgeMs?: number;
      fetchFn?: typeof fetch;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The last balance read (null before the first, or with no CKB RPC), starting a fresh read if it's old. */
  read(): bigint | null {
    // Read again once the last read (or the last try, if it failed) is older than the window.
    if (this.d.rpcUrl && this.now() - this.triedAt >= (this.d.maxAgeMs ?? 15_000)) void this.refresh();
    return this.value?.spendable ?? null;
  }

  /** Reads the balance now (one read at a time). */
  refresh(): Promise<void> {
    const rpcUrl = this.d.rpcUrl;
    if (!rpcUrl) return Promise.resolve();
    this.inFlight ??= (async () => {
      this.triedAt = this.now();
      try {
        const lock = await this.d.lock();
        if (!lock) throw new Error("the node didn't say its own address");
        this.value = { spendable: await spendableCkb(rpcUrl, lock, this.d.fetchFn), at: this.now() };
        this.lastError = null;
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }
}
