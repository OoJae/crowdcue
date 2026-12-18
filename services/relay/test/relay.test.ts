import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, StreamerInfo, TapGrant, TapStatus, ViewerNodeConfig, ViewerRegistered } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Relay, startRelay } from "../src/index.js";
import { memoryLogger } from "../src/log.js";
import { EFFECTS, FakeHub, HUB_PUBKEY, STREAMER_PUBKEY, TOKEN, TestAgent, config, invoices, until, viewerKey } from "./fakes.js";

let relay: Relay | null = null;
const agents: TestAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await relay?.close();
  relay = null;
});

async function boot(over: Record<string, unknown> = {}, hub = new FakeHub(), opts: { route?: boolean } = {}) {
  const log = memoryLogger();
  // Unless a test is about the hub's channel to the streamer, there is one.
  if (opts.route !== false) hub.route(STREAMER_PUBKEY);
  relay = await startRelay(config(over), { hub, log });
  const url = relay.url;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(url + path, { headers });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const agent = async (...args: Parameters<typeof TestAgent.connect> extends [string, ...infer R] ? R : never) => {
    const a = await TestAgent.connect(url, ...args);
    agents.push(a);
    if (opts.route !== false && args[1]?.expectWelcome !== false) await until(() => relay!.sessions.get("demo")!.routeReady);
    return a;
  };
  const tap = (viewer: number, effectId = "wave", headers: Record<string, string> = {}) => post("/api/s/demo/taps", { effectId, viewer: viewerKey(viewer) }, headers);
  return { relay, url, hub, log, get, post, agent, tap };
}

describe("the streamer page data", () => {
  it("is 404 for an unknown streamer and 503 before the agent has ever connected", async () => {
    const { get } = await boot();
    const unknown = await get("/api/s/nobody");
    expect(unknown.status).toBe(404);
    expect(ApiError.parse(await unknown.json()).error).toBe("not_found");
    const offline = await get("/api/s/demo");
    expect(offline.status).toBe(503);
    expect(ApiError.parse(await offline.json())).toMatchObject({ error: "paused", paused: "agent_offline" });
  });

  it("follows the agent: starting, live, effect unavailable, offline", async () => {
    const { get, agent, relay } = await boot();
    const a = await agent();
    expect(a.of("welcome")[0]).toMatchObject({ hubPubkey: HUB_PUBKEY });
    const info = async () => StreamerInfo.parse(await (await get("/api/s/demo")).json());
    expect((await info()).paused).toBe("starting");
    a.send({ type: "status", paused: null, unavailable: ["hat"] });
    await until(() => relay.sessions.get("demo")!.paused === null);
    const live = await info();
    expect(live).toMatchObject({ slug: "demo", name: "Demo", nodePubkey: STREAMER_PUBKEY, paused: null, hubFeeMillionths: 50_000, hub: { pubkey: HUB_PUBKEY, address: "/ip4/127.0.0.1/tcp/8545/ws/p2p/QmHub" } });
    expect(live.effects.map((e) => [e.id, e.available])).toEqual([
      ["wave", true],
      ["hat", false],
    ]);
    await a.close();
    await until(() => relay.sessions.get("demo")!.paused === "agent_offline");
    // The page still has the streamer's name to show.
    expect(await info()).toMatchObject({ name: "Demo", paused: "agent_offline" });
  });
});

describe("agents", () => {
  it("refuses a wrong token, an unknown streamer and a wrong protocol version", async () => {
    const { agent, relay } = await boot();
    for (const over of [{ token: "wrong-token-0123456789" }, { slug: "nobody" }, { v: 2 as never }]) {
      const a = await agent(over, { expectWelcome: false });
      await until(() => a.closed !== null);
      expect(a.of("welcome")).toHaveLength(0);
      expect(a.of("error")).toHaveLength(1);
    }
    expect(relay.sessions.get("demo")!.online).toBe(false);
  });

  it("lets a newer connection replace the older one, and the old one's close doesn't take the streamer offline", async () => {
    const { agent, relay } = await boot();
    const first = await agent();
    const second = await agent();
    await until(() => first.closed !== null);
    expect(first.closed).toEqual({ code: 4000 });
    expect(relay.sessions.get("demo")!.online).toBe(true);
    second.goLive(1);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 1);
    // The same relay process tells both the same boot id.
    expect(second.of("welcome")[0]!.boot).toBe(first.of("welcome")[0]!.boot);
  });
});

describe("the hub's channel to the streamer", () => {
  it("keeps the streamer at 'getting ready' while there is none, and doesn't open one unless told to", async () => {
    const { agent, tap, get, hub, relay } = await boot({}, new FakeHub(), { route: false });
    hub.ready(viewerKey(1));
    const a = await agent();
    a.goLive(2);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 2);
    expect(relay.sessions.get("demo")!.paused).toBe("starting");
    const refused = await tap(1);
    expect(refused.status).toBe(503);
    expect(ApiError.parse(await refused.json())).toMatchObject({ error: "paused", paused: "starting" });
    await until(() => ((relay.health().streamers as Record<string, { hubChannel: string }>).demo!.hubChannel as string) === "none");
    expect(hub.opened).toEqual([]);
    expect(StreamerInfo.parse(await (await get("/api/s/demo")).json()).paused).toBe("starting");
  });

  it("names the hub's p2p address from the config when it is set, for an unannounced hub", async () => {
    const { agent } = await boot({ hub: { p2pAddress: "/dns4/hub.example/tcp/8228/p2p/QmHub" } });
    const a = await agent();
    expect(a.of("welcome")[0]!.hubP2pAddress).toBe("/dns4/hub.example/tcp/8228/p2p/QmHub");
    expect(() => config({ hub: { p2pAddress: "/dns4/hub.example/tcp/8228/ws/p2p/QmHub" } })).toThrow(/multiaddr/);
  });

  it("opens one private one-way channel with the 5% fee once the streamer's node has connected, then takes taps", async () => {
    const { agent, tap, hub, relay } = await boot({ hub: { streamerChannel: { open: true, fundingAmount: "70000000000" } } }, new FakeHub(), { route: false });
    hub.ready(viewerKey(1));
    const a = await agent();
    // The relay tells the agent where the hub is, so the streamer's node can dial it.
    expect(a.of("welcome")[0]!.hubP2pAddress).toBe("/ip4/127.0.0.1/tcp/8545/p2p/QmHub");
    a.goLive(2);
    const health = () => (relay.health().streamers as Record<string, { hubChannel: string }>).demo!.hubChannel;
    await until(() => health() === "not_connected");
    expect(hub.opened).toEqual([]);

    hub.peers.push(STREAMER_PUBKEY);
    await until(() => hub.opened.length === 1, 5000);
    expect(hub.opened[0]).toEqual({ pubkey: STREAMER_PUBKEY, funding_amount: "0x104c533c00", public: false, one_way: true, tlc_fee_proportional_millionths: "0xc350" });
    await until(() => health() === "opening", 5000);
    expect(relay.sessions.get("demo")!.paused).toBe("starting");

    // The streamer's node accepts and the funding tx confirms.
    hub.channels.find((c) => c.pubkey === STREAMER_PUBKEY)!.state = { state_name: "ChannelReady" };
    await until(() => relay.sessions.get("demo")!.paused === null, 5000);
    expect((await tap(1)).status).toBe(200);
    expect(hub.opened).toHaveLength(1);
  });
  it("keeps no channel up for an ended stream, and looks again as soon as the streamer goes live", async () => {
    const { agent, tap, hub, relay } = await boot({ hub: { streamerChannel: { open: true, fundingAmount: "70000000000" } } }, new FakeHub(), { route: false });
    hub.ready(viewerKey(1));
    hub.peers.push(STREAMER_PUBKEY);
    // An agent that restarts after "End stream" says so in its hello: no channel is opened meanwhile.
    const a = await agent({ ended: true });
    for (const e of ["wave", "hat"]) a.send({ type: "invoices", effectId: e, items: invoices(2) });
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 2);
    expect(relay.sessions.get("demo")!.paused).toBe("ended");
    const refused = await tap(1);
    expect(ApiError.parse(await refused.json())).toMatchObject({ error: "paused", paused: "ended" });
    await new Promise((r) => setTimeout(r, 2500)); // past a route check
    expect(hub.opened).toEqual([]);

    // Go live: the route is looked at again (its channels may have closed in a cash-out), and opened.
    a.send({ type: "status", paused: null, unavailable: [] });
    await until(() => hub.opened.length === 1, 5000);
    expect(relay.sessions.get("demo")!.paused).toBe("starting");
    hub.channels.find((c) => c.pubkey === STREAMER_PUBKEY)!.state = { state_name: "ChannelReady" };
    await until(() => relay.sessions.get("demo")!.paused === null, 5000);
    expect((await tap(1)).status).toBe(200);

    // Ended again: taps refused at once; the ready channel is left as it is.
    a.send({ type: "status", paused: "ended", unavailable: [] });
    await until(() => relay.sessions.get("demo")!.paused === "ended");
    expect(relay.sessions.get("demo")!.ended).toBe(true);
    expect(hub.opened).toHaveLength(1);

    // The streamer cashes out (their node closes the channel), then goes live: "getting ready" at once, not a dead route.
    hub.channels.find((c) => c.pubkey === STREAMER_PUBKEY)!.state = { state_name: "Closed" };
    a.send({ type: "status", paused: null, unavailable: [] });
    await until(() => relay.sessions.get("demo")!.paused !== "ended");
    expect(relay.sessions.get("demo")!.paused).toBe("starting");
    await new Promise((r) => setTimeout(r, 2500)); // a route check: still no ready channel
    expect(relay.sessions.get("demo")!.paused).toBe("starting");
  }, 20_000);
});

describe("taps", () => {
  it("hands a viewer with a channel one invoice and tells the agent who got it", async () => {
    const { agent, tap, hub, get, relay } = await boot();
    hub.ready(viewerKey(1));
    const a = await agent();
    a.goLive(2);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 2);
    const res = await tap(1);
    expect(res.status).toBe(200);
    const grant = TapGrant.parse(await res.json());
    expect(grant).toMatchObject({ effectId: "wave", amount: "1000000", fee: "50000" });
    expect(await a.next("handed")).toEqual({ type: "handed", hash: grant.hash, effectId: "wave", viewer: viewerKey(1) });

    const status = async () => TapStatus.parse(await (await get(`/api/taps/${grant.hash}`)).json());
    expect(await status()).toEqual({ state: "handed" });
    a.send({ type: "released", hash: grant.hash, effectId: "wave", reason: "vts_cooldown" });
    await until(() => relay.sessions.get("demo")!.counters.released === 1);
    expect(await status()).toEqual({ state: "released", reason: "vts_cooldown" });
    expect(TapStatus.parse(await (await get(`/api/taps/0x${"9".repeat(64)}`)).json())).toEqual({ state: "unknown" });
    expect((await get("/api/taps/nonsense")).status).toBe(400);
  });

  it("refuses a node that has no channel with the hub, unless the check is off", async () => {
    const { agent, tap, relay } = await boot();
    const a = await agent();
    a.goLive(1);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 1);
    const res = await tap(7);
    expect(res.status).toBe(403);
    expect(ApiError.parse(await res.json()).error).toBe("no_channel");
    expect(a.of("handed")).toHaveLength(0);
    await relay.close();

    const open = await boot({ limits: { requireChannel: false } });
    const b = await open.agent();
    b.goLive(1);
    await until(() => open.relay.sessions.get("demo")!.stats().pools.wave === 1);
    expect((await open.tap(7)).status).toBe(200);
  });

  it("answers 503 rather than hand out invoices blind when the hub's node is down", async () => {
    const { agent, tap, hub, relay } = await boot();
    const a = await agent();
    a.goLive(1);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 1);
    hub.down = true;
    const res = await tap(1);
    expect(res.status).toBe(503);
    expect(ApiError.parse(await res.json()).error).toBe("internal");
  });

  it("rate-limits one viewer without slowing another", async () => {
    const { agent, tap, hub, relay } = await boot({ limits: { tapsPerSecond: 1, tapBurst: 2, maxOpenPerViewer: 50 } });
    hub.ready(viewerKey(1));
    hub.ready(viewerKey(2));
    const a = await agent();
    a.goLive(10);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 10);
    expect((await tap(1)).status).toBe(200);
    expect((await tap(1)).status).toBe(200);
    const limited = await tap(1);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(ApiError.parse(await limited.json())).toMatchObject({ error: "rate_limited" });
    expect((await tap(2)).status).toBe(200);
  });

  it("rate-limits by address too, taking the address from the proxy only when told to trust it", async () => {
    const limits = { ipTapsPerSecond: 0.1, ipTapBurst: 2, requireChannel: false };
    const direct = await boot({ limits });
    const a = await direct.agent();
    a.goLive(10);
    await until(() => direct.relay.sessions.get("demo")!.stats().pools.wave === 10);
    // Without trustProxy the header is ignored: all three come from 127.0.0.1.
    expect((await direct.tap(1, "wave", { "x-forwarded-for": "198.51.100.1" })).status).toBe(200);
    expect((await direct.tap(2, "wave", { "x-forwarded-for": "198.51.100.2" })).status).toBe(200);
    expect((await direct.tap(3, "wave", { "x-forwarded-for": "198.51.100.3" })).status).toBe(429);
    await direct.relay.close();

    const proxied = await boot({ limits, trustProxy: true });
    const b = await proxied.agent();
    b.goLive(10);
    await until(() => proxied.relay.sessions.get("demo")!.stats().pools.wave === 10);
    expect((await proxied.tap(1, "wave", { "x-forwarded-for": "198.51.100.1" })).status).toBe(200);
    expect((await proxied.tap(2, "wave", { "x-forwarded-for": "198.51.100.1, 10.0.0.1" })).status).toBe(200);
    expect((await proxied.tap(3, "wave", { "x-forwarded-for": "198.51.100.1" })).status).toBe(429);
    expect((await proxied.tap(4, "wave", { "x-forwarded-for": "198.51.100.9" })).status).toBe(200);
  });

  it("caps what all viewers together send one streamer, refusing the rest as busy before any invoice is handed out", async () => {
    const { agent, tap, hub, relay, get } = await boot({ limits: { ipTapBurst: 200, ipTapsPerSecond: 100, streamerTapsPerSecond: 0.1, streamerTapBurst: 3 } });
    const a = await agent();
    a.goLive(10);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 10);
    for (let v = 1; v <= 5; v++) hub.ready(viewerKey(v));
    // Three different viewers, each well inside their own limit, use up the streamer's burst.
    for (const v of [1, 2, 3]) expect((await tap(v)).status).toBe(200);
    const busy = await tap(4);
    expect(busy.status).toBe(429);
    const body = ApiError.parse(await busy.json());
    expect(body).toMatchObject({ error: "busy" });
    expect(body.retryAfterMs).toBeGreaterThan(1000);
    // The refused tap took no invoice: three were handed out, seven are still in the pool.
    expect(relay.sessions.get("demo")!.stats().pools.wave).toBe(7);
    const health = (await (await get("/api/health")).json()) as { admission: { streamerTapsRefused: number } };
    expect(health.admission.streamerTapsRefused).toBe(1);
  });

  it("gets a fresh invoice from the agent when the pool is empty", async () => {
    const { agent, tap, hub, relay } = await boot();
    hub.ready(viewerKey(1));
    const a = await agent();
    a.send({ type: "status", paused: null, unavailable: [] });
    await until(() => relay.sessions.get("demo")!.paused === null);
    const pending = tap(1);
    const need = await a.next("need");
    expect(need).toEqual({ type: "need", effectId: "wave", count: 1 });
    a.send({ type: "invoices", effectId: "wave", items: invoices(1) });
    expect((await pending).status).toBe(200);
  });

  it("serves a burst of viewers from a pool the agent keeps topping up, one invoice each", async () => {
    const { agent, tap, hub, relay } = await boot({ limits: { ipTapBurst: 200, ipTapsPerSecond: 100, streamerTapBurst: 100 } });
    const a = await agent();
    a.goLive(2);
    // An agent that behaves like the real one: every `handed` is replaced, every `need` is answered.
    a.ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as { type: string; effectId?: string; count?: number };
      if (m.type === "handed") a.send({ type: "invoices", effectId: m.effectId!, items: invoices(1) });
      if (m.type === "need") a.send({ type: "invoices", effectId: m.effectId!, items: invoices(m.count!) });
    });
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 2);
    for (let v = 1; v <= 40; v++) hub.ready(viewerKey(v));
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => tap(i + 1).then(async (r) => ({ status: r.status, body: (await r.json()) as { hash?: string } }))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(40);
    expect(new Set(results.map((r) => r.body.hash)).size).toBe(40);
  });

  it("lets a viewer abandon an unpaid tap, which frees the slot and tells the agent to cancel it", async () => {
    const { agent, tap, post, hub, relay } = await boot({ limits: { maxOpenPerViewer: 1 } });
    hub.ready(viewerKey(1));
    const a = await agent();
    a.goLive(3);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 3);
    const grant = TapGrant.parse(await (await tap(1)).json());
    expect((await tap(1)).status).toBe(429);
    const res = await post(`/api/taps/${grant.hash}/abandon`, {});
    expect(await res.json()).toEqual({ ok: true });
    expect(await a.next("abandoned")).toEqual({ type: "abandoned", hash: grant.hash });
    expect((await tap(1)).status).toBe(200);
    // Abandoning a hash nobody was handed changes nothing and gives nothing away.
    expect(await (await post(`/api/taps/0x${"7".repeat(64)}/abandon`, {})).json()).toEqual({ ok: true });
    expect(a.of("abandoned")).toHaveLength(1);
  });

  it("rejects malformed requests", async () => {
    const { post, agent, relay } = await boot();
    const a = await agent();
    a.goLive(1);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 1);
    for (const body of ["{not json", { effectId: "wave" }, { effectId: "wave", viewer: "0x1234" }, { effectId: "WAVE!", viewer: viewerKey(1) }, "x".repeat(20_000)]) {
      const res = await post("/api/s/demo/taps", body).catch(() => null);
      // An oversized body may be cut off by the server instead of answered.
      if (res) expect(res.status).toBe(400);
    }
    expect(a.of("handed")).toHaveLength(0);
    expect((await post("/api/s/demo/nothing", {})).status).toBe(404);
  });
});

describe("effects changed live", () => {
  const priced = (n: number, amount: string) => invoices(n).map((i) => ({ ...i, amount }));

  it("shows viewers the new list at once, and never hands out an invoice at a price the viewer didn't see", async () => {
    const { agent, post, get, hub, relay } = await boot();
    hub.ready(viewerKey(1));
    const a = await agent();
    a.goLive(2);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 2);
    // wave costs more now; hat is gone.
    a.send({ type: "effects", effects: [{ ...EFFECTS[0]!, price: "2000000" }] });
    const info = async () => StreamerInfo.parse(await (await get("/api/s/demo")).json());
    await until(() => relay.sessions.get("demo")!.effect("hat") === null);
    expect((await info()).effects).toMatchObject([{ id: "wave", price: "2000000" }]);
    // The pooled invoices were at the old price: gone, not handed out.
    expect(relay.sessions.get("demo")!.stats().pools.wave ?? 0).toBe(0);
    const tap = (body: Record<string, unknown>) => post("/api/s/demo/taps", { viewer: viewerKey(1), ...body });

    const stale = await tap({ effectId: "wave", price: "1000000" });
    expect(stale.status).toBe(409);
    expect(ApiError.parse(await stale.json())).toMatchObject({ error: "price_changed" });
    const gone = await tap({ effectId: "hat", price: EFFECTS[1]!.price });
    expect(gone.status).toBe(404);
    expect(ApiError.parse(await gone.json()).error).toBe("unknown_effect");

    // An invoice made at the old price that reaches the relay after the change is dropped.
    a.send({ type: "invoices", effectId: "wave", items: priced(1, "1000000") });
    a.send({ type: "invoices", effectId: "wave", items: priced(1, "2000000") });
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 1);
    expect(relay.sessions.get("demo")!.counters.stalePriceDropped).toBe(1);
    const ok = await tap({ effectId: "wave", price: "2000000" });
    expect(ok.status).toBe(200);
    expect(TapGrant.parse(await ok.json())).toMatchObject({ effectId: "wave", amount: "2000000" });
  });

  it("shows viewers each effect's limit per viewer, and refuses a viewer past it, saying when theirs comes back", async () => {
    const { agent, get, hub, relay, tap } = await boot();
    hub.ready(viewerKey(1));
    hub.ready(viewerKey(2));
    const a = await agent();
    a.goLive(4);
    a.send({ type: "effects", effects: [{ ...EFFECTS[0]!, viewerLimit: { count: 1, windowMs: 600_000 } }] });
    await until(() => relay.sessions.get("demo")!.effect("wave")?.viewerLimit?.count === 1);
    expect(StreamerInfo.parse(await (await get("/api/s/demo")).json()).effects).toMatchObject([{ id: "wave", viewerLimit: { count: 1, windowMs: 600_000 } }]);
    await until(() => (relay.sessions.get("demo")!.stats().pools.wave ?? 0) >= 2);

    const first = await tap(1);
    expect(first.status).toBe(200);
    const grant = TapGrant.parse(await first.json());
    a.send({ type: "fired", hash: grant.hash, effectId: "wave", at: Date.now() });
    await until(() => relay.sessions.get("demo")!.counters.fired === 1);
    const again = await tap(1);
    expect(again.status).toBe(429);
    const refused = ApiError.parse(await again.json());
    expect(refused.error).toBe("viewer_limit");
    expect(refused.retryAfterMs).toBeGreaterThan(590_000);
    expect(refused.retryAfterMs).toBeLessThanOrEqual(600_000);
    expect((await tap(2)).status).toBe(200); // another viewer has their own
  });

  it("tells a viewer waiting for an invoice that the effect was removed, rather than that the stream is busy", async () => {
    const { agent, post, hub, relay } = await boot();
    hub.ready(viewerKey(1));
    const a = await agent();
    a.send({ type: "status", paused: null, unavailable: [] });
    await until(() => relay.sessions.get("demo")!.paused === null);
    const pending = post("/api/s/demo/taps", { effectId: "hat", viewer: viewerKey(1) });
    expect(await a.next("need")).toMatchObject({ effectId: "hat" });
    a.send({ type: "effects", effects: [EFFECTS[0]!] });
    const res = await pending;
    expect(res.status).toBe(404);
    expect(ApiError.parse(await res.json()).error).toBe("unknown_effect");
    expect(relay.sessions.get("demo")!.counters.starved).toBe(0);
  });

  it("keeps the pool of an effect whose price and name didn't change", async () => {
    const { agent, relay } = await boot();
    const a = await agent();
    a.goLive(2);
    await until(() => relay.sessions.get("demo")!.stats().pools.hat === 2);
    a.send({ type: "effects", effects: [EFFECTS[0]!, { ...EFFECTS[1]!, cooldownMs: 1000, emoji: "🧢" }] });
    await until(() => relay.sessions.get("demo")!.effect("hat")?.emoji === "🧢");
    expect(relay.sessions.get("demo")!.stats().pools).toMatchObject({ wave: 2, hat: 2 });
  });
});

describe("viewers", () => {
  it("registers a node so the hub will accept its channel, and says where the hub is", async () => {
    const { post, relay } = await boot();
    const res = await post("/api/viewers", { pubkey: viewerKey(5) });
    expect(ViewerRegistered.parse(await res.json()).hub).toEqual({ pubkey: HUB_PUBKEY, address: "/ip4/127.0.0.1/tcp/8545/ws/p2p/QmHub" });
    expect(relay.hub.isRegistered(viewerKey(5))).toBe(true);
    expect((await post("/api/viewers", { pubkey: "nope" })).status).toBe(400);
  });

  it("limits how many registrations one address can make", async () => {
    const { post } = await boot({ limits: { registrationsPerMinute: 3 } });
    for (let i = 1; i <= 3; i++) expect((await post("/api/viewers", { pubkey: viewerKey(i) })).status).toBe(200);
    expect((await post("/api/viewers", { pubkey: viewerKey(4) })).status).toBe(429);
  });
});

describe("browsers", () => {
  it("answers CORS preflights and allows only the configured origins", async () => {
    const open = await boot();
    const pre = await fetch(`${open.url}/api/s/demo/taps`, { method: "OPTIONS", headers: { origin: "https://pay.example", "access-control-request-method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    await open.relay.close();

    const strict = await boot({ corsOrigins: ["https://pay.example"] });
    expect((await strict.get("/api/health", { origin: "https://pay.example" })).headers.get("access-control-allow-origin")).toBe("https://pay.example");
    expect((await strict.get("/api/health", { origin: "https://evil.example" })).headers.get("access-control-allow-origin")).toBeNull();
  });

  it("serves the pay page cross-origin isolated, at / and at /s/<slug>, llms.txt as plain text, and nothing outside its folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-pay-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>pay</title>");
    writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
    writeFileSync(join(dir, "proof.html"), "<!doctype html><title>proof</title>");
    writeFileSync(join(dir, "llms.txt"), "# Crowdcue\n");
    const { get, url } = await boot({ payDir: dir });
    const llms = await get("/llms.txt");
    expect(llms.status).toBe(200);
    expect(llms.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await llms.text()).toBe("# Crowdcue\n");
    for (const path of ["/s/demo/goal/gmxri5x80", "/s/demo/goal/g1/"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<title>proof</title>");
    }
    expect((await get("/s/demo/goal/Bad%20Id")).status).toBe(404);
    for (const path of ["/", "/s/demo", "/s/demo/"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<title>pay</title>");
      expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    }
    expect((await get("/assets/app.js")).headers.get("content-type")).toContain("javascript");
    expect((await get("/assets/missing.js")).status).toBe(404);
    // fetch() would normalise the dots away, so ask with a raw path.
    const raw = await new Promise<number>((resolve, reject) => {
      import("node:http").then(({ request }) => {
        const u = new URL(url);
        const req = request({ host: u.hostname, port: u.port, path: "/..%2f..%2f..%2fetc/passwd", method: "GET" }, (r) => {
          r.resume();
          resolve(r.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    });
    expect(raw).toBe(404);
  });

  it("serves the site's home at / when the build has one, and its pages at /how, /streamers and /brand", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-pay-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>pay</title>");
    writeFileSync(join(dir, "home.html"), "<!doctype html><title>home</title>");
    for (const page of ["how", "streamers", "brand", "status", "privacy"]) writeFileSync(join(dir, `${page}.html`), `<!doctype html><title>${page}</title>`);
    const { get } = await boot({ payDir: dir });
    const home = await get("/");
    expect(await home.text()).toContain("<title>home</title>");
    expect(home.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    expect(home.headers.get("content-security-policy")).toContain("default-src 'self'");
    for (const page of ["how", "streamers", "brand", "status", "privacy"]) {
      for (const path of [`/${page}`, `/${page}/`]) {
        const res = await get(path);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain(`<title>${page}</title>`);
      }
    }
    expect(await (await get("/s/demo")).text()).toContain("<title>pay</title>");
    expect((await get("/howto")).status).toBe(404);
  });

  it("keeps content-hashed files cached, revalidates the rest, and sends a compressed copy when there is one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-pay-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>pay</title>");
    writeFileSync(join(dir, "assets", "node-3F2A9C1B.js"), "x".repeat(1000));
    writeFileSync(join(dir, "assets", "node-3F2A9C1B.js.br"), "br-bytes");
    writeFileSync(join(dir, "assets", "node-3F2A9C1B.js.gz"), "gzip-bytes");
    const { url, get } = await boot({ payDir: dir });
    const { request } = await import("node:http");
    // Node's fetch would decompress, so read the raw bytes.
    const raw = (path: string, encoding: string) =>
      new Promise<{ headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
        const u = new URL(url);
        const req = request({ host: u.hostname, port: u.port, path, headers: { "accept-encoding": encoding } }, (r) => {
          let body = "";
          r.on("data", (c) => (body += c));
          r.on("end", () => resolve({ headers: r.headers, body }));
        });
        req.on("error", reject);
        req.end();
      });
    const br = await raw("/assets/node-3F2A9C1B.js", "gzip, deflate, br");
    expect(br.headers).toMatchObject({ "content-encoding": "br", "cache-control": "public, max-age=31536000, immutable", "content-length": "8" });
    expect(br.headers["content-type"]).toContain("javascript");
    expect(br.body).toBe("br-bytes");
    expect((await raw("/assets/node-3F2A9C1B.js", "gzip")).body).toBe("gzip-bytes");
    const plain = await raw("/assets/node-3F2A9C1B.js", "identity");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body).toHaveLength(1000);

    const page = await get("/s/demo");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(page.headers.get("content-security-policy")).toContain("worker-src 'self' blob:");
  });

  it("hands a viewer's browser node its config, with the hub as the bootnode", async () => {
    const none = await boot();
    expect((await none.get("/api/node")).status).toBe(404);
    await none.relay.close();

    const dir = mkdtempSync(join(tmpdir(), "crowdcue-node-"));
    writeFileSync(join(dir, "fiber.yml"), "fiber:\n  chain: dev\n  bootnode_addrs:\n    - ${HUB_ADDRESS}\n");
    writeFileSync(join(dir, "dev.toml"), 'name = "ckb_dev"\n');
    const { get } = await boot({ viewerNode: { chain: "dev", configFile: join(dir, "fiber.yml"), specFile: join(dir, "dev.toml"), ckbRpcUrl: "http://127.0.0.1:8114" } });
    const res = await get("/api/node");
    expect(res.status).toBe(200);
    const node = ViewerNodeConfig.parse(await res.json());
    expect(node).toMatchObject({ chain: "dev", spec: 'name = "ckb_dev"\n', ckbRpcUrl: "http://127.0.0.1:8114" });
    expect(node.config).toContain("- /ip4/127.0.0.1/tcp/8545/ws/p2p/QmHub");
    expect(node.config).not.toContain("HUB_ADDRESS");
  });

  it("reports health with per-streamer pools and whether the hub can reach the streamer", async () => {
    const { get, agent, hub, relay } = await boot();
    const a = await agent();
    a.goLive(2);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 2);
    const health = (await (await get("/api/health")).json()) as { ok: boolean; streamers: Record<string, { online: boolean; pools: Record<string, number>; hubChannel: string | null }> };
    expect(health.ok).toBe(true);
    expect(health.streamers.demo).toMatchObject({ online: true, paused: null, pools: { wave: 2, hat: 2 }, hubChannel: "ready" });
    expect(EFFECTS).toHaveLength(2);
    expect(TOKEN.length).toBeGreaterThanOrEqual(16);
  });

  it("serves the public status: the hub, streamers, channels and totals, with no viewer's keys", async () => {
    const { get, agent, relay } = await boot();
    const a = await agent();
    a.goLive(2);
    await until(() => relay.sessions.get("demo")!.stats().pools.wave === 2);
    const res = await get("/api/status");
    expect(res.status).toBe(200);
    const status = (await res.json()) as { hub: { up: boolean }; streamers: Array<{ slug: string; online: boolean }>; channels: { open: Record<string, number> } | null; totals: { totals: Record<string, number> } };
    expect(status.hub.up).toBe(true);
    expect(status.streamers).toContainEqual({ slug: "demo", name: "Demo", online: true, paused: null });
    expect(status.channels).not.toBeNull();
    expect(status.totals.totals).toBeTypeOf("object");
    // The hub's own key is public; a viewer's or streamer's node key never is.
    expect(JSON.stringify(status.channels)).not.toContain("pubkey");
  });
});
