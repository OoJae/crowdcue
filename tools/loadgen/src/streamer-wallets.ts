/**
 * The load streamers' own node wallets and their open channels from the hub, from each agent's
 * studio (GET cashout) and the chain. Read-only.
 *
 *   pnpm --filter @crowdcue/loadgen exec tsx src/streamer-wallets.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ccc } from "@crowdcue/ckb";
import { ROOT } from "../../e2e/src/stack.ts";
import { balanceOf, clientFor, type Chain } from "./fund.ts";

const chain: Chain = { kind: "testnet", ckbRpcUrl: "https://testnet.ckbapp.dev/" };
const CKB = 100_000_000n;
const wan = JSON.parse(readFileSync(join(ROOT, ".testnet/wan.json"), "utf8")) as { streamers: Record<string, { url: string; controlToken: string }> };

for (const [slug, s] of Object.entries(wan.streamers)) {
  const r = await fetch(`${s.url}/studio/api/session`, { method: "POST", headers: { origin: s.url, "content-type": "application/json" }, body: JSON.stringify({ setupCode: s.controlToken }) });
  if (!r.ok) {
    console.log(`${slug}: studio sign-in ${r.status}`);
    continue;
  }
  const { token } = (await r.json()) as { token: string };
  const v = (await (await fetch(`${s.url}/studio/api/cashout`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
    ownAddress: string | null;
    open: { channels: number; amount: string };
    last: { at: number; channels: Array<{ state: string; amount: string; tx: string | null; error?: string }> } | null;
  };
  let wallet = "?";
  if (v.ownAddress) {
    const lock = (await ccc.Address.fromString(v.ownAddress, clientFor(chain))).script;
    wallet = `${Number((await balanceOf(chain, lock.args as `0x${string}`)) / (CKB / 100n)) / 100} CKB`;
  }
  console.log(`${slug}: node wallet ${wallet}; ${v.open.channels} open channel(s) from the hub holding ${Number(BigInt(v.open.amount) / (CKB / 100n)) / 100} CKB on the streamer's side`);
  for (const c of v.last?.channels ?? []) console.log(`  last cash-out: ${c.state}, ${Number(BigInt(c.amount) / (CKB / 100n)) / 100} CKB${c.tx ? `, tx ${c.tx}` : ""}${c.error ? `, error ${c.error}` : ""}`);
}
