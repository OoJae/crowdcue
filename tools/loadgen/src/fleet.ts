/**
 * Many native fnn nodes from one config template: the load run's viewers, and its extra streamers.
 *
 * Each node gets a folder of its own (`<dir>/<name>`), its own ports and its own CKB key. The folder
 * is kept between runs: the key, and so the node's channels, are reused next time.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Hex, randomPrivateKey } from "@crowdcue/ckb";
import { FiberRpc } from "@crowdcue/fiber-rpc";
import YAML from "yaml";

export interface FleetNode {
  name: string;
  rpc: FiberRpc;
  rpcUrl: string;
  pubkey: string;
  /** The node's CKB lock args (its wallet), where funding goes. */
  args: Hex;
  pid: number;
  alive(): boolean;
  stop(): Promise<void>;
}

export interface FleetOptions {
  /** The fnn binary. */
  fnn: string;
  /** Parent folder: node i lives in `<dir>/<prefix>-<i>`. */
  dir: string;
  logDir: string;
  /** A parsed fnn config to start from. Its listening and RPC addresses and node name are replaced. */
  template: { fiber: Record<string, unknown>; rpc: Record<string, unknown>; [k: string]: unknown };
  prefix: string;
  count: number;
  /** Node i listens on p2pBase + i and answers RPC on rpcBase + i, both on 127.0.0.1. */
  p2pBase: number;
  rpcBase: number;
  /** Extra fiber settings for every node (an auto-accept amount, say). */
  fiber?: Record<string, unknown>;
  /** Nodes started at once. */
  parallel?: number;
  /**
   * Announce each node with its 127.0.0.1 address, which a devnet's gossip expects. Off for a public
   * chain: the nodes then announce nothing, and only dial out.
   */
  announce?: boolean;
  /** Told each key made for a node's first start, before fnn encrypts it: to sweep the node's wallet later. */
  onKey?: (name: string, privateKey: Hex) => void;
  rustLog?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A key for the node's first start. fnn encrypts `ckb/key` in place once it has read it, so the
 * node's wallet is read back from fnn (node_info) rather than from this file.
 */
function giveKey(dir: string): Hex | null {
  const file = join(dir, "ckb", "key");
  if (existsSync(file)) return null;
  mkdirSync(join(dir, "ckb"), { recursive: true });
  const key = randomPrivateKey();
  writeFileSync(file, key.slice(2), { mode: 0o600 });
  return key;
}

export async function startNode(o: FleetOptions, i: number): Promise<FleetNode> {
  const name = `${o.prefix}-${i}`;
  const dir = join(o.dir, name);
  mkdirSync(dir, { recursive: true });
  const key = giveKey(dir);
  if (key) o.onKey?.(name, key);
  const p2p = o.p2pBase + i;
  const rpcPort = o.rpcBase + i;
  const config = structuredClone(o.template);
  const announce = o.announce ?? true;
  config.fiber = {
    ...config.fiber,
    ...o.fiber,
    listening_addr: `/ip4/127.0.0.1/tcp/${p2p}`,
    ...(announce ? { announced_addrs: [`/ip4/127.0.0.1/tcp/${p2p}`], announced_node_name: `crowdcue-${name}` } : { announced_addrs: [], announce_listening_addr: false, auto_announce_node: false }),
  };
  config.rpc = { ...config.rpc, listening_addr: `127.0.0.1:${rpcPort}` };
  writeFileSync(join(dir, "config.yml"), YAML.stringify(config, { lineWidth: 0 }));

  mkdirSync(o.logDir, { recursive: true });
  const logFile = join(o.logDir, `${name}.log`);
  const out = openSync(logFile, "a");
  const child: ChildProcess = spawn(o.fnn, ["-c", join(dir, "config.yml"), "-d", dir], {
    env: { ...process.env, FIBER_SECRET_KEY_PASSWORD: `password-${name}`, RUST_LOG: o.rustLog ?? "info" },
    stdio: ["ignore", out, out],
  });
  let exited = false;
  child.on("exit", () => void (exited = true));

  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const rpc = new FiberRpc(rpcUrl);
  const deadline = Date.now() + 45_000;
  type Info = { pubkey: string; default_funding_lock_script: { args: string } };
  let info: Info | null = null;
  while (!info) {
    if (exited) throw new Error(`${name} exited at start; see ${logFile}`);
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`${name} didn't answer on ${rpcUrl} within 45 s; see ${logFile}`);
    }
    info = (await rpc.nodeInfo().catch(() => null)) as Info | null;
    if (!info) await sleep(200);
  }
  const found = info as Info;
  return {
    name,
    rpc,
    rpcUrl,
    pubkey: found.pubkey,
    args: found.default_funding_lock_script.args as Hex,
    pid: child.pid ?? -1,
    alive: () => !exited,
    async stop() {
      if (exited) return;
      child.kill("SIGTERM");
      for (let t = 0; t < 150 && !exited; t++) await sleep(100);
      if (!exited) child.kill("SIGKILL");
    },
  };
}

/** Starts `count` nodes, `parallel` at a time. If one fails to start, the others are stopped. */
export async function startFleet(o: FleetOptions): Promise<FleetNode[]> {
  const nodes: FleetNode[] = [];
  const parallel = o.parallel ?? 10;
  try {
    for (let i = 0; i < o.count; i += parallel) {
      const batch = Array.from({ length: Math.min(parallel, o.count - i) }, (_, k) => startNode(o, i + k));
      const started = await Promise.allSettled(batch);
      for (const s of started) if (s.status === "fulfilled") nodes.push(s.value);
      const failed = started.find((s) => s.status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
    }
  } catch (e) {
    await Promise.all(nodes.map((n) => n.stop()));
    throw e;
  }
  return nodes;
}

export const stopFleet = (nodes: FleetNode[]) => Promise.all(nodes.map((n) => n.stop()));
