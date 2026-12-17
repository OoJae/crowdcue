import type { RelayToAgent } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { SpendCaps, ckbText, nextUtcMidnight } from "../src/caps.js";
import { RelayConfig, loadConfig } from "../src/config.js";
import { Hub } from "../src/hub.js";
import { memoryLogger } from "../src/log.js";
import { StreamerSession } from "../src/session.js";
import { RelayStore } from "../src/store.js";
import { EFFECTS, FakeHub, HUB_PUBKEY, STREAMER_PUBKEY, TOKEN, channel, config, hashOf, viewerKey } from "./fakes.js";

const CKB = 100_000_000n;
/** 2026-12-17 10:00 UTC. */
const MORNING = Date.UTC(2026, 11, 17, 10);

function caps(over: Partial<{ maxChannel: bigint; maxPrice: bigint; perViewerPerDay: bigint; perStreamerPerDay: bigint }> = {}) {
  const clock = { t: MORNING };
  const store = new RelayStore(null, undefined, () => clock.t);
  const c = new SpendCaps({ maxChannel: 300n * CKB, maxPrice: 20n * CKB, perViewerPerDay: 60n * CKB, perStreamerPerDay: 100n * CKB, ...over }, store, () => clock.t);
  return { c, store, clock };
}

describe("real-money caps", () => {
  it("hold each payment against the wallet's and the streamer's day until it ends", () => {
    const { c } = caps();
    // A wallet may spend 60 CKB a day, the fee included: 50 + 2.5 fits, another 10 + 0.5 doesn't.
    expect(c.hold(hashOf(1), "demo", viewerKey(1), 20n * CKB, 1n * CKB)).toBeNull();
    expect(c.hold(hashOf(2), "demo", viewerKey(1), 20n * CKB, 1n * CKB)).toBeNull();
    expect(c.hold(hashOf(3), "demo", viewerKey(1), 10n * CKB, CKB / 2n)).toBeNull();
    expect(c.viewerToday(viewerKey(1))).toEqual({ spent: 0n, held: 525n * (CKB / 10n) });
    const no = c.hold(hashOf(4), "demo", viewerKey(1), 10n * CKB, CKB / 2n);
    expect(no).toMatchObject({ error: "spend_cap", cap: "viewer" });
    expect(no?.retryAfterMs).toBe(14 * 3_600_000);
    expect(no?.message).toBe("This wallet may spend 60 CKB a day here, and has 52.5 CKB of it spent or held");

    // A released tap gives its share back; a fired one is spent.
    c.release(hashOf(3));
    c.spent(hashOf(1));
    expect(c.viewerToday(viewerKey(1))).toEqual({ spent: 21n * CKB, held: 21n * CKB });
    expect(c.streamerToday("demo")).toMatchObject({ taken: 20n * CKB, held: 20n * CKB });
    expect(c.hold(hashOf(4), "demo", viewerKey(1), 10n * CKB, CKB / 2n)).toBeNull();
    // Holding the same hash twice changes nothing; ending it twice neither.
    expect(c.hold(hashOf(4), "demo", viewerKey(1), 10n * CKB, CKB / 2n)).toBeNull();
    c.spent(hashOf(1));
    expect(c.viewerToday(viewerKey(1)).spent).toBe(21n * CKB);
    expect(c.counters).toMatchObject({ held: 4, spent: 1, released: 1, refusedViewer: 1 });
  });

  it("stop a streamer's taps from every wallet once their day is taken", () => {
    const { c } = caps({ perStreamerPerDay: 30n * CKB });
    expect(c.hold(hashOf(1), "demo", viewerKey(1), 20n * CKB, CKB)).toBeNull();
    c.spent(hashOf(1));
    expect(c.hold(hashOf(2), "demo", viewerKey(2), 10n * CKB, CKB / 2n)).toBeNull();
    expect(c.check("demo", viewerKey(3), 1n, 1n)).toMatchObject({ error: "spend_cap", cap: "streamer", message: "This stream has taken its 30 CKB for today" });
    // Another streamer on the same hub isn't held up.
    expect(c.check("other", viewerKey(3), 1n, 1n)).toBeNull();
  });

  it("refuse anything priced above the cap", () => {
    const { c } = caps();
    expect(c.check("demo", viewerKey(1), 20n * CKB + 1n, 0n)).toEqual({ error: "unavailable", message: "Above this hub's limit of 20 CKB a tap" });
    expect(c.counters.refusedPrice).toBe(1);
  });

  it("start again at midnight UTC, and keep the day's spending across a restart", () => {
    const { c, store, clock } = caps();
    expect(c.hold(hashOf(1), "demo", viewerKey(1), 20n * CKB, CKB)).toBeNull();
    c.spent(hashOf(1));
    // The relay restarts: holds are gone, what was spent is in the store.
    const again = new SpendCaps(c.caps, store, () => clock.t);
    expect(again.viewerToday(viewerKey(1))).toEqual({ spent: 21n * CKB, held: 0n });
    expect(again.stats()).toMatchObject({ today: { spent: (21n * CKB).toString(), taken: (20n * CKB).toString(), wallets: 1, resetsAt: Date.UTC(2026, 11, 18) } });
    clock.t = Date.UTC(2026, 11, 18, 0, 0, 1);
    expect(again.viewerToday(viewerKey(1)).spent).toBe(0n);
    expect(again.streamerToday("demo")).toMatchObject({ taken: 0n, resetsAt: Date.UTC(2026, 11, 19) });
  });

  it("say amounts the way people read them", () => {
    expect(ckbText(60n * CKB)).toBe("60 CKB");
    expect(ckbText(CKB / 2n)).toBe("0.5 CKB");
    expect(ckbText(1n)).toBe("0.00000001 CKB");
    expect(nextUtcMidnight(Date.UTC(2026, 11, 31, 23, 59))).toBe(Date.UTC(2027, 0, 1));
  });
});

describe("a streamer's taps under real-money caps", () => {
  const hello = { type: "hello" as const, v: 1 as const, slug: "demo", token: TOKEN, name: "Demo", nodePubkey: STREAMER_PUBKEY, asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const }, effects: EFFECTS };
  const HUB = { pubkey: HUB_PUBKEY, address: "/ip4/127.0.0.1/tcp/1/ws/p2p/QmHub" };

  function live(over: Parameters<typeof caps>[0] = {}, asset: typeof hello.asset | { kind: "udt"; script: { code_hash: string; hash_type: "type"; args: string }; symbol: string; decimals: number } = hello.asset) {
    const { c, clock } = caps(over);
    const sent: RelayToAgent[] = [];
    const s = new StreamerSession("demo", { maxOpenPerViewer: 6, minInvoiceLifeMs: 120_000, invoiceWaitMs: 40, feeMillionths: 50_000 }, () => clock.t);
    s.caps = c;
    let n = 0;
    s.attach({ ...hello, asset } as typeof hello, (m) => sent.push(m));
    s.onStatus(null, []);
    const refill = () => {
      for (const e of EFFECTS) s.onInvoices(e.id, Array.from({ length: 4 }, () => ({ hash: hashOf(0x500 + ++n), invoice: `fibd1${"q".repeat(30)}${n}`, expiresAt: clock.t + 600_000 })));
    };
    refill();
    return { s, c, clock, sent, refill };
  }

  it("holds each tap, counts the ones that fire, and refuses once the wallet's day is spent", async () => {
    // "hat" costs 0.25000001 CKB plus a 0.0125 CKB fee: three fit in 0.8 CKB a day, a fourth doesn't.
    const { s, c, clock } = live({ perViewerPerDay: 80_000_000n });
    const taps = [];
    for (let i = 0; i < 3; i++) {
      const r = await s.take("hat", viewerKey(1));
      expect(r.ok).toBe(true);
      if (r.ok) taps.push(r.grant.hash);
    }
    const fourth = await s.take("hat", viewerKey(1));
    expect(fourth).toMatchObject({ ok: false, status: 429, error: { error: "spend_cap", cap: "viewer" } });
    // One didn't fire: its share comes back. One fired: spent.
    s.onReleased(taps[0]!, "vts_queue_full");
    s.onFired(taps[1]!, "hat", clock.t);
    expect(c.viewerToday(viewerKey(1))).toEqual({ spent: 26_250_002n, held: 26_250_002n });
    expect((await s.take("wave", viewerKey(1))).ok).toBe(true);
    // A viewer who gives up on an unpaid tap gets its share back too.
    expect(s.abandon(taps[2]!)).toBe(true);
    expect(c.viewerToday(viewerKey(1)).held).toBe(1_050_000n);
    // Another wallet has its own day.
    clock.t += 60_000; // past "hat"'s cooldown from the tap that fired
    expect((await s.take("hat", viewerKey(2))).ok).toBe(true);
  });

  it("shows effects priced above the cap as unavailable and refuses them, and says what the stream took today", async () => {
    const { s, c } = live({ maxPrice: 10_000_000n });
    const info = s.info(HUB)!;
    expect(info.effects.find((e) => e.id === "wave")?.available).toBe(true);
    expect(info.effects.find((e) => e.id === "hat")?.available).toBe(false);
    expect(info.realMoney).toEqual({ takenToday: "0", resetsAt: Date.UTC(2026, 11, 18) });
    expect(await s.take("hat", viewerKey(1))).toMatchObject({ ok: false, status: 409, error: { error: "unavailable", message: "Above this hub's limit of 0.1 CKB a tap" } });
    const r = await s.take("wave", viewerKey(1));
    if (!r.ok) throw new Error("refused");
    s.onFired(r.grant.hash, "wave", Date.now());
    expect(s.info(HUB)!.realMoney?.takenToday).toBe("1000000");
    expect(c.stats().today).toMatchObject({ spent: "1050000", taken: "1000000", wallets: 1 });
  });

  it("takes nothing from a streamer who prices in a token: the caps are in CKB", async () => {
    const { s } = live({}, { kind: "udt", script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: `0x${"22".repeat(32)}` }, symbol: "USD", decimals: 6 });
    expect(s.info(HUB)!.effects.every((e) => !e.available)).toBe(true);
    expect(await s.take("wave", viewerKey(1))).toMatchObject({ ok: false, status: 409, error: { error: "unavailable", message: "This hub takes real money in CKB only" } });
  });

  it("gives an unpaid tap's share back once its invoice has expired", async () => {
    const { s, c, clock } = live({ perViewerPerDay: 2_000_000n });
    expect((await s.take("wave", viewerKey(1))).ok).toBe(true);
    expect((await s.take("wave", viewerKey(1))).ok).toBe(false);
    clock.t += 600_000 + 61_000;
    s.prune();
    expect(c.viewerToday(viewerKey(1)).held).toBe(0n);
  });
});

describe("the hub under real-money caps", () => {
  function setup() {
    const rpc = new FakeHub();
    const log = memoryLogger();
    const hub = new Hub({ rpc, config: config({ accept: { enabled: true, maxConcurrent: 4 }, realMoney: { maxChannel: (300n * CKB).toString() } }), log, udtAllowed: () => true });
    let n = 0;
    const open = (v: number, funding: bigint, extra: Partial<Parameters<typeof channel>[0]> = {}) => {
      const c = channel({ pubkey: viewerKey(v), channel_id: hashOf(0xc000 + ++n), state: { state_name: "NegotiatingFunding" }, remote_balance: `0x${funding.toString(16)}`, ...extra });
      rpc.channels.push(c);
      hub.register(viewerKey(v));
      return c;
    };
    return { rpc, hub, open, log };
  }

  it("names its caps to viewers", async () => {
    const { hub } = setup();
    await hub.init();
    expect(hub.info().realMoney).toEqual({ maxChannel: "30000000000", maxPrice: "2000000000", perViewerPerDay: "6000000000", perStreamerPerDay: "100000000000" });
  });

  it("never accepts an open above the channel cap, or in a token, and accepts one within it", async () => {
    const { rpc, hub, open, log } = setup();
    // fnn lists an incoming open net of the opener's 100 CKB reserve: a 300 CKB channel lists as 200.
    open(1, 200n * CKB + 1n);
    open(2, 100n, { funding_udt_type_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: `0x${"22".repeat(32)}` } });
    const fine = open(3, 200n * CKB);
    await hub.tick();
    await hub.tick();
    expect(rpc.accepted.map((a) => a.temporary_channel_id)).toEqual([fine.channel_id]);
    // Not abandoned: fnn can't abandon an open it hasn't accepted. Counted and said once each.
    expect(rpc.abandoned).toEqual([]);
    expect(hub.stats().overCapRefused).toBe(2);
    expect(log.lines.filter((l) => l.msg.includes("real-money cap"))).toHaveLength(2);
  });
});

describe("real-money config", () => {
  const viewerNode = { chain: "mainnet", configFile: "/dev/null", ckbRpcUrl: "https://mainnet.ckb.example/" };
  const treasury = { privateKey: `0x${"11".repeat(32)}`, ckbRpcUrl: "https://ckb.example/", fundingLockCodeHash: `0x${"22".repeat(32)}` };

  it("is required on mainnet, and rules out funding and free taps on any chain", () => {
    expect(() => RelayConfig.parse({ viewerNode })).toThrow(/needs its caps/);
    expect(RelayConfig.parse({ viewerNode, realMoney: {} }).realMoney).toEqual({ maxChannel: "30000000000", maxPrice: "2000000000", perViewerPerDay: "6000000000", perStreamerPerDay: "100000000000" });
    expect(() => RelayConfig.parse({ viewerNode, realMoney: {}, treasury: { ...treasury, chain: "mainnet" } })).toThrow(/funds nobody/);
    expect(() => RelayConfig.parse({ realMoney: {}, sponsor: { enabled: true } })).toThrow(/no free taps/);
    expect(() => RelayConfig.parse({ realMoney: {}, treasury: { ...treasury, chain: "dev" } })).toThrow(/funds nobody/);
    expect(() => RelayConfig.parse({ viewerNode: { ...viewerNode, chain: "testnet" }, treasury: { ...treasury, chain: "dev" } })).toThrow(/viewers' chain/);
    // A test chain doesn't need them.
    expect(RelayConfig.parse({ viewerNode: { ...viewerNode, chain: "testnet" } }).realMoney).toBeUndefined();
  });

  it("comes from the environment on a deployment", () => {
    expect(loadConfig(null, { CROWDCUE_REAL_MONEY: "1" }).realMoney?.perViewerPerDay).toBe("6000000000");
    expect(loadConfig(null, { CROWDCUE_REAL_MONEY_PER_VIEWER_PER_DAY: "1000000000", CROWDCUE_REAL_MONEY_MAX_CHANNEL: "20000000000" }).realMoney).toMatchObject({ perViewerPerDay: "1000000000", maxChannel: "20000000000", maxPrice: "2000000000" });
    expect(loadConfig(null, {}).realMoney).toBeUndefined();
  });
});

describe("the CKB price for dollar figures", () => {
  it("comes from the environment with the time it was taken, and is refused without one", () => {
    expect(loadConfig(null, { CROWDCUE_CKB_USD: "0.00124", CROWDCUE_CKB_USD_AT: "2026-12-17T14:00:00Z" }).ckbPrice).toEqual({ usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) });
    expect(() => loadConfig(null, { CROWDCUE_CKB_USD: "0.00124" })).toThrow(/CROWDCUE_CKB_USD_AT/);
    expect(() => loadConfig(null, { CROWDCUE_CKB_USD: "-1", CROWDCUE_CKB_USD_AT: "2026-12-17" })).toThrow(/ckbPrice/);
    expect(loadConfig(null, {}).ckbPrice).toBeUndefined();
  });

  it("is named to viewers in the hub's info", async () => {
    const hub = new Hub({ rpc: new FakeHub(), config: config({ ckbPrice: { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) } }), log: memoryLogger(), udtAllowed: () => true });
    await hub.init();
    expect(hub.info().ckbPrice).toEqual({ usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) });
    const plain = new Hub({ rpc: new FakeHub(), config: config(), log: memoryLogger(), udtAllowed: () => true });
    await plain.init();
    expect(plain.info().ckbPrice).toBeUndefined();
  });
});
