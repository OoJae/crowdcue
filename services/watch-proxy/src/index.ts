/**
 * The watch proxy, in front of the operator's watchtower W.
 *
 * A viewer's browser node (fiber-js) is started with `standalone_watchtower_rpc_url` set to
 *   ws(s)://<proxy>/w/<node pubkey>/<lock args>/<watchToken(secret, node pubkey, 0x lock args)>
 * which the relay hands out to a signed-in viewer. The lock args (20 bytes, hex, no 0x) are the
 * viewer's own CKB lock: where the sweep returns a force-closed channel's money (see sweep.ts). fiber-js opens that socket once, in `start()`,
 * and never reopens it (spike 3b), so this proxy exists to make the far side of it dependable:
 *
 *  - Each call is written to a log on disk before it is answered, then passed on to W in order,
 *    retried until W takes it. A W restart never reaches the browser.
 *  - Only the calls a node makes to keep W up to date are let through. `remove_watch_channel` is
 *    answered but not passed on: a node sends it when its channel closes, which includes a
 *    force-close by H, and that is exactly when W must keep watching.
 *  - A channel, or a preimage's payment hash, belongs to the viewer that registered it first. Another
 *    viewer's calls about it are refused, so one viewer can't overwrite what W holds for another.
 *
 *   GET /health                        { ok, bootId, upstream, queued, … }: the operator's view
 *   GET /health/:pubkey/:lock/:token   { bootId, connected, recovered, … }: the pay page's view of its
 *                                      own link. A new bootId, or connected: false, means its node's
 *                                      socket is gone and the page must restart the node to make a new one.
 *   GET /sweeps                        the public log of what W recovered and where it was sent
 *   WS  /w/:pubkey/:lock/:token        JSON-RPC from the viewer's node
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fundingLockArgs, watchToken } from "@crowdcue/keys";
import { type WebSocket, WebSocketServer } from "ws";
import { type WatchProxyConfig } from "./config.js";
import { Forwarder } from "./forwarder.js";
import { type Entry, FORWARDED_METHODS, type ForwardedMethod, Journal } from "./journal.js";
import { type Logger, consoleLogger } from "./log.js";
import { type Owner, type SweepChain, Sweeper } from "./sweep.js";
import { rpcSweepChain } from "./sweep-chain.js";

export { WatchProxyConfig, loadConfig } from "./config.js";
export { type Logger, consoleLogger, memoryLogger } from "./log.js";
export { type Recovery, type SweepChain, Sweeper, MIN_CELL } from "./sweep.js";
export { rpcSweepChain } from "./sweep-chain.js";

const PUBKEY = /^0[23][0-9a-f]{64}$/;
const LOCK_ARGS = /^[0-9a-f]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;
/** The largest call a node sends is create_watch_channel, a few KB. */
const MAX_MESSAGE = 256 * 1024;

export interface WatchProxy {
  url: string;
  port: number;
  bootId: string;
  /** For a viewer's node: the URL to put in `standalone_watchtower_rpc_url`. `payTo` is 0x + 20 bytes. */
  viewerUrl(pubkey: string, payTo: string): string;
  stats(): { upstream: string; queued: number; forwarded: number; refused: number; viewers: number; sockets: number; channels: number };
  /** The sweep-back job, when `config.sweep` is set. */
  sweeper: Sweeper | null;
  close(): Promise<void>;
}

type RpcError = { code: number; message: string };

export async function startWatchProxy(config: WatchProxyConfig, opts: { log?: Logger; fetch?: typeof fetch; sweepChain?: SweepChain } = {}): Promise<WatchProxy> {
  const log = opts.log ?? consoleLogger("watch-proxy");
  const bootId = randomBytes(8).toString("hex");
  const { journal, entries } = await Journal.open(config.dataDir);

  // Who owns what, rebuilt from the log.
  const channels = new Map<string, string>();
  const preimages = new Map<string, string>();
  /** A funding cell's lock args -> the channel's owner, for the sweep. Like a channel id, it belongs to the first node to register it. */
  const fundings = new Map<string, Owner>();
  const fundingOf = (params: Record<string, unknown>): string | null => {
    const { local_funding_pubkey: a, remote_funding_pubkey: b } = params;
    try {
      return typeof a === "string" && typeof b === "string" ? fundingLockArgs(a, b) : null;
    } catch {
      return null;
    }
  };
  const own = (e: Pick<Entry, "method" | "params" | "viewer" | "payTo">) => {
    if (e.method === "create_watch_channel") {
      const id = e.params.channel_id as string;
      if (!channels.has(id)) channels.set(id, e.viewer);
      const args = fundingOf(e.params);
      // The first registration's lock stays: a node re-registers its channels after every restart.
      if (args && !fundings.has(args)) fundings.set(args, { channelId: id, viewer: e.viewer, payTo: e.payTo });
    }
    if (e.method === "create_preimage") preimages.set(e.params.payment_hash as string, e.viewer);
  };
  for (const e of entries) own(e);

  const forwarder = new Forwarder({
    rpcUrl: config.watchtowerRpcUrl,
    retryMs: config.retryMs,
    maxRetryMs: config.maxRetryMs,
    log,
    onDone: (seq) => journal.saveForwarded(seq),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const pending = entries.filter((e) => e.seq > journal.forwarded);
  if (pending.length) log.info("passing on calls W didn't confirm before the last stop", { from: pending[0]!.seq, count: pending.length });
  forwarder.push(...pending);

  /** viewer -> its open sockets, and when the newest opened. */
  const sockets = new Map<string, { set: Set<WebSocket>; since: number }>();
  const tokenOk = (pubkey: string, lock: string, token: string) => {
    if (!PUBKEY.test(pubkey) || !LOCK_ARGS.test(lock) || !/^[0-9a-f]{40}$/.test(token)) return false;
    const want = Buffer.from(watchToken(config.secret, pubkey, `0x${lock}`), "hex");
    return timingSafeEqual(want, Buffer.from(token, "hex"));
  };
  const pathParts = (url: string | undefined) => (url ?? "/").split("?")[0]!.split("/").filter(Boolean);

  // ---- One call -------------------------------------------------------------------------------
  async function handle(viewer: string, payTo: string, method: string, rawParams: unknown): Promise<RpcError | null> {
    const params = (Array.isArray(rawParams) ? rawParams[0] : rawParams) as Record<string, unknown> | undefined;
    if (method === "remove_watch_channel") {
      const id = params?.channel_id;
      if (typeof id !== "string" || channels.get(id) !== viewer) return { code: -32001, message: "no such channel for this node" };
      log.info("a node says its channel closed; W keeps watching it", { viewer, channelId: id });
      return null;
    }
    if (!(FORWARDED_METHODS as readonly string[]).includes(method)) return { code: -32601, message: `${method} isn't available here` };
    if (!params || typeof params !== "object") return { code: -32602, message: "params must be one object" };
    const m = method as ForwardedMethod;
    if (m === "create_preimage" || m === "remove_preimage") {
      const hash = params.payment_hash;
      if (typeof hash !== "string" || !HASH.test(hash)) return { code: -32602, message: "payment_hash must be 32 bytes, 0x hex" };
      const owner = preimages.get(hash);
      if (owner && owner !== viewer) return { code: -32001, message: "that payment hash belongs to another node" };
      if (m === "remove_preimage" && !owner) return { code: -32001, message: "no such preimage for this node" };
    } else {
      const id = params.channel_id;
      if (typeof id !== "string" || !HASH.test(id)) return { code: -32602, message: "channel_id must be 32 bytes, 0x hex" };
      const owner = channels.get(id);
      if (m === "create_watch_channel" ? owner !== undefined && owner !== viewer : owner !== viewer) return { code: -32001, message: owner ? "that channel belongs to another node" : "no such channel for this node" };
      if (m === "create_watch_channel") {
        // Another node naming this funding cell would have the sweep send its money to them.
        const args = fundingOf(params);
        const funder = args ? fundings.get(args) : undefined;
        if (funder && funder.viewer !== viewer) return { code: -32001, message: "that channel's funding keys belong to another node" };
      }
    }
    // Claimed before the write, so two sockets racing for one id can't both have it.
    own({ method: m, params, viewer, payTo });
    const entry = await journal.append({ at: Date.now(), viewer, payTo, method: m, params });
    forwarder.push(entry);
    return null;
  }

  // ---- HTTP -------------------------------------------------------------------------------------
  const reply = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      // The pay page reads its link's health from another origin, as a cross-origin-isolated page.
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    });
    res.end(JSON.stringify(body));
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts = pathParts(req.url);
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET", "access-control-max-age": "600" });
      return void res.end();
    }
    if (req.method === "GET" && parts.length === 1 && parts[0] === "sweeps") return reply(res, sweeper ? 200 : 404, sweeper ? sweeper.publicLog() : { error: "not_found" });
    if (req.method !== "GET" || parts[0] !== "health") return reply(res, 404, { error: "not_found" });
    const base = { ok: true, bootId, upstream: forwarder.upstream };
    if (parts.length === 1) return reply(res, 200, { ...base, queued: forwarder.queued, forwarded: forwarder.forwarded, refused: forwarder.refused, lastError: forwarder.lastError, ...(sweeper ? { sweep: sweeper.stats() } : {}) });
    const [, pubkey, lock, token] = parts;
    if (parts.length !== 4 || !tokenOk(pubkey!, lock!, token!)) return reply(res, 404, { error: "not_found" });
    const s = sockets.get(pubkey!);
    return reply(res, 200, {
      ...base,
      connected: !!s?.set.size,
      ...(s?.set.size ? { since: s.since } : {}),
      channels: [...channels.values()].filter((v) => v === pubkey).length,
      // What W settled from this viewer's force-closed channels, and whether it is back on their lock.
      recovered: sweeper ? sweeper.recoveredFor(`0x${lock}`) : [],
    });
  });

  // ---- WebSocket --------------------------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  server.on("upgrade", (req, socket, head) => {
    const parts = pathParts(req.url);
    if (parts.length !== 4 || parts[0] !== "w" || !tokenOk(parts[1]!, parts[2]!, parts[3]!)) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const viewer = parts[1]!;
    const payTo = `0x${parts[2]!}`;
    wss.handleUpgrade(req, socket, head, (ws) => {
      let entry = sockets.get(viewer);
      if (!entry) sockets.set(viewer, (entry = { set: new Set(), since: Date.now() }));
      entry.set.add(ws);
      entry.since = Date.now();
      log.info("a viewer's node connected", { viewer, sockets: entry.set.size });
      let alive = true;
      ws.on("pong", () => void (alive = true));
      const ping = setInterval(() => {
        if (!alive) return void ws.terminate();
        alive = false;
        ws.ping();
      }, config.pingMs);
      // One call at a time per socket, so W gets a node's calls in the order the node made them.
      let tail = Promise.resolve();
      ws.on("message", (data) => {
        tail = tail.then(() => onMessage(ws, viewer, payTo, data.toString()));
      });
      ws.on("close", () => {
        clearInterval(ping);
        entry!.set.delete(ws);
        log.info("a viewer's node disconnected", { viewer, sockets: entry!.set.size });
      });
      ws.on("error", () => undefined);
    });
  });

  async function onMessage(ws: WebSocket, viewer: string, payTo: string, text: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return void ws.send(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
    }
    const batch = Array.isArray(msg);
    const out: unknown[] = [];
    for (const call of batch ? (msg as unknown[]) : [msg]) {
      const c = call as { id?: unknown; method?: unknown; params?: unknown };
      if (typeof c?.method !== "string") {
        out.push({ jsonrpc: "2.0", id: c?.id ?? null, error: { code: -32600, message: "invalid request" } });
        continue;
      }
      let error: RpcError | null;
      try {
        error = await handle(viewer, payTo, c.method, c.params);
      } catch (e) {
        // The log couldn't be written: the call must not look accepted.
        log.error("couldn't write a call down", { viewer, method: c.method, error: e instanceof Error ? e.message : String(e) });
        error = { code: -32002, message: "the watch proxy couldn't store this; try again" };
      }
      if (c.id === undefined) continue; // a notification gets no answer
      out.push(error ? { jsonrpc: "2.0", id: c.id, error } : { jsonrpc: "2.0", id: c.id, result: null });
    }
    if (ws.readyState !== ws.OPEN || !out.length) return;
    ws.send(JSON.stringify(batch ? out : out[0]));
  }

  // ---- Sweep-back ------------------------------------------------------------------------------
  let sweeper: Sweeper | null = null;
  if (config.sweep) {
    const sc = config.sweep;
    sweeper = await Sweeper.open({
      chain: opts.sweepChain ?? rpcSweepChain(sc, opts.fetch),
      commitmentLockCodeHash: sc.commitmentLockCodeHash,
      fundingLockCodeHash: sc.fundingLockCodeHash,
      dataDir: config.dataDir,
      ownerOf: (args) => fundings.get(args) ?? null,
      log,
      pollMs: sc.pollMs,
      fromBlock: sc.fromBlock,
      floatCell: BigInt(sc.floatCellCkb) * 100_000_000n,
      dustAfterMs: sc.dustAfterMs,
    });
    sweeper.start();
  }

  await new Promise<void>((resolve) => server.listen(config.port, config.host, resolve));
  const port = (server.address() as AddressInfo).port;
  const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  const url = `http://${host}:${port}`;
  log.info("watch proxy listening", { url, bootId, watchtower: config.watchtowerRpcUrl, logged: entries.length, pending: pending.length });

  return {
    url,
    port,
    bootId,
    viewerUrl: (pubkey, payTo) => `ws://${host}:${port}/w/${pubkey}/${payTo.slice(2)}/${watchToken(config.secret, pubkey, payTo)}`,
    stats: () => ({
      upstream: forwarder.upstream,
      queued: forwarder.queued,
      forwarded: forwarder.forwarded,
      refused: forwarder.refused,
      viewers: [...sockets.values()].filter((s) => s.set.size).length,
      sockets: [...sockets.values()].reduce((a, s) => a + s.set.size, 0),
      channels: channels.size,
    }),
    sweeper,
    async close() {
      await sweeper?.stop();
      forwarder.stop();
      for (const s of sockets.values()) for (const ws of s.set) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await journal.close();
    },
  };
}
