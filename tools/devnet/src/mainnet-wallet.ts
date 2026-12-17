/**
 * The mainnet deployment's node wallets (docs/m8/mainnet-stream.md), for the person who funds them.
 * The keys are read from .testnet/mainnet.env and never printed. Real CKB: nothing is sent unless
 * the command ends in --send; without it, the transaction is built and shown, not signed.
 *
 *   pnpm mainnet:wallet status                    what each node's wallet holds, on chain
 *   pnpm mainnet:wallet split [--send]            from the hub's wallet: 200 CKB to the streamer's,
 *                                                 200 to the watchtower's, and 4 cells of 200 to the
 *                                                 hub itself, so it can open that many viewer channels at once
 *   pnpm mainnet:wallet send <hub|streamer|watchtower> <ckb1 address> <CKB> [--send]
 *                                                 that much from the node's wallet to an address (from
 *                                                 its largest cell, so the hub keeps its 200 CKB ones),
 *                                                 e.g. to fund your own pay-page wallet
 *   pnpm mainnet:wallet sweep <hub|streamer|watchtower> <ckb1 address> [--send]
 *                                                 everything in that node's wallet to an address
 *                                                 (the plan's last step, once every channel is closed)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ccc } from "@crowdcue/ckb";

const ROOT = join(import.meta.dirname, "../../..");
const ENV = join(ROOT, ".testnet/mainnet.env");
const HUB_URL = "https://hub-production-4d8ee646.up.railway.app";
const CKB = 100_000_000n;
const FEE_RATE = 1000n; // shannons per 1,000 bytes

type Node = "hub" | "streamer" | "watchtower";
const KEY_NAMES: Record<Node, string> = { hub: "HUB_CKB_SECRET_KEY", streamer: "S_CKB_SECRET_KEY", watchtower: "W_CKB_SECRET_KEY" };

const client = new ccc.ClientPublicMainnet();
const args = process.argv.slice(2);
// macOS often turns a typed "--" into a dash ("—-send", "–send"): say so rather than quietly show a preview.
const dashed = args.find((a) => a !== "--send" && /^[-‐‑‒–—―]+send$/i.test(a));
if (dashed) {
  console.error(`"${dashed}" isn't --send: the hyphens became a dash. Type two plain hyphens: --send`);
  process.exit(2);
}
const send = args.includes("--send");
const [cmd, ...rest] = args.filter((a) => a !== "--send");

function keyOf(node: Node): string {
  const line = readFileSync(ENV, "utf8")
    .split("\n")
    .find((l) => l.startsWith(`${KEY_NAMES[node]}=`));
  if (!line) throw new Error(`${KEY_NAMES[node]} isn't in .testnet/mainnet.env`);
  const v = line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
  return v.startsWith("0x") ? v : `0x${v}`;
}

async function wallet(node: Node) {
  const signer = new ccc.SignerCkbPrivateKey(client, keyOf(node));
  const address = await signer.getRecommendedAddressObj();
  if (!address.toString().startsWith("ckb1")) throw new Error(`${node}: not a mainnet address`);
  return { node, signer, address: address.toString(), lock: address.script };
}

const ckbText = (shannons: bigint) => `${ccc.fixedPointToString(shannons)} CKB`;

async function holds(lock: ccc.Script) {
  let total = 0n;
  let cells = 0;
  for await (const c of client.findCellsOnChain({ script: lock, scriptType: "lock", scriptSearchMode: "exact" })) {
    if (c.cellOutput.type || c.outputData !== "0x") continue; // only plain CKB cells are spendable here
    total += c.cellOutput.capacity;
    cells++;
  }
  return { total, cells };
}

async function status() {
  for (const node of ["hub", "streamer", "watchtower"] as Node[]) {
    const w = await wallet(node);
    const h = await holds(w.lock);
    console.log(`${node.padEnd(10)} ${ckbText(h.total).padStart(18)} in ${h.cells} cell(s)   ${w.address}`);
  }
}

/** The hub must not be opening or accepting a channel: fnn spends the same cells. */
async function hubIsIdle() {
  const h = (await (await fetch(`${HUB_URL}/api/health`, { signal: AbortSignal.timeout(15_000) })).json()) as { hub?: { accepted?: number; streamerRefills?: number } };
  const streamer = (await (await fetch("https://streamer-production-859ef69a.up.railway.app/health", { signal: AbortSignal.timeout(15_000) })).json()) as { hub?: { ready?: number; opening?: number } };
  if ((streamer.hub?.opening ?? 0) > 0) throw new Error("the hub is opening its channel to the streamer right now; wait until it is ready, then run this again");
  return { accepted: h.hub?.accepted ?? 0, streamerChannels: streamer.hub?.ready ?? 0 };
}

async function finish(tx: ccc.Transaction, from: Awaited<ReturnType<typeof wallet>>, what: string) {
  await tx.completeInputsByCapacity(from.signer);
  await tx.completeFeeBy(from.signer, FEE_RATE);
  const inputs = await Promise.all(tx.inputs.map(async (i) => (await i.getCell(client)).cellOutput.capacity));
  const fee = inputs.reduce((a, b) => a + b, 0n) - tx.outputs.reduce((a, o) => a + o.capacity, 0n);
  console.log(`\n${what}\nFrom the ${from.node}'s wallet, ${from.address}:`);
  console.log(`  spends ${tx.inputs.length} cell(s), ${ckbText(inputs.reduce((a, b) => a + b, 0n))}`);
  for (const o of tx.outputs) {
    const to = ccc.Address.fromScript(o.lock, client).toString();
    console.log(`  ${ckbText(o.capacity).padStart(18)} → ${to}${to === from.address ? "  (back to itself)" : ""}`);
  }
  console.log(`  fee ${ckbText(fee)}`);
  if (fee > CKB / 100n) throw new Error(`the fee came out at ${ckbText(fee)}, which is too high: nothing was sent`);
  if (!send) {
    console.log("\nNothing was sent. Run the same command with --send to sign and send it.");
    return;
  }
  const hash = await from.signer.sendTransaction(tx);
  console.log(`\nSent: ${hash}\nhttps://explorer.nervos.org/transaction/${hash}\nWaiting for it to be committed…`);
  for (let i = 0; i < 60; i++) {
    const r = await client.getTransaction(hash);
    if (r?.status === "committed") {
      console.log("Committed.");
      return;
    }
    if (r?.status === "rejected") throw new Error(`the chain rejected it: ${r.reason ?? "no reason given"}`);
    await new Promise((res) => setTimeout(res, 5000));
  }
  console.log("Not committed after 5 minutes; check the explorer link.");
}

async function split() {
  const [hub, streamer, watchtower] = await Promise.all([wallet("hub"), wallet("streamer"), wallet("watchtower")]);
  const idle = await hubIsIdle();
  if (idle.streamerChannels > 0) console.log("Note: the hub's channel to the streamer is already open.");
  const viewerCells = 4;
  const tx = ccc.Transaction.from({
    outputs: [
      { lock: streamer.lock, capacity: 200n * CKB },
      { lock: watchtower.lock, capacity: 200n * CKB },
      ...Array.from({ length: viewerCells }, () => ({ lock: hub.lock, capacity: 200n * CKB })),
    ],
  });
  await finish(tx, hub, `200 CKB to the streamer, 200 to the watchtower, and ${viewerCells} cells of 200 CKB back to the hub (one per viewer channel it can open at once); the change goes back to the hub.`);
}

async function sendTo(node: Node, to: string, amountCkb: string) {
  if (!to?.startsWith("ckb1")) throw new Error("give a mainnet address (ckb1…) to send to");
  if (!/^\d+(\.\d{1,8})?$/.test(amountCkb ?? "")) throw new Error("give the amount in CKB, e.g. 300");
  const amount = ccc.fixedPointFrom(amountCkb);
  if (amount < 61n * CKB) throw new Error("a CKB cell holds at least 61 CKB: send 61 or more");
  if (amount > 1000n * CKB) throw new Error("this sends at most 1,000 CKB at a time");
  const from = await wallet(node);
  const target = await ccc.Address.fromString(to, client);
  if (node === "hub") await hubIsIdle();
  // Start from the node's largest plain cell, so the hub's 200 CKB cells stay for viewer channels.
  let largest: ccc.Cell | undefined;
  for await (const c of client.findCellsOnChain({ script: from.lock, scriptType: "lock", scriptSearchMode: "exact" })) {
    if (c.cellOutput.type || c.outputData !== "0x") continue;
    if (!largest || c.cellOutput.capacity > largest.cellOutput.capacity) largest = c;
  }
  if (!largest) throw new Error(`the ${node}'s wallet holds nothing`);
  const tx = ccc.Transaction.from({ inputs: [{ previousOutput: largest.outPoint }], outputs: [{ lock: target.script, capacity: amount }] });
  await finish(tx, from, `${ckbText(amount)} to ${to}; the change goes back to the ${node}.`);
}

async function sweep(node: Node, to: string) {
  if (!to?.startsWith("ckb1")) throw new Error("give a mainnet address (ckb1…) to send to");
  const from = await wallet(node);
  const target = await ccc.Address.fromString(to, client);
  if (node === "hub") await hubIsIdle();
  const tx = ccc.Transaction.from({ outputs: [] });
  await tx.completeInputsAll(from.signer);
  tx.addOutput({ lock: target.script });
  await tx.completeFeeChangeToOutput(from.signer, 0, FEE_RATE);
  const inputs = await Promise.all(tx.inputs.map(async (i) => (await i.getCell(client)).cellOutput.capacity));
  const fee = inputs.reduce((a, b) => a + b, 0n) - tx.outputs.reduce((a, o) => a + o.capacity, 0n);
  console.log(`\nEverything in the ${node}'s wallet to ${to}:\n  ${ckbText(tx.outputs[0]!.capacity)} in one cell, fee ${ckbText(fee)}`);
  if (fee > CKB / 100n) throw new Error(`the fee came out at ${ckbText(fee)}, which is too high: nothing was sent`);
  if (!send) {
    console.log("\nNothing was sent. Run the same command with --send to sign and send it.");
    return;
  }
  const hash = await from.signer.sendTransaction(tx);
  console.log(`\nSent: ${hash}\nhttps://explorer.nervos.org/transaction/${hash}`);
}

try {
  if (cmd === "status") await status();
  else if (cmd === "split") await split();
  else if (cmd === "send" && (rest[0] === "hub" || rest[0] === "streamer" || rest[0] === "watchtower")) await sendTo(rest[0], rest[1]!, rest[2]!);
  else if (cmd === "sweep" && (rest[0] === "hub" || rest[0] === "streamer" || rest[0] === "watchtower")) await sweep(rest[0], rest[1]!);
  else {
    console.error("usage: pnpm mainnet:wallet status | split [--send] | send <hub|streamer|watchtower> <ckb1 address> <CKB> [--send] | sweep <hub|streamer|watchtower> <ckb1 address> [--send]");
    process.exitCode = 2;
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  process.exit();
}
