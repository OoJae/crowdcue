import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { type Relay, startRelay } from "../src/index.js";
import { memoryLogger } from "../src/log.js";
import { FakeHub, config } from "./fakes.js";

/** Stands in for fnn's p2p listener: echoes each message, and keeps the path and headers each connection came with. */
async function fakeP2p() {
  const seen: Array<{ url: string; origin?: string; forwardedFor?: string }> = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss.on("connection", (ws, req) => {
    seen.push({ url: req.url ?? "", ...(req.headers.origin ? { origin: req.headers.origin } : {}), ...(req.headers["x-forwarded-for"] ? { forwardedFor: String(req.headers["x-forwarded-for"]) } : {}) });
    ws.on("message", (m, binary) => ws.send(m, { binary }));
  });
  await new Promise((r) => wss.once("listening", r));
  return { wss, seen, target: `127.0.0.1:${(wss.address() as AddressInfo).port}`, close: () => new Promise((r) => wss.close(r)) };
}

/** Opens a WebSocket and resolves once it is open, or with the HTTP status it was refused with. */
function dial(url: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket } | { status: number } | { error: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0 }));
    ws.once("error", (e) => resolve({ error: e.message }));
  });
}

const echo = (ws: WebSocket, data: Buffer) =>
  new Promise<Buffer>((resolve) => {
    ws.once("message", (m) => resolve(m as Buffer));
    ws.send(data);
  });

describe("hub.wsForward: browser wallets reach H through the relay's own domain", () => {
  let relay: Relay | null = null;
  let p2p: Awaited<ReturnType<typeof fakeP2p>> | null = null;
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await relay?.close();
    await p2p?.close();
    relay = null;
    p2p = null;
  });

  it("passes the upgrade and every byte after it through to H's listener, both ways", async () => {
    p2p = await fakeP2p();
    relay = await startRelay(config({ hub: { wsForward: p2p.target } }), { hub: new FakeHub(), log: memoryLogger() });
    const got = await dial(`ws://127.0.0.1:${relay.port}/`, { origin: "https://pay.example" });
    expect("ws" in got).toBe(true);
    const ws = (got as { ws: WebSocket }).ws;
    sockets.push(ws);
    const bytes = Buffer.from([0x00, 0xff, 0x10, 0x42, 0x7f]);
    expect(await echo(ws, bytes)).toEqual(bytes);
    const big = Buffer.alloc(256 * 1024, 7);
    expect((await echo(ws, big)).equals(big)).toBe(true);
    expect(p2p.seen).toEqual([{ url: "/", origin: "https://pay.example" }]);
  });

  it("still sends agents to the agent gate, not to H", async () => {
    p2p = await fakeP2p();
    relay = await startRelay(config({ hub: { wsForward: p2p.target } }), { hub: new FakeHub(), log: memoryLogger() });
    const got = await dial(`ws://127.0.0.1:${relay.port}/agent`);
    if ("ws" in got) sockets.push(got.ws);
    expect(p2p.seen).toEqual([]);
  });

  it("holds each IP address to its share of connections, and frees a share when one closes", async () => {
    p2p = await fakeP2p();
    relay = await startRelay(config({ trustProxy: true, hub: { wsForward: p2p.target, wsForwardPerIp: 2 } }), { hub: new FakeHub(), log: memoryLogger() });
    const url = `ws://127.0.0.1:${relay.port}/`;
    const a1 = await dial(url, { "x-forwarded-for": "203.0.113.7" });
    const a2 = await dial(url, { "x-forwarded-for": "203.0.113.7" });
    for (const g of [a1, a2]) if ("ws" in g) sockets.push(g.ws);
    expect(await dial(url, { "x-forwarded-for": "203.0.113.7" })).toEqual({ status: 429 });
    // Someone else is unaffected.
    const b = await dial(url, { "x-forwarded-for": "198.51.100.9" });
    expect("ws" in b).toBe(true);
    if ("ws" in b) sockets.push(b.ws);
    // One of the first two goes away: its share is free again.
    const first = (a1 as { ws: WebSocket }).ws;
    await new Promise((r) => {
      first.once("close", r);
      first.close();
    });
    let again: Awaited<ReturnType<typeof dial>> = { status: 0 };
    for (let i = 0; i < 50 && !("ws" in again); i++) {
      again = await dial(url, { "x-forwarded-for": "203.0.113.7" });
      if (!("ws" in again)) await new Promise((r) => setTimeout(r, 20));
    }
    expect("ws" in again).toBe(true);
    if ("ws" in again) sockets.push(again.ws);
  });

  it("counts by the proxy's own client header when told to, whatever X-Forwarded-For claims", async () => {
    p2p = await fakeP2p();
    relay = await startRelay(config({ trustProxy: true, clientIpHeader: "x-real-ip", hub: { wsForward: p2p.target, wsForwardPerIp: 1 } }), { hub: new FakeHub(), log: memoryLogger() });
    const url = `ws://127.0.0.1:${relay.port}/`;
    const first = await dial(url, { "x-real-ip": "203.0.113.7", "x-forwarded-for": "10.0.0.1" });
    if ("ws" in first) sockets.push(first.ws);
    expect("ws" in first).toBe(true);
    // A new made-up X-Forwarded-For each time doesn't buy another share.
    expect(await dial(url, { "x-real-ip": "203.0.113.7", "x-forwarded-for": "10.0.0.2" })).toEqual({ status: 429 });
  });

  it("closes the browser's side when H's side goes away", async () => {
    p2p = await fakeP2p();
    relay = await startRelay(config({ hub: { wsForward: p2p.target } }), { hub: new FakeHub(), log: memoryLogger() });
    const got = await dial(`ws://127.0.0.1:${relay.port}/`);
    const ws = (got as { ws: WebSocket }).ws;
    sockets.push(ws);
    const closed = new Promise((r) => ws.once("close", r));
    for (const c of p2p.wss.clients) c.terminate();
    await closed;
  });

  it("refuses the connection when H isn't listening", async () => {
    relay = await startRelay(config({ hub: { wsForward: "127.0.0.1:1" } }), { hub: new FakeHub(), log: memoryLogger() });
    const got = await dial(`ws://127.0.0.1:${relay.port}/`);
    expect("ws" in got).toBe(false);
  });

  it("without it, an upgrade anywhere but /agent is refused, as before", async () => {
    relay = await startRelay(config(), { hub: new FakeHub(), log: memoryLogger() });
    const got = await dial(`ws://127.0.0.1:${relay.port}/`);
    expect("ws" in got).toBe(false);
  });
});
