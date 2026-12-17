/**
 * Spike 3c: many force-closes at once, and W's fee float.
 *
 * W pays each settlement's fee from cells under its own lock. With one fee cell, a settlement
 * built while the previous one is still in the pool fails "Not enough capacity" (seen in 3b).
 * Here H force-closes a batch of viewer channels at the same moment, twice:
 *
 *   batch A: W's lock holds as many cells as it has now (1 after the earlier sweeps)
 *   batch B: W's lock first split into FLOAT cells
 *
 * The channels are the ones spike 7 left open on H: their browser viewers are gone (contexts
 * closed, IndexedDB wiped), exactly the "viewers vanished" case. They were registered with W
 * while it was up. Measured: time from force-close to each settlement on W's lock, the
 * "Not enough capacity" lines in W's log, and the total.
 * Recovered funds are swept to the treasury afterwards (spike 7 didn't keep the viewer keys).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ccc, devClient, secp256k1Lock, waitCommitted, type Hex as CkbHex } from "@crowdcue/ckb";
import { type Channel, ckb, fromHex } from "@crowdcue/fiber-rpc";
import { devKeys } from "./browser.js";
import { CKB_RPC, DEVNET, loadAll, lockCapacity, stats, tipNumber, writeResult } from "./devnet.js";
import { CKB, log, sleep } from "./recovery.js";

const FLOAT = Number(process.env.FLOAT ?? 20);
const keys = devKeys();
const { V, H, S } = await loadAll();
const dep = JSON.parse(readFileSync(join(DEVNET, "deployment.json"), "utf8")) as { secp256k1DepGroup: { txHash: CkbHex } };
const client = devClient(CKB_RPC, { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash });
const wLock = secp256k1Lock(keys.watchtower!.args as CkbHex);
const wSigner = new ccc.SignerCkbPrivateKey(client, keys.watchtower!.privateKey as CkbHex);

const wLogCount = (needle: string) => {
  try {
    return Number(execFileSync("grep", ["-c", needle, join(DEVNET, "logs", "watchtower.log")]).toString().trim());
  } catch {
    return 0;
  }
};
async function wCells() {
  let n = 0;
  for await (const _ of client.findCellsByLock(wLock, null, true)) n++;
  return n;
}

// Orphaned viewer channels: ready, CKB, peer not connected, not V or S.
const peers = new Set((await H.rpc.listPeers()).map((p) => p.pubkey));
const orphans: Channel[] = (await H.rpc.listChannels({})).filter(
  (c) => c.state.state_name === "ChannelReady" && !c.funding_udt_type_script && c.pubkey !== V.pubkey && c.pubkey !== S.pubkey && !peers.has(c.pubkey),
);
log(`orphaned viewer channels on H: ${orphans.length}`);
if (orphans.length < 4) throw new Error("need at least 4 orphaned channels (run spike 7 first)");
const half = Math.floor(orphans.length / 2);

async function batch(name: string, chans: Channel[]) {
  const cellsAtStart = await wCells();
  const expected = chans.reduce((a, c) => a + fromHex(c.remote_balance), 0n) + BigInt(chans.length) * ckb(100n);
  const before = await lockCapacity(keys.watchtower!.args);
  const errsBefore = wLogCount("Not enough capacity");
  const t0 = performance.now();
  const block0 = await tipNumber();
  await Promise.all(chans.map((c) => H.rpc.shutdownChannel({ channel_id: c.channel_id, force: true })));
  log(`${name}: force-closed ${chans.length} channels at block ${block0}; W has ${cellsAtStart} cell(s); expecting ~${CKB(expected)} CKB`);
  // Each settlement adds roughly one channel's viewer share to W's lock (less a tiny fee).
  const per = expected / BigInt(chans.length);
  const settledAt: number[] = [];
  let last = before;
  while (performance.now() - t0 < 10 * 60_000) {
    const now = await lockCapacity(keys.watchtower!.args);
    const settledSoFar = Number((now - before + per / 2n) / per);
    while (settledAt.length < Math.min(settledSoFar, chans.length)) settledAt.push(performance.now() - t0);
    if (now !== last) last = now;
    if (settledAt.length >= chans.length) break;
    await sleep(250);
  }
  const delta = (await lockCapacity(keys.watchtower!.args)) - before;
  return {
    channels: chans.length,
    wCellsAtStart: cellsAtStart,
    expectedCkb: CKB(expected),
    settledCkb: CKB(delta),
    settled: settledAt.length,
    msToFirst: settledAt[0] ?? null,
    msToAll: settledAt.length === chans.length ? settledAt[settledAt.length - 1] : null,
    settleMs: stats(settledAt),
    blocksToAll: (await tipNumber()) - block0,
    notEnoughCapacityLines: wLogCount("Not enough capacity") - errsBefore,
  };
}

const a = await batch("A", orphans.slice(0, half));
log(`A: ${JSON.stringify(a)}`);

// Split W's float, then batch B.
{
  const tx = ccc.Transaction.from({ outputs: Array.from({ length: FLOAT }, () => ({ lock: wLock, capacity: ckb(1000n) })) });
  await tx.completeInputsByCapacity(wSigner);
  await tx.completeFeeBy(wSigner, 1000);
  const hash = (await wSigner.sendTransaction(tx)) as CkbHex;
  await waitCommitted(client, hash);
  log(`W float split into ${FLOAT} x 1000 CKB (+ change) in ${hash}`);
}
const b = await batch("B", orphans.slice(half));
log(`B: ${JSON.stringify(b)}`);

const result = {
  spike: "3c",
  date: new Date().toISOString(),
  network: "local devnet (1 block/s; commitment_delay_epoch = 1 epoch = 10 blocks)",
  orphanedViewerChannels: orphans.length,
  batchA_oneFeeCell: a,
  batchB_splitFloat: { ...b, float: FLOAT },
};
console.log("wrote", writeResult("spike-03c-mass-close", result));

// Return the recovered funds to the treasury (the viewer keys from spike 7 weren't kept).
// Retry: W's own settlement txs spend its cells too, and the indexer can briefly list a spent cell
// as live (first run: TransactionFailedToResolve). The real sweep job spends only settlement outputs.
const recovered = ckb(BigInt(Math.floor(a.settledCkb + b.settledCkb)));
for (let attempt = 1; recovered > 0n && attempt <= 10; attempt++) {
  try {
    const tx = ccc.Transaction.from({ outputs: [{ lock: secp256k1Lock(keys.treasury!.args as CkbHex), capacity: recovered }] });
    await tx.completeInputsByCapacity(wSigner);
    await tx.completeFeeBy(wSigner, 1000);
    const sweepTx = (await wSigner.sendTransaction(tx)) as CkbHex;
    await waitCommitted(client, sweepTx);
    console.log("wrote", writeResult("spike-03c-mass-close", { ...result, sweptToTreasuryCkb: CKB(recovered), sweepTx, sweepAttempts: attempt }));
    break;
  } catch (e) {
    log(`sweep attempt ${attempt} failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);
    await sleep(2000);
  }
}
