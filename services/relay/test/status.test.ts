import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Channel } from "@crowdcue/fiber-rpc";
import { describe, expect, it } from "vitest";
import { StatusBoard, ckb, summarise } from "../src/status.js";
import { Tally } from "../src/tally.js";

const DAY = 86_400_000;

function channel(over: Partial<Channel> & { state: Channel["state"] }): Channel {
  return {
    channel_id: "0x01",
    is_public: false,
    is_acceptor: true,
    is_one_way: false,
    channel_outpoint: null,
    pubkey: "02aa",
    funding_udt_type_script: null,
    local_balance: "0x0",
    offered_tlc_balance: "0x0",
    remote_balance: "0x0",
    received_tlc_balance: "0x0",
    pending_tlcs: [],
    latest_commitment_transaction_hash: null,
    created_at: "0x0",
    enabled: true,
    tlc_expiry_delta: "0x0",
    tlc_fee_proportional_millionths: "0x0",
    shutdown_transaction_hash: null,
    ...over,
  } as Channel;
}

describe("tally", () => {
  it("adds what each counter grew by, and all of a counter that started again from zero", () => {
    const clock = { t: Date.UTC(2026, 11, 16, 12) };
    const t = new Tally(null, () => clock.t);
    t.sample({ fired: 3, notFired: 1 });
    t.sample({ fired: 5, notFired: 1 });
    expect(t.view().totals).toEqual({ fired: 5, notFired: 1 });
    // A restart: the relay's counters are back at zero and grow from there.
    t.sample({ fired: 2, notFired: 0 });
    expect(t.view().totals).toEqual({ fired: 7, notFired: 1 });
  });

  it("keeps daily totals by UTC date, at most 30 days", () => {
    const clock = { t: Date.UTC(2026, 10, 1) };
    const t = new Tally(null, () => clock.t);
    for (let i = 1; i <= 40; i++) {
      t.sample({ fired: i });
      clock.t += DAY;
    }
    const days = t.view().days;
    expect(days).toHaveLength(30);
    expect(days.at(-1)).toEqual({ date: "2026-12-10", counts: { fired: 1 } });
    expect(t.view().totals.fired).toBe(40);
  });

  it("outlives a restart through its file", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-tally-"));
    try {
      const file = join(dir, "totals.json");
      const first = new Tally(file, () => 1000);
      first.sample({ fired: 4 });
      const second = new Tally(file, () => 2000);
      second.sample({ fired: 1 });
      expect(second.view()).toMatchObject({ since: 1000, totals: { fired: 5 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("status", () => {
  it("formats CKB", () => {
    expect(ckb(0n)).toBe("0");
    expect(ckb(12_345_000_000n)).toBe("123.45");
    expect(ckb(1n)).toBe("0.00000001");
  });

  it("counts channels by kind and how they closed, and lists the newest with their transactions", () => {
    const open = channel({ state: { state_name: "ChannelReady" }, local_balance: "0x2540be400", offered_tlc_balance: "0x5f5e100", created_at: "0x3" });
    const streamer = channel({ is_one_way: true, is_acceptor: false, state: { state_name: "ChannelReady" }, local_balance: "0x2540be400", created_at: "0x2" });
    const coop = channel({ state: { state_name: "Closed", state_flags: "COOPERATIVE" }, channel_outpoint: `0x${"ab".repeat(32)}00000000` as never, shutdown_transaction_hash: `0x${"cd".repeat(32)}`, created_at: "0x1" });
    const force = channel({ state: { state_name: "Closed", state_flags: "UNCOOPERATIVE" }, created_at: "0x4" });
    const aborted = channel({ state: { state_name: "Closed", state_flags: "FUNDING_ABORTED" }, created_at: "0x0" });
    const pending = channel({ state: { state_name: "NegotiatingFunding" }, created_at: "0x5" });
    const token = channel({ state: { state_name: "ChannelReady" }, funding_udt_type_script: { code_hash: "0x", hash_type: "type", args: "0x" } as never, local_balance: "0xffffffff" });
    const s = summarise([open, streamer, coop, force, aborted, pending, token]);
    expect(s.open).toEqual({ viewer: 2, streamer: 1 });
    expect(s.opening).toBe(1);
    expect(s.closed).toEqual({ cooperative: 1, force: 1, other: 1 });
    // 100 + 100 CKB on the hub's side of the CKB channels; the token channel isn't counted in CKB.
    expect(s.hubSideCkb).toBe("200");
    expect(s.heldCkb).toBe("1");
    expect(s.recent.map((r) => r.openedAt)).toEqual([5, 4, 3, 2, 1, 0, 0]);
    expect(s.recent.find((r) => r.openedAt === 1)).toEqual({ kind: "viewer", openedAt: 1, phase: "closed", closed: "cooperative", fundingTx: `0x${"ab".repeat(32)}`, closeTx: `0x${"cd".repeat(32)}` });
  });

  it("asks the hub's node at most every 10 s, and shows the hub down when it doesn't answer", async () => {
    const clock = { t: 0 };
    let calls = 0;
    let up = true;
    const board = new StatusBoard({
      rpc: {
        nodeInfo: async () => {
          calls++;
          if (!up) throw new Error("down");
          return { pubkey: "02hub", addresses: [], version: "0.10.1" };
        },
        listChannels: async () => (up ? [] : Promise.reject(new Error("down"))),
        listPeers: async () => [{ pubkey: "02a" }],
      },
      chain: "testnet",
      startedAt: 0,
      feeMillionths: 50_000,
      streamers: () => [{ slug: "jae", name: "Jae", online: true, paused: null }],
      goals: () => [],
      tally: () => ({ since: 0, totals: {}, days: [] }),
      watchtowerUrl: "wss://watch.example",
      fetch: (async () => new Response(JSON.stringify({ ok: true }))) as typeof fetch,
      now: () => clock.t,
    });
    const first = await board.get();
    expect(first).toMatchObject({ chain: "testnet", explorer: "https://testnet.explorer.nervos.org/transaction/", hub: { up: true, version: "0.10.1", peers: 1, feePercent: 5 }, watchtower: { configured: true, up: true } });
    expect(first.channels?.open).toEqual({ viewer: 0, streamer: 0 });
    clock.t = 5_000;
    await board.get();
    expect(calls).toBe(1);
    up = false;
    clock.t = 11_000;
    const down = await board.get();
    expect(calls).toBe(2);
    expect(down.hub.up).toBe(false);
    expect(down.channels).toBeNull();
  });

  it("shows the watchtower down when its health fails or doesn't answer", async () => {
    const board = new StatusBoard({
      rpc: { nodeInfo: async () => ({ pubkey: "02hub", addresses: [] }), listChannels: async () => [], listPeers: async () => [] },
      chain: "dev",
      startedAt: 0,
      feeMillionths: 50_000,
      streamers: () => [],
      goals: () => [],
      tally: () => ({ since: 0, totals: {}, days: [] }),
      watchtowerUrl: "wss://watch.example",
      fetch: (async () => {
        throw new Error("refused");
      }) as typeof fetch,
    });
    expect((await board.get()).watchtower).toEqual({ configured: true, up: false, recovered: null, log: null });
    expect((await board.get()).explorer).toBeNull();
  });

  it("counts what the watchtower returned to viewers, from its public log", async () => {
    const asked: string[] = [];
    const board = new StatusBoard({
      rpc: { nodeInfo: async () => ({ pubkey: "02hub", addresses: [] }), listChannels: async () => [], listPeers: async () => [] },
      chain: "testnet",
      startedAt: 0,
      feeMillionths: 50_000,
      streamers: () => [],
      goals: () => [],
      tally: () => ({ since: 0, totals: {}, days: [] }),
      watchtowerUrl: "wss://watch.example/",
      fetch: (async (url: URL) => {
        asked.push(String(url));
        if (url.pathname === "/health") return new Response(JSON.stringify({ ok: true, sweep: { settlements: 3 } }));
        return new Response(JSON.stringify({ recovered: [{ status: "returned", amount: "19900000000" }, { status: "returned", amount: "100000001" }, { status: "returning", amount: "5" }, { status: "waiting", amount: "7" }] }));
      }) as typeof fetch,
    });
    expect((await board.get()).watchtower).toEqual({ configured: true, up: true, recovered: { returned: 2, returning: 1, waiting: 1, returnedCkb: "200.00000001" }, log: "https://watch.example/sweeps" });
    expect(asked).toEqual(["https://watch.example/health", "https://watch.example/sweeps"]);
  });

  it("shows no recovery figures for a watchtower without a sweep job, or whose log doesn't answer", async () => {
    const make = (fetchFn: (url: URL) => Promise<Response>) =>
      new StatusBoard({
        rpc: { nodeInfo: async () => ({ pubkey: "02hub", addresses: [] }), listChannels: async () => [], listPeers: async () => [] },
        chain: "testnet",
        startedAt: 0,
        feeMillionths: 50_000,
        streamers: () => [],
        goals: () => [],
        tally: () => ({ since: 0, totals: {}, days: [] }),
        watchtowerUrl: "wss://watch.example",
        fetch: fetchFn as typeof fetch,
      });
    expect((await make(async () => new Response(JSON.stringify({ ok: true }))).get()).watchtower).toEqual({ configured: true, up: true, recovered: null, log: null });
    const broken = make(async (url) => (url.pathname === "/health" ? new Response(JSON.stringify({ ok: true, sweep: {} })) : new Response("nope", { status: 500 })));
    expect((await broken.get()).watchtower).toEqual({ configured: true, up: true, recovered: null, log: "https://watch.example/sweeps" });
  });
});
