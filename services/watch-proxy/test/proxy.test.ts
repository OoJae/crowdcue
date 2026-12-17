import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchToken } from "@crowdcue/keys";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { WatchProxyConfig, type WatchProxy, memoryLogger, startWatchProxy } from "../src/index.js";
import { CKB, COMMIT, FUND, FakeChain, SWEEP_FEE, floatCell, forceClose, settle } from "./fake-chain.js";

const SECRET = "s".repeat(40);
const ALICE = `02${"a1".repeat(32)}`;
const BOB = `03${"b2".repeat(32)}`;
const CH1 = `0x${"c1".repeat(32)}`;
const CH2 = `0x${"c2".repeat(32)}`;
const HASH = `0x${"d4".repeat(32)}`;
/** Each viewer's own CKB lock args, which the relay puts in its URL. */
const LOCK: Record<string, string> = { [`02${"a1".repeat(32)}`]: `0x${"aa".repeat(20)}`, [`03${"b2".repeat(32)}`]: `0x${"bb".repeat(20)}` };
const viewerPath = (pubkey: string, payTo = LOCK[pubkey]!, token = watchToken(SECRET, pubkey, payTo)) => `${pubkey}/${payTo.slice(2)}/${token}`;

/** A stand-in for W's JSON-RPC: records calls; can be down, or refuse one method. */
class FakeW {
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  refuse = new Set<string>();
  private server: Server | null = null;
  port = 0;
  async up(port = 0): Promise<void> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const m = JSON.parse(body) as { id: number; method: string; params: [Record<string, unknown>] };
        res.setHeader("content-type", "application/json");
        if (this.refuse.has(m.method)) return void res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Wrong preimage" } }));
        this.calls.push({ method: m.method, params: m.params[0] });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: null }));
      });
    });
    await new Promise<void>((r) => this.server!.listen(port, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
  }
  async down(): Promise<void> {
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server!.closeAllConnections();
  }
  get url() {
    return `http://127.0.0.1:${this.port}`;
  }
}

let dir: string;
let w: FakeW;
let proxy: WatchProxy | null;
const log = memoryLogger();
const start = async () => (proxy = await startWatchProxy(WatchProxyConfig.parse({ host: "127.0.0.1", port: 0, watchtowerRpcUrl: w.url, secret: SECRET, dataDir: dir, retryMs: 20, maxRetryMs: 80, pingMs: 1000 }), { log }));

/** A viewer's node: one socket, numbered JSON-RPC calls. */
async function node(pubkey: string, path = viewerPath(pubkey)) {
  const ws = new WebSocket(`ws://127.0.0.1:${proxy!.port}/w/${path}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  let id = 0;
  const waiting = new Map<number, (m: any) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    waiting.get(m.id)?.(m);
  });
  return {
    ws,
    call: (method: string, params: Record<string, unknown>) =>
      new Promise<any>((resolve) => {
        const n = ++id;
        waiting.set(n, resolve);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params: [params] }));
      }),
  };
}
const until = async (what: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const health = async (path = "") => (await fetch(`${proxy!.url}/health${path}`)).json() as Promise<any>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "watch-proxy-"));
  w = new FakeW();
  await w.up();
  proxy = null;
});
afterEach(async () => {
  await proxy?.close();
  await w.down().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("the watch proxy", () => {
  it("answers a call only once it is on disk, then passes the calls on to W in order", async () => {
    await start();
    const a = await node(ALICE);
    const r = await a.call("create_watch_channel", { channel_id: CH1, local_settlement_key: "0x01" });
    expect(r).toEqual({ jsonrpc: "2.0", id: 1, result: null });
    const logged = JSON.parse(readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n")[0]!);
    // With the lock the relay vouched for: where the sweep would send this channel's money.
    expect(logged).toMatchObject({ seq: 1, viewer: ALICE, payTo: LOCK[ALICE], method: "create_watch_channel", params: { channel_id: CH1 } });
    await a.call("update_local_settlement", { channel_id: CH1, settlement_data: { n: 1 } });
    await a.call("update_revocation", { channel_id: CH1, revocation_data: {}, settlement_data: { n: 2 } });
    await until(() => w.calls.length === 3);
    expect(w.calls.map((c) => c.method)).toEqual(["create_watch_channel", "update_local_settlement", "update_revocation"]);
    await until(() => JSON.parse(readFileSync(join(dir, "forwarded.json"), "utf8")).seq === 3);
  });

  it("refuses a URL whose token isn't the one the relay would give that node and that lock", async () => {
    await start();
    await expect(node(ALICE, viewerPath(ALICE, LOCK[ALICE], watchToken(SECRET, BOB, LOCK[ALICE]!)))).rejects.toThrow();
    await expect(node(ALICE, viewerPath(ALICE, LOCK[ALICE], "0".repeat(40)))).rejects.toThrow();
    // Someone else's lock under this node's token: the money would go elsewhere, so no.
    await expect(node(ALICE, `${ALICE}/${LOCK[BOB]!.slice(2)}/${watchToken(SECRET, ALICE, LOCK[ALICE]!)}`)).rejects.toThrow();
    await expect(node(ALICE, `${ALICE}/${watchToken(SECRET, ALICE, LOCK[ALICE]!)}`)).rejects.toThrow();
    expect((await fetch(`${proxy!.url}/health/${viewerPath(ALICE, LOCK[ALICE], "0".repeat(40))}`)).status).toBe(404);
    expect((await fetch(`${proxy!.url}/health/${viewerPath(ALICE)}`)).status).toBe(200);
  });

  it("lets through only the calls that keep W up to date", async () => {
    await start();
    const a = await node(ALICE);
    expect((await a.call("list_channels", {})).error.code).toBe(-32601);
    expect((await a.call("send_payment", {})).error.code).toBe(-32601);
    expect((await a.call("create_watch_channel", { channel_id: "0x12" })).error.code).toBe(-32602);
    expect(w.calls).toEqual([]);
  });

  it("keeps watching a channel when the node says it closed", async () => {
    await start();
    const a = await node(ALICE);
    await a.call("create_watch_channel", { channel_id: CH1 });
    expect((await a.call("remove_watch_channel", { channel_id: CH1 })).result).toBeNull();
    await until(() => w.calls.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(w.calls.map((c) => c.method)).toEqual(["create_watch_channel"]);
  });

  it("doesn't let one viewer touch another's channel or preimage", async () => {
    await start();
    const a = await node(ALICE);
    const b = await node(BOB);
    await a.call("create_watch_channel", { channel_id: CH1 });
    await a.call("create_preimage", { payment_hash: HASH, preimage: "0x00" });
    expect((await b.call("update_local_settlement", { channel_id: CH1, settlement_data: {} })).error.code).toBe(-32001);
    expect((await b.call("create_watch_channel", { channel_id: CH1 })).error.code).toBe(-32001);
    expect((await b.call("remove_preimage", { payment_hash: HASH })).error.code).toBe(-32001);
    expect((await b.call("update_revocation", { channel_id: CH2, revocation_data: {}, settlement_data: {} })).error.code).toBe(-32001);
    expect((await b.call("create_watch_channel", { channel_id: CH2 })).result).toBeNull();
    await until(() => w.calls.length === 3);
    expect(w.calls.map((c) => [c.method, c.params.channel_id ?? c.params.payment_hash])).toEqual([
      ["create_watch_channel", CH1],
      ["create_preimage", HASH],
      ["create_watch_channel", CH2],
    ]);
  });

  it("holds calls while W is down, and passes them on in order when it is back", async () => {
    await start();
    const a = await node(ALICE);
    await a.call("create_watch_channel", { channel_id: CH1 });
    await until(() => w.calls.length === 1);
    const port = w.port;
    await w.down();
    // The node's calls still succeed: the proxy has them.
    for (let n = 1; n <= 5; n++) expect((await a.call("update_local_settlement", { channel_id: CH1, settlement_data: { n } })).result).toBeNull();
    await until(() => proxy!.stats().upstream === "down");
    expect((await health()).upstream).toBe("down");
    await w.up(port);
    await until(() => w.calls.length === 6);
    expect(w.calls.slice(1).map((c) => (c.params.settlement_data as { n: number }).n)).toEqual([1, 2, 3, 4, 5]);
    expect(proxy!.stats()).toMatchObject({ upstream: "up", queued: 0 });
  });

  it("after its own restart, passes on what W hadn't confirmed and still knows who owns what", async () => {
    await start();
    const a = await node(ALICE);
    await a.call("create_watch_channel", { channel_id: CH1 });
    await until(() => w.calls.length === 1);
    const port = w.port;
    await w.down();
    await a.call("update_local_settlement", { channel_id: CH1, settlement_data: { n: 7 } });
    const boot1 = proxy!.bootId;
    await proxy!.close();
    await w.up(port);
    await start();
    expect(proxy!.bootId).not.toBe(boot1);
    await until(() => w.calls.length === 2);
    expect(w.calls[1]).toMatchObject({ method: "update_local_settlement", params: { settlement_data: { n: 7 } } });
    const b = await node(BOB);
    expect((await b.call("update_local_settlement", { channel_id: CH1, settlement_data: {} })).error.code).toBe(-32001);
  });

  it("passes over a call W refuses instead of holding up the rest", async () => {
    await start();
    w.refuse.add("create_preimage");
    const a = await node(ALICE);
    await a.call("create_preimage", { payment_hash: HASH, preimage: "0x00" });
    await a.call("create_watch_channel", { channel_id: CH1 });
    await until(() => w.calls.length === 1);
    expect(w.calls[0]!.method).toBe("create_watch_channel");
    expect(proxy!.stats().refused).toBe(1);
  });

  it("tells a page whether its node's socket is still there, and which boot it is talking to", async () => {
    await start();
    const path = `/${viewerPath(ALICE)}`;
    expect(await health(path)).toMatchObject({ ok: true, bootId: proxy!.bootId, connected: false });
    const a = await node(ALICE);
    await until(() => proxy!.stats().sockets === 1);
    expect(await health(path)).toMatchObject({ connected: true });
    a.ws.close();
    await until(() => proxy!.stats().sockets === 0);
    expect(await health(path)).toMatchObject({ connected: false });
    const res = await fetch(`${proxy!.url}/health${path}`);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("returns W's settlement of a force-closed channel to the lock in the URL its node registered the channel through", async () => {
    const chain = new FakeChain();
    // The two funding keys of a real devnet channel, and its funding cell's lock args (keys/test/funding.test.ts).
    const keys = { local_funding_pubkey: "029b95cbcbe39ddc48fa5c4bc00cb476d20c36aee9869d0fcd015c0bc135b19d06", remote_funding_pubkey: "0361c27374d8b9588e012f218596218fdd3a1312b87821bf90d85aeeac21bf74f4" };
    const sweep = { chain: "dev", ckbRpcUrl: "http://127.0.0.1:1", secp256k1DepGroupTxHash: `0x${"00".repeat(32)}`, privateKey: `0x${"01".repeat(32)}`, commitmentLockCodeHash: COMMIT, fundingLockCodeHash: FUND, pollMs: 100 };
    proxy = await startWatchProxy(WatchProxyConfig.parse({ host: "127.0.0.1", port: 0, watchtowerRpcUrl: w.url, secret: SECRET, dataDir: dir, retryMs: 20, maxRetryMs: 80, pingMs: 1000, sweep }), { log, sweepChain: chain });
    const a = await node(ALICE);
    await a.call("create_watch_channel", { channel_id: CH1, ...keys });
    // Bob can't claim Alice's funding cell with a channel of his own.
    const b = await node(BOB);
    expect((await b.call("create_watch_channel", { channel_id: CH2, ...keys })).error).toMatchObject({ code: -32001, message: "that channel's funding keys belong to another node" });
    // Alice's node re-registering it after a restart is fine.
    expect((await a.call("create_watch_channel", { channel_id: CH1, ...keys })).result).toBeNull();

    const cell = forceClose(chain, "0x49ed4e03c11a705f45284cf8fa592ed25e81fd54", CKB(600));
    settle(chain, cell, CKB(600), CKB(468.5), floatCell(chain), CKB(1000));
    // Sent only once it is written down.
    await until(() => chain.sends === 1);
    expect(chain.built[0]!.outputs[0]!.lock.args).toBe(LOCK[ALICE]);
    chain.mine();
    await until(() => proxy!.sweeper!.stats().returned === 1);
    const mine = await health(`/${viewerPath(ALICE)}`);
    expect(mine.recovered).toMatchObject([{ channelId: CH1, payTo: LOCK[ALICE], status: "returned", amount: (CKB(468.5) - 900n).toString() }]);
    expect((await health(`/${viewerPath(BOB)}`)).recovered).toEqual([]);
    const pub = (await (await fetch(`${proxy!.url}/sweeps`)).json()) as any;
    expect(pub.sweeps).toMatchObject([{ payTo: LOCK[ALICE], paid: (CKB(468.5) - 900n - SWEEP_FEE).toString(), status: "done" }]);
    expect(JSON.stringify(pub)).not.toContain("settlement_key");
    expect((await health()).sweep).toMatchObject({ settlements: 1, returned: 1, owed: "0" });
  });
});
