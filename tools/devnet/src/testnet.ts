/**
 * A hub and a streamer's node on the public CKB testnet, both on this machine.
 *
 *   init     keys and configs for the two nodes in .testnet/ (what is already there is kept)
 *   status   what each node's address holds on the chain, whether it is running, and its channels
 *   fund-treasury [CKB]   moves test CKB (default 2,000) from the test viewer wallet to the treasury,
 *            so the treasury needs no faucet claim of its own
 *   split-hub [cells] [CKB each]   splits the hub's wallet into cells (default 10 of 500 CKB), so it
 *            can fund that many viewers' channels at once (spike 7); refuses while an open is in flight
 *
 * The two nodes talk only to each other and to viewers: the hub has no bootnodes, so nothing here
 * is announced to the public Fiber testnet. Their CKB comes from the faucet (https://faucet.nervos.org).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { type Hex, ccc, lockArgsFromPrivateKey, randomPrivateKey, secp256k1Lock, waitCommitted } from "@crowdcue/ckb";
import { FiberRpc, fromHex } from "@crowdcue/fiber-rpc";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DIR = resolve(ROOT, process.env.CROWDCUE_DEVNET ?? ".testnet");
if (/\.devnet(-|$)/.test(DIR)) throw new Error(`${DIR} is a devnet directory; the testnet nodes live in .testnet (unset CROWDCUE_DEVNET)`);
const CKB_RPC = process.env.CROWDCUE_CKB_RPC ?? "https://testnet.ckbapp.dev/";
/** fnn's official testnet config, as the Railway streamer node uses it: the source of the contract cells. */
const OFFICIAL = join(ROOT, "infra/railway/fnn/config.yml");
const FAUCET = "https://faucet.nervos.org";
const CKB = 100_000_000n;

export const NODES = {
  hub: { p2p: 8545, rpc: 21915, needs: 700n * CKB, why: "its side of the channel to the streamer (500 CKB) and 100 CKB for each viewer's channel" },
  streamer: { p2p: 8546, rpc: 21916, needs: 200n * CKB, why: "the 100 CKB deposit on the hub's channel, and change" },
} as const;
type Role = keyof typeof NODES;
const ROLES = Object.keys(NODES) as Role[];
/** A wallet key for trying the pay page: the demo's viewer link carries it, so the browser wallet starts funded. */
const VIEWER = { needs: 400n * CKB, why: "opening a channel (100 CKB deposit plus what it brings to spend)" };
/**
 * The relay's treasury, which funds new viewers' channels (`pnpm e2e:onboarding`, and the demo's new
 * viewers). Each funding slot keeps 363 CKB for a 300 CKB channel; the relay's default is 2 slots here.
 */
const TREASURY = { needs: 800n * CKB, why: "two funding slots of 363 CKB, and their top-ups" };
type Keys = Record<Role | "viewer", { privateKey: Hex; args: Hex; address: string }> & { treasury?: { privateKey: Hex; args: Hex; address: string } };

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const writeJson = (p: string, v: unknown, mode?: number) => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`, mode ? { mode } : {});
const ckb = (shannons: bigint) => {
  const frac = (shannons % CKB).toString().padStart(8, "0").replace(/0+$/, "");
  return `${(shannons / CKB).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
};

const address = (args: Hex) => ccc.Address.fromScript(secp256k1Lock(args), new ccc.ClientPublicTestnet()).toString();

/** The capacity of every live cell under a lock, from the node's indexer. */
async function onChain(args: Hex): Promise<bigint> {
  const lock = secp256k1Lock(args);
  const res = await fetch(CKB_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params: [{ script: { code_hash: lock.codeHash, hash_type: lock.hashType, args: lock.args }, script_type: "lock" }] }),
  });
  const j = (await res.json()) as { result?: { capacity: string } | null; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result ? BigInt(j.result.capacity) : 0n;
}

function init(): void {
  mkdirSync(join(DIR, "logs"), { recursive: true });
  const keysFile = join(DIR, "keys.json");
  const keys: Partial<Keys> = existsSync(keysFile) ? readJson<Keys>(keysFile) : {};

  // The contract cells come from the official config. Read as plain strings (failsafe), so 0x hashes stay as written.
  const official = parseDocument(readFileSync(OFFICIAL, "utf8"), { schema: "failsafe" });
  const scripts = official.getIn(["fiber", "scripts"]);
  if (!scripts) throw new Error(`${OFFICIAL} has no fiber.scripts`);

  for (const role of ROLES) {
    const n = NODES[role];
    const dir = join(DIR, "nodes", role);
    if (!keys[role]) {
      if (existsSync(join(dir, "ckb", "key"))) throw new Error(`${dir} has a key but ${keysFile} doesn't list it; move ${dir} away or restore keys.json`);
      const privateKey = randomPrivateKey();
      const args = lockArgsFromPrivateKey(privateKey);
      keys[role] = { privateKey, args, address: address(args) };
      mkdirSync(join(dir, "ckb"), { recursive: true });
      // fnn encrypts this file in place on its first start, with the password beside it.
      writeFileSync(join(dir, "ckb", "key"), privateKey.slice(2), { mode: 0o600 });
      writeFileSync(join(dir, "password"), `${randomPrivateKey().slice(2, 34)}\n`, { mode: 0o600 });
      console.log(`${role}: new key, address ${keys[role]!.address}`);
    } else console.log(`${role}: keeping its key, address ${keys[role]!.address}`);

    const doc = parseDocument("{}", { schema: "failsafe" });
    doc.setIn(["fiber"], doc.createNode({}));
    const fiber: Record<string, unknown> = {
      chain: "testnet",
      listening_addr: `/ip4/127.0.0.1/tcp/${n.p2p}`,
      // Reachable only from this machine, and announced only to the peers that connect here.
      announced_addrs: [`/ip4/127.0.0.1/tcp/${n.p2p}`],
      announce_private_addr: "true",
      auto_announce_node: "true",
      announced_node_name: `crowdcue-${role}`,
      bootnode_addrs: [],
      store_sync_writes: "true",
      // Channels are accepted by the relay (hub) and the cue agent (streamer), never by default.
      auto_accept_channel_ckb_funding_amount: "0",
    };
    for (const [k, v] of Object.entries(fiber)) doc.setIn(["fiber", k], doc.createNode(v));
    doc.setIn(["fiber", "scripts"], scripts);
    doc.setIn(["rpc"], doc.createNode({ listening_addr: `127.0.0.1:${n.rpc}`, enabled_modules: ["channel", "payment", "graph", "info", "invoice", "peer", "pubsub", "watchtower"] }));
    doc.setIn(["ckb"], doc.createNode({ rpc_url: CKB_RPC, udt_whitelist: [] }));
    doc.setIn(["services"], doc.createNode(["fiber", "rpc", "ckb"]));
    writeFileSync(join(dir, "config.yml"), doc.toString({ lineWidth: 0 }));
  }
  if (!keys.viewer) {
    const privateKey = randomPrivateKey();
    const args = lockArgsFromPrivateKey(privateKey);
    keys.viewer = { privateKey, args, address: address(args) };
    console.log(`viewer: new test wallet key, address ${keys.viewer.address}`);
  } else console.log(`viewer: keeping the test wallet key, address ${keys.viewer.address}`);
  if (!keys.treasury) {
    const privateKey = randomPrivateKey();
    const args = lockArgsFromPrivateKey(privateKey);
    keys.treasury = { privateKey, args, address: address(args) };
    console.log(`treasury: new key, address ${keys.treasury.address}`);
  } else console.log(`treasury: keeping its key, address ${keys.treasury.address}`);
  writeJson(keysFile, keys, 0o600);

  // What the relay, the cue agent and a viewer's browser node need to know (tools/e2e reads it).
  writeJson(join(DIR, "deployment.json"), {
    chain: "testnet",
    ckbRpcUrl: CKB_RPC,
    fiberScripts: (scripts as { toJSON(): unknown }).toJSON(),
    udtWhitelist: [],
    nodes: Object.fromEntries(ROLES.map((r) => [r, { p2p: NODES[r].p2p, rpc: NODES[r].rpc }])),
  });
  console.log(`wrote configs for ${ROLES.join(" and ")} in ${DIR}`);
}

async function status(): Promise<void> {
  const keysFile = join(DIR, "keys.json");
  if (!existsSync(keysFile)) {
    console.error("No testnet nodes yet. Create them first: pnpm testnet:init");
    process.exit(2);
  }
  const keys = readJson<Keys>(keysFile);
  let short = false;
  for (const role of ROLES) {
    const n = NODES[role];
    const k = keys[role];
    const rpc = new FiberRpc(`http://127.0.0.1:${n.rpc}`);
    const info = await rpc.nodeInfo().catch(() => null);
    const channels = info ? await rpc.listChannels().catch(() => []) : [];
    const pending = info ? await rpc.listChannels({ only_pending: true }).catch(() => []) : [];
    const have = await onChain(k.args).catch((e) => `unknown (${e instanceof Error ? e.message : e})`);
    console.log(`${role}`);
    console.log(`  node      ${info ? `running, key ${info.pubkey.slice(0, 16)}…` : "not running (pnpm testnet:start)"}`);
    console.log(`  address   ${k.address}`);
    console.log(`  on chain  ${typeof have === "bigint" ? `${ckb(have)} CKB` : have}`);
    for (const c of channels) {
      if (c.state.state_name === "Closed") continue;
      console.log(`  channel   ${c.state.state_name} with ${c.pubkey.slice(0, 12)}…  ours ${ckb(fromHex(c.local_balance))} CKB, theirs ${ckb(fromHex(c.remote_balance))} CKB`);
    }
    const opening = pending.filter((c) => c.state.state_name !== "Closed" && c.state.state_name !== "ChannelReady");
    if (opening.length) console.log(`  opening   ${opening.length} channel${opening.length === 1 ? "" : "s"} waiting for the chain`);
    // Money already in channels counts: a node that opened its channels needs little on the chain.
    const inChannels = channels.filter((c) => c.state.state_name === "ChannelReady").length + opening.length;
    if (typeof have === "bigint" && have < n.needs && inChannels === 0) {
      short = true;
      console.log(`  NEEDS     about ${ckb(n.needs)} CKB for ${n.why}.`);
      console.log(`            Paste the address above into ${FAUCET} and claim 10,000 test CKB.`);
    }
  }
  if (keys.viewer) {
    const have = await onChain(keys.viewer.args).catch((e) => `unknown (${e instanceof Error ? e.message : e})`);
    console.log("viewer (a test wallet for the pay page; its channel shows on the page)");
    console.log(`  address   ${keys.viewer.address}`);
    console.log(`  on chain  ${typeof have === "bigint" ? `${ckb(have)} CKB` : have}`);
    if (typeof have === "bigint" && have < VIEWER.needs) {
      console.log(`  NOTE      below ${ckb(VIEWER.needs)} CKB. If this wallet has no channel yet, it needs that much for ${VIEWER.why}:`);
      console.log(`            paste the address above into ${FAUCET} and claim 10,000 test CKB.`);
    }
  }
  if (keys.treasury) {
    const have = await onChain(keys.treasury.args).catch((e) => `unknown (${e instanceof Error ? e.message : e})`);
    console.log("treasury (funds new viewers' channels; only the onboarding run and the demo's new viewers use it)");
    console.log(`  address   ${keys.treasury.address}`);
    console.log(`  on chain  ${typeof have === "bigint" ? `${ckb(have)} CKB` : have}`);
    if (typeof have === "bigint" && have < TREASURY.needs) {
      console.log(`  NOTE      below ${ckb(TREASURY.needs)} CKB, which it needs for ${TREASURY.why}:`);
      console.log("            run `pnpm testnet:fund-treasury` to move 2,000 test CKB from the test viewer wallet,");
      console.log(`            or paste the address above into ${FAUCET} and claim 10,000 test CKB.`);
    }
  }
  if (!short) console.log("\nBoth nodes have what they need.");
}

/** Test CKB from the test viewer wallet to the treasury: both are this machine's own test keys. */
async function fundTreasury(amountCkb: bigint): Promise<void> {
  const keys = readJson<Keys>(join(DIR, "keys.json"));
  if (!keys.treasury) throw new Error("there is no treasury key yet: run  pnpm testnet:init  first (it keeps the nodes' keys)");
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC });
  const from = new ccc.SignerCkbPrivateKey(client, keys.viewer.privateKey);
  const tx = ccc.Transaction.from({ outputs: [{ lock: secp256k1Lock(keys.treasury.args), capacity: amountCkb * CKB }] });
  await tx.completeInputsByCapacity(from);
  await tx.completeFeeBy(from, 1000);
  const txHash = (await from.sendTransaction(tx)) as Hex;
  console.log(`sent ${ckb(amountCkb * CKB)} test CKB from the viewer wallet to the treasury: ${txHash}`);
  await waitCommitted(client, txHash, 5 * 60_000);
  console.log(`committed. The treasury now holds ${ckb(await onChain(keys.treasury.args))} CKB.`);
}

/**
 * The hub's wallet as `cells` cells of `each` CKB, plus the change. fnn spends the same cells, so
 * this refuses while the hub has a channel open in flight; it then has nothing of its own pending.
 */
async function splitHub(cells: number, each: bigint): Promise<void> {
  const keys = readJson<Keys>(join(DIR, "keys.json"));
  const hub = new FiberRpc(`http://127.0.0.1:${NODES.hub.rpc}`);
  const pending = (await hub.listChannels({ only_pending: true })).filter((c) => c.state.state_name !== "Closed");
  if (pending.length) throw new Error(`the hub has ${pending.length} channel(s) opening; try again when they are ready`);
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC });
  const signer = new ccc.SignerCkbPrivateKey(client, keys.hub.privateKey);
  const lock = secp256k1Lock(keys.hub.args);
  const tx = ccc.Transaction.from({ outputs: Array.from({ length: cells }, () => ({ lock, capacity: each * CKB })) });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, 1000);
  const txHash = (await signer.sendTransaction(tx)) as Hex;
  console.log(`splitting the hub's wallet into ${cells} cells of ${ckb(each * CKB)} CKB: ${txHash}`);
  await waitCommitted(client, txHash, 5 * 60_000);
  console.log("committed.");
}

const cmd = process.argv[2];
if (cmd === "init") init();
else if (cmd === "status") await status();
else if (cmd === "fund-treasury") await fundTreasury(BigInt(process.argv[3] ?? "2000"));
else if (cmd === "split-hub") await splitHub(Number(process.argv[3] ?? "10"), BigInt(process.argv[4] ?? "500"));
else {
  console.error("usage: testnet.ts init|status|fund-treasury [CKB]|split-hub [cells] [CKB each]");
  process.exit(2);
}
