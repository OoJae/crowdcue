import { describe, expect, it } from "vitest";
import { ccc, checkFundingTxResolved, secp256k1Lock } from "../src/index.js";

const FUNDING = "0x" + "aa".repeat(32);
const slot = secp256k1Lock("0x" + "11".repeat(20));
const hub = secp256k1Lock("0x" + "22".repeat(20));
const thief = secp256k1Lock("0x" + "33".repeat(20));
const fundingLock = { codeHash: FUNDING, hashType: "data2" as const, args: "0x" + "44".repeat(20) };
const op = (i: number) => ({ previousOutput: { txHash: "0x" + i.toString(16).padStart(64, "0"), index: 0 } });
const CKB = 100_000_000n;
const policy = { slotLock: slot, fundingLockCodeHash: FUNDING as `0x${string}`, maxSlotSpend: 601n * CKB };

const base = () => ({
  inputs: [op(1), op(2)],
  outputs: [
    { lock: fundingLock, capacity: 600n * CKB },
    { lock: slot, capacity: 399n * CKB },
    { lock: hub, capacity: 900n * CKB },
  ],
  outputsData: ["0x", "0x", "0x"],
});
const cells = [
  { lock: slot, capacity: 1000n * CKB },
  { lock: hub, capacity: 1000n * CKB },
];

describe("checkFundingTxResolved", () => {
  it("accepts a slot paying into one funding cell with change", () => {
    const r = checkFundingTxResolved(base(), cells, policy);
    expect(r).toMatchObject({ ok: true, slotSpend: 601n * CKB, fundingOutputIndex: 0 });
  });
  it("rejects change to a lock that contributed nothing", () => {
    const t = base();
    t.outputs[1] = { lock: thief, capacity: 399n * CKB };
    expect(checkFundingTxResolved(t, cells, policy)).toMatchObject({ ok: false, reason: expect.stringMatching(/contributed no input/) });
  });
  it("rejects spending over the cap", () => {
    const t = base();
    t.outputs[1] = { lock: slot, capacity: 300n * CKB };
    expect(checkFundingTxResolved(t, cells, policy)).toMatchObject({ ok: false, reason: expect.stringMatching(/exceeds cap/) });
  });
  it("rejects zero or two funding outputs", () => {
    const none = base();
    none.outputs[0] = { lock: slot, capacity: 600n * CKB };
    expect(checkFundingTxResolved(none, cells, policy)).toMatchObject({ ok: false, reason: expect.stringMatching(/exactly one funding output, found 0/) });
    const two = base();
    two.outputs.push({ lock: fundingLock, capacity: 61n * CKB });
    two.outputsData.push("0x");
    expect(checkFundingTxResolved(two, cells, policy)).toMatchObject({ ok: false, reason: expect.stringMatching(/found 2/) });
  });
  it("rejects a transaction that does not touch the slot", () => {
    expect(checkFundingTxResolved(base(), [cells[1]!, cells[1]!], policy)).toMatchObject({ ok: false, reason: expect.stringMatching(/nothing from the slot/) });
  });
  it("is unaffected by ccc's Script equality on hash type", () => {
    expect(ccc.Script.from(slot).eq(secp256k1Lock("0x" + "11".repeat(20)))).toBe(true);
  });
});

describe("checkFundingTxResolved, for a channel in a token", () => {
  const usd = { codeHash: "0x" + "55".repeat(32), hashType: "data2" as const, args: "0x" + "66".repeat(32) };
  const other = { ...usd, args: "0x" + "77".repeat(32) };
  const amount = (n: bigint) => ccc.hexFrom(ccc.numLeToBytes(n, 16));
  const USD = 1_000_000n;
  // The slot holds $20 in a token cell and 300 CKB; the hub adds 1000 CKB for its 181.
  const tokenCells = [
    { lock: slot, type: usd, capacity: 143n * CKB },
    { lock: slot, capacity: 300n * CKB },
    { lock: hub, capacity: 1000n * CKB },
  ];
  const tokenData = [amount(20n * USD), "0x", "0x"];
  const tokenTx = (fundingUsd = 20n * USD) => ({
    inputs: [op(1), op(2), op(3)],
    outputs: [
      { lock: fundingLock, type: usd, capacity: 362n * CKB },
      { lock: slot, capacity: 261n * CKB },
      { lock: hub, capacity: 819n * CKB },
    ] as Array<{ lock: typeof slot; type?: typeof usd; capacity: bigint }>,
    outputsData: [amount(fundingUsd), "0x", "0x"],
  });
  const tokenPolicy = { ...policy, maxSlotSpend: 182n * CKB, udt: { type: usd, maxSlotSpend: 20n * USD } };

  it("accepts the slot paying its token and the 181 CKB into one funding cell", () => {
    expect(checkFundingTxResolved(tokenTx(), tokenCells, tokenPolicy, tokenData)).toMatchObject({ ok: true, slotSpend: 182n * CKB, slotUdtSpend: 20n * USD });
  });
  it("accepts token change back to the slot, counting only what left it", () => {
    const t = tokenTx(5n * USD);
    t.outputs.push({ lock: slot, type: usd, capacity: 143n * CKB });
    t.outputsData.push(amount(15n * USD));
    t.outputs[1] = { lock: slot, capacity: 118n * CKB };
    expect(checkFundingTxResolved(t, tokenCells, tokenPolicy, tokenData)).toMatchObject({ ok: true, slotUdtSpend: 5n * USD });
  });
  it("refuses taking more of the token than the grant", () => {
    const cells = [{ ...tokenCells[0]! }, tokenCells[1]!, tokenCells[2]!];
    const data = [amount(50n * USD), "0x", "0x"];
    // $50 in, $20 funded, and the $30 change goes to the hub's lock (which paid in) instead of the slot.
    const t = tokenTx();
    t.outputs.push({ lock: hub, type: usd, capacity: 143n * CKB });
    t.outputsData.push(amount(30n * USD));
    t.outputs[2] = { lock: hub, capacity: 676n * CKB };
    expect(checkFundingTxResolved(t, cells, tokenPolicy, data)).toMatchObject({ ok: false, reason: expect.stringMatching(/token spend 50000000 exceeds cap 20000000/) });
  });
  it("refuses a CKB grant that spends the slot's token cell", () => {
    const t = base();
    t.inputs.push(op(3));
    t.outputs.push({ lock: hub, capacity: 143n * CKB });
    t.outputsData.push("0x");
    const cells = [...[{ lock: slot, capacity: 1000n * CKB }, { lock: hub, capacity: 1000n * CKB }], { lock: slot, type: usd, capacity: 143n * CKB }];
    expect(checkFundingTxResolved(t, cells, policy, ["0x", "0x", amount(20n * USD)])).toMatchObject({ ok: false, reason: expect.stringMatching(/typed cell of the slot/) });
  });
  it("refuses a funding cell in another token, or a CKB grant whose funding cell has a type", () => {
    const t = tokenTx();
    t.outputs[0] = { ...t.outputs[0]!, type: other };
    expect(checkFundingTxResolved(t, tokenCells, tokenPolicy, tokenData)).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't in the granted token/) });
    const c = base() as ReturnType<typeof base> & { outputs: Array<{ lock: unknown; type?: unknown; capacity: bigint }> };
    c.outputs[0] = { ...c.outputs[0]!, type: usd };
    expect(checkFundingTxResolved(c, cells, policy)).toMatchObject({ ok: false, reason: expect.stringMatching(/carries a type/) });
  });
  it("refuses when a token input's data wasn't resolved", () => {
    expect(checkFundingTxResolved(tokenTx(), tokenCells, tokenPolicy)).toMatchObject({ ok: false, reason: expect.stringMatching(/amount not resolved/) });
  });
});
