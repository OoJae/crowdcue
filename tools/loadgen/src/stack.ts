/**
 * The local load stack, on a devnet: one hub (the devnet's own H) and its relay, and several
 * streamers, each with its own fnn node, cue agent, overlay and stand-in VTube Studio.
 *
 *   viewer nodes (fleet) --> H --> S-1 ... S-M (fleet)
 *                            relay <-- agent-1 ... agent-M <-- overlay-1 ... overlay-M --> mock VTS
 *
 * Everything is real fnn and the real relay and agent code; only VTube Studio is a stand-in.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentConfig, type Tap, startAgent } from "@crowdcue/agent";
import type { Hex } from "@crowdcue/ckb";
import { CKB, DEVNET, type HeadlessOverlay, type Node, ROOT, deployment, devKeys, headlessOverlay, node, recordingLogger, settleRoute } from "../../e2e/src/stack.ts";
import { MockVts } from "@crowdcue/mock-vts";
import { RelayConfig, startRelay } from "@crowdcue/relay";
import YAML from "yaml";
import { type FleetNode, startFleet, stopFleet } from "./fleet.ts";
import { type Chain, balanceOf, fund } from "./fund.ts";
import type { StreamerTimes } from "./stats.ts";

/** What viewers tap in a load run: three VTube Studio hotkeys and an on-screen alert, no cooldowns. */
export const LOAD_EFFECTS = [
  { id: "wave", name: "Wave", emoji: "👋", description: "Make the avatar wave", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Wave" } },
  { id: "blush", name: "Blush", emoji: "😊", description: "Make the avatar blush", price: ((CKB * 15n) / 100n).toString(), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Blush" } },
  { id: "spin", name: "Spin", emoji: "🌀", description: "Spin the avatar", price: (CKB / 5n).toString(), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Spin" } },
  { id: "cheer", name: "Cheer", emoji: "🎉", description: "An on-screen cheer", price: (CKB / 20n).toString(), cooldownMs: 0, target: { kind: "overlay.alert" }, alert: { text: "Cheers!" } },
];

/**
 * The ramp's effects: eight hotkeys, as a rigged model has, and the alert. With three, one hotkey's
 * own cooldown in VTube Studio (5 frames) and the agent's gap between repeats of one hotkey (250 ms)
 * would set the ceiling instead of the payment path.
 */
export const RAMP_EFFECTS = [
  ...LOAD_EFFECTS.filter((e) => e.target.kind === "vts.hotkey"),
  ...["Nod", "Jump", "Wink", "Laugh", "Dance"].map((n) => ({
    id: n.toLowerCase(),
    name: n,
    emoji: "✨",
    description: `Make the avatar ${n.toLowerCase()}`,
    price: (CKB / 10n).toString(),
    cooldownMs: 0,
    target: { kind: "vts.hotkey", hotkeyName: n },
  })),
  ...LOAD_EFFECTS.filter((e) => e.target.kind !== "vts.hotkey"),
];

export interface LoadStackOptions {
  streamers: number;
  /** What viewers can tap. Default LOAD_EFFECTS. The stand-in VTube Studio gets a hotkey for each hotkey effect. */
  effects?: typeof LOAD_EFFECTS;
  /** The relay's limits on top of its defaults. */
  relayLimits?: Record<string, number | boolean>;
  /** The agents' limits on top of their defaults. */
  agentLimits?: Record<string, number | boolean>;
  /** What H puts in each channel to a streamer. */
  streamerChannel?: bigint;
  verbose?: boolean;
}

export interface Streamer {
  slug: string;
  node: FleetNode;
  vts: MockVts;
  overlay: HeadlessOverlay;
  agentUrl: string;
  close(): Promise<void>;
}

const STREAMER_P2P = 9300;
const STREAMER_RPC = 23300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const chainOf = (): Chain => {
  const dep = deployment();
  return dep.chain === "testnet" ? { kind: "testnet", ckbRpcUrl: dep.ckbRpcUrl } : { kind: "dev", ckbRpcUrl: dep.ckbRpcUrl, ...(dep.secp256k1DepGroup ? { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash as Hex } : {}) };
};

/** The devnet's own config for a role, as the fleet's template. */
export const template = (role: "viewer" | "streamer") => YAML.parse(readFileSync(join(DEVNET, "nodes", role, "config.yml"), "utf8")) as { fiber: Record<string, unknown>; rpc: Record<string, unknown> };

/** H's cells with the default lock, from the chain's indexer: how many opens it can fund at once. */
async function cellCount(c: Chain, args: Hex, atLeast: bigint): Promise<number> {
  const res = await fetch(c.ckbRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells", params: [{ script: { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args }, script_type: "lock", filter: { script_len_range: ["0x0", "0x1"] } }, "asc", "0x64"] }),
  });
  const body = (await res.json()) as { result?: { objects: Array<{ output: { capacity: string } }> } };
  return (body.result?.objects ?? []).filter((o) => BigInt(o.output.capacity) >= atLeast).length;
}

/**
 * The devnet's deployer pays for everything a load run needs: H's cells (one per open it funds at
 * once), the streamers' start-up CKB (a node accepts a channel only with some of its own), and the
 * viewers' wallets. Only what is missing is sent.
 */
export async function fundFromDeployer(to: Array<{ args: Hex; amount: bigint }>): Promise<number> {
  const key = devKeys().deployer?.privateKey as Hex | undefined;
  if (!key) throw new Error("this devnet has no deployer key to fund the load run from");
  const chain = chainOf();
  const missing: Array<{ args: Hex; amount: bigint }> = [];
  for (const t of to) if ((await balanceOf(chain, t.args)) < t.amount / 2n) missing.push(t);
  await fund(chain, key, missing);
  return missing.length;
}

export async function ensureHubCells(H: Node, cells: number, each: bigint): Promise<void> {
  const args = devKeys().hub?.args as Hex | undefined;
  if (!args) throw new Error("this devnet has no hub key");
  const chain = chainOf();
  const have = await cellCount(chain, args, each);
  if (have >= cells) return;
  const key = devKeys().deployer!.privateKey as Hex;
  await fund(chain, key, Array.from({ length: cells - have }, () => ({ args, amount: each })));
  // fnn reads its cells from the chain; give the indexer a block or two.
  await sleep(3000);
  void H;
}

export async function startLoadStack(o: LoadStackOptions) {
  const dep = deployment();
  if (dep.chain === "testnet") throw new Error("the local load stack runs on a devnet; a testnet run uses the WAN harness");
  const H = await node("hub");
  const dir = join(DEVNET, "load");
  mkdirSync(dir, { recursive: true });

  // One stand-in VTube Studio per streamer, like one PC each.
  const tokens = Array.from({ length: o.streamers }, (_, i) => ({ slug: `load-${i + 1}`, token: randomBytes(24).toString("hex") }));
  const streamerChannel = o.streamerChannel ?? 2000n * CKB;

  const sNodes = await startFleet({ fnn: join(ROOT, ".bin/fnn"), dir: join(dir, "nodes"), logDir: join(DEVNET, "logs/load"), template: template("streamer"), prefix: "load-s", count: o.streamers, p2pBase: STREAMER_P2P, rpcBase: STREAMER_RPC, fiber: { auto_accept_channel_ckb_funding_amount: 0 } });
  try {
    await fundFromDeployer(sNodes.map((n) => ({ args: n.args, amount: 1000n * CKB })));
    await ensureHubCells(H, 24, 3000n * CKB);

    const relayLog = recordingLogger("relay", !!o.verbose);
    const relay = await startRelay(
      RelayConfig.parse({
        host: "127.0.0.1",
        port: 0,
        hub: { rpcUrl: H.rpcUrl, ckbRpcUrl: dep.ckbRpcUrl, streamerChannel: { open: true, fundingAmount: streamerChannel.toString() } },
        streamers: tokens,
        accept: { enabled: true, pollMs: 300, maxConcurrent: 16 },
        // Every simulated viewer shares this machine's address, so the per-address limits are raised.
        // Per viewer and per streamer, the limits are the deployed ones unless the run says otherwise.
        limits: { ipTapsPerSecond: 10_000, ipTapBurst: 10_000, registrationsPerMinute: 10_000, sessionsPerMinute: 10_000, ...o.relayLimits },
      }),
      { log: relayLog },
    );

    const streamerTimes = new Map<string, StreamerTimes>();
    const onTap = (t: Readonly<Tap>) => {
      if (!["received", "firing", "acked", "settled", "released"].includes(t.state)) return;
      const s = streamerTimes.get(t.hash) ?? {};
      s[t.state as keyof StreamerTimes] ??= t.at;
      streamerTimes.set(t.hash, s);
    };

    const agentLogs: Array<ReturnType<typeof recordingLogger>> = [];
    const streamers: Streamer[] = [];
    for (const [i, n] of sNodes.entries()) {
      const { slug, token } = tokens[i]!;
      const dataDir = join(dir, "agents", slug);
      mkdirSync(dataDir, { recursive: true });
      const seedFile = join(dataDir, "seed");
      if (!existsSync(seedFile)) writeFileSync(seedFile, randomBytes(32).toString("hex"), { mode: 0o600 });
      const overlayToken = randomBytes(24).toString("hex");
      const effects = o.effects ?? LOAD_EFFECTS;
      const hotkeys = effects.flatMap((e, k) => (e.target.kind === "vts.hotkey" && "hotkeyName" in e.target ? [{ hotkeyID: `${(k + 1).toString(16).padStart(2, "0")}${"5e".repeat(15)}`, name: e.target.hotkeyName as string, type: "TriggerAnimation" }] : []));
      const vts = await new MockVts({ port: 0, hotkeys }).start();
      const log = recordingLogger(`agent-${slug}`, !!o.verbose);
      agentLogs.push(log);
      const agent = await startAgent(
        AgentConfig.parse({
          slug,
          name: `Load streamer ${i + 1}`,
          network: "dev",
          asset: { kind: "ckb" },
          fnn: { rpcUrl: n.rpcUrl },
          seed: readFileSync(seedFile, "utf8").trim(),
          relay: { url: `${relay.url.replace(/^http/, "ws")}/agent`, token },
          overlay: { host: "127.0.0.1", port: 0, token: overlayToken },
          hub: { pubkey: H.pubkey },
          ckbRpcUrl: dep.ckbRpcUrl,
          dataDir,
          effects,
          limits: { ackTimeoutMs: 10_000, ...o.agentLimits },
        }),
        { log, overlayDir: join(ROOT, "apps/overlay/dist"), studioDir: join(ROOT, "apps/studio/dist"), onTap },
      );
      const overlay = headlessOverlay(agent.url, overlayToken, vts.url);
      streamers.push({
        slug,
        node: n,
        vts,
        overlay,
        agentUrl: agent.url,
        async close() {
          overlay.stop();
          await agent.close(3000);
          await vts.stop();
        },
      });
    }

    // Each streamer's channel from H, ready and with room.
    await Promise.all(streamers.map((s) => settleRoute(H.rpc, s.node.pubkey, (streamerChannel * 30n) / 100n)));

    return {
      H,
      relay,
      relayLog,
      agentLogs,
      streamers,
      streamerTimes,
      /** H's process id, for its CPU and memory. */
      hubPid: Number(readFileSync(join(DEVNET, "hub.pid"), "utf8").trim()),
      async stop() {
        for (const s of streamers) await s.close().catch(() => undefined);
        await relay.close();
        await stopFleet(sNodes);
      },
    };
  } catch (e) {
    await stopFleet(sNodes);
    throw e;
  }
}

export type LoadStack = Awaited<ReturnType<typeof startLoadStack>>;
