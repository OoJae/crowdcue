/**
 * Puts test bots on the stage: a few viewer nodes on one load-test worker, each with a channel to
 * the hosted hub, pledging to the stage's open goals part of the way (stage-crowd.ts). Run once; the
 * worker keeps the nodes and channels on its volume and starts the bots again by itself when it
 * boots, if its CROWD_* variables are set (worker.ts).
 *
 *   pnpm --filter @crowdcue/loadgen exec tsx src/stage-bots.ts [--worker wan-us] [--bots 3] [--fill 0.6]
 *        [--every-s 40] [--channel-ckb 300] [--funders <keys file>] [--status] [--stop]
 *
 * Testnet only: the bots pay with test CKB, from the funder's wallet (.testnet/wan-funder.json if it
 * exists, else the local viewer wallet in .testnet/keys.json). The worker's URL and token come from
 * .testnet/wan.json (gitignored). Bots only ever pay the stage's demo streamer, which the pilot
 * report counts as the builder's (`--builder demo`), so they are never counted as users.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "@crowdcue/ckb";
import { RelayClient } from "@crowdcue/viewer";
import { ROOT } from "../../e2e/src/stack.ts";
import { type Chain, balanceOf, fund } from "./fund.ts";

const args = process.argv.slice(2);
const opt = (k: string, d: string) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : d;
};
const flag = (k: string) => args.includes(`--${k}`);

const CKB = 100_000_000n;
const RELAY = opt("relay", "https://hub-production-eded20a3.up.railway.app");
const SLUG = opt("slug", "demo");
const BOTS = Number(opt("bots", "3"));
const FILL = Number(opt("fill", "0.6"));
const EVERY_S = Number(opt("every-s", "40"));
const CHANNEL_CKB = BigInt(opt("channel-ckb", "300"));
const chain: Chain = { kind: "testnet", ckbRpcUrl: "https://testnet.ckbapp.dev/" };
const print = (s: string) => console.log(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const wan = JSON.parse(readFileSync(join(ROOT, ".testnet/wan.json"), "utf8")) as { workers: Record<string, { region: string; url: string; token: string }> };
const worker = wan.workers[opt("worker", "wan-us")];
if (!worker) throw new Error(`no worker "${opt("worker", "wan-us")}" in .testnet/wan.json (have: ${Object.keys(wan.workers).join(", ")})`);

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${worker!.url}${path}`, { method, headers: { authorization: `Bearer ${worker!.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const j = (await r.json().catch(() => null)) as T & { error?: string; message?: string };
  if (!r.ok && r.status !== 202) throw new Error(`${method} ${path}: ${r.status} ${j?.message ?? j?.error ?? ""}`);
  return j;
}
async function done<T>(start: { job: string }, timeoutMs = 900_000): Promise<T> {
  const by = Date.now() + timeoutMs;
  for (;;) {
    const j = await call<{ state: string; result?: T; error?: string }>("GET", `/jobs/${start.job}`);
    if (j.state === "done") return j.result as T;
    if (j.state === "failed") throw new Error(j.error);
    if (Date.now() > by) throw new Error("timed out");
    await sleep(3000);
  }
}

if (flag("status")) {
  print(JSON.stringify(await call("GET", "/crowd"), null, 1));
  process.exit(0);
}
if (flag("stop")) {
  print(JSON.stringify(await call("DELETE", "/crowd"), null, 1));
  process.exit(0);
}

print(`worker ${worker.region}: ${worker.url}`);
const health = await (await fetch(`${worker.url}/health`)).json();
print(`  health ${JSON.stringify(health)}`);

const info = await new RelayClient(RELAY).streamer(SLUG);
print(`stage streamer ${info.slug} (${info.name}) on ${RELAY}`);

type NodeView = { i: number; name: string; pubkey: string; args: Hex; walletCkb: number; ready: boolean; spendCkb: number };
const setup = await done<{ nodes: NodeView[] }>(await call("POST", "/setup", { count: BOTS, relayUrl: RELAY, hub: info.hub, slugs: [SLUG], epoch: Date.now() }));
for (const n of setup.nodes) print(`  bot ${n.i} ${n.name}: wallet ${n.walletCkb} CKB, channel ${n.ready ? `ready, ${n.spendCkb} CKB to spend` : "none"}`);

const need = setup.nodes.filter((n) => !n.ready || n.spendCkb < 50);
if (need.length) {
  const funderFile = opt("funders", existsSync(join(ROOT, ".testnet/wan-funder.json")) ? join(ROOT, ".testnet/wan-funder.json") : join(ROOT, ".testnet/keys.json"));
  const keys = JSON.parse(readFileSync(funderFile, "utf8")) as Record<string, { args: Hex; privateKey: Hex }>;
  const funder = funderFile.endsWith("keys.json") ? keys.viewer! : Object.values(keys)[0]!;
  const toFund = need.filter((n) => BigInt(n.walletCkb) < CHANNEL_CKB + 100n).map((n) => ({ args: n.args, amount: (CHANNEL_CKB + 200n) * CKB }));
  if (toFund.length) {
    const have = await balanceOf(chain, funder.args);
    const want = toFund.reduce((a, t) => a + t.amount, 0n);
    print(`funding ${toFund.length} bot wallets with ${want / CKB} test CKB (the funder holds ${have / CKB})`);
    if (have < want + 100n * CKB) throw new Error("the funder hasn't enough test CKB: top it up from the faucet");
    print(`  ${(await fund(chain, funder.privateKey, toFund)).join(", ")}`);
  }
  print(`opening ${need.length} channels of ${CHANNEL_CKB} CKB to the hub (the chain takes a few minutes)`);
  const opened = await done<{ nodes: NodeView[]; failed: Array<{ i: number; error: string }> }>(await call("POST", "/open", { channelCkb: Number(CHANNEL_CKB), minSpendCkb: 50, parallel: BOTS }));
  for (const n of opened.nodes) print(`  bot ${n.i}: ${n.ready ? `ready, ${n.spendCkb} CKB to spend` : "not ready"}`);
  if (opened.failed.length) print(`  failed: ${JSON.stringify(opened.failed)}`);
}

print(JSON.stringify(await call("POST", "/crowd", { slug: SLUG, bots: BOTS, fillTo: FILL, everyMs: EVERY_S * 1000 }), null, 1));
print(`\nOn the worker's service, set CROWD_RELAY_URL=${RELAY} CROWD_SLUG=${SLUG} CROWD_BOTS=${BOTS} CROWD_FILL=${FILL} CROWD_EVERY_S=${EVERY_S}, so the bots start again after a restart.`);
print(`On the stage, set CROWDCUE_STAGE_BOTS=${BOTS} and CROWDCUE_STAGE_BOTS_FILL=${FILL}, so its page says so.`);
process.exit(0);
