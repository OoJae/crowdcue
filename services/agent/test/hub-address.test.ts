import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Channel } from "@crowdcue/fiber-rpc";
import { PROTOCOL_VERSION, type RelayToAgent } from "@crowdcue/protocol";
import { addressOf } from "@crowdcue/keys";
import { afterEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { type Agent, AgentConfig, type HubLinkPort, memoryLogger, startAgent } from "../src/index.js";
import { FakeFnn, effects } from "./fakes.js";

const HUB = `03${"cd".repeat(32)}`;
const ANNOUNCED = "/ip4/127.0.0.1/tcp/8545/p2p/QmHub";

/** S's node as the hub link sees it: no peers yet, and the addresses it was told to dial. */
class Node implements HubLinkPort {
  dialled: string[] = [];
  async listPeers() {
    return [];
  }
  async connectPeer(p: { address: string }) {
    this.dialled.push(p.address);
    return null;
  }
  async listChannels(): Promise<Channel[]> {
    return [];
  }
  async acceptChannel() {
    return {};
  }
}

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const OWN = { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"11".repeat(20)}` } as const;
class S extends FakeFnn {
  async nodeInfo() {
    return { pubkey: `02${"ab".repeat(32)}`, default_funding_lock_script: OWN as never };
  }
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A relay that welcomes the agent and names the hub's announced address, and the agent connected to it. */
async function start(hub: { address?: string }) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => wss.once("listening", r));
  cleanup.push(() => new Promise((r) => wss.close(r)));
  const hellos: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.on("message", (d) => {
      const m = JSON.parse(String(d)) as { type: string };
      if (m.type !== "hello") return;
      hellos.push(m);
      ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, hubPubkey: HUB, hubP2pAddress: ANNOUNCED, boot: "b1", ckbPrice: PRICE } satisfies RelayToAgent));
    });
  });
  const toAgent = (m: RelayToAgent) => sockets.forEach((ws) => ws.send(JSON.stringify(m)));
  const dir = mkdtempSync(join(tmpdir(), "crowdcue-hub-address-"));
  const node = new Node();
  const config = AgentConfig.parse({
    slug: "mira",
    name: "Mira",
    network: "testnet",
    fnn: { wsUrl: false },
    seed: "11".repeat(32),
    relay: { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}/agent`, token: "relay-token-123456" },
    overlay: { token: "overlay-token-123456", host: "127.0.0.1", port: 0 },
    hub: { pubkey: HUB, ...hub },
    // Not the public testnet RPC: nothing answers here, so the wallet balance stays unknown.
    ckbRpcUrl: "http://127.0.0.1:9",
    dataDir: dir,
    effects: effects([{ id: "wave" }]),
  });
  const agent: Agent = await startAgent(config, { fnn: new S(), hubRpc: node, log: memoryLogger() });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => agent.abort());
  return { node, agent, hellos, toAgent };
}

const PRICE = { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) };

describe("dialling the hub", () => {
  it("uses the address the relay names", async () => {
    const { node } = await start({});
    await until(() => node.dialled.length > 0);
    expect(node.dialled[0]).toBe(ANNOUNCED);
  });

  it("uses the config's address in its place, for a node that can't reach the announced one (a container)", async () => {
    const { node } = await start({ address: "/dns4/host.docker.internal/tcp/8545/p2p/QmHub" });
    await until(() => node.dialled.length > 0);
    expect(new Set(node.dialled)).toEqual(new Set(["/dns4/host.docker.internal/tcp/8545/p2p/QmHub"]));
  });
});

describe("the start-up grant", () => {
  it("names the node's wallet to the relay, and shows the studio the grant the relay sends to it", async () => {
    const { agent, hellos, toAgent } = await start({});
    await until(() => hellos.length > 0);
    expect(hellos[0]!.wallet).toEqual(OWN);
    const ORIGIN = "https://studio.example";
    const call = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) =>
      (await fetch(`${agent.url}${path}`, { method: init.method ?? "GET", headers: { origin: ORIGIN, "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) })).json() as Promise<any>;
    const owner = (await call("/studio/api/session", { method: "POST", body: { setupCode: "overlay-token-123456" } })).token as string;
    expect((await call("/studio/api/live", { token: owner })).wallet).toMatchObject({ address: addressOf(OWN, "testnet"), grant: null });
    // The hub's CKB price, from the relay's welcome, for the studio's "≈" figures.
    expect((await call("/studio/api/live", { token: owner })).ckbPrice).toEqual(PRICE);
    const txHash = `0x${"77".repeat(32)}`;
    toAgent({ type: "grant", amount: "27000000000", txHash, state: "sent" });
    await until(() => false, 200).catch(() => undefined);
    expect((await call("/studio/api/live", { token: owner })).wallet.grant).toEqual({ amount: "27000000000", txHash, state: "sent", link: `https://testnet.explorer.nervos.org/transaction/${txHash}` });
    toAgent({ type: "grant", amount: "27000000000", txHash, state: "done" });
    await until(() => false, 200).catch(() => undefined);
    expect((await call("/studio/api/live", { token: owner })).wallet.grant).toMatchObject({ state: "done" });
  });
});
