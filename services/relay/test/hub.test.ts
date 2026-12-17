import type { Script } from "@crowdcue/fiber-rpc";
import { describe, expect, it } from "vitest";
import { Hub, peerIdOf } from "../src/hub.js";
import { memoryLogger } from "../src/log.js";
import { ckbCellCounter } from "../src/hub-cells.js";
import { FakeHub, HUB_LOCK, HUB_PUBKEY, STREAMER_PUBKEY, channel, config, hashOf, viewerKey } from "./fakes.js";

const UDT: Script = { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: `0x${"22".repeat(32)}` };
const IN_CKB = { kind: "ckb" } as const;
const IN_TOKEN = { kind: "udt", script: UDT } as const;

function setup(over: Record<string, unknown> = {}, countCells?: (lock: Script, min: bigint) => Promise<number>) {
  const rpc = new FakeHub();
  const clock = { t: 1_000_000 };
  const log = memoryLogger();
  const hub = new Hub({ rpc, config: config({ accept: { enabled: true, maxConcurrent: 2, ...over } }), log, udtAllowed: (s) => s.args === UDT.args, now: () => clock.t, ...(countCells ? { countCells } : {}) });
  const open = (n: number, extra: Partial<Parameters<typeof channel>[0]> = {}) => {
    const c = channel({ pubkey: viewerKey(n), channel_id: hashOf(0xa000 + rpc.channels.length), state: { state_name: "NegotiatingFunding" }, ...extra });
    rpc.channels.push(c);
    return c;
  };
  return { rpc, hub, clock, log, open };
}

describe("the hub's address", () => {
  it("is the node's own address with /ws added, unless the config names one", async () => {
    const { hub } = setup();
    await hub.init();
    expect(hub.info()).toEqual({ pubkey: HUB_PUBKEY, address: "/ip4/127.0.0.1/tcp/8545/ws/p2p/QmHub" });
    const rpc = new FakeHub();
    const named = new Hub({ rpc, config: config({ hub: { address: "/dns4/hub.example/tcp/443/wss/p2p/QmHub" } }), log: memoryLogger(), udtAllowed: () => false });
    await named.init();
    expect(named.info().address).toBe("/dns4/hub.example/tcp/443/wss/p2p/QmHub");
  });

  it("works out the hub's peer id from its key, as fnn writes it after /p2p/", () => {
    // A devnet hub's key and the peer id its own node_info reported.
    expect(peerIdOf("0227e7ebcdf22934fd770fe079b05dd49cda86248dfa8ee5e58608852e95fad5b0")).toBe("QmcRKyArhXm3dXcaXRrUWTgCHfAGPg5VzntvCTWVWCytU4");
    expect(peerIdOf("0x0227e7ebcdf22934fd770fe079b05dd49cda86248dfa8ee5e58608852e95fad5b0")).toBe("QmcRKyArhXm3dXcaXRrUWTgCHfAGPg5VzntvCTWVWCytU4");
    expect(() => peerIdOf("02abcd")).toThrow(/compressed public key/);
  });

  it("fills in {peerId} in the configured addresses, so a deployment names only its hostnames", async () => {
    const rpc = new FakeHub();
    const hub = new Hub({ rpc, config: config({ hub: { address: "/dns4/hub-ws.example/tcp/443/wss/p2p/{peerId}", p2pAddress: "/dns4/tcp.example/tcp/31234/p2p/{peerId}" } }), log: memoryLogger(), udtAllowed: () => false });
    await hub.init();
    const id = peerIdOf(HUB_PUBKEY);
    expect(hub.info().address).toBe(`/dns4/hub-ws.example/tcp/443/wss/p2p/${id}`);
    expect(hub.nativeAddress()).toBe(`/dns4/tcp.example/tcp/31234/p2p/${id}`);
  });

  it("fails clearly when fnn never answers", async () => {
    const rpc = new FakeHub();
    rpc.down = true;
    const hub = new Hub({ rpc, config: config(), log: memoryLogger(), udtAllowed: () => false });
    await expect(hub.init(0)).rejects.toThrow(/hub fnn at .*connection refused/);
  });
});

describe("accepting viewer channels", () => {
  it("accepts a private channel from a registered viewer with the pinned parameters", async () => {
    const { rpc, hub, open } = setup();
    const c = open(1);
    hub.register(viewerKey(1));
    await hub.tick();
    expect(rpc.accepted).toEqual([{ temporary_channel_id: c.channel_id, funding_amount: "0x2540be400", max_tlc_number_in_flight: "0x14" }]);
    await hub.tick();
    expect(rpc.accepted).toHaveLength(1);
  });

  it("doesn't take an open it accepted, renamed by fnn and still negotiating, for a new one", async () => {
    // fnn 0.10.1 gives the channel its real id on accept and keeps it in NegotiatingFunding for a
    // moment, flags OUR_INIT_SENT|THEIR_INIT_SENT; the hub's side is the reserve, so its balance is 0.
    const { rpc, hub, open, log } = setup({ maxConcurrent: 1 });
    const c = open(1, { state: { state_name: "NegotiatingFunding", state_flags: "THEIR_INIT_SENT" } as never });
    hub.register(viewerKey(1));
    await hub.tick();
    expect(rpc.accepted).toHaveLength(1);
    c.channel_id = hashOf(0xb001) as never;
    c.state = { state_name: "NegotiatingFunding", state_flags: "OUR_INIT_SENT|THEIR_INIT_SENT" } as never;
    // A second viewer waits: the first accept still holds one of H's cells.
    open(2, { state: { state_name: "NegotiatingFunding", state_flags: "THEIR_INIT_SENT" } as never });
    hub.register(viewerKey(2));
    await hub.tick();
    await hub.tick();
    expect(rpc.accepted).toHaveLength(1);
    expect(rpc.calls.acceptChannel).toBe(1);
    expect(hub.stats().acceptFailed).toBe(0);
    expect(log.lines.filter((l) => l.msg === "accept_channel failed")).toEqual([]);
    // INIT_SENT, as some builds write both flags, is the same.
    c.state = { state_name: "NegotiatingFunding", state_flags: "INIT_SENT" } as never;
    await hub.tick();
    expect(rpc.calls.acceptChannel).toBe(1);
  });

  it("ignores nodes that didn't register, public channels and registrations that ran out", async () => {
    const { rpc, hub, clock, open, log } = setup();
    open(1);
    open(2, { is_public: true });
    open(3);
    hub.register(viewerKey(2));
    hub.register(viewerKey(3));
    clock.t += 15 * 60_000 + 1;
    hub.register(viewerKey(2));
    await hub.tick();
    await hub.tick();
    expect(rpc.accepted).toEqual([]);
    // Said once each, not on every pass.
    expect(log.lines.filter((l) => l.level === "warn")).toHaveLength(3);
  });

  it("accepts a UDT channel only in an asset a streamer uses, and lets fnn add the reserve", async () => {
    const { rpc, hub, open } = setup();
    const good = open(1, { funding_udt_type_script: UDT });
    open(2, { funding_udt_type_script: { ...UDT, args: `0x${"33".repeat(32)}` } });
    hub.register(viewerKey(1));
    hub.register(viewerKey(2));
    await hub.tick();
    expect(rpc.accepted).toEqual([{ temporary_channel_id: good.channel_id, funding_amount: "0x0", max_tlc_number_in_flight: "0x14" }]);
  });

  it("gives a viewer one channel: not a second while the first is opening or ready", async () => {
    const { rpc, hub, open } = setup({ maxConcurrent: 8 });
    hub.register(viewerKey(1));
    open(1);
    open(1); // two at once from the same node
    await hub.tick();
    expect(rpc.accepted).toHaveLength(1);
    await hub.tick(); // the first is now opening
    expect(rpc.accepted).toHaveLength(1);
    rpc.channels[0]!.state = { state_name: "ChannelReady" };
    await hub.tick();
    expect(rpc.accepted).toHaveLength(1);
  });

  it("keeps at most maxConcurrent opens in flight and takes the rest later", async () => {
    const { rpc, hub, open } = setup({ maxConcurrent: 2 });
    for (let n = 1; n <= 5; n++) {
      open(n);
      hub.register(viewerKey(n));
    }
    await hub.tick();
    expect(rpc.accepted).toHaveLength(2);
    await hub.tick();
    expect(rpc.accepted).toHaveLength(2);
    rpc.channels[0]!.state = { state_name: "ChannelReady" }; // one funding tx confirmed
    await hub.tick();
    expect(rpc.accepted).toHaveLength(3);
  });

  it("retries a failed accept a few times, then leaves that channel alone", async () => {
    const { rpc, hub, open } = setup();
    open(1);
    hub.register(viewerKey(1));
    rpc.failAccept = 2;
    await hub.tick();
    await hub.tick();
    expect(rpc.accepted).toHaveLength(0);
    await hub.tick();
    expect(rpc.accepted).toHaveLength(1);

    open(2);
    hub.register(viewerKey(2));
    rpc.failAccept = 99;
    for (let i = 0; i < 9; i++) await hub.tick();
    expect(rpc.calls.acceptChannel).toBe(3 + 5);
  });
});

describe("opens that never finish", () => {
  const at = (t: number) => `0x${t.toString(16)}` as const;
  const aborted = { state_name: "Closed", state_flags: "FUNDING_ABORTED" } as never;

  it("doesn't hold an aborted open against the viewer, or against the limit", async () => {
    const { rpc, hub, open } = setup({ maxConcurrent: 1 });
    // fnn keeps listing these under only_pending.
    open(1, { state: aborted });
    open(2, { state: aborted });
    hub.register(viewerKey(1));
    const again = open(1);
    await hub.tick();
    expect(rpc.accepted.map((a) => a.temporary_channel_id)).toEqual([again.channel_id]);
  });

  it("drops an open the hub hasn't signed for once it has waited too long, and frees its place", async () => {
    const { rpc, hub, open, clock, log } = setup({ maxConcurrent: 1, staleOpenMs: 360_000 });
    // A treasury-funded open whose viewer left before the treasury signed.
    const stuck = open(1, { state: { state_name: "SigningCommitment" }, created_at: at(clock.t) });
    // One that was signed and is waiting for the chain, and the hub's own channel to a streamer: never touched.
    const signed = open(2, { state: { state_name: "AwaitingTxSignatures" }, created_at: at(clock.t - 3_600_000) });
    const own = open(3, { state: { state_name: "NegotiatingFunding" }, is_acceptor: false, created_at: at(clock.t - 3_600_000) });
    hub.register(viewerKey(4));
    const next = open(4, { created_at: at(clock.t) });
    await hub.tick();
    expect(rpc.abandoned).toEqual([]);
    expect(rpc.accepted).toHaveLength(0); // both places are taken

    clock.t += 359_000;
    await hub.tick();
    expect(rpc.abandoned).toEqual([]);
    clock.t += 1000;
    signed.state = { state_name: "ChannelReady" };
    hub.register(viewerKey(4));
    next.created_at = at(clock.t);
    await hub.tick();
    expect(rpc.abandoned).toEqual([stuck.channel_id]);
    expect(own.state.state_name).toBe("NegotiatingFunding");
    expect(rpc.accepted.map((a) => a.temporary_channel_id)).toEqual([next.channel_id]);
    expect(log.lines.some((l) => l.msg.includes("never signed"))).toBe(true);
    expect(hub.stats().abandoned).toBe(1);
  });

  it("drops a request nobody accepted after the same wait", async () => {
    const { rpc, hub, open, clock } = setup({ staleOpenMs: 60_000 });
    const c = open(1, { created_at: at(clock.t) }); // never registered
    await hub.tick();
    clock.t += 60_000;
    await hub.tick();
    expect(rpc.abandoned).toEqual([c.channel_id]);
    expect(rpc.accepted).toHaveLength(0);
  });

  it("asks fnn once about an open it lists but no longer holds, then leaves it be", async () => {
    // Seen on testnet: fnn kept listing a viewer's open after dropping it, and the relay asked to abandon it every pass.
    const { rpc, hub, open, clock, log } = setup({ staleOpenMs: 60_000 });
    const ghost = open(1, { created_at: at(clock.t) });
    rpc.ghosts.add(ghost.channel_id);
    clock.t += 60_000;
    for (let i = 0; i < 5; i++) await hub.tick();
    expect(rpc.abandonCalls).toBe(1);
    expect(await hub.dropUnsignedOpens(viewerKey(1))).toBe(0);
    expect(rpc.abandonCalls).toBe(1);
    expect(hub.stats().ghostOpens).toBe(1);
    expect(hub.stats().abandoned).toBe(0);
    expect(log.lines.filter((l) => l.msg.includes("can't abandon"))).toHaveLength(1);
    expect(log.lines.some((l) => l.msg === "abandon_channel failed")).toBe(false);
    // Once fnn stops listing it, it is forgotten; a new open is handled as usual.
    rpc.channels.splice(rpc.channels.indexOf(ghost), 1);
    rpc.ghosts.clear();
    await hub.tick();
    const next = open(2, { created_at: at(clock.t) });
    clock.t += 60_000;
    await hub.tick();
    expect(rpc.abandoned).toEqual([next.channel_id]);
  });

  it("drops one viewer's unsigned opens when asked, and nothing else", async () => {
    const { rpc, hub, open } = setup();
    const mine = open(1, { state: { state_name: "SigningCommitment" } });
    const waiting = open(1);
    const onChain = open(1, { state: { state_name: "AwaitingChannelReady" } });
    const theirs = open(2, { state: { state_name: "SigningCommitment" } });
    expect(await hub.dropUnsignedOpens(viewerKey(1))).toBe(2);
    expect(rpc.abandoned.sort()).toEqual([mine.channel_id, waiting.channel_id].sort());
    expect(onChain.state.state_name).toBe("AwaitingChannelReady");
    expect(theirs.state.state_name).toBe("SigningCommitment");
    // A hub that refuses is reported, not thrown.
    rpc.failAbandon = true;
    expect(await hub.dropUnsignedOpens(viewerKey(2))).toBe(0);
  });
});

describe("can this viewer pay?", () => {
  it("is true only with a ready channel, and remembers a yes for a while", async () => {
    const { rpc, hub, clock, open } = setup();
    open(1); // still opening
    expect(await hub.hasReadyChannel(viewerKey(1))).toBe(false);
    rpc.channels[0]!.state = { state_name: "ChannelReady" };
    expect(await hub.hasReadyChannel(viewerKey(1))).toBe(true);
    const calls = rpc.calls.listChannels;
    expect(await hub.hasReadyChannel(viewerKey(1))).toBe(true);
    expect(rpc.calls.listChannels).toBe(calls);
    clock.t += 31_000;
    await hub.hasReadyChannel(viewerKey(1));
    expect(rpc.calls.listChannels).toBe(calls + 1);
  });
});

describe("the hub's cells", () => {
  it("accepts no more opens at once than the hub has cells to fund them, and takes the next when one confirms", async () => {
    const asked: Array<{ lock: Script; min: bigint }> = [];
    let cells = 1;
    const { rpc, hub, open, clock, log } = setup({ maxConcurrent: 4 }, async (lock, min) => {
      asked.push({ lock, min });
      return cells;
    });
    await hub.init();
    for (const n of [1, 2, 3]) {
      hub.register(viewerKey(n));
      open(n);
    }
    await hub.tick();
    // H's wallet is one cell: one open at a time, or the others fail "capacity not enough" (spike 7).
    expect(rpc.accepted).toHaveLength(1);
    expect(asked[0]).toEqual({ lock: HUB_LOCK, min: 200n * 100_000_000n });
    expect(log.lines.some((l) => l.msg.includes("fewer free cells") && (l.fields as { cells: number }).cells === 1)).toBe(true);
    clock.t += 10_000;
    await hub.tick();
    expect(rpc.accepted).toHaveLength(1);
    expect(hub.stats()).toMatchObject({ cells: 1, heldBackForCells: 2 });

    // The first funding transaction confirms: that open is ready, and H's change is a cell again.
    rpc.channels.find((c) => c.channel_id === rpc.accepted[0]!.temporary_channel_id)!.state = { state_name: "ChannelReady" } as never;
    clock.t += 10_000;
    await hub.tick();
    expect(rpc.accepted).toHaveLength(2);
    // Said once, not on every pass.
    expect(log.lines.filter((l) => l.msg.includes("fewer free cells"))).toHaveLength(1);
    expect(hub.stats()).toMatchObject({ ignored: 0 });

    // The operator splits H's wallet: the last one goes too.
    cells = 40;
    clock.t += 10_000;
    await hub.tick();
    expect(rpc.accepted).toHaveLength(3);
  });

  it("falls back to maxConcurrent when the count fails, and doesn't ask when nothing is waiting", async () => {
    let calls = 0;
    const { rpc, hub, open, log } = setup({ maxConcurrent: 2 }, async () => {
      calls++;
      throw new Error("indexer down");
    });
    await hub.init();
    await hub.tick();
    expect(calls).toBe(0);
    for (const n of [1, 2, 3]) {
      hub.register(viewerKey(n));
      open(n);
    }
    await hub.tick();
    expect(rpc.accepted).toHaveLength(2);
    expect(log.lines.some((l) => l.msg === "couldn't count the hub's cells")).toBe(true);
  });

  it("counts through a CKB node's indexer: plain cells of the hub's lock above the size, across pages", async () => {
    const bodies: Array<{ params: unknown[] }> = [];
    const pages = [100, 100, 7];
    const fetchFn = (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { params: unknown[] };
      bodies.push(body);
      const n = pages[bodies.length - 1]!;
      return { status: 200, json: async () => ({ result: { objects: Array.from({ length: n }, () => ({})), last_cursor: `0xc${bodies.length}` } }) };
    }) as unknown as typeof fetch;
    const count = ckbCellCounter("http://ckb.test", fetchFn);
    expect(await count(HUB_LOCK, 200n * 100_000_000n)).toBe(200); // stops at the default maximum
    expect(bodies).toHaveLength(2);
    bodies.length = 0;
    expect(await count(HUB_LOCK, 200n * 100_000_000n, 1000)).toBe(207);
    expect(bodies.map((b) => b.params[3] ?? null)).toEqual([null, "0xc1", "0xc2"]);
    expect(bodies[0]!.params[0]).toEqual({
      script: HUB_LOCK,
      script_type: "lock",
      filter: { script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"], output_capacity_range: ["0x4a817c800", "0xffffffffffffffff"] },
      with_data: false,
    });
  });
});

describe("the hub's channel to a streamer", () => {
  const CKB = 100_000_000n;
  const hex = (n: bigint): `0x${string}` => `0x${n.toString(16)}`;
  function streamer(over: Record<string, unknown> = {}, wallets?: Map<string, bigint | Error>) {
    const rpc = new FakeHub();
    const clock = { t: 1_000_000 };
    const log = memoryLogger();
    const walletOf = async (lock: Script) => {
      const w = wallets!.get(lock.args) ?? 0n;
      if (w instanceof Error) throw w;
      return w;
    };
    const hub = new Hub({ rpc, config: config({ hub: { streamerChannel: { open: true, fundingAmount: (500n * CKB).toString(), ...over } } }), log, udtAllowed: () => false, now: () => clock.t, ...(wallets ? { walletOf } : {}) });
    rpc.peers = [STREAMER_PUBKEY];
    const ready = (id: number, hubSide: bigint) => {
      const c = channel({ pubkey: STREAMER_PUBKEY, channel_id: hashOf(0xe000 + id), is_acceptor: false, is_one_way: true, local_balance: hex(hubSide), remote_balance: hex(500n * CKB - hubSide) });
      rpc.channels.push(c);
      return c;
    };
    return { rpc, hub, clock, log, ready };
  }
  const held = (n: number) => Array.from({ length: n }, (_, i) => ({ id: hex(BigInt(i)), amount: hex(CKB / 10n), payment_hash: hashOf(0xf000 + i), expiry: "0x0", status: { Outbound: "Committed" } }));

  it("opens one, private and one-way at the hub's fee, once the streamer's node is connected, and only one", async () => {
    const { rpc, hub } = streamer();
    rpc.peers = [];
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("not_connected");
    rpc.peers = [STREAMER_PUBKEY];
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("opening");
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("opening");
    expect(rpc.opened).toHaveLength(1);
    expect(rpc.opened[0]).toMatchObject({ pubkey: STREAMER_PUBKEY, public: false, one_way: true, funding_amount: hex(500n * CKB), tlc_fee_proportional_millionths: "0xc350" });
    expect(hub.counters.streamerRefills).toBe(0);
  });

  it("isn't a route while the streamer's node is away, as just after it restarts, and touches nothing meanwhile", async () => {
    const { rpc, hub, ready } = streamer();
    ready(1, 10n * CKB); // low enough to want a refill
    rpc.peers = [];
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("not_connected");
    expect(rpc.opened).toHaveLength(0);
    expect(rpc.shutdowns).toHaveLength(0);
    // The node dials the hub again.
    rpc.peers = [STREAMER_PUBKEY];
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("ready");
    expect(rpc.opened).toHaveLength(1);
  });

  it("waits to open until the streamer's node can pay its side and keep a change cell, and opens anyway if its wallet can't be read", async () => {
    const wallets = new Map<string, bigint | Error>();
    const { rpc, hub, log } = streamer({}, wallets);
    const wallet = { code_hash: hashOf(0x5ec), hash_type: "type" as const, args: "0x01" as const };
    wallets.set("0x01", 160n * CKB);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB, wallet)).toBe("wallet_empty");
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB, wallet)).toBe("wallet_empty");
    expect(rpc.opened).toHaveLength(0);
    expect(log.lines.filter((l) => l.msg.startsWith("not opening the hub's channel"))).toHaveLength(1);
    // The start-up grant lands.
    wallets.set("0x01", 161n * CKB);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB, wallet)).toBe("opening");
    expect(rpc.opened).toHaveLength(1);

    const other = streamer({}, new Map([["0x01", new Error("indexer down")]]));
    expect(await other.hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB, wallet)).toBe("opening");
    expect(other.rpc.opened).toHaveLength(1);
    // Without a wallet named (an older agent), it opens as before.
    const old = streamer({}, new Map());
    expect(await old.hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("opening");
  });

  it("opens another beside a channel that runs low, then closes the drained one once nothing is in flight on it", async () => {
    const { rpc, hub, log, ready } = streamer();
    const old = ready(1, 200n * CKB);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("ready");
    expect(rpc.opened).toHaveLength(0);
    expect(hub.isRefilling(STREAMER_PUBKEY)).toBe(false);

    // Below 30% of 500 CKB: taps still go over the old channel while a new one opens beside it.
    old.local_balance = hex(149n * CKB);
    old.pending_tlcs = held(3) as never;
    old.offered_tlc_balance = hex((3n * CKB) / 10n);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("ready");
    expect(rpc.opened).toHaveLength(1);
    expect(hub.counters.streamerRefills).toBe(1);
    expect(hub.isRefilling(STREAMER_PUBKEY)).toBe(true);
    expect(log.lines.some((l) => l.msg.includes("running low; opening another"))).toBe(true);
    await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB);
    expect(rpc.opened).toHaveLength(1);

    // The new one is ready; the old one still carries payments, so it stays open.
    const fresh = rpc.channels.at(-1)!;
    fresh.state = { state_name: "ChannelReady" } as never;
    fresh.local_balance = hex(500n * CKB);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("ready");
    expect(rpc.shutdowns).toHaveLength(0);
    expect(hub.isRefilling(STREAMER_PUBKEY)).toBe(true);

    // Nothing in flight on it any more: closed cooperatively, the new one left alone. fnn still
    // lists a removed TLC until the channel's next commitment, which a drained one may never get.
    old.pending_tlcs = held(2).map((t) => ({ ...t, status: { Outbound: "RemoveAckConfirmed" } })) as never;
    old.offered_tlc_balance = "0x0";
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("ready");
    expect(rpc.shutdowns).toEqual([{ channel_id: old.channel_id, fee_rate: "0x3fc" }]);
    expect(hub.counters.streamerDrainedClosed).toBe(1);
    await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB);
    expect(rpc.shutdowns).toHaveLength(1);

    // Once the close is done, the hub is back to one channel and stops checking so often.
    old.state = { state_name: "Closed" } as never;
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("ready");
    expect(hub.isRefilling(STREAMER_PUBKEY)).toBe(false);
    expect(rpc.opened).toHaveLength(1);
  });

  it("never closes a channel unless a fuller one is ready beside it", async () => {
    // The streamer's node has no CKB of its own, so it can't accept a refill yet.
    const { rpc, hub, ready } = streamer({}, new Map([["0x01", 0n]]));
    const wallet = { code_hash: hashOf(0x5ec), hash_type: "type" as const, args: "0x01" as const };
    ready(1, 0n);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB, wallet)).toBe("ready");
    ready(2, 100n * CKB); // a second channel, but it is low too
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB, wallet)).toBe("ready");
    expect(rpc.shutdowns).toHaveLength(0);
    expect(rpc.opened).toHaveLength(0);
  });

  it("opens a token channel for a streamer who prices in a token, apart from any CKB channel, and tops it up the same way", async () => {
    const { rpc, hub, ready, clock } = streamer({ udtFundingAmount: "500000000" });
    // A CKB channel the streamer had before moving to the token carries none of its taps now.
    ready(1, 500n * CKB);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN)).toBe("opening");
    expect(rpc.opened).toHaveLength(1);
    expect(rpc.opened[0]).toMatchObject({ pubkey: STREAMER_PUBKEY, public: false, one_way: true, funding_amount: hex(500_000_000n), funding_udt_type_script: UDT, tlc_fee_proportional_millionths: "0xc350" });
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN)).toBe("opening");
    expect(rpc.opened).toHaveLength(1);
    // Ready, then spent down below 30% of $500: another opens beside it.
    const tok = rpc.channels.at(-1)!;
    tok.state = { state_name: "ChannelReady" } as never;
    tok.local_balance = hex(500_000_000n);
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN)).toBe("ready");
    expect(rpc.opened).toHaveLength(1);
    tok.local_balance = hex(149_999_999n);
    clock.t += 61_000;
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN)).toBe("ready");
    expect(rpc.opened).toHaveLength(2);
    expect(rpc.opened[1]).toMatchObject({ funding_udt_type_script: UDT, funding_amount: hex(500_000_000n) });
    // The CKB channel was never counted, opened beside or closed.
    expect(rpc.shutdowns).toHaveLength(0);
  });

  it("waits for the streamer's node to hold a token channel's 181 CKB side, and says once when H can't open one", async () => {
    const wallets = new Map<string, bigint | Error>([["0x01", 200n * CKB]]);
    const { rpc, hub, log } = streamer({}, wallets);
    const wallet = { code_hash: hashOf(0x5ec), hash_type: "type" as const, args: "0x01" as const };
    // 200 CKB is enough for a CKB channel's side, not a token's (181 + a 61 CKB change cell).
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN, wallet)).toBe("wallet_empty");
    wallets.set("0x01", 242n * CKB);
    rpc.failOpen = "Insufficient UDT balance";
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN, wallet)).toBe("none");
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN, wallet)).toBe("none");
    expect(log.lines.filter((l) => l.msg.startsWith("couldn't open the hub's token channel"))).toHaveLength(1);
    // H's wallet gets the token: the next round opens it, without waiting out the minute.
    rpc.failOpen = null;
    expect(await hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_TOKEN, wallet)).toBe("opening");
  });

  it("turns topping up off at 0%", async () => {
    const off = streamer({ refillBelowPercent: 0 });
    off.ready(1, 0n);
    expect(await off.hub.ensureStreamerChannel(STREAMER_PUBKEY, IN_CKB)).toBe("ready");
    expect(off.rpc.opened).toHaveLength(0);
  });
});

describe("can the hub still pay a streamer?", () => {
  const NO_PATH = "Send payment error: Failed to build route, PathFind error: no path found";
  const probe = { invoice: "fibd1probe", amount: 10_000_000n };
  function streamer(over: Partial<Parameters<typeof channel>[0]> = {}) {
    const s = setup();
    s.rpc.peers = [STREAMER_PUBKEY];
    s.rpc.channels.push(channel({ pubkey: STREAMER_PUBKEY, channel_id: hashOf(0x5100), is_acceptor: false, is_one_way: true, local_balance: `0x${(500n * 100_000_000n).toString(16)}`, ...over }));
    return s;
  }

  it("asks with a dry run of the streamer's invoice, which sends nothing", async () => {
    const { rpc, hub } = streamer();
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("ok");
    expect(rpc.dryRuns).toEqual(["fibd1probe"]);
    expect(rpc.sent).toEqual([]);
    expect(rpc.disconnected).toEqual([]);
  });

  it("drops the streamer's node after two dry runs in a row find no route over its ready channel, so the channel comes back up", async () => {
    const { rpc, hub, log } = streamer();
    rpc.failDryRun = NO_PATH;
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("failing");
    expect(rpc.disconnected).toEqual([]);
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("reset");
    expect(rpc.disconnected).toEqual([STREAMER_PUBKEY]);
    expect(hub.stats()).toMatchObject({ routeFailures: 2, routeResets: 1 });
    expect(log.lines.some((l) => l.msg.includes("dropping the streamer's node"))).toBe(true);
  });

  it("starts counting again after a route is found", async () => {
    const { rpc, hub } = streamer();
    rpc.failDryRun = NO_PATH;
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("failing");
    rpc.failDryRun = null;
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("ok");
    rpc.failDryRun = NO_PATH;
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("failing");
    expect(rpc.disconnected).toEqual([]);
  });

  it("waits while payments are in flight on the channel, and drops the node once it is quiet", async () => {
    const { rpc, hub } = streamer({ offered_tlc_balance: "0x989680", pending_tlcs: [{ id: "0x0", amount: "0x989680", payment_hash: hashOf(1), expiry: "0x0", status: { Outbound: "Committed" } }] as never });
    rpc.failDryRun = NO_PATH;
    await hub.checkRoute(STREAMER_PUBKEY, probe);
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("waiting");
    expect(rpc.disconnected).toEqual([]);
    const c = rpc.channels[0]!;
    c.offered_tlc_balance = "0x0";
    c.pending_tlcs = [];
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("reset");
  });

  it("drops a node at most once every 5 minutes", async () => {
    const { rpc, hub, clock } = streamer();
    rpc.failDryRun = NO_PATH;
    await hub.checkRoute(STREAMER_PUBKEY, probe);
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("reset");
    rpc.peers = [STREAMER_PUBKEY]; // it dialled back
    await hub.checkRoute(STREAMER_PUBKEY, probe);
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("waiting");
    clock.t += 5 * 60_000;
    expect(await hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("reset");
    expect(rpc.disconnected).toEqual([STREAMER_PUBKEY, STREAMER_PUBKEY]);
  });

  it("leaves alone what isn't about the route: an empty channel, a node not connected, any other error", async () => {
    const empty = streamer({ local_balance: "0x0" });
    empty.rpc.failDryRun = NO_PATH;
    expect(await empty.hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("skipped");
    expect(empty.rpc.dryRuns).toEqual([]);

    const away = streamer();
    away.rpc.peers = [];
    expect(await away.hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("skipped");

    const other = streamer();
    other.rpc.failDryRun = "Send payment error: invoice is expired";
    expect(await other.hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("skipped");
    expect(await other.hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("skipped");
    expect(other.rpc.disconnected).toEqual([]);

    // A channel the streamer opened to the hub isn't the hub's way to pay them.
    const theirs = streamer({ is_acceptor: true });
    expect(await theirs.hub.checkRoute(STREAMER_PUBKEY, probe)).toBe("skipped");
  });
});
