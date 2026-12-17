/**
 * Sends testnet CKB from one of the local testnet wallets (.testnet/keys.json) to lock args:
 *
 *   pnpm --filter @crowdcue/loadgen send --from viewer --to 0x<args>[,0x<args>…] --ckb 600
 *
 * For funding the hosted hub, watchtower and load-test nodes. Prints transaction hashes, never keys.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../e2e/src/stack.ts";
import { type Chain, balanceOf, fund } from "./fund.ts";

const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const from = opt("from");
const to = (opt("to") ?? "").split(",").filter(Boolean);
const ckb = opt("ckb");
if (!from || !to.length || !ckb || !/^\d+$/.test(ckb) || to.some((a) => !/^0x[0-9a-f]{40}$/.test(a))) {
  console.error("usage: send --from hub|streamer|viewer|treasury --to 0x<20-byte lock args>[,…] --ckb <whole CKB each>");
  process.exit(64);
}
const keys = JSON.parse(readFileSync(join(ROOT, ".testnet/keys.json"), "utf8")) as Record<string, { args: `0x${string}`; privateKey: `0x${string}` }>;
const wallet = keys[from];
if (!wallet) throw new Error(`no ${from} wallet in .testnet/keys.json`);
const chain: Chain = { kind: "testnet", ckbRpcUrl: "https://testnet.ckbapp.dev/" };
const amount = BigInt(ckb) * 100_000_000n;
const before = await balanceOf(chain, wallet.args);
const need = amount * BigInt(to.length) + 100_000_000n;
if (before < need) throw new Error(`${from} holds ${before / 100_000_000n} CKB, short of the ${need / 100_000_000n} this needs`);
const hashes = await fund(chain, wallet.privateKey, to.map((args) => ({ args: args as `0x${string}`, amount })));
for (const h of hashes) console.log(`committed ${h}`);
for (const args of new Set(to)) console.log(`${args}: ${(await balanceOf(chain, args as `0x${string}`)) / 100_000_000n} CKB`);
console.log(`${from} now holds ${(await balanceOf(chain, wallet.args)) / 100_000_000n} CKB`);
