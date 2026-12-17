/** A CKB chain in memory for the sweep tests, and fnn-shaped force-closes and settlements on it. */
import { type CellOut, type CellSpec, type ChainTx, MIN_CELL, type OutPoint, SECP256K1_BLAKE160, type Script, type SweepChain, type TxStatus, tokenAmount, tokenCellCapacity, tokenData } from "../src/sweep.js";

export const CKB = (n: number) => BigInt(Math.round(n * 1e8));
export const COMMIT = `0x${"c0".repeat(32)}`;
export const FUND = `0x${"f0".repeat(32)}`;
export const W: Script = { ...SECP256K1_BLAKE160, args: `0x${"77".repeat(20)}` };
export const OTHER: Script = { ...SECP256K1_BLAKE160, args: `0x${"99".repeat(20)}` };
export const ALICE_LOCK = `0x${"aa".repeat(20)}`;
export const BOB_LOCK = `0x${"bb".repeat(20)}`;
export const fundingLock = (args: string): Script => ({ codeHash: FUND, hashType: "data2", args });
export const commitmentLock = (n: number): Script => ({ codeHash: COMMIT, hashType: "data2", args: `0x${n.toString(16).padStart(2, "0")}` });
export const SWEEP_FEE = 464n;
/** A token the fake chain can carry (test dollars), and one it can't. */
export const TOKEN: Script = { codeHash: `0x${"d0".repeat(32)}`, hashType: "data2", args: `0x${"01".repeat(32)}` };
export const ODD_TOKEN: Script = { codeHash: `0x${"e0".repeat(32)}`, hashType: "data2", args: `0x${"02".repeat(32)}` };
const same = (a: Script | null | undefined, b: Script) => !!a && a.codeHash === b.codeHash && a.args === b.args && a.hashType === b.hashType;

/** A chain in memory: transactions go to a pool, and `mine()` commits them in a new block. */
export class FakeChain implements SweepChain {
  readonly lock = W;
  block = 100;
  private txs = new Map<string, { tx: ChainTx; status: TxStatus; block: number | null; raw?: unknown }>();
  private spent = new Set<string>();
  private pool: ChainTx[] = [];
  built: Array<{ txHash: string; inputs: OutPoint[]; outputs: CellOut[]; fee: bigint }> = [];
  sends = 0;
  private n = 0;

  /** A committed transaction, at once. */
  commit(inputs: OutPoint[], outputs: CellOut[]): string {
    const hash = `0x${(++this.n).toString(16).padStart(64, "0")}`;
    this.block++;
    for (const i of inputs) this.spent.add(`${i.txHash}:${i.index}`);
    this.txs.set(hash, { tx: { hash, inputs, outputs }, status: "committed", block: this.block });
    return hash;
  }
  mine(): void {
    const pool = this.pool;
    this.pool = [];
    this.block++;
    for (const t of pool) {
      if (t.inputs.some((i) => this.spent.has(`${i.txHash}:${i.index}`))) {
        this.txs.set(t.hash, { ...this.txs.get(t.hash)!, status: "rejected" });
        continue;
      }
      for (const i of t.inputs) this.spent.add(`${i.txHash}:${i.index}`);
      this.txs.set(t.hash, { ...this.txs.get(t.hash)!, status: "committed", block: this.block });
    }
  }
  /** Drops everything in the pool, as a node restart would. */
  dropPool(): void {
    for (const t of this.pool) this.txs.set(t.hash, { ...this.txs.get(t.hash)!, status: "unknown" });
    this.pool = [];
  }
  /** Unspent tokens on `lock`. */
  tokensTo(lock: Script, token = TOKEN): bigint {
    let sum = 0n;
    for (const { tx, status } of this.txs.values()) {
      if (status !== "committed") continue;
      tx.outputs.forEach((o, i) => {
        if (o.lock.args === lock.args && same(o.type, token) && !this.spent.has(`${tx.hash}:${i}`)) sum += tokenAmount(o.data);
      });
    }
    return sum;
  }
  outputsTo(lock: Script): bigint {
    let sum = 0n;
    for (const { tx, status } of this.txs.values()) {
      if (status !== "committed") continue;
      tx.outputs.forEach((o, i) => {
        if (o.lock.args === lock.args && o.lock.codeHash === lock.codeHash && !this.spent.has(`${tx.hash}:${i}`)) sum += o.capacity;
      });
    }
    return sum;
  }

  tip = async () => this.block;
  async txsPayingW(from: number, to: number) {
    return [...this.txs.values()]
      .filter((t) => t.status === "committed" && t.block! >= from && t.block! <= to && t.tx.outputs.some((o) => o.lock.args === W.args))
      .sort((a, b) => a.block! - b.block!)
      .map((t) => ({ txHash: t.tx.hash, block: t.block! }));
  }
  async tx(hash: string) {
    const t = this.txs.get(hash);
    return t ? { tx: t.tx, status: t.status, block: t.block } : null;
  }
  async isLive(op: OutPoint) {
    const t = this.txs.get(op.txHash);
    return !!t && t.status === "committed" && !!t.tx.outputs[op.index] && !this.spent.has(`${op.txHash}:${op.index}`);
  }
  async plainCellsOfW() {
    const out: Array<{ outPoint: OutPoint; capacity: bigint }> = [];
    for (const { tx, status } of this.txs.values())
      if (status === "committed") tx.outputs.forEach((o, index) => o.lock.args === W.args && !o.type && !this.spent.has(`${tx.hash}:${index}`) && out.push({ outPoint: { txHash: tx.hash, index }, capacity: o.capacity }));
    return out;
  }
  canCarry = async (type: Script) => same(type, TOKEN);
  async build(inputs: OutPoint[], outputs: CellSpec[], feeFrom: number) {
    const outs: CellOut[] = outputs.map((o, i) => ({ lock: o.lock, type: o.type ?? null, ...(o.data ? { data: o.data } : {}), capacity: i === feeFrom ? o.capacity - SWEEP_FEE : o.capacity }));
    for (const o of outs) if (o.capacity < (o.type ? tokenCellCapacity(o.type) : MIN_CELL)) throw new Error("an output smaller than its cell");
    let inCap = 0n;
    let inTokens = 0n;
    for (const i of inputs) {
      const cell = this.txs.get(i.txHash)!.tx.outputs[i.index]!;
      inCap += cell.capacity;
      if (cell.type) inTokens += tokenAmount(cell.data);
    }
    const outCap = outs.reduce((a, o) => a + o.capacity, 0n);
    if (inCap - outCap !== SWEEP_FEE) throw new Error(`unbalanced: in ${inCap} out ${outCap}`);
    // Tokens in must all come out again: a sweep that burned some would lose a viewer's money.
    const outTokens = outs.reduce((a, o) => a + (o.type ? tokenAmount(o.data) : 0n), 0n);
    if (inTokens !== outTokens) throw new Error(`tokens in ${inTokens}, out ${outTokens}`);
    const txHash = `0x${"5e".repeat(30)}${(++this.n).toString(16).padStart(4, "0")}`;
    this.built.push({ txHash, inputs, outputs: outs, fee: SWEEP_FEE });
    return { txHash, tx: { txHash, inputs, outputs: outs }, fee: SWEEP_FEE };
  }
  async send(raw: unknown) {
    // After a restart the sweep sends what it wrote down, where amounts are strings.
    const r = raw as { txHash: string; inputs: OutPoint[]; outputs: Array<CellOut & { capacity: bigint | string }> };
    const t = { ...r, outputs: r.outputs.map((o) => ({ ...o, capacity: BigInt(o.capacity) })) };
    this.sends++;
    const known = this.txs.get(t.txHash);
    if (known && (known.status === "pending" || known.status === "committed")) return t.txHash;
    if (t.inputs.some((i) => this.spent.has(`${i.txHash}:${i.index}`))) throw new Error("TransactionFailedToResolve: Dead");
    const tx = { hash: t.txHash, inputs: t.inputs, outputs: t.outputs };
    this.txs.set(t.txHash, { tx, status: "pending", block: null });
    this.pool.push(tx);
    return t.txHash;
  }
}

/**
 * A channel on the fake chain: a funding cell, then H's commitment transaction for it, with the
 * viewer's share and H's in one commitment cell.
 */
export function forceClose(chain: FakeChain, fundingArgs: string, total: bigint): OutPoint {
  const funding = chain.commit([], [{ capacity: total, lock: fundingLock(fundingArgs), type: null }]);
  const commitment = chain.commit([{ txHash: funding, index: 0 }], [{ capacity: total, lock: commitmentLock(1), type: null }]);
  return { txHash: commitment, index: 0 };
}
/** W's settlement, as fnn builds it: the share out of the commitment cell, merged with one of W's fee cells. */
export function settle(chain: FakeChain, cell: OutPoint, cellCapacity: bigint, share: bigint, feeCell: OutPoint, feeCellCapacity: bigint, fee = 900n): string {
  const left = cellCapacity - share;
  const outputs: CellOut[] = [];
  if (left > 0n) outputs.push({ capacity: left, lock: commitmentLock(2), type: null });
  outputs.push({ capacity: share + feeCellCapacity - fee, lock: W, type: null });
  return chain.commit([cell, feeCell], outputs);
}
export function floatCell(chain: FakeChain, capacity = CKB(1000)): OutPoint {
  return { txHash: chain.commit([], [{ capacity, lock: W, type: null }]), index: 0 };
}

/** A channel in a token: its funding cell, and H's commitment cell holding both sides' CKB and all the tokens. */
export function tokenForceClose(chain: FakeChain, fundingArgs: string, capacity: bigint, tokens: bigint, token = TOKEN): OutPoint {
  const funding = chain.commit([], [{ capacity, lock: fundingLock(fundingArgs), type: token, data: tokenData(tokens) }]);
  const commitment = chain.commit([{ txHash: funding, index: 0 }], [{ capacity, lock: commitmentLock(1), type: token, data: tokenData(tokens) }]);
  return { txHash: commitment, index: 0 };
}
/** The room fnn leaves in a token commitment cell that carries on: its occupied capacity (a longer lock than a secp one). */
export const COMMIT_ROOM = CKB(150);
/**
 * W's settlement of a token channel, as fnn's UDT branch builds it. `own`: the viewer's balance (the
 * cell's CKB beyond what the remaining commitment cell needs goes into W's token cell). Otherwise a
 * tap's refund: the commitment cell keeps all its CKB, and W pays the token cell's room from its fee cell.
 */
export function tokenSettle(chain: FakeChain, cell: OutPoint, cellCapacity: bigint, cellTokens: bigint, tokens: bigint, feeCell: OutPoint, feeCellCapacity: bigint, o: { own: boolean; token?: Script; fee?: bigint }): string {
  const token = o.token ?? TOKEN;
  const fee = o.fee ?? 1100n;
  const room = tokenCellCapacity(token);
  const left = o.own ? COMMIT_ROOM : cellCapacity;
  const settlement = room + cellCapacity - left;
  return chain.commit(
    [cell, feeCell],
    [
      { capacity: left, lock: commitmentLock(2), type: token, data: tokenData(cellTokens - tokens) },
      { capacity: settlement, lock: W, type: token, data: tokenData(tokens) },
      { capacity: feeCellCapacity - room - fee, lock: W, type: null },
    ],
  );
}

