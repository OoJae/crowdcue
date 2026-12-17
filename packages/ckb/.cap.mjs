// Capacity held by a testnet address (secp256k1 full address), via the public indexer.
import { ccc } from "@ckb-ccc/core";
const client = new ccc.ClientPublicTestnet();
for (const a of process.argv.slice(2)) {
  const addr = await ccc.Address.fromString(a, client);
  const cap = await client.getCellsCapacity({ script: addr.script, scriptType: "lock", scriptSearchMode: "exact" });
  console.log(a.slice(0, 14) + "…" + a.slice(-6), (Number(cap) / 1e8).toFixed(4), "CKB");
}
