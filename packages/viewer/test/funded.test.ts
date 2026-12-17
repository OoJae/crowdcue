import type { Channel, FiberRpc, Script } from "@crowdcue/fiber-rpc";
import type { FundingGrant } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { OPEN_FAILED, STILL_CONFIRMING, openFundedChannel } from "../src/channel.js";
import { type RelaySession, RelayError, memoryStore } from "../src/index.js";

const HUB = { pubkey: `02${"aa".repeat(32)}`, address: "/ip4/127.0.0.1/tcp/8445/ws/p2p/QmHub" };
const SLOT: Script = { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"51".repeat(20)}` };
const MINE: Script = { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"0a".repeat(20)}` };
const UNSIGNED_TX = { inputs: [{ previous_output: { tx_hash: `0x${"f0".repeat(32)}`, index: "0x0" } }], outputs: [{ capacity: "0x1" }], witnesses: [] };
const SIGNED_TX = { ...UNSIGNED_TX, witnesses: ["0xsigned"] };
const USD: Script = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` };

type Ch = { channel_id: string; state: string; created: number; udt?: Script };

/** The viewer's node and the relay, as `openFundedChannel` uses them, on a clock the test moves. */
function world() {
  let t = 1_000_000;
  let n = 0;
  const w = {
    now: () => t,
    sleep: async (ms: number) => void (t += ms),
    connected: true,
    channels: [] as Ch[],
    /** The chain confirms a submitted funding transaction this long after it was submitted. */
    confirmMs: 8000,
    submittedAt: new Map<string, number>(),
    opened: [] as Array<Record<string, unknown>>,
    submitted: [] as Array<{ id: string; tx: unknown }>,
    abandoned: [] as string[],
    openThrows: null as string | null,
    /** The node already took this transaction (a reload after submitting). */
    alreadySubmitted: false,
    /** The relay's answers to a funding request: a grant, or an error, in turn. The last repeats. */
    grants: ["grant"] as Array<"grant" | RelayError>,
    signRefusal: null as RelayError | null,
    /** Refusals used once each, before `signRefusal`. */
    signRefusals: [] as RelayError[],
    asked: 0,
    signRequests: [] as Array<{ grantId: string; channelId: string; tx: unknown }>,
    steps: [] as string[],
    /** The chain or the hub drops the funding transaction. */
    dropAfterSubmit: false,
    /** What each funding request asked for. */
    assets: [] as string[],
    /** The token a grant in a token is in. */
    grantUdt: USD as Script,
  };
  const grant = (asset: string): FundingGrant => ({
    id: `grant-${++n}-0000`,
    fundingAmount: asset === "udt" ? "20000000" : "30000000000",
    fundingLock: SLOT,
    expiresAt: t + 300_000,
    expectedMs: 100_000,
    ...(asset === "udt" ? { udt: w.grantUdt } : {}),
  });
  const view = (c: Ch) =>
    ({ channel_id: c.channel_id, is_acceptor: false, state: { state_name: c.state }, local_balance: "0x4a817c800", pending_tlcs: [], created_at: `0x${c.created.toString(16)}`, funding_udt_type_script: c.udt ?? null }) as unknown as Channel;
  const advance = () => {
    for (const c of w.channels) {
      const at = w.submittedAt.get(c.channel_id);
      if (at === undefined) continue;
      if (w.dropAfterSubmit) c.state = "Closed";
      else if (t - at >= w.confirmMs) c.state = "ChannelReady";
      else if (t - at >= 0) c.state = "AwaitingChannelReady";
    }
  };
  const rpc = {
    listPeers: async () => (w.connected ? [{ pubkey: HUB.pubkey }] : []),
    connectPeer: async () => {
      w.connected = true;
      return null;
    },
    listChannels: async (p: { only_pending?: boolean } = {}) => {
      advance();
      return w.channels.filter((c) => (p.only_pending ? c.state !== "ChannelReady" : c.state === "ChannelReady")).map(view);
    },
    openChannelWithExternalFunding: async (p: Record<string, unknown>) => {
      w.opened.push(p);
      if (w.openThrows) {
        w.channels.push({ channel_id: `0x${"c0".repeat(31)}${w.opened.length.toString(16).padStart(2, "0")}`, state: "NegotiatingFunding", created: t });
        throw new Error(w.openThrows);
      }
      const id = `0x${"c1".repeat(31)}${w.opened.length.toString(16).padStart(2, "0")}`;
      t += 4000; // the hub accepts, and both sides build the transaction
      w.channels.push({ channel_id: id, state: "SigningCommitment", created: t, ...(p.funding_udt_type_script ? { udt: p.funding_udt_type_script as Script } : {}) });
      return { channel_id: id, unsigned_funding_tx: UNSIGNED_TX };
    },
    submitSignedFundingTx: async (id: string, tx: unknown) => {
      if (w.alreadySubmitted) throw new Error("submit_signed_funding_tx: Repeated processing message: Signed funding tx has already been submitted");
      w.submitted.push({ id, tx });
      w.submittedAt.set(id, t);
      return { channel_id: id, funding_tx_hash: `0x${"fe".repeat(32)}` };
    },
    abandonChannel: async (id: string) => {
      w.abandoned.push(id);
      const c = w.channels.find((x) => x.channel_id === id);
      if (c) c.state = "Closed";
      return null;
    },
  } as unknown as FiberRpc;
  const session = {
    funding: async (asset = "ckb") => {
      w.asked++;
      w.assets.push(asset);
      const next = w.grants.length > 1 ? w.grants.shift()! : w.grants[0]!;
      if (next instanceof RelayError) throw next;
      return grant(asset);
    },
    signFunding: async (grantId: string, req: { channelId: string; tx: unknown }) => {
      w.signRequests.push({ grantId, ...req });
      const once = w.signRefusals.shift();
      if (once) throw once;
      if (w.signRefusal) throw w.signRefusal;
      return SIGNED_TX;
    },
  } as unknown as RelaySession;
  const store = memoryStore();
  const open = (opts: { timeoutMs?: number; queueTimeoutMs?: number; asset?: Script | null } = {}) =>
    openFundedChannel(rpc, session, HUB, { shutdownScript: MINE, store, onStep: (s) => void w.steps.push(s), sleep: w.sleep, now: w.now, ...opts });
  return { w, open, store };
}

const busy = () => new RelayError(503, { error: "busy", retryAfterMs: 3000 });

describe("a channel the treasury pays for", () => {
  it("opens with the treasury's slot as the source and the viewer's own lock as the destination", async () => {
    const { w, open, store } = world();
    const ch = await open();
    expect(ch.state.state_name).toBe("ChannelReady");
    expect(w.steps).toEqual(["connecting", "registering", "opening", "signing", "waiting", "ready"]);
    expect(w.opened).toEqual([{ pubkey: HUB.pubkey, funding_amount: "0x6fc23ac00", public: false, shutdown_script: MINE, funding_lock_script: SLOT }]);
    // The relay saw exactly what the node built, and the node submitted exactly what came back.
    expect(w.signRequests).toEqual([{ grantId: "grant-1-0000", channelId: w.opened.length && w.channels[0]!.channel_id, tx: UNSIGNED_TX }]);
    expect(w.submitted).toEqual([{ id: w.channels[0]!.channel_id, tx: SIGNED_TX }]);
    expect(w.abandoned).toEqual([]);
    expect(JSON.parse(store.getItem("crowdcue.funding.v1")!)).toBeNull();
  });

  it("opens a channel in the streamer's token when the treasury funds one in it", async () => {
    const { w, open } = world();
    const ch = await open({ asset: USD });
    expect(ch.state.state_name).toBe("ChannelReady");
    expect(w.assets).toEqual(["udt"]);
    expect(w.opened).toEqual([{ pubkey: HUB.pubkey, funding_amount: "0x1312d00", public: false, shutdown_script: MINE, funding_lock_script: SLOT, funding_udt_type_script: USD }]);
    expect(w.submitted).toHaveLength(1);
  });

  it("opens nothing with a grant in another token, and doesn't take a CKB channel for the token's", async () => {
    const a = world();
    a.w.grantUdt = { ...USD, args: `0x${"77".repeat(32)}` };
    await expect(a.open({ asset: USD })).rejects.toThrow(OPEN_FAILED);
    expect(a.w.opened).toEqual([]);
    const b = world();
    // A CKB channel already there doesn't count for the token: the token one still opens.
    b.w.channels.push({ channel_id: `0x${"ab".repeat(32)}`, state: "ChannelReady", created: 1 });
    await b.open({ asset: USD });
    expect(b.w.opened).toHaveLength(1);
  });

  it("waits its turn while every slot is in use, and says it is waiting", async () => {
    const { w, open } = world();
    w.grants = [busy(), busy(), "grant"];
    await open();
    expect(w.asked).toBe(3);
    expect(w.steps).toEqual(["connecting", "registering", "queued", "queued", "opening", "signing", "waiting", "ready"]);
  });

  it("stops waiting for a slot after a while and opens nothing", async () => {
    const { w, open } = world();
    w.grants = [busy()];
    await expect(open({ queueTimeoutMs: 30_000 })).rejects.toMatchObject({ api: { error: "busy" } });
    expect(w.opened).toEqual([]);
  });

  it("passes the relay's no through when this viewer can't be funded, and opens nothing", async () => {
    const { w, open } = world();
    w.grants = [new RelayError(403, { error: "funding_used" })];
    await expect(open()).rejects.toMatchObject({ status: 403, api: { error: "funding_used" } });
    expect(w.opened).toEqual([]);
  });

  it("abandons the open when the relay won't sign it, so it doesn't hold the hub's cell", async () => {
    const { w, open, store } = world();
    w.signRefusal = new RelayError(422, { error: "funding_refused", message: "slot spend exceeds cap" });
    await expect(open()).rejects.toMatchObject({ api: { error: "funding_refused" } });
    expect(w.submitted).toEqual([]);
    expect(w.abandoned).toEqual([w.channels[0]!.channel_id]);
    expect(JSON.parse(store.getItem("crowdcue.funding.v1")!)).toBeNull();
  });

  it("asks again when the relay can't answer in time or is busy signing, then submits", async () => {
    const { w, open } = world();
    // The page gave up waiting; the relay is still on the first request; then the hub doesn't answer the relay.
    w.signRefusals = [new RelayError(0, { error: "internal", message: "The operation was aborted due to timeout" }), new RelayError(409, { error: "busy", retryAfterMs: 1000 }), new RelayError(503, { error: "internal" })];
    const ch = await open();
    expect(ch.state.state_name).toBe("ChannelReady");
    expect(w.signRequests).toHaveLength(4);
    expect(new Set(w.signRequests.map((r) => r.channelId)).size).toBe(1);
    expect(w.submitted).toHaveLength(1);
    expect(w.abandoned).toEqual([]);
  });

  it("stops asking when the grant runs out, and abandons the open", async () => {
    const { w, open, store } = world();
    w.signRefusal = new RelayError(0, { error: "internal", message: "The operation was aborted due to timeout" });
    await expect(open()).rejects.toMatchObject({ status: 0 });
    // Asked again and again, but never past the grant's 300 s.
    expect(w.signRequests.length).toBeGreaterThan(5);
    expect(w.signRequests.length).toBeLessThan(60);
    expect(w.submitted).toEqual([]);
    expect(w.abandoned).toEqual([w.channels[0]!.channel_id]);
    expect(JSON.parse(store.getItem("crowdcue.funding.v1")!)).toBeNull();
  });

  it("clears up and says so in words when the node can't start the open", async () => {
    const { w, open } = world();
    w.openThrows = "Channel stopped before unsigned external funding tx was returned: AbortFundingWithDetail";
    await expect(open()).rejects.toThrow(OPEN_FAILED);
    expect(w.abandoned).toEqual([w.channels[0]!.channel_id]);
  });

  it("says so when the funding transaction is dropped instead of confirming", async () => {
    const { w, open } = world();
    w.dropAfterSubmit = true;
    await expect(open()).rejects.toThrow(OPEN_FAILED);
  });

  it("stops at the deadline while the chain is slow, and picks the same channel up again", async () => {
    const { w, open } = world();
    w.confirmMs = 400_000;
    await expect(open({ timeoutMs: 120_000 })).rejects.toThrow(STILL_CONFIRMING);
    w.steps.length = 0;
    await open({ timeoutMs: 600_000 });
    expect(w.opened).toHaveLength(1);
    expect(w.asked).toBe(1);
    expect(w.steps).toEqual(["connecting", "waiting", "ready"]);
  });

  describe("after a reload", () => {
    it("asks the relay to sign the same transaction again when the page went away before submitting", async () => {
      const first = world();
      // The page was closed while the relay signed: what it saved, and the node's channel, are still there.
      const id = `0x${"c1".repeat(31)}01`;
      first.store.setItem("crowdcue.funding.v1", JSON.stringify({ hub: HUB.pubkey, grantId: "grant-9-0000", channelId: id, tx: UNSIGNED_TX }));
      first.w.channels.push({ channel_id: id, state: "SigningCommitment", created: first.w.now() });
      await first.open();
      expect(first.w.asked).toBe(0);
      expect(first.w.opened).toEqual([]);
      expect(first.w.signRequests).toEqual([{ grantId: "grant-9-0000", channelId: id, tx: UNSIGNED_TX }]);
      expect(first.w.submitted).toEqual([{ id, tx: SIGNED_TX }]);
      expect(first.w.steps).toEqual(["connecting", "signing", "waiting", "ready"]);
    });

    it("starts over when the offer behind a saved open has run out", async () => {
      const { w, open, store } = world();
      const id = `0x${"c1".repeat(31)}aa`;
      store.setItem("crowdcue.funding.v1", JSON.stringify({ hub: HUB.pubkey, grantId: "grant-9-0000", channelId: id, tx: UNSIGNED_TX }));
      w.channels.push({ channel_id: id, state: "SigningCommitment", created: w.now() });
      w.signRefusals = [new RelayError(410, { error: "funding_refused", message: "the funding grant has expired" })];
      // The stale open is dropped, a new grant is asked for, and the new open is signed.
      await open();
      expect(w.abandoned).toEqual([id]);
      expect(w.asked).toBe(1);
      expect(w.opened).toHaveLength(1);
      expect(w.submitted).toHaveLength(1);
    });

    it("just waits for an open that was submitted already", async () => {
      const { w, open } = world();
      const id = `0x${"c1".repeat(31)}02`;
      w.channels.push({ channel_id: id, state: "AwaitingTxSignatures", created: w.now() });
      w.submittedAt.set(id, w.now());
      await open();
      expect(w.asked).toBe(0);
      expect(w.signRequests).toEqual([]);
      expect(w.steps).toEqual(["connecting", "waiting", "ready"]);
    });

    it("drops an open nobody signed and that it has no record of, then starts over", async () => {
      const { w, open } = world();
      const id = `0x${"c1".repeat(31)}03`;
      w.channels.push({ channel_id: id, state: "SigningCommitment", created: w.now() });
      await open();
      expect(w.abandoned).toEqual([id]);
      expect(w.opened).toHaveLength(1);
    });

    it("accepts that the node already has the signed transaction", async () => {
      const { w, open, store } = world();
      const id = `0x${"c1".repeat(31)}04`;
      store.setItem("crowdcue.funding.v1", JSON.stringify({ hub: HUB.pubkey, grantId: "grant-9-0000", channelId: id, tx: UNSIGNED_TX }));
      w.channels.push({ channel_id: id, state: "SigningCommitment", created: w.now() });
      w.alreadySubmitted = true;
      w.submittedAt.set(id, w.now() + 1); // the node will move it on by itself
      await open();
      expect(w.opened).toEqual([]);
      expect(w.abandoned).toEqual([]);
    });
  });

  it("returns at once when the channel is ready already", async () => {
    const { w, open } = world();
    w.channels.push({ channel_id: `0x${"c1".repeat(32)}`, state: "ChannelReady", created: w.now() });
    await open();
    expect(w.asked).toBe(0);
    expect(w.steps).toEqual(["connecting"]);
  });
});
