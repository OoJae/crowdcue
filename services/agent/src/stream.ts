import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A cash-out: the streamer's channels closed, everything on them sent to one address. */
export interface CashoutRecord {
  at: number;
  /** The CKB address it went to. */
  to: string;
  /** True when that is the node's own address (so the node keeps the CKB it needs to accept the next channel). */
  own: boolean;
  /** Each channel asked to close, with what the streamer had on it (base units), or why it couldn't close. */
  channels: Array<{ id: string; amount: string; error?: string }>;
}

export interface StreamRecord {
  v: 1;
  /** Taking taps. False from "End stream" until "Go live". */
  live: boolean;
  /** When this stream went live (or the agent first started). */
  startedAt: number;
  endedAt?: number;
  /** The latest cash-out, kept across streams so its transaction can still be looked up. */
  cashout?: CashoutRecord;
}

/**
 * Is the streamer live? Kept in the data folder (stream.json), so an agent that restarts after
 * "End stream" stays ended rather than taking taps the streamer isn't there for.
 */
export class StreamState {
  private rec: StreamRecord;

  constructor(
    private readonly path: string | null,
    private readonly now: () => number = Date.now,
  ) {
    const read = path ? readRecord(path) : null;
    this.rec = read ?? { v: 1, live: true, startedAt: this.now() };
    if (!read) this.save();
  }

  get(): Readonly<StreamRecord> {
    return this.rec;
  }

  /** False if it had ended already. */
  end(): boolean {
    if (!this.rec.live) return false;
    this.rec = { ...this.rec, live: false, endedAt: this.now() };
    this.save();
    return true;
  }

  /** False if it was live already. */
  goLive(): boolean {
    if (this.rec.live) return false;
    this.rec = { v: 1, live: true, startedAt: this.now(), ...(this.rec.cashout ? { cashout: this.rec.cashout } : {}) };
    this.save();
    return true;
  }

  cashedOut(c: CashoutRecord): void {
    this.rec = { ...this.rec, cashout: c };
    this.save();
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.rec)}\n`);
    renameSync(tmp, this.path);
  }
}

function readRecord(path: string): StreamRecord | null {
  if (!existsSync(path)) return null;
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as Partial<StreamRecord>;
    if (r.v !== 1 || typeof r.live !== "boolean" || typeof r.startedAt !== "number") return null;
    return r as StreamRecord;
  } catch {
    return null;
  }
}

/** A transaction on the public CKB explorer; null on a local chain. */
export function explorerLink(network: "dev" | "testnet" | "mainnet", tx: string): string | null {
  if (network === "dev") return null;
  return `https://${network === "testnet" ? "testnet." : ""}explorer.nervos.org/transaction/${tx}`;
}
