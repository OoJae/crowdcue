import { describe, expect, it } from "vitest";
import { MAX_HUB_FEE_MILLIONTHS, RelayClient, RelaySession, type TapRecord, Viewer, checkGrant, hubFee, memoryStore, messageText, tapText, verifyReceipt, whyText } from "../src/index.js";
import { HUB, ME, STREAMER, T0, World, info, mint } from "./fakes.js";

function setup(opts: { waitMs?: number; slowAfterMs?: number } = {}) {
  const w = new World();
  const store = memoryStore();
  const make = () => new Viewer({ rpc: w.rpc, relay: new RelayClient("http://relay.test", { fetch: w.fetch }), store, now: w.now, sleep: w.sleep, ...opts });
  const viewer = make();
  const seen: TapRecord[] = [];
  const tap = (effectId = "wave", i = w.streamerInfo) => viewer.tap(i, effectId, (t) => seen.push(t));
  return { w, viewer, seen, tap, store, make };
}

describe("a tap's chat name", () => {
  it("rides on the viewer's session token when the page gives one, and on nothing else", async () => {
    const { w, viewer } = setup();
    await viewer.tap(w.streamerInfo, "wave", () => undefined, { token: "token-abc" });
    await viewer.tap(w.streamerInfo, "wave");
    await viewer.tap(w.streamerInfo, "wave", () => undefined, { token: null });
    const taps = w.relayCalls.filter((c) => c.path === "/api/s/demo/taps");
    expect(taps.map((c) => c.auth ?? null)).toEqual(["Bearer token-abc", null, null]);
    // The page never names itself: a name comes only from the relay's link.
    expect(taps.every((c) => !("viewerName" in c.body))).toBe(true);
  });
});

describe("checking an invoice before paying", () => {
  const effect = info().effects[0]!;
  const base = () => {
    const m = mint();
    const grant = { hash: m.hash, invoice: m.address, effectId: "wave", amount: "1000000", fee: "50000", expiresAt: T0 + 600_000 };
    return { m, args: { grant, invoice: m.invoice, streamerKey: STREAMER, effect, info: info(), now: T0 } };
  };

  it("passes an invoice that is exactly what the page showed", () => {
    expect(checkGrant(base().args)).toEqual([]);
  });

  it.each([
    ["another node as payee", { payee: `02${"ee".repeat(32)}` }, /doesn't pay this streamer/],
    ["a higher amount", { amount: 1_000_001n }, /asks for 1000001/],
    ["a lower amount", { amount: 999_999n }, /asks for 999999/],
    ["a hash algorithm other than sha256", { algo: "ckb_hash" }, /sha256/],
    ["no trampoline routing", { trampoline: false }, /through the hub/],
    ["a token when the page showed CKB", { udt: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" } as const }, /token/],
    ["too little time left", { expiresInS: 29 }, /expired/],
  ])("refuses %s", (_name, over, expected) => {
    const m = mint(over);
    const { args } = base();
    const problems = checkGrant({ ...args, grant: { ...args.grant, hash: m.hash }, invoice: m.invoice });
    expect(problems.join("; ")).toMatch(expected);
  });

  it("refuses a swapped hash, a wrong fee, a wrong effect and a relay amount that differs from the price", () => {
    const { args } = base();
    expect(checkGrant({ ...args, grant: { ...args.grant, hash: `0x${"00".repeat(32)}` } }).join()).toMatch(/hash/);
    expect(checkGrant({ ...args, grant: { ...args.grant, fee: "50001" } }).join()).toMatch(/fee/);
    expect(checkGrant({ ...args, grant: { ...args.grant, fee: "49999" } }).join()).toMatch(/fee/);
    expect(checkGrant({ ...args, grant: { ...args.grant, effectId: "hat" } }).join()).toMatch(/different effect/);
    expect(checkGrant({ ...args, grant: { ...args.grant, amount: "2000000" } }).join()).toMatch(/price shown/);
  });

  it("refuses a hub fee above 10% whatever the relay publishes", () => {
    const { args } = base();
    const greedy = info({ hubFeeMillionths: MAX_HUB_FEE_MILLIONTHS + 1 });
    const fee = hubFee(1_000_000n, greedy.hubFeeMillionths).toString();
    expect(checkGrant({ ...args, info: greedy, grant: { ...args.grant, fee } }).join()).toMatch(/above the 10%/);
  });

  it("matches a token invoice to the page's token", () => {
    const script = { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: `0x${"22".repeat(32)}` } as const;
    const asset = { kind: "udt" as const, script, symbol: "USD", decimals: 6 };
    const ok = mint({ udt: script });
    const other = mint({ udt: { ...script, args: `0x${"33".repeat(32)}` } });
    const plain = mint();
    const args = (m: ReturnType<typeof mint>) => ({ grant: { hash: m.hash, invoice: m.address, effectId: "wave", amount: "1000000", fee: "50000", expiresAt: T0 + 600_000 }, invoice: m.invoice, streamerKey: STREAMER, effect, info: info({ asset }), now: T0 });
    expect(checkGrant(args(ok))).toEqual([]);
    expect(checkGrant(args(other)).join()).toMatch(/token the page showed/);
    expect(checkGrant(args(plain)).join()).toMatch(/token the page showed/);
  });
});

describe("a tap", () => {
  it("pays through the hub with the exact fee and ends fired, with a receipt anyone can verify", async () => {
    const { w, tap, seen, viewer } = setup();
    const done = await tap();
    expect(done.phase).toBe("fired");
    expect(seen.map((t) => t.phase)).toEqual(["requesting", "paying", "held", "fired"]);
    expect(w.sent()).toEqual([{ invoice: w.minted.get(done.hash!)!.address, trampoline_hops: [HUB], max_fee_rate: "0x3c", max_fee_amount: "0xc350", tlc_expiry_limit: "0x5265c00" }]);
    expect(done).toMatchObject({ slug: "demo", streamerKey: STREAMER, effectName: "Wave", amount: "1000000", fee: "50000", symbol: "CKB" });
    expect(await verifyReceipt(done.hash!, done.preimage!)).toBe(true);
    expect(await verifyReceipt(done.hash!, `0x${"00".repeat(32)}`)).toBe(false);
    expect(w.relayCalls[0]).toEqual({ path: "/api/s/demo/taps", body: { effectId: "wave", viewer: ME, price: "1000000" } });
    expect(viewer.receipts.export()).toHaveLength(1);
    expect(w.abandoned()).toEqual([]);
    expect(tapText(done)).toBe("Fired");
  });

  it("ends not charged, with the streamer's reason, when the effect didn't fire", async () => {
    const { w, tap } = setup();
    w.script = "cancelled";
    // The payment fails before the relay has heard why.
    const done = await tap();
    expect(done.phase).toBe("not_charged");
    expect(done.why).toEqual({ kind: "released", reason: null });
    expect(done.preimage).toBeUndefined();

    const again = setup();
    again.w.script = "cancelled";
    const origFetch = again.w.fetch;
    // This time the relay knows why.
    const viewer = new Viewer({
      rpc: again.w.rpc,
      relay: new RelayClient("http://relay.test", {
        fetch: async (input, init) => {
          const m = /^\/api\/taps\/(0x[0-9a-f]{64})$/.exec(new URL(String(input)).pathname);
          if (m) again.w.outcomes.set(m[1]!, { state: "released", reason: "vts_queue_full" });
          return origFetch(input, init);
        },
      }),
      now: again.w.now,
      sleep: again.w.sleep,
    });
    const told = await viewer.tap(again.w.streamerInfo, "wave");
    expect(told.why).toEqual({ kind: "released", reason: "vts_queue_full" });
    expect(tapText(told)).toBe("Didn't fire, not charged");
    expect(whyText(told.why!)).toBe("Too many effects at once");
  });

  it("never pays an invoice that fails its checks, and tells the relay to cancel it", async () => {
    for (const tamper of [{ payee: `02${"ee".repeat(32)}` }, { amount: 5_000_000n }]) {
      const { w, tap } = setup();
      w.tamper = tamper;
      const done = await tap();
      expect(done).toMatchObject({ phase: "not_charged", why: { kind: "rejected" } });
      expect(w.sent()).toEqual([]);
      expect(w.abandoned()).toEqual([done.hash]);
    }
    const { w, tap } = setup();
    w.tamperGrant = (g) => ({ ...g, fee: "999999" });
    const overcharged = await tap();
    expect(overcharged.why).toMatchObject({ kind: "rejected" });
    expect(whyText(overcharged.why!)).toMatch(/refused the invoice: the fee/);
    expect(w.sent()).toEqual([]);
  });

  it("says why when the relay hands out no invoice", async () => {
    const cases: Array<[number, any, RegExp]> = [
      [503, { error: "paused", paused: "no_overlay" }, /overlay is offline/],
      [409, { error: "cooldown", retryAfterMs: 12_000 }, /cooling down/],
      [429, { error: "rate_limited", retryAfterMs: 500 }, /Slow down/],
      [403, { error: "no_channel" }, /isn't connected to the hub/],
      [500, { error: "internal" }, /Couldn't reach Crowdcue/],
      [409, { error: "price_changed" }, /just changed this effect's price/],
    ];
    for (const [status, error, copy] of cases) {
      const { w, tap } = setup();
      w.refuse = { status, error };
      const done = await tap();
      expect(done).toMatchObject({ phase: "not_charged", why: { kind: "refused", error: error.error } });
      expect(whyText(done.why!)).toMatch(copy);
      expect(w.sent()).toEqual([]);
      expect(done.hash).toBeUndefined();
    }
  });

  it("retries `no path found` with a growing pause and then succeeds", async () => {
    const { w, tap } = setup();
    w.script = "no_path_then_success";
    w.sendFailures = 2;
    const t0 = w.clock;
    const done = await tap();
    expect(done.phase).toBe("fired");
    expect(w.sent()).toHaveLength(3);
    expect(w.clock - t0).toBeGreaterThanOrEqual(200 + 400);
  });

  it("gives up after five retries, says if the balance was the problem, and has the invoice cancelled", async () => {
    const { w, tap } = setup();
    w.script = "no_path";
    const done = await tap();
    expect(w.sent()).toHaveLength(6);
    expect(done).toMatchObject({ phase: "not_charged", why: { kind: "unroutable" } });
    expect((done.why as { shortBy?: string }).shortBy).toBeUndefined();
    expect(whyText(done.why!)).toBe("Couldn't reach the streamer's node");
    expect(w.abandoned()).toEqual([done.hash]);

    const poor = setup();
    poor.w.script = "no_path";
    poor.w.balance = 1_000_000n; // the price, but not the fee on top
    const short = await poor.tap();
    expect(short.why).toMatchObject({ kind: "unroutable", shortBy: "50000" });
    expect(whyText(short.why!)).toBe("Not enough balance for that effect");
  });

  it("sends again when the node's own retry of a trampoline payment fails (fnn 0.10.1 leaves it no fee budget)", async () => {
    const { w, tap } = setup();
    w.script = "no_path_then_success";
    w.sendFailures = 1;
    w.noPathError = "Failed to build route, PathFind error: max_fee_amount is too low for trampoline routing: recommend_minimal_fee=10000, maximal_fee=100000 current_fee=0";
    const done = await tap();
    expect(done).toMatchObject({ phase: "fired", attempts: 2 });
    expect(w.sent()).toHaveLength(2);
  });

  it("doesn't send again when the fee offered really is too low", async () => {
    const { w, tap } = setup();
    w.script = "no_path";
    w.noPathError = "Failed to build route, PathFind error: max_fee_amount is too low for trampoline routing: recommend_minimal_fee=10000, maximal_fee=100000 current_fee=5000";
    const done = await tap();
    expect(w.sent()).toHaveLength(1);
    expect(done).toMatchObject({ phase: "not_charged", why: { kind: "unroutable", detail: expect.stringContaining("current_fee=5000") }, attempts: 1 });
    expect(w.abandoned()).toEqual([done.hash]);
  });

  describe("a node that has learnt its hub channel can't carry the payment", () => {
    const methods = (w: World) => w.calls.map((c) => c.method).filter((m) => ["send_payment", "disconnect_peer", "connect_peer"].includes(m));

    it("reconnects to the hub after two plain retries, then the tap fires", async () => {
      const { w, tap } = setup();
      w.poisoned = true;
      const done = await tap();
      expect(done).toMatchObject({ phase: "fired", attempts: 4, refreshed: true });
      expect(methods(w)).toEqual(["send_payment", "send_payment", "send_payment", "disconnect_peer", "connect_peer", "send_payment"]);
      // It dials the address it was connected at.
      expect(w.calls.find((c) => c.method === "connect_peer")!.params).toEqual({ address: "/ip4/127.0.0.1/tcp/1/ws/p2p/QmHub" });
    });

    it("sends again while the channel is re-established after the reconnect", async () => {
      const { w, tap } = setup();
      w.poisoned = true;
      w.gapAfterReconnect = 2;
      const done = await tap();
      expect(done).toMatchObject({ phase: "fired", attempts: 6, refreshed: true });
      expect(methods(w)).toEqual(["send_payment", "send_payment", "send_payment", "disconnect_peer", "connect_peer", "send_payment", "send_payment", "send_payment"]);

      // A slow re-establish has its own allowance, apart from the retries for "no route".
      const slow = setup();
      slow.w.poisoned = true;
      slow.w.gapAfterReconnect = 12;
      expect(await slow.tap()).toMatchObject({ phase: "fired", attempts: 16, refreshed: true });
    });

    it("doesn't wait for a re-establish when the balance really is short", async () => {
      const { w, tap } = setup();
      w.balance = 1_000_000n;
      // Force the gap now: the next sends say the channel can send nothing.
      (w as unknown as { gapLeft: number }).gapLeft = 3;
      const done = await tap();
      expect(done.phase).toBe("not_charged");
      expect(methods(w).filter((m) => m === "send_payment")).toHaveLength(1);
    });

    it("reconnects at once when fnn's own retry is what failed", async () => {
      const { w, tap } = setup();
      w.poisoned = true;
      w.noPathError = "Failed to build route, PathFind error: max_fee_amount is too low for trampoline routing: recommend_minimal_fee=10000, maximal_fee=100000 current_fee=0";
      const done = await tap();
      expect(done).toMatchObject({ phase: "fired", attempts: 2, refreshed: true });
      expect(methods(w)).toEqual(["send_payment", "disconnect_peer", "connect_peer", "send_payment"]);
    });

    it("leaves the connection alone while another payment is in flight, or when the balance is the reason", async () => {
      const busy = setup();
      busy.w.poisoned = true;
      busy.w.heldOnChannel = 1_000_000n;
      expect(await busy.tap()).toMatchObject({ phase: "not_charged", why: { kind: "unroutable" }, attempts: 6 });
      expect(methods(busy.w)).not.toContain("disconnect_peer");

      const poor = setup();
      poor.w.poisoned = true;
      poor.w.balance = 1_000_000n;
      expect((await poor.tap()).why).toMatchObject({ kind: "unroutable", shortBy: "50000" });
      expect(methods(poor.w)).not.toContain("disconnect_peer");
    });

    it("doesn't touch a hub connection that is down: no route is expected then", async () => {
      const { w, tap } = setup();
      w.connected = false;
      const done = await tap();
      expect(done.why).toMatchObject({ kind: "unroutable" });
      expect(methods(w)).not.toContain("disconnect_peer");
      expect(methods(w)).not.toContain("connect_peer");
    });

    it("reconnects once for several taps that fail together, and once per tap at most", async () => {
      const { w, tap } = setup();
      w.poisoned = true;
      const done = await Promise.all([tap(), tap(), tap()]);
      expect(done.map((d) => d.phase)).toEqual(["fired", "fired", "fired"]);
      expect(methods(w).filter((m) => m === "disconnect_peer")).toHaveLength(1);

      // A reconnect that doesn't help is not repeated for the same tap.
      const stuck = setup();
      stuck.w.script = "no_path";
      const end = await stuck.tap();
      expect(end).toMatchObject({ phase: "not_charged", why: { kind: "unroutable" }, attempts: 6, refreshed: true });
      expect(methods(stuck.w).filter((m) => m === "disconnect_peer")).toHaveLength(1);
    });
  });

  it("also retries when send_payment itself reports no path", async () => {
    const { w, tap } = setup();
    w.sendThrows = "Send payment error: Failed to build route, PathFind error: no path found";
    const done = await tap();
    expect(w.sent()).toHaveLength(6);
    expect(done.why).toMatchObject({ kind: "unroutable" });
  });

  it("treats any other send error as not sent, after asking the node", async () => {
    const { w, tap } = setup();
    w.sendThrows = "Send payment error: invoice is expired";
    const done = await tap();
    expect(done).toMatchObject({ phase: "not_charged", why: { kind: "failed", detail: expect.stringContaining("invoice is expired") } });
    expect(w.calls.filter((c) => c.method === "get_payment")).toHaveLength(1);
    expect(w.abandoned()).toEqual([done.hash]);
  });

  it("reports a payment that never reached the streamer as unroutable", async () => {
    const { w, tap } = setup();
    w.script = "node_failure";
    const done = await tap();
    expect(done.why).toEqual({ kind: "unroutable", detail: "TemporaryNodeFailure" });
    expect(w.abandoned()).toEqual([done.hash]);
  });

  it("shows Checking… when an effect takes too long, stops waiting, and finishes the tap on resume", async () => {
    const { w, tap, seen, viewer, make } = setup({ slowAfterMs: 5000, waitMs: 20_000 });
    w.script = "hold";
    const waiting = await tap();
    expect(waiting).toMatchObject({ phase: "held", slow: true });
    expect(tapText(waiting)).toBe("Checking…");
    expect(seen.some((t) => t.phase === "held" && !t.slow)).toBe(true);
    expect(viewer.receipts.pending()).toHaveLength(1);

    // A reload: a new Viewer over the same storage finds the payment and follows it to the end.
    w.script = "success";
    const reloaded = make();
    const ended = await reloaded.resume(HUB);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ phase: "fired", hash: waiting.hash });
    expect(ended[0]!.slow).toBeUndefined();
    expect(reloaded.receipts.pending()).toEqual([]);
    expect(w.sent()).toHaveLength(1); // resume never pays again
  });

  it("on resume, a tap whose payment was never sent ends not charged", async () => {
    const { w, store, make } = setup();
    const m = mint();
    store.setItem("crowdcue.taps.v1", JSON.stringify([{ id: "t1", slug: "demo", streamerKey: STREAMER, effectId: "wave", effectName: "Wave", phase: "paying", startedAt: T0, hash: m.hash, amount: "1000000", fee: "50000", symbol: "CKB", decimals: 8 }]));
    const ended = await make().resume(HUB);
    expect(ended[0]).toMatchObject({ phase: "not_charged", why: { kind: "failed" } });
    expect(w.abandoned()).toEqual([m.hash]);
  });

  it("runs several taps at once without mixing them up", async () => {
    const { tap, viewer } = setup();
    const done = await Promise.all([tap("wave"), tap("hat"), tap("wave")]);
    expect(done.map((t) => t.phase)).toEqual(["fired", "fired", "fired"]);
    expect(new Set(done.map((t) => t.hash)).size).toBe(3);
    expect(done[1]).toMatchObject({ amount: "25000001", fee: "1250001" });
    expect(viewer.receipts.all()).toHaveLength(3);
  });
});

describe("the streamer's pinned node key", () => {
  it("is remembered on first sight and a different key later stops every tap until the viewer accepts it", async () => {
    const { w, viewer, tap, make } = setup();
    expect((await viewer.streamer("demo")).pin).toEqual({ status: "new", key: STREAMER });
    expect((await viewer.streamer("demo")).pin).toEqual({ status: "same", key: STREAMER });

    const other = `03${"ef".repeat(32)}`;
    w.streamerInfo = info({ nodePubkey: other });
    const reloaded = make(); // the pin survives a reload
    expect((await reloaded.streamer("demo")).pin).toEqual({ status: "changed", key: STREAMER, offered: other });
    const refused = await tap("wave", w.streamerInfo);
    expect(refused.why).toMatchObject({ kind: "rejected", problems: [expect.stringMatching(/node key changed/)] });
    expect(w.relayCalls.filter((c) => c.path.endsWith("/taps"))).toEqual([]);

    viewer.trustKey("demo", other);
    w.tamper = { payee: other };
    expect((await tap("wave", w.streamerInfo)).phase).toBe("fired");
  });

  it("pays the pinned key's invoices only, even if the page data names another node", async () => {
    const { w, viewer, tap } = setup();
    await viewer.streamer("demo");
    // A relay that swaps both the page data and the invoice to its own node.
    const thief = `02${"99".repeat(32)}`;
    w.streamerInfo = info({ nodePubkey: thief });
    w.tamper = { payee: thief };
    const done = await tap("wave", w.streamerInfo);
    expect(done.phase).toBe("not_charged");
    expect(w.sent()).toEqual([]);
  });
});

describe("a free tap", () => {
  function free(opts: { waitMs?: number; slowAfterMs?: number } = {}) {
    const s = setup(opts);
    const relay = new RelayClient("http://relay.test", { fetch: s.w.fetch });
    const session = new RelaySession(relay, { ckbPubkey: `0x02${"11".repeat(32)}`, nodePubkey: ME, sign: () => `0x${"5a".repeat(64)}` }, { now: s.w.now });
    const freeTap = (effectId = "wave", v = s.viewer) => v.freeTap(s.w.streamerInfo, effectId, session, (t) => s.seen.push(t));
    return { ...s, session, freeTap };
  }

  it("fires without the viewer's node paying anything, and isn't one of their receipts", async () => {
    const { w, viewer, seen, freeTap } = free();
    const done = await freeTap();
    expect(done).toMatchObject({ phase: "fired", sponsored: true, amount: "1000000", fee: "0", effectName: "Wave" });
    expect(done.preimage).toBeUndefined();
    expect(seen.map((t) => t.phase)).toEqual(["requesting", "held", "fired"]);
    expect(tapText(done)).toBe("Fired, free");
    // The node was never asked: no invoice parsed, nothing sent.
    expect(w.calls.map((c) => c.method)).toEqual([]);
    // Shown in the activity list, but not in what the viewer paid or can export as receipts.
    expect(viewer.receipts.all()).toHaveLength(1);
    expect(viewer.receipts.export()).toEqual([]);
    expect(viewer.receipts.spent("CKB")).toBe(0n);
  });

  it("is kept when the effect didn't fire, with the streamer's reason", async () => {
    const { w, freeTap } = free();
    w.freeScript = "released";
    const done = await freeTap();
    expect(done).toMatchObject({ phase: "not_charged", why: { kind: "released", reason: "vts_queue_full" } });
    expect(tapText(done)).toBe("Didn't fire, free tap kept");
    expect(whyText(done.why!)).toBe("Too many effects at once");
  });

  it("says why when the relay won't start one", async () => {
    const { w, freeTap, viewer } = free();
    w.freeRefuse = { status: 403, error: { error: "no_free_taps" } };
    const used = await freeTap();
    expect(used).toMatchObject({ phase: "not_charged", why: { kind: "refused", error: "no_free_taps" } });
    expect(tapText(used)).toBe("Didn't fire");
    expect(whyText(used.why!)).toBe("Your free taps are used up");
    w.freeRefuse = { status: 429, error: { error: "sponsor_limit" } };
    expect(whyText((await freeTap()).why!)).toBe("Free taps have run out for today");
    w.freeRefuse = { status: 403, error: { error: "too_expensive" } };
    expect(whyText((await freeTap("hat")).why!)).toBe("Free taps don't cover that effect");
    w.freeRefuse = null;
    expect((await freeTap("nope")).why).toEqual({ kind: "refused", error: "unknown_effect" });
    // None of these reached a payment, so none is kept.
    expect(viewer.receipts.all()).toEqual([]);
  });

  it("ends as not fired when the relay no longer knows the tap", async () => {
    const { w, freeTap } = free();
    w.freeScript = "lost";
    expect(await freeTap()).toMatchObject({ phase: "not_charged", why: { kind: "failed", detail: expect.stringMatching(/lost track/) } });
  });

  it("is picked up after a reload by asking the relay, never by treating it as a payment of the viewer's", async () => {
    const { w, freeTap, make, viewer } = free({ waitMs: 5000, slowAfterMs: 2000 });
    w.freeScript = "hold";
    const waiting = await freeTap();
    expect(waiting).toMatchObject({ phase: "held", slow: true, sponsored: true });
    expect(tapText(waiting)).toBe("Checking…");
    expect(viewer.receipts.pending()).toEqual([]);
    expect(viewer.receipts.pendingSponsored()).toHaveLength(1);

    w.freeScript = "fired";
    const reloaded = make();
    // `resume` is what the page calls once its node is up. The node has never heard of this hash.
    const ended = await reloaded.resume(HUB);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ phase: "fired", hash: waiting.hash, sponsored: true });
    expect(ended[0]!.slow).toBeUndefined();
    expect(w.abandoned()).toEqual([]);
    expect(reloaded.receipts.pendingSponsored()).toEqual([]);
  });

  it("can finish before the node has started", async () => {
    const { w, freeTap, make } = free({ waitMs: 1000 });
    w.freeScript = "hold";
    await freeTap();
    w.freeScript = "released";
    const ended = await make().resumeFree();
    expect(ended[0]).toMatchObject({ phase: "not_charged", why: { kind: "released" } });
    expect(w.calls).toEqual([]);
  });

  it("leaves the viewer's own taps and their total alone", async () => {
    const { tap, freeTap, viewer } = free();
    const [paid, gift] = await Promise.all([tap("wave"), freeTap("wave")]);
    expect(paid).toMatchObject({ phase: "fired", fee: "50000" });
    expect(paid.sponsored).toBeUndefined();
    expect(gift).toMatchObject({ phase: "fired", sponsored: true });
    expect(viewer.receipts.spent("CKB")).toBe(1_050_000n);
    expect(viewer.receipts.export()).toHaveLength(1);
  });
});

describe("a message read out on stream", () => {
  const say = { id: "say", name: "Say it", price: "1000000", cooldownMs: 0, available: true, message: { maxChars: 20, review: true, reviewMs: 120_000, turnMs: 600_000 } };
  const withSay = () => info({ effects: [...info().effects, say] });

  it("is checked before the relay is asked, and refused with the reason", async () => {
    const { w, viewer } = setup();
    w.streamerInfo = withSay();
    for (const [text, why] of [[undefined, "Write a message first"], ["x".repeat(21), "That message is too long"], ["see spam.com", "Messages can't contain links"]] as const) {
      const t = await viewer.tap(w.streamerInfo, "say", () => undefined, text === undefined ? {} : { message: text });
      expect(t).toMatchObject({ phase: "not_charged", why: { kind: "refused", error: "bad_message", message: why } });
      expect(whyText(t.why!)).toBe(why);
    }
    expect(w.relayCalls.filter((c) => c.path === "/api/s/demo/taps")).toHaveLength(0);
    // The relay's own refusal keeps its words too.
    w.refuse = { status: 400, error: { error: "bad_message", message: "Messages can't contain links" } };
    const t = await viewer.tap(w.streamerInfo, "say", () => undefined, { message: "hello" });
    expect(whyText(t.why!)).toBe("Messages can't contain links");
  });

  it("goes out cleaned, waits for review and its turn without ever looking stuck, and ends read and charged", async () => {
    const { w, viewer, seen } = setup({ waitMs: 90_000, slowAfterMs: 15_000 });
    w.streamerInfo = withSay();
    w.script = "hold";
    let polls = 0;
    w.onPoll = (hash, pay) => {
      polls++;
      if (polls === 2) w.outcomes.set(hash, { state: "waiting", stage: "review", until: w.clock + 120_000 });
      if (polls === 120) w.outcomes.set(hash, { state: "waiting", stage: "queue", ahead: 1 });
      if (polls === 150) w.outcomes.delete(hash); // its turn: the overlay is reading it
      if (polls === 155) Object.assign(pay, { status: "Success", payment_preimage: w.minted.get(hash)!.preimage });
    };
    const t = await viewer.tap(w.streamerInfo, "say", (r) => seen.push(r), { message: "  hello\n  chat " });
    expect(w.relayCalls.find((c) => c.path === "/api/s/demo/taps")!.body).toMatchObject({ effectId: "say", message: "hello chat" });
    expect(t).toMatchObject({ phase: "fired", message: "hello chat" });
    expect(t.waiting).toBeUndefined();
    expect(await verifyReceipt(t.hash!, t.preimage!)).toBe(true);
    // Shown as: sending, waiting for review, in line, reading, read. Never "Checking…" while it waits.
    const lines = seen.map((r) => tapText(r, w.clock).replace(/ · \d+:\d\d left/, " · m:ss left")).filter((line, i, all) => line !== all[i - 1]);
    expect(lines).toEqual(["Sending…", "Reading…", "Waiting for the streamer to approve · m:ss left", "In line to be read · 1 ahead", "Reading…", "Read on stream"]);
    expect(seen.some((r) => r.slow && r.waiting)).toBe(false);
    expect(t.endedAt! - t.startedAt).toBeGreaterThan(90_000); // longer than a plain tap is followed for
    // Followed for as long as its money may be held (review 2 min, turn 10 min, reading 1 min), and a minute.
    expect(t.followMs).toBe(14 * 60_000);
  });

  it("words each stage, with the review counting down", () => {
    const at = 1_000_000;
    expect(messageText({ phase: "held", waiting: { stage: "review", until: at + 95_000 } }, at)).toBe("Waiting for the streamer to approve · 1:35 left");
    expect(messageText({ phase: "held", waiting: { stage: "queue", ahead: 0 } }, at)).toBe("Up next");
    expect(messageText({ phase: "held", slow: true }, at)).toBe("Checking…");
    expect(tapText({ phase: "not_charged", message: "hi", why: { kind: "released", reason: "skipped" } })).toBe("Not read, not charged");
    expect(whyText({ kind: "released", reason: "skipped" })).toBe("The streamer skipped it");
  });

  it("has a shorter line for an effect card", () => {
    const at = 1_000_000;
    expect(messageText({ phase: "held", waiting: { stage: "review", until: at + 119_500 } }, at, true)).toBe("Awaiting approval · 2:00");
    expect(messageText({ phase: "held", waiting: { stage: "queue", ahead: 2 } }, at, true)).toBe("In line · 2 ahead");
    expect(messageText({ phase: "held", waiting: { stage: "queue", ahead: 0 } }, at, true)).toBe("Up next");
    expect(messageText({ phase: "held", waiting: { stage: "review", until: at + 119_500 } }, at)).toBe("Waiting for the streamer to approve · 2:00 left");
  });
});

describe("a song request", () => {
  const tracks = [
    { id: "rain", title: "Rain", artist: "Me", durationMs: 90_000 },
    { id: "intro", title: "Intro" },
  ];
  const song = { id: "song", name: "Song request", price: "2000000", cooldownMs: 0, available: true, request: { review: false, reviewMs: 120_000, turnMs: 1_800_000, tracks } };
  const withSong = () => info({ effects: [...info().effects, song] });

  it("needs a song from the streamer's list, checked before the relay is asked", async () => {
    const { w, viewer } = setup();
    w.streamerInfo = withSong();
    for (const [trackId, why] of [[undefined, "Pick a song first"], ["snow", "That song isn't on the streamer's list"]] as const) {
      const t = await viewer.tap(w.streamerInfo, "song", () => undefined, trackId === undefined ? {} : { trackId });
      expect(t).toMatchObject({ phase: "not_charged", why: { kind: "refused", error: "bad_track", message: why } });
      expect(whyText(t.why!)).toBe(why);
      expect(tapText(t)).toBe("Didn't fire, not charged");
    }
    expect(w.relayCalls.filter((c) => c.path === "/api/s/demo/taps")).toHaveLength(0);
    // The relay's own refusal keeps its words; without any, a plain sentence.
    w.refuse = { status: 400, error: { error: "bad_track", message: "That song isn't on the streamer's list" } };
    expect(whyText((await viewer.tap(w.streamerInfo, "song", () => undefined, { trackId: "rain" })).why!)).toBe("That song isn't on the streamer's list");
    expect(whyText({ kind: "refused", error: "bad_track" })).toBe("That song can't be requested");
  });

  it("goes out with the song, waits its turn without looking stuck, and ends played and charged", async () => {
    const { w, viewer, seen } = setup({ waitMs: 90_000, slowAfterMs: 15_000 });
    w.streamerInfo = withSong();
    w.script = "hold";
    let polls = 0;
    w.onPoll = (hash, pay) => {
      polls++;
      if (polls === 2) w.outcomes.set(hash, { state: "waiting", stage: "queue", ahead: 2 });
      if (polls === 100) w.outcomes.set(hash, { state: "waiting", stage: "queue", ahead: 0 });
      if (polls === 165) w.outcomes.delete(hash); // its turn: the overlay is starting the song
      if (polls === 167) Object.assign(pay, { status: "Success", payment_preimage: w.minted.get(hash)!.preimage });
    };
    const t = await viewer.tap(w.streamerInfo, "song", (r) => seen.push(r), { trackId: "rain" });
    const body = w.relayCalls.find((c) => c.path === "/api/s/demo/taps")!.body;
    expect(body).toMatchObject({ effectId: "song", trackId: "rain" });
    expect(body).not.toHaveProperty("message");
    expect(t).toMatchObject({ phase: "fired", track: { id: "rain", title: "Rain", artist: "Me" } });
    expect(t).not.toHaveProperty("message");
    expect(await verifyReceipt(t.hash!, t.preimage!)).toBe(true);
    const lines = seen.map((r) => tapText(r, w.clock)).filter((line, i, all) => line !== all[i - 1]);
    expect(lines).toEqual(["Sending…", "Starting…", "In line to be played · 2 ahead", "Up next", "Starting…", "Played on stream"]);
    expect(seen.some((r) => r.slow && r.waiting)).toBe(false);
    expect(t.endedAt! - t.startedAt).toBeGreaterThan(90_000);
    // Followed for its turn (30 min), then the song (90 s and 15 s), and a minute.
    expect(t.followMs).toBe(1_800_000 + 105_000 + 60_000);
  });

  it("is followed longest for a song without a length, and words each ending", async () => {
    const { w, viewer } = setup();
    w.streamerInfo = withSong();
    w.script = "cancelled";
    const t = await viewer.tap(w.streamerInfo, "song", () => undefined, { trackId: "intro" });
    expect(t.track).toEqual({ id: "intro", title: "Intro" });
    expect(t.followMs).toBe(1_800_000 + 615_000 + 60_000);
    expect(messageText({ phase: "held", track: t.track, waiting: { stage: "queue", ahead: 3 } }, 0, true)).toBe("In line · 3 ahead");
    expect(tapText({ phase: "not_charged", track: t.track, why: { kind: "released", reason: "track_failed" } })).toBe("Not played, not charged");
    expect(whyText({ kind: "released", reason: "track_failed" })).toBe("The song couldn't be played");
    expect(whyText({ kind: "released", reason: "turn_timeout" })).toBe("It waited too long for its turn");
    expect(whyText({ kind: "released", reason: "player_unavailable" })).toBe("The streamer's overlay can't play songs right now");
  });
});
