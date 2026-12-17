/**
 * More native viewer nodes on the local devnet, for runs that need several viewers at once (each
 * viewer's channel to the hub carries at most 20 payments in flight, as production allows).
 *
 * Each node is an fnn like the devnet's own viewer, with its own directory under
 * <devnet>/e2e-viewers/<name>, its own ports, and one of the devnet's funded test keys for its CKB.
 * The directory is kept between runs, so a node's channel to the hub is reused.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FiberRpc } from "@crowdcue/fiber-rpc";
import YAML from "yaml";
import { DEVNET, type Node, ROOT, devKeys, until } from "./stack.ts";

export interface ExtraViewer extends Node {
  name: string;
  stop(): Promise<void>;
}

/** `index` picks the ports: p2p 8470+index, RPC 21870+index. `key` names a funded key in keys.json. */
export async function startViewerNode(name: string, key: string, index: number): Promise<ExtraViewer> {
  const dir = join(DEVNET, "e2e-viewers", name);
  const p2p = 8470 + index;
  const rpcPort = 21870 + index;
  mkdirSync(join(dir, "ckb"), { recursive: true });
  const secret = devKeys()[key]?.privateKey;
  if (!secret) throw new Error(`${DEVNET}/keys.json has no ${key} key`);
  writeFileSync(join(dir, "ckb", "key"), secret.replace(/^0x/, ""), { mode: 0o600 });
  const password = `password-${name}`;
  const config = YAML.parse(readFileSync(join(DEVNET, "nodes/viewer/config.yml"), "utf8")) as { fiber: Record<string, unknown>; rpc: Record<string, unknown> };
  config.fiber.listening_addr = `/ip4/127.0.0.1/tcp/${p2p}`;
  config.fiber.announced_addrs = [`/ip4/127.0.0.1/tcp/${p2p}`];
  config.fiber.announced_node_name = `crowdcue-${name}`;
  config.rpc.listening_addr = `127.0.0.1:${rpcPort}`;
  writeFileSync(join(dir, "config.yml"), YAML.stringify(config, { lineWidth: 0 }));

  const logFile = join(DEVNET, "logs", `${name}.log`);
  mkdirSync(join(DEVNET, "logs"), { recursive: true });
  const out = openSync(logFile, "a");
  const child: ChildProcess = spawn(join(ROOT, ".bin/fnn"), ["-c", join(dir, "config.yml"), "-d", dir], {
    env: { ...process.env, FIBER_SECRET_KEY_PASSWORD: password, RUST_LOG: process.env.RUST_LOG ?? "info" },
    stdio: ["ignore", out, out],
  });
  let exited = false;
  child.on("exit", () => void (exited = true));

  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const rpc = new FiberRpc(rpcUrl);
  const info = await until(`${name}'s node to answer (log: ${logFile})`, async () => {
    if (exited) throw new Error(`${name}'s node exited at start; see ${logFile}`);
    return rpc.nodeInfo().catch(() => null);
  }, 30_000, 200);
  return {
    name,
    rpc,
    rpcUrl,
    pubkey: info.pubkey,
    address: info.addresses.find((a) => !a.includes("/ws")) ?? info.addresses[0]!,
    async stop() {
      if (exited) return;
      child.kill("SIGTERM");
      await until(`${name}'s node to stop`, () => exited, 15_000, 100).catch(() => child.kill("SIGKILL"));
    },
  };
}
