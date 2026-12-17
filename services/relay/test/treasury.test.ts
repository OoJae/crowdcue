import { describe, expect, it } from "vitest";
import { RelayConfig } from "../src/config.js";
import { memoryLogger } from "../src/log.js";
import { RelayStore, type StreamerGrantRecord } from "../src/store.js";
import { deriveSlotKey } from "../src/treasury-chain.js";
import { Treasury } from "../src/treasury.js";
import { CKB, FakeChain, TREASURY_KEY, fundingTx, hashOf, person } from "./fakes.js";

const NEED = 300n * CKB + 1n * CKB + 62n * CKB;
const T0 = 1_800_000_000_000;

/** The hub's own lock, for the cells the treasury tops its wallet up with. */
const HUB_LOCK = { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"4b".repeat(20)}` } as const;

function setup(over: Record<string, unknown> = {}, opts: { treasuryCkb?: bigint; store?: RelayStore; chain?: FakeChain; hubCells?: () => Promise<{ lock: typeof HUB_LOCK; cells: number } | null> } = {}) {
  const config = RelayConfig.parse({ treasury: { privateKey: TREASURY_KEY, ckbRpcUrl: "http://ckb.test", fundingLockCodeHash: hashOf(0xf1), slots: 3, ...over } }).treasury!;
  const chain = opts.chain ?? new FakeChain();
  if (!opts.chain) chain.balances.set(chain.lockOf(TREASURY_KEY).args, opts.treasuryCkb ?? 10_000n * CKB);
  let now = T0;
  const store = opts.store ?? new RelayStore(null, undefined, () => now);
  const known = new Set<string>();
  const registered: string[] = [];
  const dropped: string[] = [];
  const log = memoryLogger();
  const hub = { answers: true };
  const told: Array<[string, StreamerGrantRecord]> = [];
  const treasury = new Treasury({ config, chain, store, hubKnows: async (node, channelId) => {
    if (!hub.answers) throw new Error("list_channels: HTTP 0: The operation was aborted due to timeout");
    return known.has(`${node}:${channelId}`);
  }, register: (node) => void registered.push(node), dropOpens: async (node) => void dropped.push(node), onStreamerGrant: (slug, g) => void told.push([slug, { ...g }]), ...(opts.hubCells ? { hubCells: opts.hubCells } : {}), log, now: () => now });
  /** Top the slots up and let the chain confirm it. */
  const fund = async () => {
    await treasury.tick();
    chain.commit();
    await treasury.tick();
  };
  /** A viewer's node opens its channel: the hub now has it pending. */
  const opens = (who: { node: string }, channelId: string) => void known.add(`${who.node}:${channelId}`);
  return { treasury, chain, store, log, registered, dropped, fund, opens, config, hub, told, advance: (ms: number) => void (now += ms), now: () => now };
}

const grantOf = (r: Awaited<ReturnType<Treasury["grant"]>>) => {
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r.error)}`);
  return r.grant;
};

describe("funding slots", () => {
  it("tops every slot up from the treasury in one transaction before anything can be funded", async () => {
    const { treasury, chain } = setup();
    expect(treasury.stateFor(person(1).args, "ip")).toBe("busy");
    await treasury.tick();
    expect(chain.paid).toHaveLength(1);
    expect(chain.paid[0]!.outputs.map((o) => o.capacity)).toEqual([NEED, NEED, NEED]);
    // Still waiting for the chain: a second look doesn't pay twice.
    await treasury.tick();
    expect(chain.paid).toHaveLength(1);
    expect(treasury.stateFor(person(1).args, "ip")).toBe("busy");
    chain.commit();
    await treasury.tick();
    expect(treasury.stateFor(person(1).args, "ip")).toBe("available");
    expect(treasury.stats()).toMatchObject({ slotsFunded: 3, slots: { free: 3 }, problem: null });
  });

  it("derives each slot's key from the treasury's, the same every time", () => {
    const a = deriveSlotKey(TREASURY_KEY, 0);
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(deriveSlotKey(TREASURY_KEY, 0)).toBe(a);
    expect(deriveSlotKey(TREASURY_KEY, 1)).not.toBe(a);
    expect(deriveSlotKey(`0x${"7f".repeat(32)}`, 0)).not.toBe(a);
  });

  it("says funding has run out when the treasury can't top the slots up", async () => {
    const { treasury, log } = setup({}, { treasuryCkb: 100n * CKB });
    await treasury.tick();
    await treasury.tick();
    expect(treasury.stateFor(person(1).args, "ip")).toBe("limit");
    expect(treasury.stats().problem).toMatch(/Insufficient/);
    // Said once, not on every pass.
    expect(log.lines.filter((l) => l.level === "error")).toHaveLength(1);
  });
});

describe("a grant", () => {
  it("reserves one slot per viewer, tells the hub to expect the node, and is the same when asked again", async () => {
    const { treasury, fund, registered } = setup();
    await fund();
    const a = person(1);
    const b = person(2);
    const ga = grantOf(await treasury.grant(a, "ip-a"));
    const gb = grantOf(await treasury.grant(b, "ip-b"));
    expect(ga.fundingAmount).toBe((300n * CKB).toString());
    expect(ga.fundingLock.args).not.toBe(gb.fundingLock.args);
    expect(ga.expiresAt).toBe(T0 + 300_000);
    expect(registered).toEqual([a.node, b.node]);
    // A reload asks again: same slot, same grant.
    expect(grantOf(await treasury.grant(a, "ip-a"))).toEqual(ga);
    expect(treasury.stats().slots).toEqual({ granted: 2, free: 1 });
  });

  it("makes later viewers wait when every slot is taken", async () => {
    const { treasury, fund } = setup({ slots: 1 });
    await fund();
    grantOf(await treasury.grant(person(1), "ip"));
    const r = await treasury.grant(person(2), "ip");
    expect(r).toMatchObject({ ok: false, status: 503, error: { error: "busy" } });
    expect(treasury.stateFor(person(2).args, "ip")).toBe("busy");
  });

  it("frees the slot if the viewer never sends a transaction", async () => {
    const { treasury, fund, advance, store, dropped } = setup({ slots: 1 });
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip"));
    advance(300_001);
    await treasury.tick();
    expect(treasury.stats().slots).toEqual({ free: 1 });
    expect(store.grant(a.args, g.id)?.state).toBe("expired");
    // Whatever that node left half-open on the hub is dropped: once when it asked, once when the offer ran out.
    expect(dropped).toEqual([a.node, a.node]);
    // Nothing was spent, so the viewer may ask again, and so may anyone else.
    expect(grantOf(await treasury.grant(person(2), "ip")).id).not.toBe(g.id);
  });

  it("moves to the viewer's other device if that one asks while the grant is open", async () => {
    const { treasury, fund, registered, dropped } = setup();
    await fund();
    const phone = person(1, 1);
    const laptop = person(1, 2);
    const g = grantOf(await treasury.grant(phone, "ip"));
    expect(grantOf(await treasury.grant(laptop, "ip")).id).toBe(g.id);
    expect(registered).toEqual([phone.node, laptop.node]);
    // The phone's unfinished open can't be signed for any more, so the hub lets go of it.
    expect(dropped).toEqual([phone.node, phone.node, laptop.node]);
    expect(treasury.stats().slots).toEqual({ granted: 1, free: 2 });
  });
});

describe("signing", () => {
  it("signs a funding transaction that spends the viewer's own slot, for a channel the hub knows", async () => {
    const { treasury, fund, opens, chain } = setup();
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip"));
    const tx = fundingTx(g.fundingLock, 1);
    opens(a, hashOf(1));
    const r = await treasury.sign(a, g.id, hashOf(1), tx);
    expect(r).toMatchObject({ ok: true, tx: { witnesses: [`signed:${chain.slotKey(0)}`] } });
    expect(treasury.stats()).toMatchObject({ slots: { signed: 1, free: 2 }, signed: 1 });
    // While the transaction is on its way, this viewer is told to wait rather than handed a second slot.
    expect(treasury.stateFor(a.args, "ip")).toBe("busy");
    expect(await treasury.grant(a, "ip")).toMatchObject({ ok: false, status: 503 });
  });

  it("refuses a channel the hub has never heard of", async () => {
    const { treasury, fund, chain } = setup();
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip"));
    const r = await treasury.sign(a, g.id, hashOf(1), fundingTx(g.fundingLock, 1));
    expect(r).toMatchObject({ ok: false, status: 409, error: { error: "funding_refused" } });
    expect(chain.signedWith).toHaveLength(0);
  });

  it("asks the page to try again while the hub doesn't answer, rather than refusing the channel", async () => {
    const { treasury, fund, opens, chain, hub } = setup();
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip"));
    opens(a, hashOf(1));
    hub.answers = false;
    const r = await treasury.sign(a, g.id, hashOf(1), fundingTx(g.fundingLock, 1));
    expect(r).toMatchObject({ ok: false, status: 503, error: { error: "internal", retryAfterMs: 2000 } });
    expect(treasury.counters.refused).toBe(0);
    expect(chain.signedWith).toHaveLength(0);
    hub.answers = true;
    expect(await treasury.sign(a, g.id, hashOf(1), fundingTx(g.fundingLock, 1))).toMatchObject({ ok: true });
  });

  it("refuses a transaction the checks turn down: too much, another slot's cells, change to a stranger", async () => {
    const { treasury, fund, opens, chain } = setup();
    await fund();
    const a = person(1);
    const b = person(2);
    const ga = grantOf(await treasury.grant(a, "ip"));
    const gb = grantOf(await treasury.grant(b, "ip"));
    opens(a, hashOf(1));
    for (const tx of [fundingTx(ga.fundingLock, 1, { spend: 302n * CKB }), fundingTx(gb.fundingLock, 2), fundingTx(ga.fundingLock, 3, { bad: "output 1 pays a lock that contributed no input" }), { inputs: [{}], outputs: [{}] }]) {
      const r = await treasury.sign(a, ga.id, hashOf(1), tx);
      expect(r).toMatchObject({ ok: false, status: 422, error: { error: "funding_refused" } });
    }
    expect(chain.signedWith).toHaveLength(0);
    // The grant is still good for a proper transaction.
    expect(await treasury.sign(a, ga.id, hashOf(1), fundingTx(ga.fundingLock, 4))).toMatchObject({ ok: true });
  });

  it("refuses someone else's grant, an expired one, and one for another device", async () => {
    const { treasury, fund, opens, advance } = setup();
    await fund();
    const a = person(1);
    const b = person(2);
    const g = grantOf(await treasury.grant(a, "ip"));
    opens(a, hashOf(1));
    opens(b, hashOf(1));
    const tx = fundingTx(g.fundingLock, 1);
    expect(await treasury.sign(b, g.id, hashOf(1), tx)).toMatchObject({ ok: false, status: 404 });
    expect(await treasury.sign(person(1, 2), g.id, hashOf(1), tx)).toMatchObject({ ok: false, status: 403 });
    advance(300_001);
    expect(await treasury.sign(a, g.id, hashOf(1), tx)).toMatchObject({ ok: false, status: 410 });
  });

  it("signs the same transaction again, and never a second one for the same slot", async () => {
    const { treasury, fund, opens, chain } = setup();
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip"));
    opens(a, hashOf(1));
    const tx = fundingTx(g.fundingLock, 1);
    expect(await treasury.sign(a, g.id, hashOf(1), tx)).toMatchObject({ ok: true });
    expect(await treasury.sign(a, g.id, hashOf(1), tx)).toMatchObject({ ok: true });
    expect(await treasury.sign(a, g.id, hashOf(1), fundingTx(g.fundingLock, 2))).toMatchObject({ ok: false, status: 409 });
    expect(chain.signedWith).toHaveLength(2);
    expect(treasury.counters.signed).toBe(1);
  });
});

describe("after signing", () => {
  it("counts the channel as funded once the transaction is on chain, frees the slot and tops it up", async () => {
    const { treasury, fund, opens, chain, store, advance } = setup({ slots: 1 });
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip-a"));
    opens(a, hashOf(1));
    const tx = fundingTx(g.fundingLock, 1);
    await treasury.sign(a, g.id, hashOf(1), tx);
    chain.broadcast(tx);
    advance(9000);
    await treasury.tick();
    expect(treasury.stats().slots).toEqual({ signed: 1 });
    chain.commit();
    await treasury.tick();
    expect(store.grant(a.args, g.id)).toMatchObject({ state: "funded", txHash: tx.fake.hash, channelId: hashOf(1) });
    expect(store.day()).toMatchObject({ grants: 1, ips: { "ip-a": { g: 1 } } });
    // One funded channel per viewer.
    expect(treasury.stateFor(a.args, "ip-a")).toBe("used");
    expect(await treasury.grant(a, "ip-a")).toMatchObject({ ok: false, status: 403, error: { error: "funding_used" } });
    // The slot is short by what it paid: a top-up for exactly that is on its way.
    expect(chain.paid).toHaveLength(2);
    expect(chain.paid[1]!.outputs[0]!.capacity).toBe(300n * CKB + 1000n);
    expect(treasury.stateFor(person(2).args, "ip-b")).toBe("busy");
    chain.commit();
    await treasury.tick();
    expect(treasury.stateFor(person(2).args, "ip-b")).toBe("available");
  });

  it("cancels a signed transaction that never arrives by moving the slot's cells, then uses the slot again", async () => {
    const { treasury, fund, opens, chain, store, advance } = setup({ slots: 1, signedTtlMs: 60_000 });
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip"));
    opens(a, hashOf(1));
    await treasury.sign(a, g.id, hashOf(1), fundingTx(g.fundingLock, 1));
    advance(59_000);
    await treasury.tick();
    expect(chain.rotated).toHaveLength(0);
    advance(2000);
    await treasury.tick();
    expect(chain.rotated).toHaveLength(1);
    expect(treasury.stats().slots).toEqual({ rotating: 1 });
    expect(store.grant(a.args, g.id)?.state).toBe("cancelled");
    // Not until the move is on chain: before that the old signature could still win.
    expect(await treasury.grant(person(2), "ip")).toMatchObject({ ok: false, status: 503 });
    chain.commit();
    await treasury.tick();
    expect(treasury.stats().slots).toEqual({ free: 1 });
    // The first viewer got nothing, so they may ask again.
    expect(grantOf(await treasury.grant(a, "ip")).id).not.toBe(g.id);
  });

  it("limits funded channels per IP address and per day", async () => {
    const { treasury, fund, opens, chain } = setup({ perIpPerDay: 1, perDay: 2 });
    await fund();
    const open = async (n: number, ip: string) => {
      const who = person(n);
      const g = grantOf(await treasury.grant(who, ip));
      opens(who, hashOf(n));
      const tx = fundingTx(g.fundingLock, n);
      await treasury.sign(who, g.id, hashOf(n), tx);
      chain.broadcast(tx);
      chain.commit();
      await treasury.tick();
      chain.commit();
      await treasury.tick();
    };
    await open(1, "ip-a");
    expect(treasury.stateFor(person(2).args, "ip-a")).toBe("limit");
    expect(await treasury.grant(person(2), "ip-a")).toMatchObject({ ok: false, status: 429, error: { error: "funding_limit" } });
    await open(3, "ip-b");
    // The day's total is reached for everyone.
    expect(treasury.stateFor(person(4).args, "ip-c")).toBe("limit");
  });

  it("remembers slots across a restart: a signed slot is not handed to someone else", async () => {
    const first = setup({ slots: 1 });
    await first.fund();
    const a = person(1);
    const g = grantOf(await first.treasury.grant(a, "ip"));
    first.opens(a, hashOf(1));
    const tx = fundingTx(g.fundingLock, 1);
    await first.treasury.sign(a, g.id, hashOf(1), tx);

    const second = setup({ slots: 1 }, { store: first.store, chain: first.chain });
    await second.treasury.tick();
    expect(second.treasury.stats().slots).toEqual({ signed: 1 });
    expect(await second.treasury.grant(person(2), "ip")).toMatchObject({ ok: false, status: 503 });
    first.chain.broadcast(tx);
    first.chain.commit();
    await second.treasury.tick();
    expect(first.store.grant(a.args, g.id)?.state).toBe("funded");
  });

  it("tells viewers how long an opening takes here, once it has seen a few", async () => {
    const { treasury, fund, opens, chain, advance } = setup({ expectedOpenMs: 100_000, slots: 3, perIpPerDay: 10 });
    await fund();
    expect(treasury.expectedMs()).toBe(100_000);
    for (const [n, took] of [
      [1, 8000],
      [2, 12_000],
      [3, 30_000],
    ] as const) {
      const who = person(n);
      const g = grantOf(await treasury.grant(who, "ip"));
      opens(who, hashOf(n));
      const tx = fundingTx(g.fundingLock, n);
      await treasury.sign(who, g.id, hashOf(n), tx);
      chain.broadcast(tx);
      advance(took);
      chain.commit();
      await treasury.tick();
    }
    expect(treasury.expectedMs()).toBe(12_000);
  });
});

describe("a streamer's start-up grant", () => {
  const GRANT = 270n * CKB;
  const node = (n: number) => ({ code_hash: hashOf(0x5ec), hash_type: "type", args: `0x${n.toString(16).padStart(40, "0")}` });

  it("tops the node up once, in the treasury's next transaction, and tells the agent when it's sent and when it's on chain", async () => {
    const { treasury, chain, store, told } = setup({ streamerGrant: GRANT.toString() });
    chain.balances.set(node(1).args, 60n * CKB);
    expect(treasury.askStreamerGrant("mira", node(1))).toMatchObject({ state: "pending" });
    await treasury.tick();
    // One transaction: the slots' top-ups and the grant.
    expect(chain.paid).toHaveLength(1);
    expect(chain.paid[0]!.outputs).toEqual([...[0, 1, 2].map(() => expect.objectContaining({ capacity: NEED })), { lock: node(1), capacity: 210n * CKB }]);
    const hash = chain.paid[0]!.hash;
    expect(told).toEqual([["mira", expect.objectContaining({ state: "sent", amount: (210n * CKB).toString(), txHash: hash })]]);
    // Its agent reconnects meanwhile: told what is on record, nothing asked twice.
    expect(treasury.askStreamerGrant("mira", node(1))).toMatchObject({ state: "sent", txHash: hash });
    await treasury.tick();
    expect(chain.paid).toHaveLength(1);
    chain.commit();
    await treasury.tick();
    expect(chain.balances.get(node(1).args)).toBe(GRANT);
    expect(told[1]).toEqual(["mira", expect.objectContaining({ state: "done", txHash: hash })]);
    expect(store.streamerGrant("mira")).toMatchObject({ state: "done", amount: (210n * CKB).toString() });
    // Spent, and connected again: never a second grant.
    chain.balances.set(node(1).args, 0n);
    expect(treasury.askStreamerGrant("mira", node(1))).toMatchObject({ state: "done" });
    await treasury.tick();
    expect(chain.paid).toHaveLength(1);
    expect(treasury.stats()).toMatchObject({ streamerGrant: GRANT.toString(), streamerGrants: 1 });
  });

  it("sends nothing to a node that holds enough, asks again at its next connect, and never sends less than a cell", async () => {
    const { treasury, chain, store, fund } = setup({ streamerGrant: GRANT.toString() });
    await fund();
    chain.balances.set(node(2).args, 300n * CKB);
    treasury.askStreamerGrant("nova", node(2));
    await treasury.tick();
    expect(chain.paid).toHaveLength(1);
    expect(store.streamerGrant("nova")).toBeNull();
    // It spent most of it: 20 CKB short is still a whole cell's worth.
    chain.balances.set(node(2).args, 250n * CKB);
    treasury.askStreamerGrant("nova", node(2));
    await treasury.tick();
    expect(chain.paid.at(-1)!.outputs).toEqual([{ lock: node(2), capacity: 62n * CKB }]);
  });

  it("waits for the treasury's transaction in flight, and sends a grant again if its transaction never reaches the chain", async () => {
    const { treasury, chain, store, told, advance } = setup({ streamerGrant: GRANT.toString() });
    await treasury.tick();
    expect(chain.paid).toHaveLength(1);
    treasury.askStreamerGrant("mira", node(1));
    await treasury.tick();
    // The slots' top-up is still on its way: the treasury's cells are spent one transaction at a time.
    expect(chain.paid).toHaveLength(1);
    chain.commit();
    await treasury.tick();
    expect(chain.paid).toHaveLength(2);
    expect(chain.paid[1]!.outputs).toEqual([{ lock: node(1), capacity: GRANT }]);
    chain.txs.get(chain.paid[1]!.hash)!.status = "rejected";
    await treasury.tick();
    expect(chain.paid).toHaveLength(3);
    expect(store.streamerGrant("mira")).toMatchObject({ state: "sent", txHash: chain.paid[2]!.hash });
    // Never seen by the chain at all (dropped): sent again after the wait.
    advance(11 * 60_000);
    await treasury.tick();
    expect(chain.paid).toHaveLength(4);
    expect(told.filter(([, g]) => g.state === "sent").map(([, g]) => g.txHash)).toEqual([chain.paid[1]!.hash, chain.paid[2]!.hash, chain.paid[3]!.hash]);
  });

  it("finishes a grant sent before a restart", async () => {
    const first = setup({ streamerGrant: GRANT.toString() });
    await first.fund();
    first.treasury.askStreamerGrant("mira", node(1));
    await first.treasury.tick();
    const hash = first.chain.paid.at(-1)!.hash;
    // The relay restarts: a new treasury, the same store and chain.
    const again = setup({ streamerGrant: GRANT.toString() }, { store: first.store, chain: first.chain });
    first.chain.commit();
    await again.treasury.tick();
    expect(again.store.streamerGrant("mira")).toMatchObject({ state: "done", txHash: hash });
    expect(again.told).toEqual([["mira", expect.objectContaining({ state: "done" })]]);
  });

  it("is off unless the operator sets an amount", () => {
    const { treasury, store } = setup();
    expect(treasury.askStreamerGrant("mira", node(1))).toBeNull();
    expect(store.streamerGrant("mira")).toBeNull();
  });
});

describe("the hub's wallet", () => {
  const EACH = 300n * CKB;
  /** H's cells as the indexer lists them: what it had, plus every cell the treasury's committed transactions paid it. */
  const counting = (chain: FakeChain, had = 0) => async () => ({ lock: HUB_LOCK, cells: had + Number((chain.balances.get(HUB_LOCK.args) ?? 0n) / EACH) });

  it("is topped up to its target number of cells in the slots' transaction, and counted again only once the chain lists them", async () => {
    const chain = new FakeChain();
    chain.balances.set(chain.lockOf(TREASURY_KEY).args, 10_000n * CKB);
    const t = setup({ hubFloat: { cells: 5, cellCkb: 300 } }, { chain, hubCells: counting(chain, 1) });
    await t.treasury.tick();
    expect(t.chain.paid).toHaveLength(1);
    const outs = t.chain.paid[0]!.outputs;
    expect(outs.filter((o) => o.lock.args === HUB_LOCK.args).map((o) => o.capacity)).toEqual([EACH, EACH, EACH, EACH]);
    expect(outs.filter((o) => o.lock.args !== HUB_LOCK.args)).toHaveLength(3);
    // On its way: nothing more is sent.
    await t.treasury.tick();
    expect(t.chain.paid).toHaveLength(1);
    t.chain.commit();
    await t.treasury.tick();
    t.advance(31_000);
    await t.treasury.tick();
    expect(t.chain.paid).toHaveLength(1);
    expect(t.treasury.stats()).toMatchObject({ hubFloatCells: 4, hubFloat: { target: 5, cellCkb: 300, hubCells: 5, problem: null } });
    expect(t.log.lines.some((l) => l.msg.includes("topping up the hub's wallet"))).toBe(true);
  });

  it("waits for the indexer after a top-up commits, rather than sending the same cells twice", async () => {
    const chain = new FakeChain();
    chain.balances.set(chain.lockOf(TREASURY_KEY).args, 10_000n * CKB);
    let listed = 0;
    const t = setup({ slots: 1, hubFloat: { cells: 3, cellCkb: 300 } }, { chain, hubCells: async () => ({ lock: HUB_LOCK, cells: listed }) });
    await t.treasury.tick();
    t.chain.commit();
    // Committed, but the indexer still lists none of them.
    await t.treasury.tick();
    await t.treasury.tick();
    expect(t.chain.paid).toHaveLength(1);
    listed = 3;
    t.advance(31_000);
    await t.treasury.tick();
    expect(t.chain.paid).toHaveLength(1);
  });

  it("is sent cells on its own when nothing else is due", async () => {
    const chain = new FakeChain();
    chain.balances.set(chain.lockOf(TREASURY_KEY).args, 10_000n * CKB);
    let had = 2;
    const t = setup({ slots: 1, hubFloat: { cells: 2, cellCkb: 300 } }, { chain, hubCells: async () => ({ lock: HUB_LOCK, cells: had }) });
    await t.fund();
    expect(t.chain.paid).toHaveLength(1);
    // Accepts spent two of H's cells.
    had = 0;
    t.advance(31_000);
    await t.treasury.tick();
    expect(t.chain.paid).toHaveLength(2);
    expect(t.chain.paid[1]!.outputs).toEqual([{ lock: HUB_LOCK, capacity: EACH }, { lock: HUB_LOCK, capacity: EACH }]);
  });

  it("never takes what refilling every slot once needs, and says so once", async () => {
    // 3 slots need 363 CKB each: 1,089 now and 1,089 kept back leave too little for a 300 CKB cell.
    const chain = new FakeChain();
    chain.balances.set(chain.lockOf(TREASURY_KEY).args, 2_400n * CKB);
    const t = setup({ hubFloat: { cells: 4, cellCkb: 300 } }, { chain, hubCells: async () => ({ lock: HUB_LOCK, cells: 0 }) });
    await t.fund();
    t.advance(31_000);
    await t.treasury.tick();
    expect(t.chain.paid).toHaveLength(1);
    expect(t.chain.paid[0]!.outputs.every((o) => o.lock.args !== HUB_LOCK.args)).toBe(true);
    expect(t.treasury.stats().hubFloat?.problem).toMatch(/can't spare 300 CKB/);
    expect(t.log.lines.filter((l) => l.msg.includes("can't spare"))).toHaveLength(1);
    expect(t.treasury.stateFor(person(1).args, "ip")).toBe("available");
  });

  it("still tops the slots up when the transaction with the hub's cells fails", async () => {
    class PickyChain extends FakeChain {
      hubTries = 0;
      override async pay(fromKey: string, outputs: Array<{ lock: { code_hash: string; hash_type: string; args: string }; capacity: bigint }>) {
        if (outputs.some((o) => o.lock.args === HUB_LOCK.args)) {
          this.hubTries++;
          throw new Error("Insufficient CKB, need more capacity");
        }
        return super.pay(fromKey, outputs as never);
      }
    }
    const chain = new PickyChain();
    chain.balances.set(chain.lockOf(TREASURY_KEY).args, 10_000n * CKB);
    const t = setup({ hubFloat: { cells: 2, cellCkb: 300 } }, { chain, hubCells: async () => ({ lock: HUB_LOCK, cells: 0 }) });
    await t.fund();
    expect(t.chain.paid).toHaveLength(1);
    expect(t.chain.paid[0]!.outputs).toHaveLength(3);
    expect(t.treasury.stats()).toMatchObject({ problem: null, slotsFunded: 3, hubFloatCells: 0 });
    expect(t.treasury.stats().hubFloat?.problem).toMatch(/couldn't pay the hub's cells/);
    expect(t.log.lines.filter((l) => l.level === "error")).toHaveLength(0);
    expect(t.treasury.stateFor(person(1).args, "ip")).toBe("available");
    // Tried again in 5 minutes, not on every pass.
    expect(chain.hubTries).toBe(1);
    await t.treasury.tick();
    t.advance(60_000);
    await t.treasury.tick();
    expect(chain.hubTries).toBe(1);
    t.advance(5 * 60_000);
    await t.treasury.tick();
    expect(chain.hubTries).toBe(2);
  });

  it("is left alone unless the operator sets a target", async () => {
    let asked = 0;
    const t = setup({}, { hubCells: async () => (asked++, { lock: HUB_LOCK, cells: 0 }) });
    await t.fund();
    expect(asked).toBe(0);
    expect(t.treasury.stats().hubFloat).toBeNull();
  });
});

describe("channels in a token", () => {
  const USD = 1_000_000n;
  const USD_SCRIPT = { code_hash: hashOf(0xd1), hash_type: "data2", args: `0x${"66".repeat(32)}` } as const;
  const TOKEN = { udt: { script: USD_SCRIPT, cellDep: { txHash: hashOf(0xd0), index: 0 }, slots: 2 } };
  /** 181 CKB for the channel's cells, the fee allowance, and change. */
  const TOKEN_NEED = 181n * CKB + 1n * CKB + 62n * CKB;
  const withToken = (over: Record<string, unknown> = {}, usd = 1000n * USD) => {
    const t = setup({ slots: 2, ...TOKEN, ...over });
    t.chain.tokens.set(t.chain.lockOf(TREASURY_KEY).args, usd);
    return t;
  };
  const tokenSlotLock = (chain: FakeChain, i: number) => chain.lockOf(chain.slotKey(1000 + i));

  it("tops the token slots up with $20 each and the CKB their cells take, with the CKB slots, in one transaction", async () => {
    const { treasury, chain, fund } = withToken();
    expect(treasury.tokenAccount(person(1).args, "ip")).toMatchObject({ state: "busy", amount: "20000000", udt: USD_SCRIPT });
    await fund();
    expect(chain.paid).toHaveLength(1);
    expect(chain.paid[0]!.outputs.map((o) => o.capacity)).toEqual([NEED, NEED, TOKEN_NEED, TOKEN_NEED]);
    expect(chain.paid[0]!.tokens).toEqual([
      { lock: tokenSlotLock(chain, 0), amount: 20n * USD },
      { lock: tokenSlotLock(chain, 1), amount: 20n * USD },
    ]);
    expect(treasury.tokenAccount(person(1).args, "ip")).toMatchObject({ state: "available" });
    expect(treasury.stats()).toMatchObject({ slotsFunded: 2, token: { fundingAmount: "20000000", slotsFunded: 2, problem: null, balance: (960n * USD).toString() } });
  });

  it("funds a viewer one channel in the token besides one in CKB, each once, and refills the token slot", async () => {
    const { treasury, chain, fund, opens, store } = withToken();
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip", "udt"));
    expect(g).toMatchObject({ fundingAmount: "20000000", udt: USD_SCRIPT, fundingLock: tokenSlotLock(chain, 0) });
    opens(a, hashOf(1));
    const tx = fundingTx(g.fundingLock, 1, { spend: 182n * CKB, udt: 20n * USD });
    expect(await treasury.sign(a, g.id, hashOf(1), tx)).toMatchObject({ ok: true, tx: { witnesses: [`signed:${chain.slotKey(1000)}`] } });
    expect(chain.policies.at(-1)).toEqual({ slotLock: g.fundingLock, maxSlotSpend: 182n * CKB, udtSpend: 20n * USD });
    chain.broadcast(tx);
    chain.commit();
    await treasury.tick();
    expect(store.grant(a.args, g.id)).toMatchObject({ state: "funded", asset: "udt", amount: "20000000" });
    expect(treasury.stateFor(a.args, "ip", "udt")).toBe("used");
    expect(await treasury.grant(a, "ip", "udt")).toMatchObject({ ok: false, status: 403, error: { error: "funding_used" } });
    // A channel in CKB is still theirs to have.
    expect(treasury.stateFor(a.args, "ip")).toBe("available");
    expect(grantOf(await treasury.grant(a, "ip")).udt).toBeUndefined();
    expect(treasury.counters).toMatchObject({ tokenGranted: 1, tokenFunded: 1, granted: 2, funded: 1 });
    // The slot gave its $20 away, so the next pass puts $20 back.
    expect(chain.paid.at(-1)!.tokens).toEqual([{ lock: tokenSlotLock(chain, 0), amount: 20n * USD }]);
  });

  it("signs nothing that takes more of the token than the grant, more CKB than the channel's cells, or any token for a CKB channel", async () => {
    const { treasury, chain, fund, opens } = withToken();
    await fund();
    const a = person(1);
    const gt = grantOf(await treasury.grant(a, "ip", "udt"));
    const gc = grantOf(await treasury.grant(a, "ip"));
    opens(a, hashOf(1));
    opens(a, hashOf(2));
    expect(await treasury.sign(a, gt.id, hashOf(1), fundingTx(gt.fundingLock, 1, { spend: 182n * CKB, udt: 21n * USD }))).toMatchObject({ ok: false, status: 422, error: { message: expect.stringMatching(/token spend 21000000 exceeds cap 20000000/) } });
    expect(await treasury.sign(a, gt.id, hashOf(1), fundingTx(gt.fundingLock, 2, { spend: 183n * CKB, udt: 20n * USD }))).toMatchObject({ ok: false, status: 422, error: { message: expect.stringMatching(/exceeds cap 18200000000/) } });
    expect(await treasury.sign(a, gc.id, hashOf(2), fundingTx(gc.fundingLock, 3, { udt: 1n }))).toMatchObject({ ok: false, status: 422, error: { message: expect.stringMatching(/typed cell of the slot/) } });
    expect(chain.signedWith).toHaveLength(0);
  });

  it("keeps the CKB slots topped up when the token runs out, and says token channels can't be funded until it's back", async () => {
    const { treasury, chain, fund, log, advance } = withToken({}, 10n * USD);
    await fund();
    // The CKB slots and the token slots' CKB went out; the token didn't.
    expect(chain.paid).toHaveLength(1);
    expect(chain.paid[0]!.tokens).toEqual([]);
    expect(chain.paid[0]!.outputs).toHaveLength(4);
    expect(treasury.stats()).toMatchObject({ problem: null, slotsFunded: 2, token: { slotsFunded: 0, problem: expect.stringMatching(/Insufficient coin/) } });
    expect(treasury.stateFor(person(1).args, "ip")).toBe("available");
    expect(treasury.stateFor(person(1).args, "ip", "udt")).toBe("limit");
    await treasury.tick();
    expect(log.lines.filter((l) => l.level === "warn" && /token slots/.test(l.msg))).toHaveLength(1);
    // The operator sends the treasury more of the token; the next try, five minutes on, tops the slots up.
    chain.tokens.set(chain.lockOf(TREASURY_KEY).args, 1000n * USD);
    await treasury.tick();
    expect(chain.paid).toHaveLength(1);
    advance(5 * 60_000);
    await fund();
    expect(chain.paid.at(-1)!.tokens).toHaveLength(2);
    expect(treasury.stats().token).toMatchObject({ slotsFunded: 2, problem: null });
    expect(treasury.stateFor(person(1).args, "ip", "udt")).toBe("available");
  });

  it("moves a token slot's cells, token and all, when a signed transaction never arrives", async () => {
    const { treasury, chain, fund, opens, advance } = withToken({ signedTtlMs: 60_000 });
    await fund();
    const a = person(1);
    const g = grantOf(await treasury.grant(a, "ip", "udt"));
    opens(a, hashOf(1));
    expect(await treasury.sign(a, g.id, hashOf(1), fundingTx(g.fundingLock, 1, { spend: 182n * CKB, udt: 20n * USD }))).toMatchObject({ ok: true });
    advance(60_001);
    await treasury.tick();
    expect(chain.rotated.map((r) => r.args)).toEqual([g.fundingLock.args]);
  });

  it("is a CKB-only treasury without a token", async () => {
    const { treasury, fund } = setup();
    await fund();
    expect(treasury.tokenAccount(person(1).args, "ip")).toBeNull();
    expect(await treasury.grant(person(1), "ip", "udt")).toMatchObject({ ok: false, status: 404 });
    expect(treasury.stats().token).toBeNull();
  });
});
