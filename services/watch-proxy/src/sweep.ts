/**
 * Sweep-back: returns a force-closed viewer's money from W to the viewer's own lock.
 *
 * When H force-closes a channel whose viewer is gone (a closed tab, storage the browser wiped), fnn's
 * watchtower W settles the viewer's share with the settlement key the viewer's node gave it. W pays
 * that share to its own lock, merged with one of its own fee cells (spike 3; fnn
 * `watchtower/actor.rs` build_settlement_tx). This job finds those settlements on chain, works out
 * whose share each one was, and pays it on to that viewer's lock.
 *
 * Whose share: a settlement spends a commitment-lock cell. Following input 0 back through any earlier
 * settlements reaches the commitment transaction, whose input 0 is the channel's funding cell. The
 * funding cell's lock args name the channel's two funding keys (keys/funding.ts), and the viewer's
 * node sent both through this proxy when it registered the channel, under a URL whose lock args the
 * relay vouched for. So the proxy names the owner from its own log, without asking H, the party that
 * force-closed the channel.
 *
 * How much: what the settlement took out of the commitment cell, less the fee W paid for it. The
 * viewer pays the fees; W's float is left as it was. Each sweep hands W's merged float back as
 * separate cells, so W keeps many fee cells (spike 3c).
 *
 * Never twice: a viewer is credited once per settlement transaction, and debited by a sweep written
 * down before it is sent. A sweep that may still commit holds its credits; it is given up only once
 * one of its inputs is spent by another transaction, when it can never commit.
 *
 * A share too small for a cell of its own (61 CKB), such as a single expired tap's refund, waits to
 * go out with the viewer's next one. If nothing more comes within `dustAfterMs`, W rounds it up to
 * 61 CKB and pays the difference itself.
 *
 * A channel in a token (test dollars, say): fnn settles the viewer's tokens into a token cell on W's
 * lock, its CKB made up of what the settlement took out of the commitment cell plus the cell's own
 * room, which W paid from a fee cell (`watchtower/actor.rs`, the UDT branch). The sweep sends the
 * tokens on to the viewer in a token cell of their own, carrying the CKB owed as before; W takes back
 * what it paid. A token cell is spent only by its own viewer's sweep, never to pay for another's,
 * since that would burn the tokens in it. A token cell needs more room than a plain one (about
 * 142 CKB), so a share smaller than that waits, and is rounded up by W after `dustAfterMs`, as above.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "./log.js";

export interface Script {
  codeHash: string;
  hashType: string;
  args: string;
}
export interface OutPoint {
  txHash: string;
  index: number;
}
export interface CellOut {
  capacity: bigint;
  lock: Script;
  type: Script | null;
  /** The cell's data, 0x-hex: a token cell's first 16 bytes are its amount. */
  data?: string;
}
/** An output the sweep asks for: plain, or a token cell (`type`, and `data` holding the amount). */
export interface CellSpec {
  lock: Script;
  capacity: bigint;
  type?: Script;
  data?: string;
}
export interface ChainTx {
  hash: string;
  inputs: OutPoint[];
  outputs: CellOut[];
}
export type TxStatus = "committed" | "pending" | "proposed" | "unknown" | "rejected";

/** What the sweep needs from CKB, and W's key. */
export interface SweepChain {
  /** W's own lock: where fnn's watchtower settles to, and where its fee cells are. */
  readonly lock: Script;
  tip(): Promise<number>;
  /** Committed transactions with an output on W's lock, in blocks `from` to `to` inclusive, oldest first. */
  txsPayingW(from: number, to: number): Promise<Array<{ txHash: string; block: number }>>;
  tx(hash: string): Promise<{ tx: ChainTx; status: TxStatus; block: number | null } | null>;
  /** Whether a committed cell is still unspent (by committed transactions). */
  isLive(op: OutPoint): Promise<boolean>;
  /** Live cells on W's lock with no type and no data: what W pays its fees from. */
  plainCellsOfW(): Promise<Array<{ outPoint: OutPoint; capacity: bigint }>>;
  /** Builds and signs, with W's key, a transaction spending `inputs` (all on W's lock); the fee comes out of `outputs[feeFrom]`. */
  build(inputs: OutPoint[], outputs: CellSpec[], feeFrom: number): Promise<{ txHash: string; tx: unknown; fee: bigint }>;
  /** Whether it can send cells of this token (it knows the token script's cell dep). Left out: no tokens. */
  canCarry?(type: Script): Promise<boolean>;
  /** Sends a signed transaction. A transaction the pool already has counts as sent. */
  send(tx: unknown): Promise<string>;
}

/** Who registered the channel a funding cell belongs to, and where its money goes back to. */
export interface Owner {
  channelId: string;
  /** The viewer's node key. */
  viewer: string;
  /** The viewer's lock args, 0x + 20 bytes. */
  payTo: string;
}

export interface SweeperOptions {
  chain: SweepChain;
  commitmentLockCodeHash: string;
  fundingLockCodeHash: string;
  dataDir: string;
  ownerOf(fundingLockArgs: string): Owner | null;
  log: Logger;
  pollMs?: number;
  /** The first block to look at W's transactions from, the first time. */
  fromBlock?: number;
  /** W's float comes back in cells of about this many shannons. */
  floatCell?: bigint;
  dustAfterMs?: number;
  now?: () => number;
}

export const SECP256K1_BLAKE160: Pick<Script, "codeHash" | "hashType"> = {
  codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
  hashType: "type",
};
/** A cell with a secp256k1 lock and no type or data holds at least 61 CKB. */
export const MIN_CELL = 61n * 100_000_000n;
/** More than any one-viewer sweep's fee (about 0.00000464 CKB in spike 3). */
const FEE_MARGIN = 100_000n;
const SCAN_SPAN = 10_000;

/** The room a token cell on a secp256k1 lock takes: capacity, lock, type script and a 16-byte amount. */
export function tokenCellCapacity(type: Script): bigint {
  const typeArgs = (type.args.length - 2) / 2;
  return BigInt(8 + (32 + 1 + 20) + (32 + 1 + typeArgs) + 16) * 100_000_000n;
}
/** A token cell's amount: its data's first 16 bytes, little-endian. */
export function tokenAmount(data: string | undefined): bigint {
  const hex = (data ?? "0x").slice(2, 34);
  let v = 0n;
  for (let i = hex.length - 2; i >= 0; i -= 2) v = (v << 8n) | BigInt(Number.parseInt(hex.slice(i, i + 2), 16));
  return v;
}
/** An amount as a token cell's data. */
export function tokenData(amount: bigint): string {
  let hex = "";
  let v = amount;
  for (let i = 0; i < 16; i++) {
    hex += (v & 0xffn).toString(16).padStart(2, "0");
    v >>= 8n;
  }
  return `0x${hex}`;
}
const sameScript = (a: Script, b: Script) => a.codeHash === b.codeHash && a.hashType === b.hashType && a.args === b.args;
const scriptKey = (s: Script) => `${s.codeHash}:${s.hashType}:${s.args}`;

type Credit = {
  k: "credit";
  /** The settlement transaction. */
  tx: string;
  block: number;
  at: number;
  channelId: string;
  viewer: string;
  payTo: string;
  /** What the settlement took out of the commitment cell. */
  share: string;
  /** The fee W paid for the settlement. */
  settleFee: string;
  /** share - settleFee: what the viewer is owed for it. */
  owed: string;
  /** The settlement's plain outputs on W's lock. */
  outputs: OutPoint[];
  /** A channel in a token: the token, what W settled of it, and W's token cells holding it (spent only to pay this viewer). */
  token?: { script: Script; amount: string; cells: OutPoint[] };
};
type Held = { k: "held"; tx: string; block: number; at: number; reason: string; share?: string; fundingLockArgs?: string };
type Sent = {
  k: "sent";
  sweep: string;
  at: number;
  payTo: string;
  /** The credits this sweep pays off, and their total. */
  credits: string[];
  owed: string;
  /** What reaches the viewer's lock. */
  paid: string;
  fee: string;
  /** What W added itself, when it rounded a small share up to a whole cell. */
  topUp: string;
  inputs: OutPoint[];
  tx: unknown;
  /** The tokens it sends, for a channel in a token. */
  token?: { script: Script; amount: string };
};
type Done = { k: "done"; sweep: string; block: number | null; at: number };
type Failed = { k: "failed"; sweep: string; at: number; reason: string };
type Rec = Credit | Held | Sent | Done | Failed;

export type RecoveryStatus = "returning" | "returned" | "waiting";
export interface Recovery {
  settlementTx: string;
  block: number;
  channelId: string;
  payTo: string;
  /** Shannons, decimal. */
  amount: string;
  /** A channel in a token: the tokens returned besides the CKB, in the token's smallest units. */
  token?: { script: Script; amount: string };
  status: RecoveryStatus;
  sweepTx?: string;
  returnedAt?: number;
}

const big = (s: string) => BigInt(s);
/** A cellbase input (a block reward, the genesis cells) has no transaction behind it. */
const NO_TX = `0x${"00".repeat(32)}`;
class NotFound extends Error {}
const opKey = (o: OutPoint) => `${o.txHash}:${o.index}`;

export class Sweeper {
  private readonly records: Rec[] = [];
  private readonly known = new Set<string>();
  private readonly dead = new Set<string>();
  private readonly txCache = new Map<string, ChainTx>();
  private scannedTo: number;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private stopped = false;
  lastError: string | null = null;
  private constructor(
    private readonly o: SweeperOptions,
    private readonly fh: FileHandle,
    records: Rec[],
    scannedTo: number,
  ) {
    for (const r of records) this.remember(r);
    this.scannedTo = scannedTo;
  }

  static async open(o: SweeperOptions): Promise<Sweeper> {
    mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
    const path = join(o.dataDir, "sweeps.jsonl");
    const records: Rec[] = [];
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          records.push(JSON.parse(line) as Rec);
        } catch {
          // A line cut short by a crash: the sweep it would have recorded was never sent.
        }
      }
    }
    const cursor = join(o.dataDir, "sweep-cursor.json");
    const scannedTo = existsSync(cursor) ? (JSON.parse(readFileSync(cursor, "utf8")) as { to: number }).to : (o.fromBlock ?? 0) - 1;
    const fh = await open(path, "a", 0o600);
    return new Sweeper(o, fh, records, scannedTo);
  }

  start(): void {
    const every = this.o.pollMs ?? 3000;
    const loop = async () => {
      await this.tick();
      if (!this.stopped) this.timer = setTimeout(loop, every);
    };
    this.timer = setTimeout(loop, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    while (this.busy) await new Promise((r) => setTimeout(r, 20));
    await this.fh.close();
  }

  /** One round: follow sweeps in flight, look for new settlements, send what is owed. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.track();
      await this.scan();
      await this.pay();
      this.lastError = null;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== this.lastError) this.o.log.warn("sweep round failed; trying again", { error: msg });
      this.lastError = msg;
    } finally {
      this.busy = false;
    }
  }

  // ---- State ------------------------------------------------------------------------------------

  private remember(r: Rec): void {
    this.records.push(r);
    if (r.k === "credit" || r.k === "held") this.known.add(r.tx);
    if (r.k === "sent") this.known.add(r.sweep);
  }

  private async write(r: Rec): Promise<void> {
    await this.fh.appendFile(`${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n`);
    await this.fh.datasync();
    this.remember(r);
  }

  private saveCursor(to: number): void {
    this.scannedTo = to;
    const tmp = join(this.o.dataDir, "sweep-cursor.json.tmp");
    writeFileSync(tmp, JSON.stringify({ to }), { mode: 0o600 });
    renameSync(tmp, join(this.o.dataDir, "sweep-cursor.json"));
  }

  private get credits(): Credit[] {
    return this.records.filter((r): r is Credit => r.k === "credit");
  }
  private get sent(): Sent[] {
    return this.records.filter((r): r is Sent => r.k === "sent");
  }
  private endOf(sweep: string): Done | Failed | undefined {
    return this.records.find((r): r is Done | Failed => (r.k === "done" || r.k === "failed") && r.sweep === sweep);
  }
  private inFlight(): Sent[] {
    return this.sent.filter((s) => !this.endOf(s.sweep));
  }
  /** One sweep pays one viewer in one asset: their CKB shares, or their shares in one token. */
  private static groupOf(c: { payTo: string; token?: { script: Script } | undefined }): string {
    return `${c.payTo}|${c.token ? scriptKey(c.token.script) : "ckb"}`;
  }
  /** Credits not yet covered by a sweep that is done or may still commit. */
  private uncovered(payTo?: string): Credit[] {
    const covered = new Set(this.sent.filter((s) => this.endOf(s.sweep)?.k !== "failed").flatMap((s) => s.credits));
    return this.credits.filter((c) => !covered.has(c.tx) && (payTo === undefined || c.payTo === payTo));
  }

  // ---- Chain reads ------------------------------------------------------------------------------

  private async txOf(hash: string): Promise<ChainTx> {
    const hit = this.txCache.get(hash);
    if (hit) return hit;
    const r = hash === NO_TX ? null : await this.o.chain.tx(hash);
    if (!r || r.status !== "committed") throw new NotFound(`transaction ${hash} not found`);
    if (this.txCache.size > 2000) this.txCache.clear();
    this.txCache.set(hash, r.tx);
    return r.tx;
  }
  private async cellAt(op: OutPoint): Promise<CellOut> {
    const out = (await this.txOf(op.txHash)).outputs[op.index];
    if (!out) throw new Error(`no output ${op.index} in ${op.txHash}`);
    return out;
  }
  private async live(op: OutPoint): Promise<boolean> {
    if (this.dead.has(opKey(op))) return false;
    const yes = await this.o.chain.isLive(op);
    if (!yes) this.dead.add(opKey(op));
    return yes;
  }
  private isCommitment = (s: Script) => s.codeHash === this.o.commitmentLockCodeHash;
  private isFunding = (s: Script) => s.codeHash === this.o.fundingLockCodeHash;
  private isW = (s: Script) => s.codeHash === this.o.chain.lock.codeHash && s.hashType === this.o.chain.lock.hashType && s.args === this.o.chain.lock.args;

  // ---- 1. Find settlements ----------------------------------------------------------------------

  private async scan(): Promise<void> {
    const tip = await this.o.chain.tip();
    while (this.scannedTo < tip && !this.stopped) {
      const from = this.scannedTo + 1;
      const to = Math.min(tip, from + SCAN_SPAN - 1);
      for (const { txHash, block } of await this.o.chain.txsPayingW(from, to)) {
        if (this.known.has(txHash)) continue;
        const r = await this.classify(txHash, block);
        if (!r) continue;
        await this.write(r);
        if (r.k === "credit") this.o.log.info("W settled a viewer's force-closed channel; returning it", { settlement: txHash, channelId: r.channelId, payTo: r.payTo, owed: r.owed });
        else this.o.log.warn("W settled a channel the sweep won't return by itself", { settlement: txHash, reason: r.reason });
      }
      this.saveCursor(to);
    }
  }

  /** A transaction paying W: a settlement of one of our viewers' channels, one we can't place, or neither. */
  async classify(txHash: string, block: number): Promise<Credit | Held | null> {
    const t = await this.txOf(txHash);
    const in0 = t.inputs[0];
    if (!in0) return null;
    let spent: CellOut;
    try {
      spent = await this.cellAt(in0);
    } catch (e) {
      // The genesis cells and block rewards spend no earlier transaction; a settlement always does.
      if (e instanceof NotFound) return null;
      throw e;
    }
    if (!this.isCommitment(spent.lock)) return null; // a top-up of W's float, or anything else that pays W
    const at = (this.o.now ?? Date.now)();
    const base = { tx: txHash, block, at };

    // Back through earlier settlements to the commitment transaction, and its funding cell.
    let cur = in0;
    let funding: Script | null = null;
    for (let depth = 0; depth < 1000 && !funding; depth++) {
      const prev = (await this.txOf(cur.txHash)).inputs[0];
      if (!prev) break;
      const cell = await this.cellAt(prev);
      if (this.isFunding(cell.lock)) funding = cell.lock;
      else if (this.isCommitment(cell.lock)) cur = prev;
      else break;
    }
    if (!funding) return { k: "held", ...base, reason: "its commitment cell doesn't lead back to a funding cell" };
    const type = spent.type;
    if (type && !(await this.o.chain.canCarry?.(type))) return { k: "held", ...base, fundingLockArgs: funding.args, reason: "a channel in a token this sweep can't send" };

    const left = t.outputs.filter((o) => this.isCommitment(o.lock)).reduce((a, o) => a + o.capacity, 0n);
    const share = spent.capacity - left;
    let inCap = 0n;
    for (const i of t.inputs) inCap += (await this.cellAt(i)).capacity;
    const settleFee = inCap - t.outputs.reduce((a, o) => a + o.capacity, 0n);
    const owner = this.o.ownerOf(funding.args);
    if (owner === null) return { k: "held", ...base, share: share.toString(), fundingLockArgs: funding.args, reason: "no viewer registered this channel through the proxy" };
    const owed = share > settleFee ? share - settleFee : 0n;
    const outputs = t.outputs.flatMap((o, index) => (this.isW(o.lock) && !o.type ? [{ txHash, index }] : []));
    const credit: Credit = { k: "credit", ...base, channelId: owner.channelId, viewer: owner.viewer, payTo: owner.payTo, share: share.toString(), settleFee: settleFee.toString(), owed: owed.toString(), outputs };
    if (type) {
      const mine = t.outputs.flatMap((o, index) => (this.isW(o.lock) && o.type && sameScript(o.type, type) ? [{ op: { txHash, index }, amount: tokenAmount(o.data) }] : []));
      credit.token = { script: type, amount: mine.reduce((a, c) => a + c.amount, 0n).toString(), cells: mine.map((c) => c.op) };
    }
    return credit;
  }

  // ---- 2. Follow sweeps in flight ---------------------------------------------------------------

  private async track(): Promise<void> {
    for (const s of this.inFlight()) {
      const st = await this.o.chain.tx(s.sweep);
      const now = (this.o.now ?? Date.now)();
      if (st?.status === "committed") {
        await this.write({ k: "done", sweep: s.sweep, block: st.block, at: now });
        this.o.log.info("returned a viewer's money", { sweep: s.sweep, payTo: s.payTo, paid: s.paid });
        continue;
      }
      if (st && (st.status === "pending" || st.status === "proposed")) continue;
      // Not in the pool or a block. It can still commit unless one of its inputs is gone.
      let gone: OutPoint | null = null;
      for (const op of s.inputs) if (!(await this.live(op))) gone = op;
      if (gone) {
        const again = await this.o.chain.tx(s.sweep);
        if (again?.status === "committed") {
          await this.write({ k: "done", sweep: s.sweep, block: again.block, at: now });
          continue;
        }
        await this.write({ k: "failed", sweep: s.sweep, at: now, reason: `input ${opKey(gone)} was spent by another transaction` });
        this.o.log.info("a sweep lost an input to another transaction; building a new one", { sweep: s.sweep });
        continue;
      }
      try {
        await this.o.chain.send(s.tx);
      } catch (e) {
        this.o.log.warn("couldn't send a sweep again; will retry", { sweep: s.sweep, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  // ---- 3. Pay what is owed ----------------------------------------------------------------------

  private async pay(): Promise<void> {
    const flying = this.inFlight();
    const busy = new Set(flying.map((s) => Sweeper.groupOf(s)));
    const taken = new Set(flying.flatMap((s) => s.inputs.map(opKey)));
    const now = (this.o.now ?? Date.now)();
    const groups = new Map<string, Credit[]>();
    for (const c of this.uncovered()) groups.set(Sweeper.groupOf(c), [...(groups.get(Sweeper.groupOf(c)) ?? []), c]);

    for (const [group, credits] of groups) {
      if (busy.has(group) || this.stopped) continue;
      const payTo = credits[0]!.payTo;
      const token = credits[0]!.token ? { script: credits[0]!.token.script, amount: credits.reduce((a, c) => a + big(c.token!.amount), 0n), cells: credits.flatMap((c) => c.token!.cells) } : null;
      const owed = credits.reduce((a, c) => a + big(c.owed), 0n);
      // A token cell has more to hold than a plain one.
      const cell = token && token.amount > 0n ? tokenCellCapacity(token.script) : MIN_CELL;
      const whole = owed >= cell + FEE_MARGIN;
      const lastAt = Math.max(...credits.map((c) => c.at));
      if (!whole && ((owed === 0n && !token?.amount) || now - lastAt < (this.o.dustAfterMs ?? 24 * 3600_000))) continue;

      const payout = whole ? owed : cell;
      // The inputs pay the viewer and leave W a change cell of its own. A token sweep spends all of its token cells.
      const need = payout + MIN_CELL + (whole ? 0n : FEE_MARGIN);
      const inputs = await this.select(need, taken, credits, token?.cells ?? []);
      if (!inputs) {
        this.o.log.warn("W's lock hasn't enough to return a viewer's money yet", { payTo, owed: owed.toString(), ...(token ? { tokens: token.amount.toString() } : {}) });
        continue;
      }
      const total = inputs.reduce((a, i) => a + i.capacity, 0n);
      const to = { ...SECP256K1_BLAKE160, args: payTo };
      // Tokens go in a token cell of the viewer's own. (A token share of nothing is let go with the cell that held it.)
      const first: CellSpec = token && token.amount > 0n ? { lock: to, capacity: payout, type: token.script, data: tokenData(token.amount) } : { lock: to, capacity: payout };
      const outputs: CellSpec[] = [first, ...this.floatCells(total - payout)];
      const built = await this.o.chain.build(
        inputs.map((i) => i.outPoint),
        outputs,
        whole ? 0 : 1,
      );
      const paid = whole ? payout - built.fee : payout;
      const rec: Sent = {
        k: "sent",
        sweep: built.txHash,
        at: now,
        payTo,
        credits: credits.map((c) => c.tx),
        owed: owed.toString(),
        paid: paid.toString(),
        fee: built.fee.toString(),
        topUp: whole ? "0" : (payout + built.fee - owed).toString(),
        inputs: inputs.map((i) => i.outPoint),
        tx: built.tx,
        ...(token && token.amount > 0n ? { token: { script: token.script, amount: token.amount.toString() } } : {}),
      };
      // Written down before it is sent: after a crash it is followed, never built again.
      await this.write(rec);
      for (const i of inputs) taken.add(opKey(i.outPoint));
      try {
        await this.o.chain.send(built.tx);
        this.o.log.info("sent a viewer's money back", { sweep: built.txHash, payTo, paid: rec.paid, fee: rec.fee, topUp: rec.topUp, ...(rec.token ? { tokens: rec.token.amount } : {}) });
      } catch (e) {
        this.o.log.warn("couldn't send a sweep; will follow it up", { sweep: built.txHash, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  /** W's change, as cells of about `floatCell` each, so W keeps many cells to pay fees from. */
  private floatCells(change: bigint): Array<{ lock: Script; capacity: bigint }> {
    const size = this.o.floatCell ?? 1000n * 100_000_000n;
    const n = Number(change / size > 20n ? 20n : change / size > 1n ? change / size : 1n);
    const each = change / BigInt(n);
    return Array.from({ length: n }, (_, i) => ({ lock: this.o.chain.lock, capacity: i === n - 1 ? change - each * BigInt(n - 1) : each }));
  }

  /**
   * Inputs worth at least `need`, all on W's lock and live: every one of `required` (this sweep's own
   * token cells), then the plain cells this viewer's own settlements made, then other settlements'
   * plain cells, then any of W's plain cells. Another viewer's token cell is never picked.
   */
  private async select(need: bigint, taken: Set<string>, mine: Credit[], required: OutPoint[] = []): Promise<Array<{ outPoint: OutPoint; capacity: bigint }> | null> {
    const picked: Array<{ outPoint: OutPoint; capacity: bigint }> = [];
    let sum = 0n;
    const seen = new Set(taken);
    for (const op of required) {
      if (seen.has(opKey(op)) || !(await this.live(op))) {
        this.o.log.warn("a token cell W settled isn't there to spend; the sweep waits", { cell: opKey(op) });
        return null;
      }
      seen.add(opKey(op));
      const cap = (await this.cellAt(op)).capacity;
      picked.push({ outPoint: op, capacity: cap });
      sum += cap;
    }
    const consider = async (op: OutPoint, capacity?: bigint) => {
      if (sum >= need || seen.has(opKey(op))) return;
      seen.add(opKey(op));
      if (!(await this.live(op))) return;
      const cap = capacity ?? (await this.cellAt(op)).capacity;
      picked.push({ outPoint: op, capacity: cap });
      sum += cap;
    };
    const newestFirst = (cs: Credit[]) => [...cs].sort((a, b) => b.block - a.block).flatMap((c) => c.outputs);
    for (const op of newestFirst(mine)) await consider(op);
    for (const op of newestFirst(this.credits.filter((c) => !mine.includes(c)))) await consider(op);
    if (sum < need) for (const c of (await this.o.chain.plainCellsOfW()).sort((a, b) => (b.capacity > a.capacity ? 1 : -1))) await consider(c.outPoint, c.capacity);
    return sum >= need ? picked : null;
  }

  // ---- What it shows ----------------------------------------------------------------------------

  private recoveryOf(c: Credit): Recovery {
    const covering = this.sent.find((s) => s.credits.includes(c.tx) && this.endOf(s.sweep)?.k !== "failed");
    const end = covering ? this.endOf(covering.sweep) : undefined;
    return {
      settlementTx: c.tx,
      block: c.block,
      channelId: c.channelId,
      payTo: c.payTo,
      amount: c.owed,
      ...(c.token ? { token: { script: c.token.script, amount: c.token.amount } } : {}),
      status: !covering ? "waiting" : end?.k === "done" ? "returned" : "returning",
      ...(covering ? { sweepTx: covering.sweep } : {}),
      ...(end?.k === "done" ? { returnedAt: end.at } : {}),
    };
  }

  /** What W recovered for one viewer's lock. */
  recoveredFor(payTo: string): Recovery[] {
    return this.credits.filter((c) => c.payTo === payTo).map((c) => this.recoveryOf(c));
  }

  /** Everything W settled, whose it was, and where it went: no keys, nothing a viewer's node didn't put on chain. */
  publicLog() {
    const sweeps = this.sent.map((s) => {
      const end = this.endOf(s.sweep);
      return { sweepTx: s.sweep, payTo: s.payTo, paid: s.paid, fee: s.fee, topUp: s.topUp, ...(s.token ? { token: s.token } : {}), settlements: s.credits, status: end?.k ?? "sent", ...(end?.k === "failed" ? { reason: end.reason } : {}) };
    });
    return {
      scannedTo: this.scannedTo,
      recovered: this.credits.map((c) => this.recoveryOf(c)),
      sweeps,
      held: this.records.filter((r): r is Held => r.k === "held").map(({ tx, block, reason, share }) => ({ settlementTx: tx, block, reason, ...(share ? { amount: share } : {}) })),
    };
  }

  stats() {
    const waiting = this.uncovered();
    return {
      scannedTo: this.scannedTo,
      settlements: this.credits.length,
      held: this.records.filter((r) => r.k === "held").length,
      owed: waiting.reduce((a, c) => a + big(c.owed), 0n).toString(),
      inFlight: this.inFlight().length,
      returned: this.sent.filter((s) => this.endOf(s.sweep)?.k === "done").length,
      lastError: this.lastError,
    };
  }
}
