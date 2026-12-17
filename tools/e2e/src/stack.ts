/**
 * Brings up everything between a viewer's node and VTube Studio, in this process, on a local devnet:
 *
 *   viewer node --> hub node --> streamer node        (fnn, already running: `pnpm devnet:b:start`)
 *                     relay  <--  cue agent  <--  overlay  -->  mock VTube Studio
 *
 * Nothing here is mocked except VTube Studio itself: invoices, channels and payments are real fnn.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentConfig, type Logger, type ReviewItem, type Tap, startAgent } from "@crowdcue/agent";
import { type Channel, FiberRpc, fromHex, liveTlcs } from "@crowdcue/fiber-rpc";
import { MockObs } from "@crowdcue/mock-obs";
import { type MockAction, MockStreamerbot } from "@crowdcue/mock-streamerbot";
import { MockVts } from "@crowdcue/mock-vts";
import { OverlayCore } from "@crowdcue/overlay/core";
import { ObsClient } from "@crowdcue/overlay/obs";
import { GameClient } from "@crowdcue/overlay/game";
import { StreamerbotClient } from "@crowdcue/overlay/streamerbot";
import type { PlayResult, PlayerLike } from "@crowdcue/overlay/music";
import type { SocketFactory, SocketLike } from "@crowdcue/overlay/socket";
import type { SayResult, SpeechLike } from "@crowdcue/overlay/speech";
import { VtsClient } from "@crowdcue/overlay/vts";
import { type FireMessage, type MusicStatus, type SpeechStatus, type ViewerNodeConfig, WATCHTOWER_URL_PLACEHOLDER } from "@crowdcue/protocol";
import { RelayConfig, startRelay } from "@crowdcue/relay";
import { type WatchProxy, WatchProxyConfig, startWatchProxy } from "@crowdcue/watch-proxy";
import WebSocket from "ws";
import YAML from "yaml";
import { type Garden, startGarden } from "./garden.ts";
import { DEMO_TRACKS, wavMs, writeDemoTracks } from "./tracks.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const DEVNET = resolve(ROOT, process.env.CROWDCUE_DEVNET ?? ".devnet");
export const CKB = 100_000_000n;

interface Deployment {
  /** Left out on a local devnet. "testnet": hub and streamer nodes on the public CKB testnet (pnpm testnet:init). */
  chain?: "testnet";
  ckbRpcUrl: string;
  /** The local chain's spec file. The testnet has none: nodes know it by name. */
  spec?: string;
  /** A local chain only: where its secp256k1 dep group is. */
  secp256k1DepGroup?: { txHash: string };
  fiberScripts: Array<{ name?: string; script?: { code_hash: string } }>;
  udtWhitelist: unknown[];
  nodes: Record<string, { p2p: number; rpc: number }>;
}
export const deployment = (): Deployment => JSON.parse(readFileSync(join(DEVNET, "deployment.json"), "utf8")) as Deployment;
export const onTestnet = (): boolean => deployment().chain === "testnet";
/** The devnet's funded test keys (`browser1`…`browser4` are for browser wallets). On testnet: `hub`, `streamer` and a test `viewer`. */
export const devKeys = (): Record<string, { privateKey: string; args: string; address?: string }> => JSON.parse(readFileSync(join(DEVNET, "keys.json"), "utf8"));

/** CKB held on chain by the default (secp256k1) lock with these args, in shannons. Asks the chain's indexer. */
export async function onChainCkb(args: string): Promise<bigint> {
  const script = { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args };
  const res = await fetch(deployment().ckbRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params: [{ script, script_type: "lock" }] }),
  });
  const body = (await res.json()) as { result?: { capacity: string } | null; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return BigInt(body.result?.capacity ?? "0x0");
}

/**
 * What a browser wallet on this devnet is started with: the hub as bootnode (the relay fills in its
 * address), the devnet's scripts and chain spec, and W as the watchtower, as in spike 3.
 */
/**
 * `watchProxy`: the node registers its channels with W through the watch proxy, at the URL the relay
 * gives each signed-in viewer. Otherwise it talks to W directly, as in spike 3.
 */
export function viewerNodeConfig(o: { watchProxy?: boolean } = {}): ViewerNodeConfig {
  const dep = deployment();
  const testnet = dep.chain === "testnet";
  const config = {
    fiber: {
      listening_addr: "/ip4/0.0.0.0/tcp/8228",
      bootnode_addrs: ["${HUB_ADDRESS}"],
      announce_listening_addr: false,
      // The hub here announces a 127.0.0.1 address. A node without this setting counts each such
      // announcement as a gossip violation, and after four (about 30 s) bans the hub for ten minutes.
      // A deployed hub announces a public address, or none, and its viewers don't need this.
      announce_private_addr: true,
      chain: testnet ? "testnet" : "dev",
      scripts: dep.fiberScripts,
      // The local testnet setup has no operator watchtower yet (M4): the browser node watches its own channel while it is open.
      ...(testnet ? {} : { standalone_watchtower_rpc_url: o.watchProxy ? WATCHTOWER_URL_PLACEHOLDER : `ws://127.0.0.1:${dep.nodes.watchtower!.rpc}`, disable_built_in_watchtower: true }),
    },
    rpc: { listening_addr: "127.0.0.1:8227" },
    ckb: { rpc_url: dep.ckbRpcUrl, udt_whitelist: dep.udtWhitelist },
    services: ["fiber", "rpc", "ckb"],
  };
  const yaml = YAML.stringify(config, { lineWidth: 0 });
  if (testnet) return { chain: "testnet", config: yaml, ckbRpcUrl: dep.ckbRpcUrl };
  return { chain: "dev", config: yaml, spec: readFileSync(dep.spec!, "utf8"), ckbRpcUrl: dep.ckbRpcUrl };
}

export interface Node {
  rpc: FiberRpc;
  rpcUrl: string;
  pubkey: string;
  address: string;
}
export async function node(role: "viewer" | "hub" | "streamer"): Promise<Node> {
  const dep = deployment();
  const rpcUrl = `http://127.0.0.1:${dep.nodes[role]!.rpc}`;
  const rpc = new FiberRpc(rpcUrl);
  const info = await rpc.nodeInfo().catch((e) => {
    throw new Error(`the ${role} node at ${rpcUrl} isn't answering (${e instanceof Error ? e.message : e}). Start it first: ${dep.chain === "testnet" ? "pnpm testnet:start" : "pnpm devnet:b:start"}`);
  });
  return { rpc, rpcUrl, pubkey: info.pubkey, address: info.addresses.find((a) => !a.includes("/ws")) ?? info.addresses[0]! };
}

/** Writes what a recording logger collected to `file`, one line per entry, so a failed run can be read afterwards. */
export function saveLog(file: string, log: { lines: Array<{ t: number; level: string; msg: string; fields?: Record<string, unknown> }> }): void {
  const text = log.lines
    .map((l) => `${new Date(l.t).toISOString()} ${l.level.toUpperCase().padEnd(7)} ${l.msg}${l.fields ? ` ${JSON.stringify(l.fields, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Error ? v.message : v))}` : ""}`)
    .join("\n");
  writeFileSync(file, `${text}\n`);
}

/** Collects log lines, and optionally prints them. */
export function recordingLogger(name: string, print: boolean): Logger & { lines: Array<{ t: number; level: string; msg: string; fields?: Record<string, unknown> }> } {
  const lines: Array<{ t: number; level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const push = (level: string) => (msg: string, fields?: Record<string, unknown>) => {
    lines.push({ t: Date.now(), level, msg, ...(fields ? { fields } : {}) });
    if (print || level === "anomaly") console.log(`  [${name}] ${level} ${msg}${fields ? ` ${JSON.stringify(fields, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Error ? v.message : v))}` : ""}`);
  };
  return { lines, info: push("info"), warn: push("warn"), error: push("error"), anomaly: push("anomaly") };
}

export const EFFECTS = [
  { id: "wave", name: "Wave", emoji: "👋", description: "Make the avatar wave", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Wave" } },
  { id: "hat", name: "Hat", emoji: "🎩", description: "Put a hat on", price: (CKB / 4n).toString(), cooldownMs: 3000, target: { kind: "vts.hotkey", hotkeyName: "Hat" } },
  { id: "blush", name: "Blush", emoji: "😊", description: "Make the avatar blush", price: ((CKB * 15n) / 100n).toString(), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Blush" } },
  { id: "spin", name: "Spin", emoji: "🌀", description: "Spin the avatar", price: (CKB / 5n).toString(), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Spin" } },
  { id: "cheer", name: "Cheer", emoji: "🎉", description: "An on-screen cheer", price: (CKB / 20n).toString(), cooldownMs: 0, target: { kind: "overlay.alert" }, alert: { text: "Cheers!" } },
  { id: "backflip", name: "Backflip", emoji: "🤸", description: "Needs a hotkey this model doesn't have", price: (CKB / 2n).toString(), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Backflip" } },
  { id: "tomato", name: "Tomato", emoji: "🍅", description: "Throw a tomato at the avatar", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "vts.item", fileName: "tomato.png", durationMs: 1500 } },
  { id: "headbang", name: "Headbang", emoji: "🤘", description: "The avatar rocks out", price: ((CKB * 15n) / 100n).toString(), cooldownMs: 0, target: { kind: "vts.parameter", moves: [{ id: "FaceAngleY", value: 18 }], shape: "wave", hz: 3, durationMs: 1500 } },
  {
    id: "boss",
    name: "Boss mode",
    emoji: "👹",
    description: "A red tint, the Boss preset and an angry face",
    price: (CKB / 2n).toString(),
    cooldownMs: 0,
    target: {
      kind: "combo",
      steps: [
        { kind: "vts.tint", color: "#ff2a2a", durationMs: 2000 },
        { kind: "vts.postprocessing", preset: "Boss", durationMs: 2000 },
        { kind: "vts.expression", expressionFile: "Angry.exp3.json", durationMs: 2000 },
        { kind: "obs.filter", sourceName: "Webcam", filterName: "Red", durationMs: 2000 },
      ],
    },
  },
  // OBS, through the stand-in obs-websocket's setup (tools/mock-obs).
  { id: "shake", name: "Shake", emoji: "📳", description: "Shake the webcam", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 1500 } },
  { id: "confetti", name: "Confetti", emoji: "🎊", description: "Confetti over the stream", price: ((CKB * 15n) / 100n).toString(), cooldownMs: 0, target: { kind: "obs.source", sourceName: "Confetti", durationMs: 1500 } },
  { id: "horn", name: "Horn", emoji: "📯", description: "An air horn", price: (CKB / 20n).toString(), cooldownMs: 0, target: { kind: "obs.media", inputName: "Horn" } },
  { id: "jumpscare", name: "Jumpscare", emoji: "😱", description: "Cut to the jumpscare scene", price: (CKB / 4n).toString(), cooldownMs: 5000, target: { kind: "obs.scene", sceneName: "Jumpscare", durationMs: 1500 } },
  // Read aloud by the overlay, after the streamer approves it. Charged once reading starts.
  { id: "shout", name: "Shout-out", emoji: "📣", description: "Your message, read out on stream", price: (CKB / 5n).toString(), cooldownMs: 0, target: { kind: "overlay.tts" }, message: { maxChars: 150, review: true, reviewMs: 120_000 } },
  // A song from the streamer's list, played by the overlay one at a time. Charged once it is playing.
  { id: "song", name: "Song request", emoji: "🎵", description: "Pick a song to play on stream", price: (CKB / 5n).toString(), cooldownMs: 0, target: { kind: "overlay.track" }, request: { tracks: DEMO_TRACKS } },
  // In the streamer's game (Slime Garden, through Crowdcue Game Link). Charged once the game says it happened.
  { id: "slimes", name: "Slime drop", emoji: "🟢", description: "Three slimes hop into the streamer's game", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "game.action", action: "spawn-slime", params: { count: 3 } } },
  { id: "rain", name: "Garden rain", emoji: "🌧️", description: "Rain in the streamer's game: flowers grow faster", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "game.action", action: "rain", params: { seconds: 12 } } },
];

export interface StackOptions {
  verbose?: boolean;
  /** Fixed ports for a demo; random for tests. */
  relayPort?: number;
  agentPort?: number;
  vtsPort?: number;
  obsPort?: number;
  /** Serve the built pay page from the relay, with a browser-wallet config for this devnet. */
  pay?: boolean;
  /** Use these effects instead of the test set. */
  effects?: unknown[];
  /**
   * Price effects in the devnet's test-USD (an xUDT with 6 decimals, as USDC has: $0.10 is 100000) instead of
   * CKB. The hub then opens a token channel to the streamer, of `hubUdtFunding` units (default $500).
   */
  testUsd?: boolean;
  hubUdtFunding?: bigint;
  /** The relay's per-viewer and per-streamer limits as a deployment has them, instead of raised for one test viewer. */
  realLimits?: boolean;
  /** Set these relay limits (RelayConfig.limits) on top of the above. */
  relayLimits?: Record<string, number | boolean>;
  /** The real VTube Studio's API address. The stand-in is then not started, and the overlay URL points here. */
  vtsUrl?: string;
  /** The real OBS's obs-websocket address, and its password. The stand-in is then not started. */
  obsUrl?: string;
  obsPassword?: string;
  /** The stand-in Streamer.bot's actions. It always runs, with a password, as Streamer.bot can. */
  streamerbotActions?: MockAction[];
  /** Told of each tap's state changes on the agent. */
  onTap?: (tap: Readonly<Tap>) => void;
  /** Told when the messages waiting for the streamer's approval change. */
  onReview?: (messages: ReviewItem[]) => void;
  /** Start a headless overlay here. A demo opens the real page in a browser or OBS instead. */
  overlay?: boolean;
  ackTimeoutMs?: number;
  /** What the hub puts into its channel to the streamer's node, in shannons. Default 500 CKB. */
  hubFunding?: bigint;
  /** Keep the tap journal here, so an agent restart finds it. */
  dataDir?: string;
  seed?: string;
  /** Free taps for new viewers, paid by the hub. `true` uses the relay's defaults. */
  sponsor?: boolean | { tapsPerViewer?: number; maxPrice?: string; perIpPerDay?: number; perDay?: number };
  /** Fund new viewers' channels from the deployment's `treasury` key; with `udt`, channels in test-USD too. */
  treasury?: boolean | TreasuryOptions;
  /** Real-money caps (RelayConfig.realMoney), in shannons. Under them the relay takes no treasury and gives no free taps. */
  realMoney?: { maxChannel?: string; maxPrice?: string; perViewerPerDay?: string; perStreamerPerDay?: string };
  /** The hub's CKB price for the pay page's "≈" dollar figures (RelayConfig.ckbPrice). */
  ckbPrice?: { usd: number; at: number };
  /** Keep the relay's viewers, free-tap counts and treasury slots here. Left out, they last until the stack stops. */
  relayDataDir?: string;
  /** The relay's per-viewer pledge limits (RelayConfig.goals). */
  relayGoals?: { maxUnpaidPerViewer?: number; maxHeldPerViewer?: number; pledgeWaitMs?: number };
  /** The agent's goal settings (AgentConfig.goals). */
  agentGoals?: { maxPledges?: number; maxOpen?: number; countWaitMs?: number; rewardWindowMs?: number };
  /**
   * Put the watch proxy in front of the devnet's watchtower W, and have browser wallets register
   * their channels through it (the default with `pay` on the devnet). `false`: they talk to W directly.
   */
  watchProxy?: boolean;
  /** The watch proxy's sweep-back job, returning what W settles to the viewer (default on with the proxy). */
  sweep?: boolean | { dustAfterMs?: number; pollMs?: number };
  /** When the relay has the hub drop viewers whose pages went quiet (RelayConfig.presence). */
  relayPresence?: { staleMs?: number; checkMs?: number };
  /** The agent's settings for messages read aloud (AgentConfig.messages): blocked words, how many wait. */
  agentMessages?: { blocked?: string[]; maxWaiting?: number };
  /** How many song requests may wait (AgentConfig.music.maxWaiting). The songs are always the generated ones. */
  agentMusic?: { maxWaiting?: number };
  /** The agent's chat bots (AgentConfig.chat): the platforms' apps, and their addresses for fakes. */
  agentChat?: Record<string, unknown>;
  /** The chat bots' timings (startAgent's chatTiming). */
  agentChatTiming?: Record<string, number>;
  /** The relay's Kick app (RelayConfig.kick), with Kick's addresses for a fake. */
  relayKick?: Record<string, unknown>;
  /** Slime Garden's ports (its page, and Game Link). Random for tests. */
  gardenPort?: number;
  gamePort?: number;
  /**
   * On the local chain, wait (default) until the hub's route to the streamer has settled before
   * handing over: one ready channel with room, nothing opening. See `settleRoute`.
   */
  settleRoute?: boolean;
}

/** The watch proxy's sweep on the devnet: W's own key (the devnet wrote it to W's ckb/key), and fnn's two locks. */
function sweepConfig(o: { dustAfterMs?: number; pollMs?: number }) {
  const dep = deployment();
  const key = devKeys().watchtower?.privateKey;
  const code = (name: string) => dep.fiberScripts.find((s) => s.name === name)?.script?.code_hash;
  const t = (dep as unknown as { testUsd?: { script: { codeHash: string; hashType: string }; cellDep: { txHash: string; index: number } } }).testUsd;
  if (!key || !dep.secp256k1DepGroup || !code("CommitmentLock") || !code("FundingLock")) throw new Error("this devnet has no watchtower key or doesn't name fnn's locks");
  return {
    chain: "dev",
    ckbRpcUrl: dep.ckbRpcUrl,
    secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash,
    privateKey: key,
    commitmentLockCodeHash: code("CommitmentLock"),
    fundingLockCodeHash: code("FundingLock"),
    // The devnet makes a block a second.
    pollMs: o.pollMs ?? 1000,
    ...(o.dustAfterMs !== undefined ? { dustAfterMs: o.dustAfterMs } : {}),
    // So a force-closed channel in test-USD comes back too.
    ...(t ? { xudt: { codeHash: t.script.codeHash, hashType: t.script.hashType, outPoint: t.cellDep } } : {}),
  };
}

export interface TreasuryOptions {
  slots?: number;
  fundingAmount?: string;
  grantTtlMs?: number;
  expectedOpenMs?: number;
  /** Channels in the deployment's test-USD as well, from the treasury key's own test-USD. */
  udt?: { slots?: number; fundingAmount?: string };
}

/** The relay's treasury settings for this deployment: its key, its chain, and Fiber's funding lock there. */
export function treasuryConfig(o: TreasuryOptions = {}) {
  const dep = deployment();
  const testUsd = (dep as unknown as { testUsd?: { cellDep: { txHash: string; index: number } } }).testUsd;
  if (o.udt && !testUsd) throw new Error(`${DEVNET}/deployment.json has no test-USD for the treasury to fund channels in`);
  const key = devKeys().treasury?.privateKey;
  if (!key) throw new Error(`${DEVNET}/keys.json has no treasury key${dep.chain === "testnet" ? ": run pnpm testnet:init again and fund the treasury address" : ""}`);
  const fundingLock = dep.fiberScripts.find((s) => s.name === "FundingLock")?.script?.code_hash;
  if (!fundingLock) throw new Error("the deployment doesn't name Fiber's FundingLock script");
  return {
    privateKey: key,
    chain: dep.chain === "testnet" ? "testnet" : "dev",
    ckbRpcUrl: dep.ckbRpcUrl,
    ...(dep.secp256k1DepGroup ? { secp256k1DepGroupTxHash: dep.secp256k1DepGroup.txHash } : {}),
    fundingLockCodeHash: fundingLock,
    slots: o.slots ?? 2,
    ...(o.fundingAmount ? { fundingAmount: o.fundingAmount } : {}),
    ...(o.grantTtlMs ? { grantTtlMs: o.grantTtlMs } : {}),
    ...(o.udt && testUsd
      ? { udt: { script: testUsdScript(), cellDep: { txHash: testUsd.cellDep.txHash, index: testUsd.cellDep.index }, slots: o.udt.slots ?? 1, ...(o.udt.fundingAmount ? { fundingAmount: o.udt.fundingAmount } : {}) } }
      : {}),
    // Until it has timed three openings itself, the relay tells viewers this. A devnet block comes every second.
    expectedOpenMs: o.expectedOpenMs ?? (dep.chain === "testnet" ? 100_000 : 15_000),
    // The devnet makes a block a second: look at the slots more often than a deployment would.
    tickMs: dep.chain === "testnet" ? 3000 : 1000,
  };
}

export interface HeadlessOverlay {
  core: OverlayCore;
  vts: VtsClient;
  obs: ObsClient | null;
  speech: FakeSpeech;
  player: FakePlayer;
  game: GameClient | null;
  streamerbot: StreamerbotClient | null;
  alerts: FireMessage[];
  /** Each message shown as a caption: the tap's hash and the text. */
  captions: Array<{ id: string; text: string }>;
  /** Each song shown as now playing: the tap's hash and the title. */
  playing: Array<{ id: string; title: string }>;
  stop(): void;
}

/**
 * The browser's text-to-speech where there is none: a message "reads" for `readMs`, so the agent
 * sees speech start, then end, as with a real voice. `available` and `failNext` stand in for an
 * OBS without voices and a voice that errors.
 */
export class FakeSpeech implements SpeechLike {
  available = true;
  readMs = 1200;
  failNext = false;
  /** Every message read, with when it started and ended. */
  readonly said: Array<{ text: string; at: number; endedAt?: number }> = [];
  onChange: () => void = () => undefined;
  private current: (() => void) | null = null;

  status(): SpeechStatus {
    return this.available ? { available: true, voices: [{ name: "Test voice", lang: "en-US", default: true }] } : { available: false };
  }

  setAvailable(v: boolean): void {
    this.available = v;
    this.onChange();
  }

  async say(text: string): Promise<SayResult> {
    if (!this.available) return { ok: false, reason: "tts_unavailable", detail: "no voices" };
    if (this.failNext) {
      this.failNext = false;
      return { ok: false, reason: "tts_failed", detail: "the voice reported an error" };
    }
    this.cancel();
    const rec: { text: string; at: number; endedAt?: number } = { text, at: Date.now() };
    this.said.push(rec);
    const done = new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        if (this.current === end) this.current = null;
        rec.endedAt = Date.now();
        resolve();
      };
      const timer = setTimeout(end, this.readMs);
      this.current = end;
    });
    return { ok: true, done };
  }

  cancel(): void {
    this.current?.();
  }
}

/**
 * An audio player where there is none. It fetches the song from the agent as the page's audio
 * element would (the overlay's token in the URL, so a wrong one fails the song), then "plays" it for
 * its length. `available` and `failNext` stand in for a tab nobody clicked and a file that won't play.
 */
export class FakePlayer implements PlayerLike {
  available = true;
  failNext = false;
  /** How long a song plays; null: its real length, from the file. */
  playMs: number | null = null;
  /** Every song played: its URL, its size, when it started and ended. */
  readonly played: Array<{ url: string; bytes: number; at: number; endedAt?: number }> = [];
  onChange: () => void = () => undefined;
  private current: (() => void) | null = null;

  status(): MusicStatus {
    return { available: this.available };
  }

  setAvailable(v: boolean): void {
    this.available = v;
    this.onChange();
  }

  async play(url: string, _volume: number, timeoutMs: number): Promise<PlayResult> {
    if (!this.available) return { ok: false, reason: "player_unavailable", detail: "the browser wants a click on the page before it plays sound" };
    let body: ArrayBuffer;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return { ok: false, reason: "track_failed", detail: `the song couldn't be loaded: HTTP ${r.status}` };
      body = await r.arrayBuffer();
    } catch (e) {
      return { ok: false, reason: "track_failed", detail: `the song couldn't be loaded: ${(e as Error).message}` };
    }
    if (this.failNext) {
      this.failNext = false;
      return { ok: false, reason: "track_failed", detail: "the song couldn't be loaded: MEDIA_ERR_DECODE" };
    }
    this.stop();
    const rec: { url: string; bytes: number; at: number; endedAt?: number } = { url, bytes: body.byteLength, at: Date.now() };
    this.played.push(rec);
    const ms = this.playMs ?? wavMs(body);
    const done = new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        if (this.current === end) this.current = null;
        rec.endedAt = Date.now();
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.current = end;
    });
    return { ok: true, done };
  }

  stop(): void {
    this.current?.();
  }
}

/** A Node WebSocket where the overlay's code expects a browser one. */
export const socket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;

/** Survives the headless overlay's restarts, as the page's localStorage survives a reload. */
const headlessUndo = new Map<string, string>();
const undoStore = (key: string) => ({ get: () => headlessUndo.get(key) ?? null, set: (v: string | null) => void (v === null ? headlessUndo.delete(key) : headlessUndo.set(key, v)) });

/** The overlay's logic running in Node, connected to the agent and to (mock) VTube Studio and OBS like the page in OBS. */
export function headlessOverlay(agentUrl: string, token: string, vtsUrl: string, obsAt?: { url: string; password?: string }, gameAt?: { url: string; key: string }, speech = new FakeSpeech(), player = new FakePlayer(), sbAt?: { url: string; password?: string }): HeadlessOverlay {
  const alerts: FireMessage[] = [];
  const captions: Array<{ id: string; text: string }> = [];
  const playing: Array<{ id: string; title: string }> = [];
  let stored: string | null = null;
  const vts = new VtsClient({ url: vtsUrl, pluginName: "Crowdcue", pluginDeveloper: "Crowdcue", tokens: { get: () => stored, set: (t) => void (stored = t) }, socket, onStatus: () => core.vtsChanged(), undoStore: undoStore("vts") });
  const obs = obsAt ? new ObsClient({ url: obsAt.url, ...(obsAt.password ? { password: obsAt.password } : {}), socket, onStatus: () => core.obsChanged(), undoStore: undoStore("obs") }) : null;
  const game = gameAt ? new GameClient({ url: gameAt.url, key: gameAt.key, socket, onStatus: () => core.gameChanged() }) : null;
  const streamerbot = sbAt ? new StreamerbotClient({ url: sbAt.url, ...(sbAt.password ? { password: sbAt.password } : {}), socket, onStatus: () => core.streamerbotChanged() }) : null;
  const core: OverlayCore = new OverlayCore({
    agentUrl: `${agentUrl.replace(/^http/, "ws")}/overlay/ws`,
    token,
    socket,
    vts,
    ...(obs ? { obs } : {}),
    speech,
    player,
    musicUrl: (effectId, trackId) => `${agentUrl}/overlay/music/${encodeURIComponent(effectId)}/${encodeURIComponent(trackId)}?token=${encodeURIComponent(token)}`,
    ...(game ? { game } : {}),
    ...(streamerbot ? { streamerbot } : {}),
    inObs: true,
    onAir: true,
    ui: { connection: () => undefined, welcome: () => undefined, alert: (f) => void alerts.push(f), caption: (f, text) => void captions.push({ id: f.id, text }), nowPlaying: (f, track) => void playing.push({ id: f.id, title: track.title }) },
  });
  speech.onChange = () => core.speechChanged();
  player.onChange = () => core.musicChanged();
  vts.start();
  obs?.start();
  game?.start();
  streamerbot?.start();
  core.start();
  return {
    core,
    vts,
    obs,
    speech,
    player,
    game,
    streamerbot,
    alerts,
    captions,
    playing,
    stop() {
      core.stop();
      vts.stop();
      obs?.stop();
      game?.stop();
      streamerbot?.stop();
    },
  };
}

export async function startStack(opts: StackOptions = {}) {
  const dep = deployment();
  // A native viewer node exists only on the devnet; on testnet the viewers are browsers.
  const [nativeViewer, H, S] = await Promise.all([dep.nodes.viewer ? node("viewer") : null, node("hub"), node("streamer")]);
  const slug = "demo";
  const relayToken = randomBytes(24).toString("hex");
  const overlayToken = randomBytes(24).toString("hex");
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "crowdcue-agent-"));
  mkdirSync(dataDir, { recursive: true });
  // The seed derives every invoice's preimage, so a restarted agent must find the same one.
  const seedFile = join(dataDir, "seed");
  const seed = opts.seed ?? (existsSync(seedFile) ? readFileSync(seedFile, "utf8").trim() : randomBytes(32).toString("hex"));
  writeFileSync(seedFile, seed, { mode: 0o600 });
  // The generated songs, for the song request effect.
  const musicDir = join(dataDir, "music");
  writeDemoTracks(musicDir);

  const vts = new MockVts({ port: opts.vtsPort ?? 0 });
  if (!opts.vtsUrl) await vts.start();
  const vtsUrl = opts.vtsUrl ?? vts.url;
  // The stand-in OBS has a password, as a real obs-websocket does by default.
  const obsPassword = opts.obsUrl ? opts.obsPassword : randomBytes(12).toString("base64url");
  const obs = new MockObs({ port: opts.obsPort ?? 0, password: obsPassword ?? null });
  if (!opts.obsUrl) await obs.start();
  const obsAt = { url: opts.obsUrl ?? obs.url, ...(obsPassword ? { password: obsPassword } : {}) };
  // The streamer's game: Slime Garden, made for the demo, speaking Crowdcue Game Link.
  const garden: Garden = await startGarden({ port: opts.gardenPort ?? 0, gamePort: opts.gamePort ?? 0 });
  const gameAt = { url: garden.linkUrl, key: garden.key };
  // The stand-in Streamer.bot, with a password set, as the streamer may have it.
  const sbPassword = randomBytes(12).toString("base64url");
  const streamerbot = new MockStreamerbot({ password: sbPassword, actions: opts.streamerbotActions ?? [] });
  await streamerbot.start();
  const sbAt = { url: streamerbot.url, password: sbPassword };

  // The watch proxy, in front of W, for browser wallets on the devnet. Restarted on the same port by a drill.
  const useWatch = !!opts.pay && dep.chain !== "testnet" && !!dep.nodes.watchtower && opts.watchProxy !== false;
  const watchSecret = randomBytes(24).toString("hex");
  const watchLog = recordingLogger("watch-proxy", !!opts.verbose);
  let watchPort = 0;
  const watchConfig = () =>
    WatchProxyConfig.parse({
      host: "127.0.0.1",
      port: watchPort,
      watchtowerRpcUrl: `http://127.0.0.1:${dep.nodes.watchtower!.rpc}`,
      secret: watchSecret,
      dataDir: join(opts.relayDataDir ?? dataDir, "watch-proxy"),
      retryMs: 100,
      maxRetryMs: 2000,
      ...(opts.sweep === false ? {} : { sweep: sweepConfig(typeof opts.sweep === "object" ? opts.sweep : {}) }),
    });
  let watch: WatchProxy | null = useWatch ? await startWatchProxy(watchConfig(), { log: watchLog }) : null;
  if (watch) watchPort = watch.port;

  const relayLog = recordingLogger("relay", !!opts.verbose);
  const relay = await startRelay(
    RelayConfig.parse({
      host: "127.0.0.1",
      port: opts.relayPort ?? 0,
      // ckbRpcUrl: the relay counts H's cells and accepts no more opens at once than H can fund.
      hub: { rpcUrl: H.rpcUrl, ckbRpcUrl: dep.ckbRpcUrl, streamerChannel: { open: true, fundingAmount: (opts.hubFunding ?? 500n * CKB).toString(), udtFundingAmount: (opts.hubUdtFunding ?? USD * 500n).toString() } },
      streamers: [{ slug, token: relayToken }],
      accept: { enabled: true, pollMs: 300 },
      // One viewer drives the whole run, so the per-viewer (and per-streamer) limits are raised; the limiter has its own tests.
      limits: {
        ...(opts.realLimits
          ? {}
          : { tapsPerSecond: 100, tapBurst: 200, ipTapsPerSecond: 100, ipTapBurst: 200, maxOpenPerViewer: 60, streamerTapsPerSecond: 100, streamerTapBurst: 200, streamerPledgesPerSecond: 100, streamerPledgeBurst: 200 }),
        ...opts.relayLimits,
      },
      ...(opts.pay ? { payDir: join(ROOT, "apps/pay/dist") } : {}),
      ...(opts.sponsor ? { sponsor: { enabled: true, ...(typeof opts.sponsor === "object" ? opts.sponsor : {}) } } : {}),
      ...(opts.treasury ? { treasury: treasuryConfig(typeof opts.treasury === "object" ? opts.treasury : {}) } : {}),
      ...(opts.realMoney ? { realMoney: opts.realMoney } : {}),
      ...(opts.ckbPrice ? { ckbPrice: opts.ckbPrice } : {}),
      ...(opts.relayDataDir ? { dataDir: opts.relayDataDir } : {}),
      ...(opts.relayGoals ? { goals: opts.relayGoals } : {}),
      ...(opts.relayPresence ? { presence: opts.relayPresence } : {}),
      ...(watch ? { watchtower: { url: `ws://127.0.0.1:${watchPort}`, secret: watchSecret } } : {}),
      ...(opts.relayKick ? { kick: opts.relayKick } : {}),
    }),
    { log: relayLog, ...(opts.pay ? { viewerNode: viewerNodeConfig({ watchProxy: useWatch }) } : {}) },
  );

  const agentConfig = () =>
    AgentConfig.parse({
      slug,
      name: "Demo Streamer",
      network: dep.chain === "testnet" ? "testnet" : "dev",
      asset: opts.testUsd ? testUsdAsset() : { kind: "ckb" },
      fnn: { rpcUrl: S.rpcUrl },
      seed,
      relay: { url: `${relay.url.replace(/^http/, "ws")}/agent`, token: relayToken },
      overlay: { host: "127.0.0.1", port: opts.agentPort ?? 0, token: overlayToken },
      hub: { pubkey: H.pubkey },
      // The studio shows the node's wallet from the chain's indexer.
      ckbRpcUrl: dep.ckbRpcUrl,
      dataDir,
      effects: opts.effects ?? EFFECTS,
      limits: { ackTimeoutMs: opts.ackTimeoutMs ?? 10_000 },
      ...(opts.agentGoals ? { goals: opts.agentGoals } : {}),
      ...(opts.agentMessages ? { messages: opts.agentMessages } : {}),
      music: { dir: musicDir, ...opts.agentMusic },
      ...(opts.agentChat ? { chat: opts.agentChat } : {}),
    });
  const overlayDir = join(ROOT, "apps/overlay/dist");
  const agentLog = recordingLogger("agent", !!opts.verbose);
  const studioDir = join(ROOT, "apps/studio/dist");
  const agentOpts = { log: agentLog, overlayDir, studioDir, ...(opts.onTap ? { onTap: opts.onTap } : {}), ...(opts.onReview ? { onReview: opts.onReview } : {}), ...(opts.agentChatTiming ? { chatTiming: opts.agentChatTiming } : {}) };
  let agent = await startAgent(agentConfig(), agentOpts);
  let overlay = opts.overlay === false ? null : headlessOverlay(agent.url, overlayToken, vtsUrl, obsAt, gameAt, undefined, undefined, sbAt);
  if (dep.chain !== "testnet" && opts.settleRoute !== false) {
    if (opts.testUsd) await settleRoute(H.rpc, S.pubkey, ((opts.hubUdtFunding ?? USD * 500n) * 30n) / 100n, testUsdScript());
    else await settleRoute(H.rpc, S.pubkey, ((opts.hubFunding ?? 500n * CKB) * 30n) / 100n);
  }

  return {
    get V(): Node {
      if (!nativeViewer) throw new Error("this deployment has no native viewer node");
      return nativeViewer;
    },
    H,
    S,
    slug,
    /** The stand-in VTube Studio. It isn't started when the real one is used (`vtsUrl`). */
    vts,
    /** The stand-in OBS. It isn't started when the real one is used (`obsUrl`). */
    obs,
    obsUrl: obsAt.url,
    /** The stand-in Streamer.bot. */
    streamerbot,
    relay,
    relayLog,
    agentLog,
    /** The agent's data folder: its journal, and chat.json with the chat bots' tokens. */
    dataDir,
    watchLog,
    overlayToken,
    /** The watch proxy in front of W, when browser wallets use it. */
    get watch(): WatchProxy | null {
      return watch;
    },
    /** Stops the watch proxy, as a crash or a deploy would: every viewer's socket to it is gone. */
    async stopWatchProxy(): Promise<void> {
      await watch?.close();
      watch = null;
    },
    /** Starts it again on the same port and log. */
    async startWatchProxyAgain(): Promise<void> {
      if (!useWatch || watch) return;
      watch = await startWatchProxy(watchConfig(), { log: watchLog });
    },
    get agent() {
      return agent;
    },
    get overlay() {
      return overlay;
    },
    /**
     * The streamer's message review, as the studio calls it: `list()` what waits, then approve or
     * skip one. Returns the HTTP status for approve and skip.
     */
    review: {
      async list(): Promise<{ messages: Array<{ hash: string; effectId: string; effectName: string; line: "voice" | "music"; message?: string; track?: { id: string; title: string }; receivedAt: number; until: number; viewer?: string; viewerName?: string }>; stats: Record<string, number> }> {
        const r = await fetch(`${agent.url}/review`, { headers: { authorization: `Bearer ${overlayToken}` } });
        if (!r.ok) throw new Error(`GET /review: ${r.status}`);
        return (await r.json()) as never;
      },
      async approve(hash: string): Promise<number> {
        return (await fetch(`${agent.url}/review/${hash}/approve`, { method: "POST", headers: { authorization: `Bearer ${overlayToken}` } })).status;
      },
      async skip(hash: string): Promise<number> {
        return (await fetch(`${agent.url}/review/${hash}/skip`, { method: "POST", headers: { authorization: `Bearer ${overlayToken}` } })).status;
      },
    },
    /** Where the overlay finds VTube Studio: the stand-in, or the real one. */
    vtsUrl,
    /** The streamer's game. */
    garden,
    overlayUrl: () => `${agent.url}/overlay/?token=${overlayToken}&vts=${encodeURIComponent(vtsUrl)}&obs=${encodeURIComponent(obsAt.url)}&game=${encodeURIComponent(gameAt.url)}&sb=${encodeURIComponent(sbAt.url)}#gameKey=${encodeURIComponent(gameAt.key)}&sbPassword=${encodeURIComponent(sbAt.password)}${obsAt.password ? `&obsPassword=${encodeURIComponent(obsAt.password)}` : ""}`,
    payUrl: () => `${relay.url}/s/${slug}`,
    /** The pay page as viewers are sent to it (the overlay's QR code): http://localhost:<port>, where passkeys work. */
    publicPayUrl: () => `${relay.publicUrl}/s/${slug}`,
    /** Kills the agent without letting it finish its taps, as a crash would. */
    async crashAgent(): Promise<void> {
      await agent.abort();
      overlay?.stop();
    },
    async startAgentAgain(): Promise<void> {
      agent = await startAgent(agentConfig(), agentOpts);
      overlay = opts.overlay === false ? null : headlessOverlay(agent.url, overlayToken, vtsUrl, obsAt, gameAt, undefined, undefined, sbAt);
    },
    stopOverlay(): void {
      overlay?.stop();
      overlay = null;
    },
    startOverlay(): void {
      overlay ??= headlessOverlay(agent.url, overlayToken, vtsUrl, obsAt, gameAt, undefined, undefined, sbAt);
    },
    async stop(): Promise<void> {
      overlay?.stop();
      await agent.close(2000);
      await relay.close();
      await watch?.close();
      await vts.stop();
      await obs.stop();
      await streamerbot.stop();
      await garden.stop();
    },
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;

// ---- Helpers ------------------------------------------------------------------------------------

export async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 60_000, everyMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/**
 * Waits until the hub has exactly one ready channel to the streamer's node, with at least `room`
 * of its own on it, and none opening. The relay opens that channel on a first run; when a run
 * finds it drained (every tap moves the hub's CKB to the streamer for good) the relay opens a new
 * one and closes the old one once its payments are done. A run that measured balances meanwhile
 * would see a channel vanish from the sum, so the stack hands over only once that is over.
 */
/** The devnet's test-USD, as fnn names a type script. */
export function testUsdScript(): { code_hash: `0x${string}`; hash_type: "data2"; args: `0x${string}` } {
  const t = (deployment() as unknown as { testUsd?: { script: { codeHash: string; hashType: string; args: string } } }).testUsd;
  if (!t) throw new Error("this deployment has no test-USD");
  return { code_hash: t.script.codeHash as `0x${string}`, hash_type: "data2", args: t.script.args as `0x${string}` };
}
/** The devnet's test-USD decimals: 6, as USDC has (a devnet from before then: run pnpm devnet:b:mint-usd). */
export const testUsdDecimals = (): number => (deployment() as unknown as { testUsd?: { decimals?: number } }).testUsd?.decimals ?? 6;
/** One test dollar, in units. */
export const USD = 1_000_000n;
/** The agent's asset for effects priced in test-USD, shown as dollars. */
export const testUsdAsset = () => ({ kind: "udt" as const, script: testUsdScript(), symbol: "USD", decimals: testUsdDecimals() });

/** H's channels in `udt` (a type script), or in CKB when left out. */
const inUdt = (c: Channel, udt?: { code_hash: string; args: string }) => (udt ? c.funding_udt_type_script?.code_hash === udt.code_hash && c.funding_udt_type_script?.args === udt.args : !c.funding_udt_type_script);

export async function settleRoute(hub: FiberRpc, streamer: string, room: bigint, udt?: { code_hash: string; args: string }): Promise<void> {
  let last = "";
  await until(
    "the hub's channel to the streamer to be ready, with room",
    async () => {
      const ready = (await hub.listChannels({ pubkey: streamer })).filter((c) => c.state.state_name === "ChannelReady" && !c.is_acceptor && inUdt(c, udt));
      const opening = (await hub.listChannels({ pubkey: streamer, only_pending: true })).filter((c) => c.state.state_name !== "Closed" && c.state.state_name !== "ChannelReady" && inUdt(c, udt));
      last = JSON.stringify({ ready: ready.map((c) => fromHex(c.local_balance).toString()), opening: opening.length });
      return ready.length === 1 && opening.length === 0 && fromHex(ready[0]!.local_balance) >= room ? true : null;
    },
    240_000,
    500,
  ).catch((e: unknown) => {
    throw new Error(`${e instanceof Error ? e.message : e} (last seen: ${last})`);
  });
}

const readyWith = async (rpc: FiberRpc, peer: string): Promise<Channel[]> => (await rpc.listChannels({ pubkey: peer })).filter((c) => c.state.state_name === "ChannelReady");

/**
 * `owner`'s balance on its ready channels with `peer`, read once nothing is in flight on them.
 *
 * Two readings in a row must both be quiet and agree. A reading taken while a TLC was still live
 * doesn't count: fnn marks a fulfilled TLC RemoveAckConfirmed (no longer live) a moment before it
 * applies the amount to local_balance, so "live then, quiet now, same number" can be a stale read.
 */
export async function settledBalance(rpc: FiberRpc, peer: string): Promise<bigint> {
  let prev = -1n;
  for (let i = 0; i < 100; i++) {
    const cs = await readyWith(rpc, peer);
    const bal = cs.reduce((a, c) => a + fromHex(c.local_balance), 0n);
    const quiet = cs.every((c) => liveTlcs(c).length === 0);
    if (quiet && bal === prev) return bal;
    prev = quiet ? bal : -1n;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("balance never settled: a payment is stuck in flight");
}

/** The relay's limits as a deployment has them (RelayConfig.limits, all defaults). */
export const relayLimitDefaults = () => RelayConfig.innerType().shape.limits.parse(undefined);

export const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10 : null);
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: s.length ? Math.round(s.at(-1)! * 10) / 10 : null };
};
