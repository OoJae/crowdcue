import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  CROWDCUE,
  FiberRpc,
  type Channel,
  type Hex,
  type Pubkey,
  type Script,
  bytesToHex,
  fromHex,
  maxFeeForHubHop,
  toHex,
  trampolineHubFee,
  waitChannelReady,
} from "@crowdcue/fiber-rpc";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** CROWDCUE_DEVNET and CROWDCUE_PORT_SHIFT select a second devnet (see tools/devnet). */
export const DEVNET = resolve(ROOT, process.env.CROWDCUE_DEVNET ?? ".devnet");

export type Role = "viewer" | "hub" | "streamer" | "watchtower" | `browser${string}`;

export interface DevNode {
  role: Role;
  rpc: FiberRpc;
  pubkey: Pubkey;
  p2pAddr: string;
  config: any;
}

export async function loadNode(role: Exclude<Role, `browser${string}`>): Promise<DevNode> {
  const config = YAML.parse(readFileSync(join(DEVNET, "nodes", role, "config.yml"), "utf8"));
  const rpc = new FiberRpc(`http://${config.rpc.listening_addr}`);
  const info = await rpc.nodeInfo();
  const p2pAddr = info.addresses.find((a) => a.includes("/tcp/") && !a.includes("/ws")) ?? info.addresses[0]!;
  return { role, rpc, pubkey: info.pubkey, p2pAddr, config };
}

export async function loadAll() {
  const [V, H, S] = await Promise.all([loadNode("viewer"), loadNode("hub"), loadNode("streamer")]);
  return { V, H, S };
}

/**
 * Concrete devnet UDT type script. The node whitelist only carries an args regex (0x.*), so
 * tools/devnet writes the minted test-USD script to .devnet/udt.json.
 * XUDT = 32-byte issuer-lock-hash args, no flags field, matching our test-USD design.
 */
export function udtScript(_node: DevNode, name = "XUDT"): Script {
  const all = JSON.parse(readFileSync(join(DEVNET, "udt.json"), "utf8")) as Record<string, { code_hash: Hex; hash_type: string; args: Hex }>;
  const u = all[name];
  if (!u) throw new Error(`no UDT ${name} in .devnet/udt.json (have: ${Object.keys(all).join(", ")})`);
  return { code_hash: u.code_hash, hash_type: u.hash_type as Script["hash_type"], args: u.args };
}

export function newPreimage(): { preimage: Hex; hash: Hex } {
  const p = randomBytes(32);
  return { preimage: bytesToHex(p), hash: bytesToHex(createHash("sha256").update(p).digest()) };
}

export async function ensureConnected(from: DevNode, to: DevNode): Promise<void> {
  const peers = await from.rpc.listPeers();
  if (peers.some((p) => p.pubkey === to.pubkey)) return;
  await from.rpc.connectPeer({ address: to.p2pAddr });
  for (let i = 0; i < 40; i++) {
    if ((await from.rpc.listPeers()).some((p) => p.pubkey === to.pubkey)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${from.role} could not connect to ${to.role}`);
}

/**
 * Opener opens; acceptor accepts manually (auto-accept is off on H and S).
 * Returns the opener's view of the ready channel.
 */
export async function openAndAccept(opts: {
  opener: DevNode;
  acceptor: DevNode;
  fundingAmount: bigint;
  acceptFunding: bigint;
  oneWay?: boolean;
  feeMillionths?: bigint;
  udt?: Script;
  acceptorMaxTlc?: bigint;
}): Promise<Channel> {
  const { opener, acceptor } = opts;
  await ensureConnected(opener, acceptor);
  const before = new Set((await opener.rpc.listChannels({ pubkey: acceptor.pubkey })).map((c) => c.channel_id));
  const { temporary_channel_id } = await opener.rpc.openChannel({
    pubkey: acceptor.pubkey,
    funding_amount: toHex(opts.fundingAmount),
    public: false,
    one_way: opts.oneWay ?? false,
    tlc_fee_proportional_millionths: opts.feeMillionths !== undefined ? toHex(opts.feeMillionths) : undefined,
    funding_udt_type_script: opts.udt,
  });
  // The acceptor learns of the request asynchronously; retry accept until it knows the temp id.
  let accepted = false;
  let lastErr: unknown;
  for (let i = 0; i < 40 && !accepted; i++) {
    try {
      await acceptor.rpc.acceptChannel({
        temporary_channel_id,
        funding_amount: toHex(opts.acceptFunding),
        max_tlc_number_in_flight: opts.acceptorMaxTlc !== undefined ? toHex(opts.acceptorMaxTlc) : undefined,
      });
      accepted = true;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!accepted) throw new Error(`accept_channel failed: ${String(lastErr)}`);
  return waitChannelReady(opener.rpc, acceptor.pubkey, (c) => !before.has(c.channel_id));
}

export function hubHint(hubToStreamer: Channel, hubPubkey: Pubkey) {
  if (!hubToStreamer.channel_outpoint) throw new Error("channel has no outpoint yet");
  return {
    pubkey: hubPubkey,
    channel_outpoint: hubToStreamer.channel_outpoint,
    fee_rate: CROWDCUE.HUB_FEE_MILLIONTHS,
    tlc_expiry_delta: CROWDCUE.TLC_EXPIRY_DELTA,
  };
}

export function writeResult(name: string, data: unknown): string {
  const dir = join(ROOT, "docs", "spikes", "data");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  return file;
}

export function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN;
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: s[s.length - 1] ?? NaN, min: s[0] ?? NaN };
}

export const big = (h: string) => fromHex(h);

// --- CKB node helpers (indexer) ----------------------------------------------------------------
export const CKB_RPC = process.env.CKB_RPC ?? `http://127.0.0.1:${8114 + Number(process.env.CROWDCUE_PORT_SHIFT ?? 0)}`;
export const SECP256K1_CODE_HASH = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";

export async function ckbCall<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(CKB_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
  });
  const j = (await res.json()) as { result?: T; error?: unknown };
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result as T;
}

/** Total capacity (shannons) of live cells under a secp256k1-blake160 lock, from the CKB indexer. */
export async function lockCapacity(lockArgs: string): Promise<bigint> {
  const r = await ckbCall<{ capacity: string } | null>("get_cells_capacity", [
    { script: { code_hash: SECP256K1_CODE_HASH, hash_type: "type", args: lockArgs }, script_type: "lock" },
  ]);
  return r ? BigInt(r.capacity) : 0n;
}

export async function tipNumber(): Promise<number> {
  return Number(BigInt(await ckbCall<string>("get_tip_block_number", [])));
}

/**
 * send_payment routing fields for one hub hop, by ROUTE env: "trampoline" (default, the design since
 * spike 9b) or "hint" (the original hop-hinted route). `kind` picks the hint-route expiry limit.
 */
export type RouteMode = "trampoline" | "hint";
export const ROUTE: RouteMode = process.env.ROUTE === "hint" ? "hint" : "trampoline";
export function payRoute(amount: bigint, hubPubkey: Pubkey, hint: ReturnType<typeof hubHint> | null, kind: "effect" | "pledge") {
  if (ROUTE === "trampoline") {
    return {
      trampoline_hops: [hubPubkey],
      max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
      max_fee_amount: toHex(trampolineHubFee(amount)),
      tlc_expiry_limit: CROWDCUE.TRAMPOLINE_TLC_EXPIRY_LIMIT,
    };
  }
  if (!hint) throw new Error("hint route needs a hop hint");
  return {
    hop_hints: [hint],
    max_fee_rate: CROWDCUE.MAX_FEE_RATE_PER_THOUSAND,
    max_fee_amount: toHex(maxFeeForHubHop(amount)),
    tlc_expiry_limit: kind === "effect" ? CROWDCUE.EFFECT_TLC_EXPIRY_LIMIT : CROWDCUE.PLEDGE_TLC_EXPIRY_LIMIT,
  };
}
/** The hub fee actually charged for `amount` on the current ROUTE (both are ceil(5%)). */
export const hubFeeCharged = (amount: bigint) => trampolineHubFee(amount);
