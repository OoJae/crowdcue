import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryLogger } from "../src/log.js";
import { MIN_CELL, type Owner, SECP256K1_BLAKE160, type Script, Sweeper, tokenCellCapacity, tokenData } from "../src/sweep.js";
import { ALICE_LOCK, BOB_LOCK, CKB, COMMIT, FUND, FakeChain, ODD_TOKEN, OTHER, SWEEP_FEE, TOKEN, W, floatCell, forceClose, settle, tokenForceClose, tokenSettle } from "./fake-chain.js";

let dir: string;
let chain: FakeChain;
let owners: Map<string, Owner>;
let now: number;
let sweeper: Sweeper | null;
const log = memoryLogger();
const open = async () =>
  (sweeper = await Sweeper.open({
    chain,
    commitmentLockCodeHash: COMMIT,
    fundingLockCodeHash: FUND,
    dataDir: dir,
    ownerOf: (a) => owners.get(a) ?? null,
    log,
    floatCell: CKB(1000),
    dustAfterMs: 3600_000,
    now: () => now,
  }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sweep-"));
  chain = new FakeChain();
  owners = new Map([
    ["0xa1", { channelId: "0xch1", viewer: "02a", payTo: ALICE_LOCK }],
    ["0xb2", { channelId: "0xch2", viewer: "03b", payTo: BOB_LOCK }],
  ]);
  now = 1_000_000;
  sweeper = null;
});
afterEach(async () => {
  await sweeper?.stop();
  rmSync(dir, { recursive: true, force: true });
});
const ALICE: Script = { ...SECP256K1_BLAKE160, args: ALICE_LOCK };
const BOB: Script = { ...SECP256K1_BLAKE160, args: BOB_LOCK };

describe("the sweep", () => {
  it("returns W's settlement of a viewer's force-closed channel to the viewer's lock, less the fees, and hands W its float back", async () => {
    const fee = floatCell(chain);
    const cell = forceClose(chain, "0xa1", CKB(600));
    settle(chain, cell, CKB(600), CKB(468.5), fee, CKB(1000));
    await open();
    await sweeper!.tick();
    expect(chain.built).toHaveLength(1);
    const owed = CKB(468.5) - 900n;
    expect(chain.built[0]!.outputs.map((o) => [o.lock.args, o.capacity])).toEqual([
      [ALICE_LOCK, owed - SWEEP_FEE],
      [W.args, CKB(1000)],
    ]);
    expect(sweeper!.recoveredFor(ALICE_LOCK)).toMatchObject([{ status: "returning", amount: owed.toString(), channelId: "0xch1" }]);
    chain.mine();
    await sweeper!.tick();
    expect(chain.outputsTo(ALICE)).toBe(owed - SWEEP_FEE);
    expect(chain.outputsTo(W)).toBe(CKB(1000));
    expect(sweeper!.recoveredFor(ALICE_LOCK)).toMatchObject([{ status: "returned", returnedAt: now }]);
    expect(sweeper!.stats()).toMatchObject({ settlements: 1, owed: "0", inFlight: 0, returned: 1 });
    // Nothing more to do.
    await sweeper!.tick();
    expect(chain.built).toHaveLength(1);
  });

  it("follows a settlement back through an earlier one to the channel, and returns both", async () => {
    const f1 = floatCell(chain);
    const f2 = floatCell(chain);
    const cell = forceClose(chain, "0xa1", CKB(700));
    // First a tap's refund (the commitment cell carries on), then the rest of the viewer's share.
    const s1 = settle(chain, cell, CKB(700), CKB(2), f1, CKB(1000));
    settle(chain, { txHash: s1, index: 0 }, CKB(698), CKB(400), f2, CKB(1000));
    await open();
    await sweeper!.tick();
    expect(sweeper!.recoveredFor(ALICE_LOCK)).toHaveLength(2);
    chain.mine();
    await sweeper!.tick();
    expect(chain.outputsTo(ALICE)).toBe(CKB(402) - 1800n - SWEEP_FEE);
    expect(chain.outputsTo(W)).toBe(CKB(2000));
    expect(chain.built).toHaveLength(1);
  });

  it("keeps two viewers apart", async () => {
    const a = forceClose(chain, "0xa1", CKB(500));
    const b = forceClose(chain, "0xb2", CKB(500));
    settle(chain, a, CKB(500), CKB(300), floatCell(chain), CKB(1000));
    settle(chain, b, CKB(500), CKB(200), floatCell(chain), CKB(1000));
    await open();
    await sweeper!.tick();
    chain.mine();
    await sweeper!.tick();
    expect(chain.outputsTo(ALICE)).toBe(CKB(300) - 900n - SWEEP_FEE);
    expect(chain.outputsTo(BOB)).toBe(CKB(200) - 900n - SWEEP_FEE);
    expect(chain.outputsTo(W)).toBe(CKB(2000));
  });

  it("holds a settlement of a channel no viewer registered, and says why", async () => {
    settle(chain, forceClose(chain, "0xdd", CKB(500)), CKB(500), CKB(300), floatCell(chain), CKB(1000));
    await open();
    await sweeper!.tick();
    expect(chain.built).toHaveLength(0);
    expect(sweeper!.publicLog().held).toMatchObject([{ reason: "no viewer registered this channel through the proxy", amount: CKB(300).toString() }]);
  });

  it("ignores what pays W but isn't a settlement: its genesis cell, a top-up of its float", async () => {
    // A genesis or block-reward input spends no earlier transaction.
    chain.commit([{ txHash: `0x${"00".repeat(32)}`, index: 0xffffffff }], [{ capacity: CKB(100_000), lock: W, type: null }]);
    chain.commit([], [{ capacity: CKB(5000), lock: OTHER, type: null }]);
    floatCell(chain, CKB(5000));
    await open();
    await sweeper!.tick();
    expect(sweeper!.publicLog()).toMatchObject({ recovered: [], held: [], sweeps: [] });
    expect(sweeper!.stats()).toMatchObject({ lastError: null, scannedTo: chain.block });
  });

  it("when W spends the sweep's input in its next settlement first, builds a new sweep, and pays the viewer once", async () => {
    const cell = forceClose(chain, "0xa1", CKB(600));
    const s = settle(chain, cell, CKB(600), CKB(468.5), floatCell(chain), CKB(1000));
    await open();
    await sweeper!.tick();
    expect(chain.built).toHaveLength(1);
    // W's next settlement (Bob's) takes Alice's settlement output as its fee cell before the sweep is mined.
    const bobs = forceClose(chain, "0xb2", CKB(400));
    settle(chain, bobs, CKB(400), CKB(250), { txHash: s, index: 1 }, CKB(468.5) + CKB(1000) - 900n);
    chain.mine();
    await sweeper!.tick();
    expect(sweeper!.publicLog().sweeps[0]).toMatchObject({ status: "failed" });
    // Alice's new sweep spends the cell that now holds both shares; Bob's goes once that is in.
    chain.mine();
    await sweeper!.tick();
    chain.mine();
    await sweeper!.tick();
    expect(chain.outputsTo(ALICE)).toBe(CKB(468.5) - 900n - SWEEP_FEE);
    expect(chain.outputsTo(BOB)).toBe(CKB(250) - 900n - SWEEP_FEE);
    // W's float is whole again, as separate cells.
    expect(chain.outputsTo(W)).toBe(CKB(1000));
  });

  it("after its own restart, follows the sweep it sent instead of building another", async () => {
    settle(chain, forceClose(chain, "0xa1", CKB(600)), CKB(600), CKB(468.5), floatCell(chain), CKB(1000));
    await open();
    await sweeper!.tick();
    await sweeper!.stop();
    chain.dropPool(); // the CKB node lost it too
    await open();
    await sweeper!.tick();
    expect(chain.built).toHaveLength(1);
    expect(chain.sends).toBe(2); // the same transaction, again
    chain.mine();
    await sweeper!.tick();
    expect(chain.outputsTo(ALICE)).toBe(CKB(468.5) - 900n - SWEEP_FEE);
    expect(sweeper!.stats()).toMatchObject({ returned: 1, inFlight: 0 });
  });

  it("holds a share too small for a cell of its own, then W rounds it up to one", async () => {
    floatCell(chain, CKB(5000));
    settle(chain, forceClose(chain, "0xa1", CKB(300)), CKB(300), CKB(1.5), floatCell(chain), CKB(1000));
    await open();
    await sweeper!.tick();
    expect(chain.built).toHaveLength(0);
    expect(sweeper!.recoveredFor(ALICE_LOCK)).toMatchObject([{ status: "waiting" }]);
    now += 3600_000;
    await sweeper!.tick();
    chain.mine();
    await sweeper!.tick();
    expect(chain.outputsTo(ALICE)).toBe(MIN_CELL);
    const sweep = sweeper!.publicLog().sweeps[0]!;
    expect(BigInt(sweep.topUp)).toBe(MIN_CELL + SWEEP_FEE - (CKB(1.5) - 900n));
  });
});

describe("the sweep, for a channel in a token", () => {
  const ROOM = tokenCellCapacity(TOKEN);
  const SETTLE_FEE = 1100n;

  it("returns the viewer's tokens in a token cell of their own, with the CKB owed, and W gets back the cell's room it paid", async () => {
    expect(ROOM).toBe(CKB(142));
    const fee = floatCell(chain);
    const cell = tokenForceClose(chain, "0xa1", CKB(362), 20_000_000n);
    const s = tokenSettle(chain, cell, CKB(362), 20_000_000n, 19_580_000n, fee, CKB(1000), { own: true });
    await open();
    await sweeper!.tick();
    const owed = CKB(362) - CKB(150) - SETTLE_FEE;
    expect(sweeper!.recoveredFor(ALICE_LOCK)).toMatchObject([{ status: "returning", amount: owed.toString(), token: { script: TOKEN, amount: "19580000" } }]);
    expect(chain.built).toHaveLength(1);
    const built = chain.built[0]!;
    expect(built.inputs).toContainEqual({ txHash: s, index: 1 });
    expect(built.outputs[0]).toEqual({ lock: ALICE, type: TOKEN, data: tokenData(19_580_000n), capacity: owed - SWEEP_FEE });
    expect(built.outputs.slice(1).every((o) => o.lock.args === W.args && o.type === null)).toBe(true);
    chain.mine();
    await sweeper!.tick();
    expect(chain.tokensTo(ALICE)).toBe(19_580_000n);
    expect(chain.outputsTo(ALICE)).toBe(owed - SWEEP_FEE);
    // W's float is as it was: the token cell's room came back to it.
    expect(chain.outputsTo(W)).toBe(CKB(1000));
    expect(chain.tokensTo(W)).toBe(0n);
    expect(sweeper!.publicLog().sweeps).toMatchObject([{ status: "done", token: { amount: "19580000" } }]);
  });

  it("puts a tap's refund and the viewer's own balance in one token cell", async () => {
    const cell = tokenForceClose(chain, "0xa1", CKB(362), 20_000_000n);
    const s1 = tokenSettle(chain, cell, CKB(362), 20_000_000n, 30_000n, floatCell(chain), CKB(1000), { own: false });
    tokenSettle(chain, { txHash: s1, index: 0 }, CKB(362), 20_000_000n - 30_000n, 19_550_000n, floatCell(chain), CKB(1000), { own: true });
    await open();
    await sweeper!.tick();
    expect(chain.built).toHaveLength(1);
    expect(chain.built[0]!.outputs[0]).toMatchObject({ lock: ALICE, type: TOKEN, data: tokenData(19_580_000n) });
    chain.mine();
    await sweeper!.tick();
    expect(chain.tokensTo(ALICE)).toBe(19_580_000n);
    expect(chain.outputsTo(ALICE)).toBe(CKB(212) - SETTLE_FEE - SWEEP_FEE);
    // The refund's settlement took no CKB out of the channel, so W paid its fee.
    expect(chain.outputsTo(W)).toBe(CKB(2000) - SETTLE_FEE);
  });

  it("never spends another viewer's token cell to pay for a sweep; a small token share waits, then W rounds its cell up", async () => {
    settle(chain, forceClose(chain, "0xb2", CKB(300)), CKB(300), CKB(1.5), floatCell(chain, CKB(61)), CKB(61));
    await open();
    await sweeper!.tick();
    now += 3600_000 - 1000;
    // Alice's settlement is a tap's refund in tokens: no CKB of hers came out, and W paid the cell's room.
    const feeCell = ROOM + CKB(61) + SETTLE_FEE;
    const s = tokenSettle(chain, tokenForceClose(chain, "0xa1", CKB(362), 20_000_000n), CKB(362), 20_000_000n, 50_000n, floatCell(chain, feeCell), feeCell, { own: false });
    await sweeper!.tick();
    now += 1000;
    await sweeper!.tick();
    // Bob's small share is due and W's plain cells cover it; Alice's token cell isn't touched.
    expect(chain.built).toHaveLength(1);
    expect(chain.built[0]!.inputs).not.toContainEqual({ txHash: s, index: 1 });
    expect(chain.built[0]!.outputs[0]).toMatchObject({ lock: BOB, type: null, capacity: MIN_CELL });
    expect(sweeper!.recoveredFor(ALICE_LOCK)).toMatchObject([{ status: "waiting", amount: "0", token: { amount: "50000" } }]);
    chain.mine();
    await sweeper!.tick();
    expect(chain.outputsTo(BOB)).toBe(MIN_CELL);

    now += 3600_000;
    await sweeper!.tick();
    chain.mine();
    await sweeper!.tick();
    expect(chain.tokensTo(ALICE)).toBe(50_000n);
    expect(chain.outputsTo(ALICE)).toBe(ROOM);
    const sweep = sweeper!.publicLog().sweeps.find((x) => x.payTo === ALICE_LOCK)!;
    expect(sweep).toMatchObject({ status: "done", token: { amount: "50000" } });
    expect(BigInt(sweep.topUp)).toBe(ROOM + SWEEP_FEE);
  });

  it("holds a channel in a token it can't send, and says why", async () => {
    const cell = tokenForceClose(chain, "0xa1", CKB(362), 1000n, ODD_TOKEN);
    tokenSettle(chain, cell, CKB(362), 1000n, 900n, floatCell(chain), CKB(1000), { own: true, token: ODD_TOKEN });
    await open();
    await sweeper!.tick();
    expect(chain.built).toHaveLength(0);
    expect(sweeper!.publicLog().held).toMatchObject([{ reason: "a channel in a token this sweep can't send" }]);
  });
});

