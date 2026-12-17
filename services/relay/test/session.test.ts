import type { RelayToAgent } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { StreamerSession, hubFee } from "../src/session.js";
import { EFFECTS, STREAMER_PUBKEY, TOKEN, hashOf, viewerKey } from "./fakes.js";

const HUB = { pubkey: `02${"ab".repeat(32)}`, address: "/ip4/127.0.0.1/tcp/1/ws/p2p/QmHub" };
const hello = { type: "hello" as const, v: 1 as const, slug: "demo", token: TOKEN, name: "Demo", nodePubkey: STREAMER_PUBKEY, asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const }, effects: EFFECTS };

function setup(over: Partial<{ maxOpenPerViewer: number; invoiceWaitMs: number }> = {}) {
  const clock = { t: 1_000_000 };
  const sent: RelayToAgent[] = [];
  const s = new StreamerSession("demo", { maxOpenPerViewer: 3, minInvoiceLifeMs: 120_000, invoiceWaitMs: 40, feeMillionths: 50_000, ...over }, () => clock.t);
  let n = 0;
  const inv = (count: number, lifeMs = 600_000) => Array.from({ length: count }, () => ({ hash: hashOf(++n), invoice: `fibd1${"q".repeat(30)}${n}`, expiresAt: clock.t + lifeMs }));
  const live = (count = 3) => {
    s.attach(hello, (m) => sent.push(m));
    s.onStatus(null, []);
    for (const e of EFFECTS) s.onInvoices(e.id, inv(count));
  };
  return { s, clock, sent, inv, live };
}

describe("hub fee", () => {
  it("is 5% rounded up, like the viewer's trampolineHubFee", () => {
    expect(hubFee(1_000_000n, 50_000)).toBe(50_000n);
    expect(hubFee(25_000_001n, 50_000)).toBe(1_250_001n);
    expect(hubFee(1n, 50_000)).toBe(1n);
    expect(hubFee(0n, 50_000)).toBe(0n);
  });
});

describe("a streamer's session", () => {
  it("says agent_offline before an agent connects, then starting until the agent reports", () => {
    const { s } = setup();
    expect(s.paused).toBe("agent_offline");
    expect(s.info(HUB)).toBeNull();
    s.attach(hello, () => undefined);
    expect(s.paused).toBe("starting");
    s.onStatus(null, []);
    expect(s.paused).toBeNull();
    expect(s.info(HUB)).toMatchObject({ slug: "demo", nodePubkey: STREAMER_PUBKEY, hub: HUB, paused: null, hubFeeMillionths: 50_000 });
  });

  it("hands each invoice to exactly one viewer and tells the agent", async () => {
    const { s, sent, live } = setup();
    live(3);
    const hashes = new Set<string>();
    for (let v = 1; v <= 3; v++) {
      const r = await s.take("wave", viewerKey(v));
      expect(r.ok).toBe(true);
      if (r.ok) {
        hashes.add(r.grant.hash);
        expect(r.grant).toMatchObject({ effectId: "wave", amount: "1000000", fee: "50000" });
      }
    }
    expect(hashes.size).toBe(3);
    const handed = sent.filter((m) => m.type === "handed");
    expect(handed).toHaveLength(3);
    // Names never come from the pay page.
    expect(handed.every((m) => m.type === "handed" && m.viewerName === undefined)).toBe(true);
  });

  it("never hands out an invoice a second time, even if the agent sends it again after reconnecting", async () => {
    const { s, inv, live } = setup();
    live(0);
    const [only] = inv(1);
    s.onInvoices("wave", [only!]);
    const first = await s.take("wave", viewerKey(1));
    expect(first.ok && first.grant.hash).toBe(only!.hash);
    // The agent never saw `handed`, reconnects, and offers the same invoice as unused.
    s.detach();
    s.attach(hello, () => undefined);
    s.onStatus(null, []);
    s.onInvoices("wave", [only!]);
    const second = await s.take("wave", viewerKey(2));
    expect(second).toMatchObject({ ok: false, error: { error: "busy" } });
    expect(s.counters.duplicatesDropped).toBe(1);
  });

  it("refuses with the reason: paused, unknown effect, unavailable", async () => {
    const { s, live } = setup();
    expect(await s.take("wave", viewerKey(1))).toMatchObject({ ok: false, status: 503, error: { error: "paused", paused: "agent_offline" } });
    live();
    expect(await s.take("nope", viewerKey(1))).toMatchObject({ ok: false, status: 404, error: { error: "unknown_effect" } });
    s.onStatus(null, ["hat"]);
    expect(await s.take("hat", viewerKey(1))).toMatchObject({ ok: false, status: 409, error: { error: "unavailable" } });
    expect(s.info(HUB)!.effects.find((e) => e.id === "hat")!.available).toBe(false);
    s.onStatus("no_overlay", []);
    expect(await s.take("wave", viewerKey(1))).toMatchObject({ ok: false, status: 503, error: { error: "paused", paused: "no_overlay" } });
  });

  it("skips invoices that are about to expire", async () => {
    const { s, clock, inv, live } = setup();
    live(0);
    s.onInvoices("wave", inv(1, 119_000)); // refused on arrival: under two minutes left
    s.onInvoices("wave", inv(1, 200_000));
    clock.t += 100_000; // now it has 100 s left
    expect(await s.take("wave", viewerKey(1))).toMatchObject({ ok: false, error: { error: "busy" } });
  });

  it("asks the agent for more when the pool is empty and serves the waiting viewer", async () => {
    const { s, sent, inv, live } = setup({ invoiceWaitMs: 500 });
    live(0);
    const pending = s.take("wave", viewerKey(1));
    expect(sent.filter((m) => m.type === "need")).toEqual([{ type: "need", effectId: "wave", count: 1 }]);
    s.onInvoices("wave", inv(1));
    expect((await pending).ok).toBe(true);
  });

  it("answers busy when no invoice arrives in time, and the late invoice goes to the next viewer", async () => {
    const { s, inv, live } = setup({ invoiceWaitMs: 20 });
    live(0);
    expect(await s.take("wave", viewerKey(1))).toMatchObject({ ok: false, status: 503, error: { error: "busy", retryAfterMs: 1000 } });
    expect(s.counters.starved).toBe(1);
    s.onInvoices("wave", inv(1));
    expect((await s.take("wave", viewerKey(2))).ok).toBe(true);
  });

  it("stops waiting viewers at once when the stream pauses or the agent drops", async () => {
    const { s, live } = setup({ invoiceWaitMs: 5000 });
    live(0);
    const a = s.take("wave", viewerKey(1));
    s.onStatus("off_air", []);
    expect(await a).toMatchObject({ ok: false, error: { error: "paused", paused: "off_air" } });
    s.onStatus(null, []);
    const b = s.take("wave", viewerKey(1));
    s.detach();
    expect(await b).toMatchObject({ ok: false, error: { error: "paused", paused: "agent_offline" } });
  });

  it("limits unpaid invoices per viewer; an outcome, an abandon or expiry frees a slot", async () => {
    const { s, clock, sent, inv, live } = setup({ maxOpenPerViewer: 2 });
    live(0);
    s.onInvoices("wave", inv(8));
    const me = viewerKey(1);
    const a = await s.take("wave", me);
    const b = await s.take("wave", me);
    expect(a.ok && b.ok).toBe(true);
    expect(await s.take("wave", me)).toMatchObject({ ok: false, status: 429, error: { error: "too_many_open" } });
    expect((await s.take("wave", viewerKey(2))).ok).toBe(true); // someone else is unaffected

    if (!a.ok || !b.ok) throw new Error("unreachable");
    s.onFired(a.grant.hash, "wave", clock.t);
    const c = await s.take("wave", me);
    expect(c.ok).toBe(true);

    expect(s.abandon(b.grant.hash)).toBe(true);
    expect(sent.filter((m) => m.type === "abandoned")).toEqual([{ type: "abandoned", hash: b.grant.hash }]);
    const d = await s.take("wave", me);
    expect(d.ok).toBe(true);
    expect(await s.take("wave", me)).toMatchObject({ ok: false, error: { error: "too_many_open" } });

    clock.t += 601_000; // both open invoices have expired
    s.onInvoices("wave", inv(2));
    expect((await s.take("wave", me)).ok).toBe(true);
  });

  it("reports why a tap ended", async () => {
    const { s, clock, live } = setup();
    live();
    expect(s.status(hashOf(999))).toBeNull();
    const a = await s.take("wave", viewerKey(1));
    const b = await s.take("wave", viewerKey(1));
    if (!a.ok || !b.ok) throw new Error("unreachable");
    expect(s.status(a.grant.hash)).toEqual({ state: "handed" });
    s.onFired(a.grant.hash, "wave", clock.t);
    s.onReleased(b.grant.hash, "vts_queue_full");
    expect(s.status(a.grant.hash)).toEqual({ state: "fired" });
    expect(s.status(b.grant.hash)).toEqual({ state: "released", reason: "vts_queue_full" });
    // A fired effect stays fired: a release reported after it is stale.
    s.onReleased(a.grant.hash, "sponsor_unpaid");
    expect(s.status(a.grant.hash)).toEqual({ state: "fired" });
    // Outcomes are kept for a while, then forgotten.
    clock.t += 16 * 60_000;
    s.prune();
    expect(s.status(a.grant.hash)).toBeNull();
  });

  it("an abandoned invoice is never pooled again and the abandon is repeated to a reconnecting agent", async () => {
    const { s, inv, live } = setup();
    live(0);
    const [one] = inv(1);
    s.onInvoices("wave", [one!]);
    const a = await s.take("wave", viewerKey(1));
    if (!a.ok) throw new Error("unreachable");
    s.detach(); // the agent is away when the viewer gives up
    expect(s.abandon(a.grant.hash)).toBe(true);
    const sent: RelayToAgent[] = [];
    s.attach(hello, (m) => sent.push(m));
    expect(sent).toEqual([{ type: "abandoned", hash: a.grant.hash }]);
    s.onStatus(null, []);
    s.onInvoices("wave", [one!]);
    expect(s.stats().pools.wave ?? 0).toBe(0);
    expect(s.abandon(hashOf(424242))).toBe(false);
  });

  it("holds an effect back while it cools down, without trusting a fast clock on the agent", async () => {
    const { s, clock, live } = setup();
    live(4);
    const a = await s.take("hat", viewerKey(1));
    if (!a.ok) throw new Error("unreachable");
    s.onFired(a.grant.hash, "hat", clock.t + 3_600_000); // the agent's clock is an hour ahead
    const refused = await s.take("hat", viewerKey(2));
    expect(refused).toMatchObject({ ok: false, status: 409, error: { error: "cooldown", retryAfterMs: 30_000 } });
    expect(s.info(HUB)!.effects.find((e) => e.id === "hat")!.readyAt).toBe(clock.t + 30_000);
    expect((await s.take("wave", viewerKey(2))).ok).toBe(true); // other effects are unaffected
    clock.t += 30_000;
    expect((await s.take("hat", viewerKey(2))).ok).toBe(true);
    expect(s.info(HUB)!.effects.find((e) => e.id === "hat")!.readyAt).toBeUndefined();
  });

  it("lets each viewer fire an effect only as often as its per-viewer limit allows, counting taps in flight", async () => {
    const { s, clock, inv } = setup({ maxOpenPerViewer: 5 });
    const limited = { ...hello, effects: EFFECTS.map((e) => (e.id === "wave" ? { ...e, viewerLimit: { count: 2, windowMs: 600_000 } } : e)) };
    s.attach(limited, () => undefined);
    s.onStatus(null, []);
    s.onInvoices("wave", inv(8, 3_600_000));
    const grant = async (v: number) => {
      const r = await s.take("wave", viewerKey(v));
      if (!r.ok) throw new Error(`refused: ${r.error.error}`);
      return r.grant.hash;
    };
    const a = await grant(1);
    const b = await grant(1);
    // Two in flight fill the limit: whether they fire decides when the next may go, so no time is given.
    const full = await s.take("wave", viewerKey(1));
    expect(full).toMatchObject({ ok: false, status: 429, error: { error: "viewer_limit" } });
    expect(full.ok === false && full.error.retryAfterMs).toBeUndefined();
    expect((await s.take("wave", viewerKey(2))).ok).toBe(true); // another viewer has their own
    // A tap that wasn't charged doesn't count; one that fired does, once, however often the agent says so.
    s.onReleased(b, "vts_queue_full");
    s.onFired(a, "wave", clock.t);
    s.onFired(a, "wave", clock.t);
    clock.t += 60_000;
    const c = await grant(1);
    s.onFired(c, "wave", clock.t);
    expect(await s.take("wave", viewerKey(1))).toMatchObject({ ok: false, status: 429, error: { error: "viewer_limit", retryAfterMs: 540_000 } });
    // The window slides: the first one ages out, then the second.
    clock.t += 540_000;
    const d = await grant(1);
    s.onFired(d, "wave", clock.t);
    expect(await s.take("wave", viewerKey(1))).toMatchObject({ ok: false, error: { error: "viewer_limit", retryAfterMs: 60_000 } });
    s.prune();
    clock.t += 60_000;
    expect((await s.take("wave", viewerKey(1))).ok).toBe(true);
  });

  it("drops revoked invoices and everything pooled when the agent reconnects", async () => {
    const { s, inv, live } = setup();
    live(0);
    const items = inv(3);
    s.onInvoices("wave", items);
    s.onRevoke([items[0]!.hash, items[1]!.hash]);
    expect(s.stats().pools.wave).toBe(1);
    s.attach(hello, () => undefined);
    expect(s.stats().pools.wave ?? 0).toBe(0);
  });

  it("ignores invoices for an effect the streamer doesn't have", () => {
    const { s, inv, live } = setup();
    live(0);
    s.onInvoices("ghost", inv(2));
    expect(s.stats().pools.ghost).toBeUndefined();
  });

  it("takes a message only for an effect that carries one: cleaned, checked before any invoice, and sent on to the agent", async () => {
    const say = { id: "say", name: "Say", price: "2000000", cooldownMs: 0, message: { maxChars: 20, review: true, reviewMs: 60_000, turnMs: 600_000 } };
    const { s, sent, inv } = setup();
    s.attach({ ...hello, effects: [...EFFECTS, say] }, (m) => sent.push(m));
    s.onStatus(null, []);
    s.onInvoices("say", inv(3));
    s.onInvoices("wave", inv(1));

    const refused = async (raw: string | undefined, why: string) => expect(await s.take("say", viewerKey(1), raw)).toMatchObject({ ok: false, status: 400, error: { error: "bad_message", message: why } });
    await refused(undefined, "Write a message first");
    await refused(" \n ", "Write a message first");
    await refused("x".repeat(21), "That message is too long");
    await refused("see spam.com", "Messages can't contain links");
    expect(sent.filter((m) => m.type === "handed")).toHaveLength(0); // nothing handed out for a refused message
    expect(s.stats().pools.say).toBe(3);

    const ok = await s.take("say", viewerKey(1), "  hi\u202e  chat\n");
    expect(ok.ok).toBe(true);
    expect(sent.find((m) => m.type === "handed")).toMatchObject({ effectId: "say", message: "hi chat" });
    // A message on an effect that doesn't read one is dropped, not passed on.
    expect((await s.take("wave", viewerKey(2), "hello")).ok).toBe(true);
    expect(sent.filter((m) => m.type === "handed").at(-1)).not.toHaveProperty("message");
  });

  it("takes a song request only with a song from the effect's list, and sends the song on to the agent", async () => {
    const song = { id: "song", name: "Song", price: "2000000", cooldownMs: 0, request: { review: false, reviewMs: 60_000, turnMs: 1_800_000, tracks: [{ id: "rain", title: "Rain", durationMs: 1_200_000 }] } };
    const { s, sent, inv, clock } = setup();
    s.attach({ ...hello, effects: [...EFFECTS, song] }, (m) => sent.push(m));
    s.onStatus(null, []);
    s.onInvoices("song", inv(2));
    s.onInvoices("wave", inv(1));
    expect(await s.take("song", viewerKey(1))).toMatchObject({ ok: false, status: 400, error: { error: "bad_track", message: "Pick a song first" } });
    expect(await s.take("song", viewerKey(1), undefined, "snow")).toMatchObject({ ok: false, status: 400, error: { error: "bad_track", message: "That song isn't on the streamer's list" } });
    expect(sent.filter((m) => m.type === "handed")).toHaveLength(0);
    const taken = await s.take("song", viewerKey(1), undefined, "rain");
    if (!taken.ok) throw new Error("refused");
    expect(sent.find((m) => m.type === "handed")).toMatchObject({ effectId: "song", trackId: "rain" });
    expect((await s.take("wave", viewerKey(2), undefined, "rain")).ok).toBe(true);
    expect(sent.filter((m) => m.type === "handed").at(-1)).not.toHaveProperty("trackId");
    // A request may wait 30 minutes for its turn, then play its 20 minutes: its wait is kept that long, and a margin.
    s.onWaiting(taken.grant.hash, "queue", undefined, 2);
    clock.t += 65 * 60_000;
    s.prune();
    expect(s.status(taken.grant.hash)).toMatchObject({ state: "waiting", ahead: 2 });
    clock.t += 60_000;
    s.prune();
    expect(s.status(taken.grant.hash)).not.toMatchObject({ state: "waiting" });
  });

  it("shows a paid message's wait until the tap ends", async () => {
    const say = { id: "say", name: "Say", price: "2000000", cooldownMs: 0, message: { maxChars: 150, review: true, reviewMs: 60_000, turnMs: 600_000 } };
    const { s, clock, sent, inv } = setup();
    s.attach({ ...hello, effects: [...EFFECTS, say] }, (m) => sent.push(m));
    s.onStatus(null, []);
    s.onInvoices("say", inv(2));
    const a = await s.take("say", viewerKey(1), "first");
    const b = await s.take("say", viewerKey(1), "second");
    if (!a.ok || !b.ok) throw new Error("unreachable");
    s.onWaiting(a.grant.hash, "review", clock.t + 60_000);
    expect(s.status(a.grant.hash)).toEqual({ state: "waiting", stage: "review", until: clock.t + 60_000 });
    s.onWaiting(a.grant.hash, "queue", undefined, 1);
    expect(s.status(a.grant.hash)).toEqual({ state: "waiting", stage: "queue", ahead: 1 });
    s.onFired(a.grant.hash, "say", clock.t);
    expect(s.status(a.grant.hash)).toEqual({ state: "fired" });
    s.onWaiting(a.grant.hash, "queue", undefined, 0); // late: the tap already ended
    expect(s.status(a.grant.hash)).toEqual({ state: "fired" });
    s.onWaiting(hashOf(4242), "review"); // never handed out here
    expect(s.status(hashOf(4242))).toBeNull();
    // Still waiting long after the invoice expired (a long line): kept for as long as the tap may be
    // held (review 1 min, turn 10 min, reading 1 min) and a margin, then forgotten if the agent never says.
    s.onWaiting(b.grant.hash, "queue", undefined, 3);
    clock.t += 26 * 60_000;
    s.prune();
    expect(s.status(b.grant.hash)).toMatchObject({ state: "waiting" });
    clock.t += 2 * 60_000;
    s.prune();
    expect(s.status(b.grant.hash)).toEqual({ state: "handed" });
  });
});

describe("the invoice the hub checks its route with", () => {
  it("is the dearest effect's, left in the pool, and never one about to expire", async () => {
    const { s, clock, inv } = setup();
    expect(s.probeInvoice()).toBeNull();
    s.attach(hello, () => undefined);
    s.onStatus(null, []);
    s.onInvoices("wave", inv(2));
    const hat = inv(1, 200_000);
    s.onInvoices("hat", hat);
    expect(s.probeInvoice()).toEqual({ invoice: hat[0]!.invoice, amount: 25_000_001n });
    // Still there for a viewer.
    const r = await s.take("hat", viewerKey(1));
    expect(r.ok && r.grant.hash).toBe(hat[0]!.hash);
    // Too close to its end to hand out, so not used to check with either.
    s.onInvoices("hat", inv(1, 200_000));
    clock.t += 100_000;
    expect(s.probeInvoice()?.amount).toBe(1_000_000n);
  });
});
