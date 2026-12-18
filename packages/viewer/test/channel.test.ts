import type { Channel, FiberRpc } from "@crowdcue/fiber-rpc";
import { describe, expect, it } from "vitest";
import { HUB_UNREACHABLE, OPEN_FAILED, OPEN_STALLED, STILL_CONFIRMING, UNSIGNED_STALL_MS, channelAssetOf, hubChannel, inChannelAsset, openHubChannel } from "../src/channel.js";
import type { RelayClient } from "../src/relay-client.js";

const HUB = { pubkey: `02${"aa".repeat(32)}`, address: "/ip4/127.0.0.1/tcp/8445/ws/p2p/QmHub" };
const ME = `03${"bb".repeat(32)}`;

const USD = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` } as const;
const OTHER = { ...USD, args: `0x${"01".repeat(32)}` } as const;
const ready = (balance: bigint, udt?: unknown) => ({ channel_id: `0x${balance.toString(16).padStart(64, "0")}`, state: { state_name: "ChannelReady" }, local_balance: `0x${balance.toString(16)}`, pending_tlcs: [], ...(udt ? { funding_udt_type_script: udt } : {}) }) as unknown as Channel;

/** A viewer's node as `openHubChannel` uses it, on a clock the test moves. */
function world() {
  let t = 1_000_000;
  const w = {
    now: () => t,
    sleep: async (ms: number) => void (t += ms),
    /** Each dial takes the next answer; the last one repeats. */
    dials: ["connects"] as Array<"connects" | "lost" | "refused">,
    dialledAt: [] as number[],
    connected: false,
    channel: "none" as "none" | "opening" | "ready",
    /** The chain confirms the funding transaction this long after `open_channel`. */
    confirmMs: 3000,
    openedAt: null as number | null,
    opened: [] as Array<Record<string, unknown>>,
    registered: [] as string[],
    steps: [] as string[],
    /** `open_channel` refuses with each of these first, one per call. */
    openErrors: [] as string[],
    openCalls: 0,
    /** The token the channel is in (its funding_udt_type_script), or null for CKB. */
    udt: null as unknown,
    /** A channel this node already has with the hub, apart from the one the test opens. */
    other: null as Channel | null,
    /** The opening channel's state while it waits: signed by default; an unsigned one never confirms. */
    pendingState: "AwaitingTxSignatures",
    abandoned: [] as string[],
    /** `open_channel` never answers. */
    openHangs: false,
  };
  const channel = (state: string) => ({ state: { state_name: state }, local_balance: "0x0", pending_tlcs: [], ...(w.udt ? { funding_udt_type_script: w.udt } : {}) }) as unknown as Channel;
  const rpc = {
    nodeInfo: async () => ({ pubkey: ME }),
    listPeers: async () => (w.connected ? [{ pubkey: HUB.pubkey }] : []),
    connectPeer: async (p: { address: string }) => {
      expect(p.address).toBe(HUB.address);
      w.dialledAt.push(t);
      const answer = w.dials.length > 1 ? w.dials.shift()! : w.dials[0]!;
      if (answer === "refused") throw new Error("connection refused");
      w.connected = answer === "connects";
      return null;
    },
    openChannel: async (p: Record<string, unknown>) => {
      w.openCalls++;
      if (w.openHangs) return new Promise(() => undefined);
      const refusal = w.openErrors.shift();
      if (refusal) throw new Error(refusal);
      w.opened.push(p);
      w.udt = p.funding_udt_type_script ?? null;
      w.channel = "opening";
      w.openedAt = t;
      return { temporary_channel_id: "0x01" };
    },
    listChannels: async (p: { only_pending?: boolean } = {}) => {
      if (w.channel === "opening" && w.openedAt !== null && t - w.openedAt >= w.confirmMs) w.channel = "ready";
      if (p.only_pending) return w.channel === "opening" ? [{ ...channel(w.pendingState), channel_id: "0x01", created_at: `0x${(w.openedAt ?? t).toString(16)}` }] : [];
      return [...(w.other ? [w.other] : []), ...(w.channel === "ready" ? [channel("ChannelReady")] : [])];
    },
  } as unknown as FiberRpc;
  (rpc as unknown as { abandonChannel: (id: string) => Promise<null> }).abandonChannel = async (id: string) => {
    w.abandoned.push(id);
    w.channel = "none";
    return null;
  };
  const relay = { registerViewer: async (pubkey: string) => void w.registered.push(pubkey) } as unknown as RelayClient;
  const open = (opts: { timeoutMs?: number; connectTimeoutMs?: number; openCallMs?: number; udt?: typeof USD; fundingAmount?: bigint } = {}) => openHubChannel(rpc, relay, HUB, { fundingAmount: 300n * 100_000_000n, onStep: (s) => void w.steps.push(s), sleep: w.sleep, now: w.now, ...opts });
  return { w, open, rpc };
}

describe("opening the viewer's channel to the hub", () => {
  it("registers with the relay, connects, opens a private channel and waits for the chain", async () => {
    const { w, open } = world();
    const channel = await open();
    expect(channel.state.state_name).toBe("ChannelReady");
    expect(w.steps).toEqual(["registering", "connecting", "opening", "waiting", "ready"]);
    expect(w.registered).toEqual([ME]);
    expect(w.opened).toEqual([{ pubkey: HUB.pubkey, funding_amount: "0x6fc23ac00", public: false }]);
    expect(w.dialledAt).toHaveLength(1);
  });

  it("doesn't dial a hub it is already connected to, or open a second channel beside one that is opening", async () => {
    const { w, open } = world();
    w.connected = true;
    w.channel = "opening";
    w.openedAt = w.now();
    await open();
    expect(w.dialledAt).toEqual([]);
    expect(w.opened).toEqual([]);
    expect(w.steps).toEqual(["registering", "connecting", "waiting", "ready"]);
  });

  it("dials again every few seconds when a dial is lost or refused", async () => {
    const { w, open } = world();
    w.dials = ["lost", "refused", "connects"];
    const started = w.now();
    await open();
    expect(w.dialledAt.map((at) => at - started)).toEqual([0, 5000, 10_000]);
    expect(w.opened).toHaveLength(1);
  });

  it("gives up on a hub it can't reach after a minute, with words for the viewer, and opens nothing", async () => {
    const { w, open } = world();
    w.dials = ["lost"];
    const started = w.now();
    await expect(open({ timeoutMs: 15 * 60_000 })).rejects.toThrow(HUB_UNREACHABLE);
    expect(w.now() - started).toBeGreaterThan(60_000);
    expect(w.now() - started).toBeLessThan(62_000);
    expect(w.dialledAt.length).toBeGreaterThanOrEqual(12);
    expect(w.opened).toEqual([]);
  });

  it("keeps its registration fresh while the chain takes minutes, and stops at the deadline", async () => {
    const slow = world();
    slow.w.confirmMs = 150_000;
    await slow.open({ timeoutMs: 15 * 60_000 });
    expect(slow.w.registered.length).toBe(3);

    const never = world();
    never.w.confirmMs = Number.POSITIVE_INFINITY;
    await expect(never.open({ timeoutMs: 120_000 })).rejects.toThrow(STILL_CONFIRMING);
    // Pressing the button again waits for the same channel: no second one is opened.
    never.w.steps.length = 0;
    never.w.confirmMs = never.w.now() - never.w.openedAt! + 2000;
    await never.open();
    expect(never.w.opened).toHaveLength(1);
    expect(never.w.steps).toEqual(["registering", "connecting", "waiting", "ready"]);
  });

  it("calls off an open nobody signs after three minutes, says so, and opens afresh next time", async () => {
    const { w, open } = world();
    w.pendingState = "CollaboratingFundingTx";
    w.confirmMs = Number.POSITIVE_INFINITY;
    const started = w.now();
    await expect(open({ timeoutMs: 15 * 60_000 })).rejects.toThrow(OPEN_STALLED);
    expect(w.now() - started).toBeGreaterThan(UNSIGNED_STALL_MS);
    expect(w.now() - started).toBeLessThan(UNSIGNED_STALL_MS + 10_000);
    expect(w.abandoned).toEqual(["0x01"]);
    // Pressing the button again opens a new channel, which goes through.
    w.pendingState = "AwaitingTxSignatures";
    w.confirmMs = 3000;
    await open();
    expect(w.opened).toHaveLength(2);
  });

  it("doesn't call off a signed open that the chain is slow to confirm", async () => {
    const { w, open } = world();
    w.confirmMs = 6 * 60_000;
    await open({ timeoutMs: 15 * 60_000 });
    expect(w.abandoned).toEqual([]);
  });

  it("gives up on a node that never answers the open, without leaving the page on it for ever", async () => {
    const { w, open } = world();
    w.openHangs = true;
    await expect(open({ timeoutMs: 15 * 60_000, openCallMs: 20 })).rejects.toThrow(OPEN_FAILED);
    expect(w.opened).toEqual([]);
  });

  it("asks again while the hub's Init message hasn't arrived, as over a slow link, and only then", async () => {
    const INIT = `Invalid parameter: Peer Pubkey(${HUB.pubkey})'s feature not found, waiting for peer to send Init message`;
    const slow = world();
    slow.w.openErrors = [INIT, INIT];
    const started = slow.w.now();
    await slow.open();
    expect(slow.w.openCalls).toBe(3);
    expect(slow.w.opened).toHaveLength(1);
    // A quarter second to connect, then two quarter-second waits for the Init message.
    expect(slow.w.openedAt! - started).toBe(750);

    const other = world();
    other.w.openErrors = ["Invalid parameter: funding amount too small"];
    await expect(other.open()).rejects.toThrow("funding amount too small");
    expect(other.w.openCalls).toBe(1);

    const never = world();
    never.w.openErrors = Array.from({ length: 1000 }, () => INIT);
    const at = never.w.now();
    await expect(never.open()).rejects.toThrow("waiting for peer to send Init message");
    expect(never.w.now() - at).toBeGreaterThanOrEqual(15_000);
    expect(never.w.now() - at).toBeLessThan(16_000);
  });
});

describe("channels in CKB and in a streamer's token", () => {
  it("tells a CKB channel from one in a token, and one token from another", () => {
    const ckb = ready(1n);
    const usd = ready(2n, USD);
    expect(inChannelAsset(ckb, null)).toBe(true);
    expect(inChannelAsset(usd, null)).toBe(false);
    expect(inChannelAsset(usd, USD as never)).toBe(true);
    expect(inChannelAsset(usd, OTHER as never)).toBe(false);
    expect(inChannelAsset(ckb, USD as never)).toBe(false);
    // Before the streamer's prices are known, any channel counts.
    expect(inChannelAsset(usd, undefined)).toBe(true);
    expect(channelAssetOf({ kind: "ckb" })).toBeNull();
    expect(channelAssetOf({ kind: "udt", script: USD })).toEqual(USD);
  });

  it("shows the channel in the streamer's asset, and leaves the other one out", async () => {
    const rpc = { listChannels: async (p: { only_pending?: boolean }) => (p.only_pending ? [] : [ready(500n), ready(20n, USD)]) } as unknown as FiberRpc;
    expect(await hubChannel(rpc, HUB.pubkey, null)).toMatchObject({ state: "ready", balance: 500n });
    expect(await hubChannel(rpc, HUB.pubkey, USD as never)).toMatchObject({ state: "ready", balance: 20n });
    expect(await hubChannel(rpc, HUB.pubkey, OTHER as never)).toMatchObject({ state: "none", balance: 0n });
    expect((await hubChannel(rpc, HUB.pubkey)).channels).toHaveLength(2);
  });

  it("opens a channel in the token beside a CKB one the node already has, and waits for that one", async () => {
    const { w, open } = world();
    w.other = ready(300n * 100_000_000n);
    const channel = await open({ udt: USD, fundingAmount: 20_000_000n });
    expect(w.opened).toEqual([{ pubkey: HUB.pubkey, funding_amount: "0x1312d00", public: false, funding_udt_type_script: USD }]);
    expect(channel.funding_udt_type_script).toEqual(USD);
    expect(w.steps).toContain("waiting");
  });
});
