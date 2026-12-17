#!/usr/bin/env node
// Writes the watch proxy's config file from the service's variables, at every start. Secrets stay in
// the environment, where the proxy reads them itself (services/watch-proxy/src/config.ts):
// CROWDCUE_WATCH_SECRET, shared with the relay, and CROWDCUE_WATCHTOWER_KEY, W's own CKB key, which
// the sweep signs with. With no key, there is no sweep: W keeps what it settles until the operator
// returns it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const dir = env.CROWDCUE_DATA_DIR || "/data/watch";
const ckb = env.CKB_RPC_URL || "https://testnet.ckbapp.dev/";
const network = env.CROWDCUE_NETWORK || "testnet";
// fnn's contracts on each chain (fnn-testnet.yml, fnn-mainnet.yml).
const CONTRACTS = {
  testnet: { commitmentLockCodeHash: "0x740dee83f87c6f309824d8fd3fbdd3c8380ee6fc9acc90b1a748438afcdf81d8", fundingLockCodeHash: "0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c" },
  mainnet: { commitmentLockCodeHash: "0x2d45c4d3ed3e942f1945386ee82a5d1b7e4bb16d7fe1ab015421174ab747406c", fundingLockCodeHash: "0xe45b1f8f21bff23137035a3ab751d75b36a981deec3e7820194b9c042967f4f1" },
};
if (!CONTRACTS[network]) throw new Error(`CROWDCUE_NETWORK is testnet or mainnet, not ${network}`);
mkdirSync(dir, { recursive: true });

/** The block W was set up in: where the sweep starts looking. Kept from the first boot. */
async function fromBlock() {
  const file = join(dir, "from-block");
  if (existsSync(file)) return Number(readFileSync(file, "utf8").trim());
  const res = await fetch(ckb, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_tip_block_number", params: [] }) });
  const tip = Number(BigInt((await res.json()).result));
  writeFileSync(file, `${tip}\n`);
  return tip;
}

const config = {
  host: "0.0.0.0",
  dataDir: dir,
  watchtowerRpcUrl: "http://127.0.0.1:8227",
  ...(env.CROWDCUE_WATCHTOWER_KEY
    ? {
        sweep: {
          chain: network,
          ckbRpcUrl: ckb,
          ...CONTRACTS[network],
          fromBlock: await fromBlock(),
        },
      }
    : {}),
};
writeFileSync(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
console.log(`crowdcue-watchtower: proxy config written for ${network} (sweep-back ${config.sweep ? `on, from block ${config.sweep.fromBlock}` : "off: set CROWDCUE_WATCHTOWER_KEY"})`);
