/**
 * The treasury keeps the hub's wallet in enough cells to accept channels side by side
 * (`treasury.hubFloat`), on a real local chain.
 *
 *   CROWDCUE_DEVNET=.devnet-b pnpm e2e:hub-float
 *
 * Counts H's cells that can fund an accept, the way the relay's accept loop does, then runs the
 * relay's own Treasury with a target three cells above that, against the chain's node and the
 * devnet's treasury key. It checks that:
 *   1. the missing cells reach H's own lock in one transaction, and the count reaches the target;
 *   2. nothing more is sent once it has, even after the wait for the indexer;
 *   3. the funding slots were topped up in the same pass, so viewers' channels weren't held up.
 * Writes docs/m4/hub-float.json. It spends the devnet's test CKB only; on a testnet deployment it
 * refuses to run.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FiberRpc, type Script } from "@crowdcue/fiber-rpc";
import { RelayConfig, RelayStore, Treasury, cccTreasuryChain, ckbCellCounter, memoryLogger } from "@crowdcue/relay";
import { CKB, ROOT, deployment, onTestnet, treasuryConfig } from "./stack.ts";

const OUT = join(ROOT, "docs/m4");
const MIN_CELL_CKB = 200; // hub.minCellCkb's default
const CELL_CKB = 300;
const ADD = 3;

interface Check { name: string; ok: boolean; detail?: unknown }
const result: { startedAt: string; chain: string; checks: Check[]; timings: Record<string, number>; hub?: unknown; txHash?: string | null; error?: string; durationMs?: number; pass?: boolean } = {
  startedAt: new Date().toISOString(),
  chain: "devnet",
  checks: [],
  timings: {},
};
const check = (name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  if (onTestnet()) throw new Error("this check spends the treasury's CKB into the hub's wallet: run it on a local devnet (CROWDCUE_DEVNET=.devnet-b)");
  const t0 = Date.now();
  const dep = deployment();
  const hub = new FiberRpc(`http://127.0.0.1:${dep.nodes.hub!.rpc}`);
  const info = await hub.nodeInfo();
  const lock = info.default_funding_lock_script as Script | undefined;
  if (!lock) throw new Error("the hub's node_info names no funding lock");
  const countCells = ckbCellCounter(dep.ckbRpcUrl);
  const count = () => countCells(lock, BigInt(MIN_CELL_CKB) * CKB);
  const before = await count();
  const target = before + ADD;
  result.hub = { lockArgs: lock.args, cellsBefore: before, target, cellCkb: CELL_CKB };
  console.log(`the hub has ${before} cells of ${MIN_CELL_CKB} CKB or more; target ${target}`);

  const config = RelayConfig.parse({ treasury: { ...treasuryConfig({ slots: 2 }), hubFloat: { cells: target, cellCkb: CELL_CKB } } }).treasury!;
  const log = memoryLogger();
  const treasury = new Treasury({
    config,
    chain: cccTreasuryChain(config),
    store: new RelayStore(null),
    hubKnows: async () => false,
    register: () => undefined,
    hubCells: async () => ({ lock, cells: await count() }),
    log,
  });

  let cells = before;
  const start = Date.now();
  while (Date.now() - start < 90_000) {
    await treasury.tick();
    cells = await count();
    if (cells >= target) break;
    await sleep(1000);
  }
  result.timings.topUpMs = Date.now() - start;
  const sent = log.lines.find((l) => l.msg.includes("topping up the hub's wallet"));
  result.txHash = (sent?.fields?.txHash as string | undefined) ?? null;
  check(`the hub's wallet reached ${target} cells (${Math.round(result.timings.topUpMs / 100) / 10} s)`, cells >= target, { before, after: cells });
  check(`the treasury sent exactly the ${ADD} missing cells, in one transaction`, treasury.stats().hubFloatCells === ADD && log.lines.filter((l) => l.msg.includes("topping up the hub's wallet")).length === 1, { sent: treasury.stats().hubFloatCells, txHash: result.txHash });

  // Past the wait for the indexer: the count is at the target, so nothing more goes out.
  const quiet = Date.now();
  while (Date.now() - quiet < 35_000) {
    await treasury.tick();
    await sleep(1000);
  }
  const after = await count();
  check("nothing more was sent once the count was at the target", treasury.stats().hubFloatCells === ADD && after === cells, { sent: treasury.stats().hubFloatCells, cells: after });
  const s = treasury.stats();
  check("the funding slots were topped up as usual, and the treasury isn't short", s.slotsFunded === 2 && s.problem === null && s.hubFloat?.problem === null, { slotsFunded: s.slotsFunded, problem: s.problem, hubFloat: s.hubFloat });
  result.durationMs = Date.now() - t0;
}

try {
  await main();
} catch (e) {
  result.error = e instanceof Error ? e.message : String(e);
  console.error(result.error);
}
result.pass = !result.error && result.checks.length > 0 && result.checks.every((c) => c.ok);
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "hub-float.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(`${result.pass ? "PASS" : "FAIL"} ${result.checks.filter((c) => c.ok).length}/${result.checks.length}  docs/m4/hub-float.json`);
process.exit(result.pass ? 0 : 1);
