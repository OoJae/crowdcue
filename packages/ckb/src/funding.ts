/**
 * Treasury side of external funding (open_channel_with_external_funding).
 *
 * The viewer's node builds the funding transaction and asks the treasury to sign the slot's
 * inputs. The treasury must not sign whatever it is handed: `checkFundingTx` verifies that the
 * slot only pays into one Fiber funding cell (plus change back to itself or to the other
 * contributors), within a spend cap. A slot that funds channels in a token holds token cells too:
 * a grant in the token may take at most its amount of them, and any other grant none. `signFundingTx` then fills only the slot's witnesses,
 * leaving every other field exactly as fnn built it (fnn rejects a rebuilt transaction).
 */
import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import type { Hex } from "./index.js";

export type JsonRpcTransaction = Parameters<typeof JsonRpcTransformers.transactionTo>[0];

export interface FundingPolicy {
  /** Lock of the treasury slot paying for this channel. */
  slotLock: ccc.ScriptLike;
  /** Code hash of Fiber's FundingLock on this chain. */
  fundingLockCodeHash: Hex;
  /** Most CKB (shannons) the slot may lose in this transaction: channel funding + fee allowance. */
  maxSlotSpend: bigint;
  /**
   * A channel in a token (an xUDT): its type script, and the most of it the slot may lose. Without
   * it, the funding cell must carry no type and the slot's typed cells can't be spent at all.
   */
  udt?: { type: ccc.ScriptLike; maxSlotSpend: bigint };
}

export type FundingCheck =
  | { ok: true; slotSpend: bigint; fundingOutputIndex: number; fundingCapacity: bigint; /** Of the token, when the policy names one. */ slotUdtSpend: bigint }
  | { ok: false; reason: string };

/** An xUDT cell's amount: the first 16 bytes of its data, little-endian. Null if the data is shorter. */
function udtAmount(data: ccc.HexLike | undefined): bigint | null {
  const bytes = ccc.bytesFrom(data ?? "0x");
  return bytes.length < 16 ? null : ccc.numLeFromBytes(bytes.slice(0, 16));
}

/**
 * Pure check over a transaction whose input cells are already resolved (same order as inputs).
 * `inputData` is each input cell's data, needed only where the slot spends a token cell.
 */
export function checkFundingTxResolved(txLike: ccc.TransactionLike, inputCells: ccc.CellOutputLike[], p: FundingPolicy, inputData?: ccc.HexLike[]): FundingCheck {
  const tx = ccc.Transaction.from(txLike);
  if (inputCells.length !== tx.inputs.length) return { ok: false, reason: "input cells not resolved" };
  const udt = p.udt ? ccc.Script.from(p.udt.type) : null;
  const slotLock = ccc.Script.from(p.slotLock);
  const inputs = inputCells.map((c) => ccc.CellOutput.from(c));
  const inputLocks = inputs.map((c) => c.lock);
  if (!inputLocks.some((l) => l.eq(slotLock))) return { ok: false, reason: "transaction spends nothing from the slot" };

  const fundingOutputs = tx.outputs.map((o, i) => ({ o, i })).filter(({ o }) => o.lock.codeHash === p.fundingLockCodeHash);
  if (fundingOutputs.length !== 1) return { ok: false, reason: `expected exactly one funding output, found ${fundingOutputs.length}` };
  const funding = fundingOutputs[0]!;
  if (udt && !funding.o.type?.eq(udt)) return { ok: false, reason: "the funding cell isn't in the granted token" };
  if (!udt && funding.o.type) return { ok: false, reason: "a CKB channel's funding cell carries a type" };

  // The slot's typed cells: only the granted token, and only when the grant is in it.
  let slotUdtIn = 0n;
  for (const [i, c] of inputs.entries()) {
    if (!c.lock.eq(slotLock) || !c.type) continue;
    if (!udt || !c.type.eq(udt)) return { ok: false, reason: `input ${i} is a typed cell of the slot this grant can't spend` };
    const amount = udtAmount(inputData?.[i]);
    if (amount === null) return { ok: false, reason: `input ${i}'s token amount not resolved` };
    slotUdtIn += amount;
  }

  for (const [i, o] of tx.outputs.entries()) {
    if (i === funding.i) continue;
    // Change may only go back to a lock that contributed an input (the slot, or the hub's own cells).
    if (!inputLocks.some((l) => l.eq(o.lock))) return { ok: false, reason: `output ${i} pays a lock that contributed no input` };
  }

  const slotIn = inputs.filter((c) => c.lock.eq(slotLock)).reduce((a, c) => a + c.capacity, 0n);
  const slotOut = tx.outputs.filter((o) => o.lock.eq(slotLock)).reduce((a, o) => a + o.capacity, 0n);
  const slotSpend = slotIn - slotOut;
  if (slotSpend <= 0n) return { ok: false, reason: "slot does not pay anything" };
  if (slotSpend > p.maxSlotSpend) return { ok: false, reason: `slot spend ${slotSpend} exceeds cap ${p.maxSlotSpend}` };
  let slotUdtSpend = 0n;
  if (udt) {
    const slotUdtOut = tx.outputs.reduce((a, o, i) => (o.lock.eq(slotLock) && o.type?.eq(udt) ? a + (udtAmount(tx.outputsData[i]) ?? 0n) : a), 0n);
    slotUdtSpend = slotUdtIn - slotUdtOut;
    if (slotUdtSpend > p.udt!.maxSlotSpend) return { ok: false, reason: `slot token spend ${slotUdtSpend} exceeds cap ${p.udt!.maxSlotSpend}` };
  }
  return { ok: true, slotSpend, fundingOutputIndex: funding.i, fundingCapacity: funding.o.capacity, slotUdtSpend };
}

/** Resolve the inputs through the node, then run the pure check. */
export async function checkFundingTx(client: ccc.Client, unsigned: JsonRpcTransaction, p: FundingPolicy): Promise<FundingCheck> {
  const tx = JsonRpcTransformers.transactionTo(unsigned);
  const cells: ccc.CellOutput[] = [];
  const data: ccc.Hex[] = [];
  for (const input of tx.inputs) {
    const cell = await client.getCell(input.previousOutput);
    if (!cell) return { ok: false, reason: `input ${input.previousOutput.txHash}:${input.previousOutput.index} not found` };
    cells.push(cell.cellOutput);
    data.push(cell.outputData);
  }
  return checkFundingTxResolved(tx, cells, p, data);
}

/** Sign the slot's inputs and copy only the witnesses back into fnn's transaction. */
export async function signFundingTx(slotSigner: ccc.Signer, unsigned: JsonRpcTransaction): Promise<JsonRpcTransaction> {
  const signed = await slotSigner.signOnlyTransaction(JsonRpcTransformers.transactionTo(unsigned));
  return { ...unsigned, witnesses: signed.witnesses.map((w) => ccc.hexFrom(w)) };
}

/** The hash of a transaction as fnn's JSON-RPC writes it. Signatures live in the witnesses, which the hash doesn't cover. */
export function txHashOf(tx: JsonRpcTransaction): Hex {
  return JsonRpcTransformers.transactionTo(tx).hash() as Hex;
}

/** The out points a transaction spends, as `txHash:index`. */
export function inputsOf(tx: JsonRpcTransaction): string[] {
  return JsonRpcTransformers.transactionTo(tx).inputs.map((i) => `${i.previousOutput.txHash}:${Number(i.previousOutput.index)}`);
}
