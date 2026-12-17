/**
 * Crowdcue local devnet, browser-capable.
 *
 * Fiber's own e2e chain puts the Fiber contracts in genesis as `file = ...` system cells. The
 * fiber-js (WASM) node can only take a chain spec as a raw string, so it can't load that genesis.
 * This devnet keeps genesis to CKB's bundled cells plus issued cells, deploys the contracts in a
 * normal transaction, and points every node (native and browser) at them with `fiber.scripts`.
 *
 *   genesis  keys + chain spec + ckb node dir           (ckb not running)
 *   deploy   contracts + test-USD xUDT + node configs  (ckb running, blocks being generated)
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import {
  type Hex,
  ccc,
  deployCodeCells,
  devClient,
  lockArgsFromPrivateKey,
  mintXudt,
  randomPrivateKey,
  secp256k1Lock,
  waitCommitted,
  xudtType,
} from "@crowdcue/ckb";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/**
 * A second, independent devnet runs beside the first with CROWDCUE_DEVNET=.devnet-b and
 * CROWDCUE_PORT_SHIFT=100 (every port moves up by the shift). Defaults are the original devnet.
 */
const DEVNET = resolve(ROOT, process.env.CROWDCUE_DEVNET ?? ".devnet");
const SHIFT = Number(process.env.CROWDCUE_PORT_SHIFT ?? 0);
if (!Number.isInteger(SHIFT) || SHIFT < 0) throw new Error(`bad CROWDCUE_PORT_SHIFT ${process.env.CROWDCUE_PORT_SHIFT}`);
const CHAIN = join(DEVNET, "chain");
const SPEC = join(CHAIN, "specs", "dev.toml");
const VENDOR_DEPLOY = join(ROOT, "vendor/fiber/tests/deploy");
const CKB_RPC_PORT = 8114 + SHIFT;
const CKB_P2P_PORT = 8115 + SHIFT;
const CKB_RPC = `http://127.0.0.1:${CKB_RPC_PORT}`;

/** Native fnn nodes. W is the operator watchtower that browser viewers register with. */
export const NODES = {
  viewer: { p2p: 8344 + SHIFT, rpc: 21714 + SHIFT, acceptsChannels: true },
  hub: { p2p: 8345 + SHIFT, rpc: 21715 + SHIFT, acceptsChannels: false },
  streamer: { p2p: 8346 + SHIFT, rpc: 21716 + SHIFT, acceptsChannels: false },
  watchtower: { p2p: 8347 + SHIFT, rpc: 21717 + SHIFT, acceptsChannels: false },
} as const;
type NodeRole = keyof typeof NODES;
const KEY_ROLES = ["deployer", "treasury", "viewer", "hub", "streamer", "watchtower", "browser1", "browser2", "browser3", "browser4"] as const;
type KeyRole = (typeof KEY_ROLES)[number];
type Keys = Record<KeyRole, { privateKey: Hex; args: Hex }>;

const CAPACITY_CKB: Record<KeyRole, bigint> = {
  deployer: 10_000_000n,
  treasury: 5_000_000n,
  viewer: 1_000_000n,
  hub: 1_000_000n,
  streamer: 1_000_000n,
  watchtower: 100_000n,
  browser1: 100_000n,
  browser2: 100_000n,
  browser3: 100_000n,
  browser4: 100_000n,
};
const CONTRACTS = ["auth", "funding-lock", "commitment-lock", "simple_udt", "xudt_rce", "always_success"] as const;
/**
 * test-USD has 6 decimals, as USDC does: a $0.10 effect is 100,000 units, and the hub's 5% fee on it
 * is exactly 5,000. (Fiber rounds a fee up to a whole unit, so at 2 decimals that fee would be a
 * whole cent: 10%.) Each holder gets $1,000,000.
 */
const TEST_USD_DECIMALS = 6;
const SECP256K1_CODE_HASH = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";
const TEST_USD_PER_HOLDER = 1_000_000_000_000n;
const TEST_USD_HOLDERS = ["viewer", "hub", "streamer", "browser1", "browser2", "browser3", "browser4", "treasury"] as const;

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const writeJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2) + "\n");
const capacityToml = (ckb: bigint) => `${ckb.toString().replace(/\B(?=(\d{3})+(?!\d))/g, "_")}_0000_0000`;

// ---------------------------------------------------------------------------------------------
function genesis() {
  if (existsSync(CHAIN)) throw new Error(`${CHAIN} exists; run infra/devnet/init.sh (it wipes .devnet first)`);
  mkdirSync(join(CHAIN, "specs"), { recursive: true });
  const keys = Object.fromEntries(
    KEY_ROLES.map((r) => {
      const privateKey = randomPrivateKey();
      return [r, { privateKey, args: lockArgsFromPrivateKey(privateKey) }];
    }),
  ) as Keys;
  writeJson(join(DEVNET, "keys.json"), keys);

  // Spec: Fiber's dev params (1 s blocks on demand, epoch length 10, cellbase maturity 0) with
  // only bundled system cells. Issued cells follow the 4 system cells, so genesis tx0 outputs 5..8
  // exist (fnn's dev-chain path reads them before our `fiber.scripts` overrides replace them).
  const vendorSpec = readFileSync(join(VENDOR_DEPLOY, "node-data/specs/dev.toml"), "utf8");
  const params = vendorSpec.slice(vendorSpec.indexOf("[params]"));
  const issued = KEY_ROLES.map(
    (r) => `[[genesis.issued_cells]]
capacity = ${capacityToml(CAPACITY_CKB[r])}
lock.code_hash = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8"
lock.args = "${keys[r].args}"
lock.hash_type = "type"
`,
  ).join("\n");
  const spec = `name = "crowdcue_dev"

[genesis]
version = 0
parent_hash = "0x0000000000000000000000000000000000000000000000000000000000000000"
timestamp = 0
compact_target = 0x20010000
uncles_hash = "0x0000000000000000000000000000000000000000000000000000000000000000"
nonce = "0x0"

[genesis.genesis_cell]
message = "crowdcue_dev"

[genesis.genesis_cell.lock]
code_hash = "0x0000000000000000000000000000000000000000000000000000000000000000"
args = "0x"
hash_type = "data"

[[genesis.system_cells]]
file = { bundled = "specs/cells/secp256k1_blake160_sighash_all" }
create_type_id = true
capacity = 100_000_0000_0000

[[genesis.system_cells]]
file = { bundled = "specs/cells/dao" }
create_type_id = true
capacity = 16_000_0000_0000

[[genesis.system_cells]]
file = { bundled = "specs/cells/secp256k1_data" }
create_type_id = false
capacity = 1_048_617_0000_0000

[[genesis.system_cells]]
file = { bundled = "specs/cells/secp256k1_blake160_multisig_all" }
create_type_id = true
capacity = 100_000_0000_0000

[genesis.system_cells_lock]
code_hash = "0x0000000000000000000000000000000000000000000000000000000000000000"
args = "0x"
hash_type = "data"

[[genesis.dep_groups]]
name = "secp256k1_blake160_sighash_all"
files = [
  { bundled = "specs/cells/secp256k1_data" },
  { bundled = "specs/cells/secp256k1_blake160_sighash_all" },
]

[[genesis.dep_groups]]
name = "secp256k1_blake160_multisig_all"
files = [
  { bundled = "specs/cells/secp256k1_data" },
  { bundled = "specs/cells/secp256k1_blake160_multisig_all" },
]

[genesis.bootstrap_lock]
code_hash = "0x0000000000000000000000000000000000000000000000000000000000000000"
args = "0x"
hash_type = "type"

${issued}
${params}`;
  writeFileSync(SPEC, spec);

  // ckb.toml from Fiber's harness (IntegrationTest RPC, port 8114); block rewards to the deployer.
  const vendorToml = readFileSync(join(VENDOR_DEPLOY, "node-data/ckb.toml"), "utf8");
  if (!vendorToml.includes('listen_address = "127.0.0.1:8114"') || !vendorToml.includes("/tcp/8115")) throw new Error("vendor ckb.toml ports moved");
  const ckbToml = vendorToml
    .replace(/(\[block_assembler\][\s\S]*?args = )"0x[0-9a-f]*"/, `$1"${keys.deployer.args}"`)
    .replace('listen_address = "127.0.0.1:8114"', `listen_address = "127.0.0.1:${CKB_RPC_PORT}"`)
    .replace("/tcp/8115", `/tcp/${CKB_P2P_PORT}`);
  writeFileSync(join(CHAIN, "ckb.toml"), ckbToml);
  copyFileSync(join(VENDOR_DEPLOY, "node-data/default.db-options"), join(CHAIN, "default.db-options"));
  console.log(`genesis: ${KEY_ROLES.length} funded keys, spec ${SPEC}`);
}

// ---------------------------------------------------------------------------------------------
async function deploy() {
  const keys = readJson<Keys>(join(DEVNET, "keys.json"));
  const bootstrap = devClient(CKB_RPC, { secp256k1DepGroupTxHash: await depGroupTxHash() });
  const deployer = new ccc.SignerCkbPrivateKey(bootstrap, keys.deployer.privateKey);

  const { txHash: codeTx, cells } = await deployCodeCells(
    deployer,
    CONTRACTS.map((name) => ({ name, data: new Uint8Array(readFileSync(join(VENDOR_DEPLOY, "contracts", name))) })),
  );
  await waitCommitted(bootstrap, codeTx);
  const code = Object.fromEntries(cells.map((c) => [c.name, c])) as Record<(typeof CONTRACTS)[number], (typeof cells)[number]>;
  console.log(`deploy: contracts in ${codeTx}`);

  // test-USD: xUDT, 32-byte args = treasury lock hash, no flags.
  const xudtInfo = { codeHash: code.xudt_rce.dataHash, hashType: "data2" as const, outPoint: code.xudt_rce.outPoint };
  const client = devClient(CKB_RPC, { secp256k1DepGroupTxHash: await depGroupTxHash(), xudt: xudtInfo });
  const treasury = new ccc.SignerCkbPrivateKey(client, keys.treasury.privateKey);
  const testUsd = xudtType(xudtInfo.codeHash, xudtInfo.hashType, secp256k1Lock(keys.treasury.args));
  const holders: KeyRole[] = [...TEST_USD_HOLDERS];
  const mintTx = await mintXudt(treasury, testUsd, { outPoint: xudtInfo.outPoint }, holders.map((r) => ({ lock: secp256k1Lock(keys[r].args), amount: TEST_USD_PER_HOLDER })));
  await waitCommitted(client, mintTx);
  console.log(`deploy: test-USD minted to ${holders.length} holders in ${mintTx}`);

  const jsonCellDep = (o: { txHash: Hex; index: number }) => ({ out_point: { tx_hash: o.txHash, index: `0x${o.index.toString(16)}` }, dep_type: "code" });
  const fiberScripts = [
    { name: "CkbAuth", script: { code_hash: code.auth.dataHash, hash_type: "data2", args: "0x" }, cell_deps: [{ cell_dep: jsonCellDep(code.auth.outPoint) }] },
    {
      name: "FundingLock",
      script: { code_hash: code["funding-lock"].dataHash, hash_type: "data2", args: "0x" },
      cell_deps: [{ cell_dep: jsonCellDep(code["funding-lock"].outPoint) }, { cell_dep: jsonCellDep(code.auth.outPoint) }],
    },
    {
      name: "CommitmentLock",
      script: { code_hash: code["commitment-lock"].dataHash, hash_type: "data2", args: "0x" },
      cell_deps: [{ cell_dep: jsonCellDep(code["commitment-lock"].outPoint) }, { cell_dep: jsonCellDep(code.auth.outPoint) }],
    },
    { name: "SimpleUDT", script: { code_hash: code.simple_udt.dataHash, hash_type: "data2", args: "0x" }, cell_deps: [{ cell_dep: jsonCellDep(code.simple_udt.outPoint) }] },
  ];
  const udtWhitelist = (autoAccept?: number) => [
    {
      name: "XUDT",
      script: { code_hash: xudtInfo.codeHash, hash_type: "Data2", args: "0x.*" },
      cell_deps: [{ cell_dep: jsonCellDep(xudtInfo.outPoint), type_id: null }],
      ...(autoAccept === undefined ? {} : { auto_accept_amount: autoAccept }),
    },
  ];

  for (const role of Object.keys(NODES) as NodeRole[]) {
    const n = NODES[role];
    const dir = join(DEVNET, "nodes", role);
    mkdirSync(join(dir, "ckb"), { recursive: true });
    writeFileSync(join(dir, "ckb", "key"), keys[role].privateKey.slice(2), { mode: 0o600 });
    writeFileSync(join(dir, "password"), `password-${role}\n`, { mode: 0o600 });
    const config = {
      fiber: {
        chain: SPEC,
        auto_announce_node: true,
        announce_private_addr: true,
        watchtower_check_interval_seconds: 1,
        gossip_store_maintenance_interval_ms: 1000,
        gossip_network_maintenance_interval_ms: 1000,
        listening_addr: `/ip4/127.0.0.1/tcp/${n.p2p}`,
        announced_addrs: [`/ip4/127.0.0.1/tcp/${n.p2p}`],
        announced_node_name: `crowdcue-${role}`,
        ...(n.acceptsChannels ? {} : { auto_accept_channel_ckb_funding_amount: 0 }),
        scripts: fiberScripts,
      },
      rpc: { listening_addr: `127.0.0.1:${n.rpc}`, enabled_modules: ["channel", "payment", "graph", "info", "invoice", "peer", "pubsub", "watchtower"] },
      ckb: { rpc_url: CKB_RPC, tx_tracing_polling_interval_ms: 300, udt_whitelist: udtWhitelist(n.acceptsChannels ? 1000 : undefined) },
      services: ["fiber", "rpc", "ckb"],
    };
    writeFileSync(join(dir, "config.yml"), stringify(config, { lineWidth: 0 }));
  }

  const deployment = {
    ckbRpcUrl: CKB_RPC,
    spec: SPEC,
    secp256k1DepGroup: { txHash: await depGroupTxHash(), index: 0 },
    contracts: code,
    testUsd: { script: { codeHash: testUsd.codeHash, hashType: testUsd.hashType, args: testUsd.args }, cellDep: xudtInfo.outPoint, issuer: "treasury", perHolder: TEST_USD_PER_HOLDER, decimals: TEST_USD_DECIMALS },
    fiberScripts,
    udtWhitelist: udtWhitelist(),
    nodes: NODES,
  };
  writeJson(join(DEVNET, "deployment.json"), deployment);
  // Kept for the spike scripts (devnet.ts udtScript()).
  writeJson(join(DEVNET, "udt.json"), { XUDT: { code_hash: testUsd.codeHash, hash_type: "data2", args: testUsd.args } });
  console.log(`deploy: wrote deployment.json, udt.json and node configs in ${DEVNET} for`, Object.keys(NODES).join(", "));
}

async function depGroupTxHash(): Promise<Hex> {
  const res = await fetch(CKB_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_block_by_number", params: ["0x0"] }),
  });
  const j = (await res.json()) as { result: { transactions: Array<{ hash: Hex }> } };
  const h = j.result.transactions[1]?.hash;
  if (!h) throw new Error("genesis has no dep-group transaction");
  return h;
}

/** A holder's test-USD on L1, in units. */
async function testUsdOf(args: string, type: { codeHash: string; hashType: string; args: string }): Promise<bigint> {
  let total = 0n;
  let cursor: string | null = null;
  for (;;) {
    const res = await fetch(CKB_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "get_cells",
        params: [{ script: { code_hash: SECP256K1_CODE_HASH, hash_type: "type", args }, script_type: "lock", filter: { script: { code_hash: type.codeHash, hash_type: type.hashType, args: type.args } } }, "asc", "0x64", cursor],
      }),
    });
    const j = (await res.json()) as { result: { objects: Array<{ output_data: string }>; last_cursor: string } };
    for (const c of j.result.objects) {
      const bytes = Buffer.from(c.output_data.slice(2, 34), "hex");
      let v = 0n;
      for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]!);
      total += v;
    }
    if (j.result.objects.length < 100) return total;
    cursor = j.result.last_cursor;
  }
}

/**
 * Tops every holder up to $1,000,000 of test-USD on a devnet that is already running, and records
 * the token's decimals. A devnet made before test-USD had 6 decimals holds 100,000,000 units each
 * ($100 at 6 decimals); this brings it to what a fresh one has, without starting over.
 */
async function mintUsd(): Promise<void> {
  const keys = readJson<Keys>(join(DEVNET, "keys.json"));
  const dep = readJson<{ testUsd: { script: { codeHash: Hex; hashType: "data2"; args: Hex }; cellDep: { txHash: Hex; index: number }; perHolder: string; decimals?: number } }>(join(DEVNET, "deployment.json"));
  const t = dep.testUsd;
  const client = devClient(CKB_RPC, { secp256k1DepGroupTxHash: await depGroupTxHash(), xudt: { codeHash: t.script.codeHash, hashType: t.script.hashType, outPoint: t.cellDep } });
  const treasury = new ccc.SignerCkbPrivateKey(client, keys.treasury.privateKey);
  const owed: Array<{ lock: ReturnType<typeof secp256k1Lock>; amount: bigint; role: string }> = [];
  for (const role of TEST_USD_HOLDERS) {
    const has = await testUsdOf(keys[role].args, t.script);
    if (has < TEST_USD_PER_HOLDER) owed.push({ lock: secp256k1Lock(keys[role].args), amount: TEST_USD_PER_HOLDER - has, role });
  }
  if (owed.length) {
    const tx = await mintXudt(treasury, ccc.Script.from({ codeHash: t.script.codeHash, hashType: t.script.hashType, args: t.script.args }), { outPoint: t.cellDep }, owed);
    await waitCommitted(client, tx);
    console.log(`mint-usd: topped up ${owed.map((o) => o.role).join(", ")} in ${tx}`);
  } else console.log("mint-usd: every holder already has $1,000,000");
  writeJson(join(DEVNET, "deployment.json"), { ...readJson<Record<string, unknown>>(join(DEVNET, "deployment.json")), testUsd: { ...t, perHolder: TEST_USD_PER_HOLDER, decimals: TEST_USD_DECIMALS } });
}

const cmd = process.argv[2];
if (cmd === "genesis") genesis();
else if (cmd === "deploy") await deploy();
else if (cmd === "mint-usd") await mintUsd();
else {
  console.error("usage: devnet.ts genesis|deploy|mint-usd");
  process.exit(2);
}
