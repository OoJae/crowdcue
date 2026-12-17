/** Smoke test: a fiber-js node in headless Chromium joins the devnet and peers with H. */
import { randomBytes } from "node:crypto";
import { browserConfig, devKeys, launchBrowserNode, startHarness } from "./browser.js";
import { loadNode } from "./devnet.js";

const H = await loadNode("hub");
const h = await startHarness();
const { config, spec } = browserConfig(H.p2pAddr);
const t0 = performance.now();
const B = await launchBrowserNode(h, { name: "browser1", fiberKey: randomBytes(32).toString("hex"), ckbKey: devKeys().browser1!.privateKey, config, spec });
console.log(`started in ${(performance.now() - t0).toFixed(0)} ms, pubkey ${B.pubkey}`);
for (let i = 0; i < 40; i++) {
  const peers = await B.rpc.listPeers();
  if (peers.some((p) => p.pubkey === H.pubkey)) {
    console.log(`peered with H after ${(performance.now() - t0).toFixed(0)} ms`);
    break;
  }
  await new Promise((r) => setTimeout(r, 250));
}
console.log("H sees", (await H.rpc.listPeers()).length, "peers");
console.log(B.logs.filter((l) => /error|warn|panic/i.test(l)).slice(0, 15).join("\n"));
await h.close();
