import { createServer } from "node:http";
import { type AgentToOverlay, PROTOCOL_VERSION, type RelayToAgent } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { memoryLogger } from "../src/log.js";
import { OverlayHub } from "../src/overlay-hub.js";
import { RelayLink } from "../src/relay-link.js";

const TOKEN = "overlay-token-0123456789";
const HUB = `02${"ab".repeat(32)}`;
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function overlayHub(payUrl?: string) {
  const hub = new OverlayHub({ token: TOKEN, streamer: { slug: "demo", name: "Demo" }, effects: [], payUrl: payUrl ?? null, log: memoryLogger(), onAck: () => undefined, onNack: () => undefined, onChange: () => undefined });
  const server = createServer();
  server.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(
    () => new Promise((r) => server.close(r)),
    () => hub.close(),
  );
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  const overlay = async () => {
    const got: AgentToOverlay[] = [];
    const ws = new WebSocket(url);
    ws.on("message", (d) => void got.push(JSON.parse(String(d)) as AgentToOverlay));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "hello", v: PROTOCOL_VERSION, token: TOKEN, inObs: true }));
    cleanup.push(() => ws.terminate());
    await until(() => got.some((m) => m.type === "welcome"));
    return { got, welcomes: () => got.filter((m): m is Extract<AgentToOverlay, { type: "welcome" }> => m.type === "welcome") };
  };
  return { hub, overlay };
}

describe("the pay link on the overlay", () => {
  it("is in the welcome when the agent already knows it", async () => {
    const { overlay } = await overlayHub("https://pay.example/s/demo");
    const o = await overlay();
    expect(o.welcomes()[0]!.payUrl).toBe("https://pay.example/s/demo");
  });

  it("reaches an overlay that connected before it was known, once, and every later overlay", async () => {
    const { hub, overlay } = await overlayHub();
    const first = await overlay();
    expect(first.welcomes()[0]!.payUrl).toBeUndefined();
    hub.setPayUrl("https://pay.example/s/demo");
    await until(() => first.welcomes().length === 2);
    expect(first.welcomes()[1]).toMatchObject({ streamer: { slug: "demo" }, payUrl: "https://pay.example/s/demo" });
    hub.setPayUrl("https://pay.example/s/demo"); // the relay reconnected: same link, nothing new to send
    await new Promise((r) => setTimeout(r, 50));
    expect(first.welcomes()).toHaveLength(2);
    const second = await overlay();
    expect(second.welcomes()[0]!.payUrl).toBe("https://pay.example/s/demo");
  });
});

describe("the relay link", () => {
  it("keeps the pay link the relay names, and forgets it when a later welcome has none", async () => {
    const wss = new WebSocketServer({ port: 0 });
    cleanup.push(() => new Promise((r) => wss.close(r)));
    let payUrl: string | undefined = "https://pay.example/s/demo";
    wss.on("connection", (ws) => {
      ws.on("message", () => ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, hubPubkey: HUB, boot: "b1", ...(payUrl ? { payUrl } : {}) } satisfies RelayToAgent)));
    });
    let ups = 0;
    const link = new RelayLink({
      url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`,
      log: memoryLogger(),
      hello: () => ({ type: "hello", v: PROTOCOL_VERSION, slug: "demo", token: "relay-token-0123456789", name: "Demo", nodePubkey: HUB, asset: { kind: "ckb" }, effects: [] }) as never,
      onUp: () => void ups++,
      onNeed: () => undefined,
      onHanded: () => undefined,
      onAbandoned: () => undefined,
    });
    cleanup.push(() => link.stop());
    link.start();
    await until(() => ups === 1);
    expect(link.payUrl).toBe("https://pay.example/s/demo");
    payUrl = undefined;
    for (const c of wss.clients) c.close();
    await until(() => ups === 2, 5000);
    expect(link.payUrl).toBeNull();
  });
});
