/**
 * Spike 7: 10 concurrent treasury-funded channel opens (open_channel_with_external_funding).
 *
 * Each browser viewer (fiber-js in its own Chromium context, holding no CKB) opens V<->H with
 * external funding: its node builds the funding transaction from cells under `funding_lock_script`
 * (a treasury lock), the treasury checks and signs it, the viewer submits it.
 *
 *  mode "slots":  every viewer funds from its own treasury slot lock   -> expect 10/10, no shared inputs
 *  mode "shared": all viewers fund from one lock                       -> measure input collisions
 *
 * The hub side runs a relay-style loop that accepts each pending inbound channel
 * (auto-accept is off on H, as in production).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  ccc,
  checkFundingTx,
  devClient,
  lockArgsFromPrivateKey,
  randomPrivateKey,
  secp256k1Lock,
  signFundingTx,
  waitCommitted,
  type Hex as CkbHex,
  type JsonRpcTransaction,
} from "@crowdcue/ckb";
import { CROWDCUE, type Script, ckb, toHex, waitChannelReady } from "@crowdcue/fiber-rpc";
import { type BrowserNode, browserConfig, devKeys, launchBrowserNode, startHarness } from "./browser.js";
import { CKB_RPC, DEVNET, loadNode, stats, writeResult } from "./devnet.js";

const N = Number(process.env.N ?? 10);
const FUNDING = ckb(500n);
const SLOT_CELL = ckb(1000n);
const keys = devKeys();
const dep = JSON.parse(readFileSync(join(DEVNET, "deployment.json"), "utf8")) as {
  secp256k1DepGroup: { txHash: CkbHex };
  fiberScripts: Array<{ name: string; script: { code_hash: CkbHex } }>;
};
const fundingLockCodeHash = dep.fiberScripts.find((s) => s.name === "FundingLock")!.script.code_hash;
const client = devClient(CKB_RPC, { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const H = await loadNode("hub");
const rpcScript = (x: ccc.Script): Script => ({ code_hash: x.codeHash as Script["code_hash"], hash_type: "type", args: x.args as Script["args"] });

// ---- treasury slots ---------------------------------------------------------------------------
const slotKeys = Array.from({ length: N }, () => randomPrivateKey());
const sharedKey = randomPrivateKey();
{
  const treasury = new ccc.SignerCkbPrivateKey(client, keys.treasury!.privateKey as CkbHex);
  const tx = ccc.Transaction.from({
    outputs: [
      ...slotKeys.map((k) => ({ lock: secp256k1Lock(lockArgsFromPrivateKey(k)), capacity: SLOT_CELL })),
      ...slotKeys.map(() => ({ lock: secp256k1Lock(lockArgsFromPrivateKey(sharedKey)), capacity: SLOT_CELL })),
    ],
  });
  await tx.completeInputsByCapacity(treasury);
  await tx.completeFeeBy(treasury, 1000);
  const hash = (await treasury.sendTransaction(tx)) as CkbHex;
  await waitCommitted(client, hash);
  console.log(`funded ${N} slot locks and one shared lock (${N} cells) in ${hash}`);
}

const hubLogLines = (needle: string) => {
  try {
    return Number(execFileSync("grep", ["-c", needle, join(DEVNET, "logs", "hub.log")]).toString().trim());
  } catch {
    return 0;
  }
};
const fundFailuresBefore = hubLogLines("Failed to fund channel");

// ---- hub float ---------------------------------------------------------------------------------
// Each accept puts H's own ACCEPT_CKB_FUNDING into the funding tx, from H's wallet. Concurrent
// accepts need distinct H cells (run 1, with H's wallet in one cell: 1/10 per mode, every other
// accept failing "capacity not enough"). HUB_CELLS=0 skips the split to reproduce run 1.
const HUB_CELLS = Number(process.env.HUB_CELLS ?? 4 * N);
const hubLock = secp256k1Lock(keys.hub!.args as CkbHex);
const hubCellsBefore = await countCells(hubLock);
async function countCells(lock: ccc.Script) {
  let n = 0;
  for await (const _ of client.findCellsByLock(lock, null, true)) n++;
  return n;
}
if (HUB_CELLS > 0) {
  const hub = new ccc.SignerCkbPrivateKey(client, keys.hub!.privateKey as CkbHex);
  const tx = ccc.Transaction.from({ outputs: Array.from({ length: HUB_CELLS }, () => ({ lock: hubLock, capacity: ckb(1000n) })) });
  await tx.completeInputsByCapacity(hub);
  await tx.completeFeeBy(hub, 1000);
  const hash = (await hub.sendTransaction(tx)) as CkbHex;
  await waitCommitted(client, hash);
  console.log(`hub float: split ${HUB_CELLS} x 1000 CKB cells on H's lock in ${hash}`);
}
const hubCellsAtStart = await countCells(hubLock);

// ---- relay: accept every pending inbound channel on H -------------------------------------------
const accepted = new Set<string>();
let relayRunning = true;
const relay = (async () => {
  while (relayRunning) {
    const pending = await H.rpc.listChannels({ only_pending: true }).catch(() => []);
    for (const c of pending) {
      // Requests waiting for us show as acceptor + NegotiatingFunding with nothing of ours in yet.
      const waiting = c.is_acceptor && c.state.state_name === "NegotiatingFunding" && BigInt(c.local_balance) === 0n;
      if (!waiting || accepted.has(c.channel_id)) continue;
      try {
        await H.rpc.acceptChannel({ temporary_channel_id: c.channel_id, funding_amount: CROWDCUE.ACCEPT_CKB_FUNDING, max_tlc_number_in_flight: CROWDCUE.VIEWER_MAX_TLC_IN_FLIGHT });
        accepted.add(c.channel_id);
      } catch {
        // Not acceptable (yet), or already past acceptance; try again next round.
      }
    }
    await sleep(150);
  }
})();

const h = await startHarness();

async function runMode(mode: "slots" | "shared") {
  const { config, spec } = browserConfig(H.p2pAddr);
  const viewers: BrowserNode[] = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      launchBrowserNode(h, { name: `browser-${mode}-${i}`, fiberKey: randomBytes(32).toString("hex"), ckbKey: randomPrivateKey().slice(2), config, spec }),
    ),
  );
  for (const v of viewers) {
    for (let t = 0; t < 100 && !(await v.rpc.listPeers()).some((p) => p.pubkey === H.pubkey); t++) await sleep(200);
  }
  const t0 = performance.now();
  const results = await Promise.all(
    viewers.map(async (v, i) => {
      const fundKey = mode === "slots" ? slotKeys[i]! : sharedKey;
      const fundLock = secp256k1Lock(lockArgsFromPrivateKey(fundKey));
      const viewerLock = secp256k1Lock(lockArgsFromPrivateKey(randomPrivateKey()));
      const r: Record<string, unknown> = { viewer: i };
      const ts = performance.now();
      try {
        const opened = await v.rpc.openChannelWithExternalFunding({
          pubkey: H.pubkey,
          funding_amount: toHex(FUNDING),
          public: false,
          shutdown_script: rpcScript(viewerLock),
          funding_lock_script: rpcScript(fundLock),
        });
        r.openMs = performance.now() - ts;
        const unsigned = opened.unsigned_funding_tx as JsonRpcTransaction;
        r.inputs = (unsigned.inputs as Array<{ previous_output: { tx_hash: string; index: string } }>).map((x) => `${x.previous_output.tx_hash}:${x.previous_output.index}`);
        const check = await checkFundingTx(client, unsigned, { slotLock: fundLock, fundingLockCodeHash, maxSlotSpend: FUNDING + ckb(1n) });
        r.check = check.ok ? { ok: true, slotSpendCkb: Number(check.slotSpend) / 1e8 } : check;
        if (!check.ok) throw new Error(`funding check failed: ${check.reason}`);
        const signed = await signFundingTx(new ccc.SignerCkbPrivateKey(client, fundKey), unsigned);
        const ts2 = performance.now();
        await v.rpc.submitSignedFundingTx(opened.channel_id, signed);
        await waitChannelReady(v.rpc, H.pubkey, (c) => c.channel_id === opened.channel_id, { timeoutMs: 120_000 });
        r.submitToReadyMs = performance.now() - ts2;
        r.totalMs = performance.now() - ts;
        r.ready = true;
      } catch (e) {
        r.ready = false;
        r.error = (e instanceof Error ? e.message : String(e)).slice(0, 900);
      }
      return r;
    }),
  );
  const wallMs = performance.now() - t0;
  const inputUse = new Map<string, number>();
  for (const r of results) for (const i of (r.inputs as string[] | undefined) ?? []) inputUse.set(i, (inputUse.get(i) ?? 0) + 1);
  const sharedInputs = [...inputUse.values()].filter((n) => n > 1).length;
  const ok = results.filter((r) => r.ready).length;
  const summary = {
    mode,
    viewers: N,
    ready: ok,
    wallMs,
    sharedInputCells: sharedInputs,
    openMs: stats(results.map((r) => r.openMs as number).filter(Number.isFinite)),
    submitToReadyMs: stats(results.map((r) => r.submitToReadyMs as number).filter(Number.isFinite)),
    totalMs: stats(results.map((r) => r.totalMs as number).filter(Number.isFinite)),
    errors: [...new Set(results.filter((r) => !r.ready).map((r) => String(r.error)))],
    results,
  };
  console.log(`${mode}: ${ok}/${N} ready in ${wallMs.toFixed(0)} ms; input cells used by >1 viewer: ${sharedInputs}; errors: ${summary.errors.join(" | ") || "none"}`);
  await Promise.all(viewers.map((v) => v.context.close()));
  return summary;
}

const slots = await runMode("slots");
const shared = await runMode("shared");
relayRunning = false;
await relay;
await h.close();
const hubPending = (await H.rpc.listChannels({ only_pending: true })).length;
console.log(
  "wrote",
  writeResult("spike-07-concurrent-funding", {
    spike: 7,
    date: new Date().toISOString(),
    network: "local devnet (tools/devnet), fnn 0.10.1 hub, fiber-js 0.10.1 viewers in headless Chromium",
    fundingCkb: Number(FUNDING) / 1e8,
    hubFloat: { requestedSplit: HUB_CELLS, hubCellsBefore, hubCellsAtStart },
    hubFundFailuresDuringRun: hubLogLines("Failed to fund channel") - fundFailuresBefore,
    slots,
    shared,
    hubPendingChannelsAfter: hubPending,
  }),
);
