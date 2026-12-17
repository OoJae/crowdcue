import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityEvent, ApiError, ElsewhereClosed, FundingGrant, SponsoredTap, StreamerInfo, TapGrant, TapStatus, ViewerAccount, ViewerChallenge, ViewerElsewhere, ViewerSession } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { watchToken } from "@crowdcue/keys";
import { type Relay, startRelay } from "../src/index.js";
import { memoryLogger } from "../src/log.js";
import { CKB, EFFECTS, FakeChain, FakeHub, HUB_PUBKEY, STREAMER_PUBKEY, TREASURY_KEY, TestAgent, channel, config, fundingTx, hashOf, person, signIn, until } from "./fakes.js";

let relay: Relay | null = null;
const url_ = () => relay!.url;
const agents: TestAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await relay?.close();
  relay = null;
});

const SPONSOR = { sponsor: { enabled: true } };
const treasuryConfig = (over: Record<string, unknown> = {}) => ({ treasury: { privateKey: TREASURY_KEY, ckbRpcUrl: "http://ckb.test", fundingLockCodeHash: hashOf(0xf1), slots: 2, tickMs: 100_000, ...over } });

async function boot(over: Record<string, unknown> = {}, opts: { hub?: FakeHub; chain?: FakeChain } = {}) {
  const hub = opts.hub ?? new FakeHub();
  if (!opts.hub) hub.route(STREAMER_PUBKEY);
  const log = memoryLogger();
  const chain = opts.chain ?? new FakeChain();
  if (!opts.chain) chain.balances.set(chain.lockOf(TREASURY_KEY).args, 10_000n * CKB);
  relay = await startRelay(config(over), { hub, log, treasuryChain: chain });
  const url = relay.url;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(url + path, { headers });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const live = async () => {
    const a = await TestAgent.connect(url);
    agents.push(a);
    await until(() => relay!.sessions.get("demo")!.routeReady);
    a.goLive(8);
    await until(() => relay!.sessions.get("demo")!.paused === null);
    return a;
  };
  const account = async (auth: Record<string, string>) => ViewerAccount.parse(await (await get("/api/viewers/me", auth)).json());
  const free = (auth: Record<string, string>, effectId = "wave", headers: Record<string, string> = {}) => post("/api/s/demo/sponsored", { effectId }, { ...auth, ...headers });
  /** The hub's payment for the newest free tap ends. */
  const end = (hash: string, status: "Success" | "Failed") => void (hub.payments.get(hash)!.status = status);
  return { relay, url, hub, log, chain, get, post, live, account, free, end };
}

describe("the same wallet on another device", () => {
  /** H's channel with a viewer's node: the viewer opened it, so H accepted it. */
  const theirs = (node: string, n: number, over: Record<string, unknown> = {}) => channel({ pubkey: node, channel_id: hashOf(0xd000 + n), is_acceptor: true, local_balance: "0x0", remote_balance: "0x59682f00", ...over });
  const elsewhere = async (get: (p: string, h?: Record<string, string>) => Promise<Response>, auth: Record<string, string>) => ViewerElsewhere.parse(await (await get("/api/viewers/elsewhere", auth)).json());

  it("lists the channel on the device the viewer signed in from before, and the hub closes it with that device when it is online", async () => {
    const { hub, get, post } = await boot();
    const phone = person(1, 1);
    const laptop = person(1, 2);
    expect((await signIn(url_(), phone, { proveNode: true })).status).toBe(200);
    hub.channels.push(theirs(phone.node, 1));
    const s = await signIn(url_(), laptop, { proveNode: true });
    // From the laptop: the phone's channel, its balance (15 CKB), and whether the phone is there now.
    expect(await elsewhere(get, s.auth)).toEqual({ channels: [{ channelId: hashOf(0xd001), node: phone.node, balance: "1500000000", state: "ready", online: false }], force: false });
    // From the phone itself: nothing elsewhere.
    expect((await elsewhere(get, (await signIn(url_(), phone, { proveNode: true })).auth)).channels).toEqual([]);
    // Offline, with no watchtower to return a forced close: only the phone can close it.
    const refused = await post("/api/viewers/elsewhere/close", { channelId: hashOf(0xd001) }, s.auth);
    expect(refused.status).toBe(409);
    expect(ApiError.parse(await refused.json()).message).toMatch(/open Crowdcue there and withdraw/);
    expect(hub.shutdowns).toEqual([]);
    hub.peers.push(phone.node);
    expect((await elsewhere(get, s.auth)).channels[0]!.online).toBe(true);
    const closed = await post("/api/viewers/elsewhere/close", { channelId: hashOf(0xd001) }, s.auth);
    expect(ElsewhereClosed.parse(await closed.json())).toEqual({ how: "cooperative" });
    expect(hub.shutdowns).toEqual([{ channel_id: hashOf(0xd001), fee_rate: "0x3fc" }]);
    expect((await elsewhere(get, s.auth)).channels[0]!.state).toBe("closing");
    // Asked twice: it is closing already.
    expect((await post("/api/viewers/elsewhere/close", { channelId: hashOf(0xd001) }, s.auth)).status).toBe(409);
    expect(relay!.health().devices).toMatchObject({ coopClosed: 1, refused: 2 });
  });

  it("names the token of a channel in one, so the page shows it in that currency", async () => {
    const { hub, get } = await boot();
    const phone = person(1, 1);
    await signIn(url_(), phone, { proveNode: true });
    const USD = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` };
    hub.channels.push(theirs(phone.node, 1, { remote_balance: `0x${(4_895_000).toString(16)}`, funding_udt_type_script: USD }));
    const s = await signIn(url_(), person(1, 2), { proveNode: true });
    expect((await elsewhere(get, s.auth)).channels).toEqual([{ channelId: hashOf(0xd001), node: phone.node, balance: "4895000", state: "ready", online: false, udt: USD }]);
  });

  it("force-closes an offline device's channel when a watchtower can return the viewer's share, but not while a payment is on it", async () => {
    const { hub, post } = await boot({ watchtower: { url: "wss://watch.example/", secret: "w".repeat(40) } });
    const phone = person(1, 1);
    await signIn(url_(), phone, { proveNode: true });
    const ch = theirs(phone.node, 1, { pending_tlcs: [{ id: "0x1", amount: "0x1", payment_hash: hashOf(1), expiry: "0x1", status: { Inbound: "Committed" } }] });
    hub.channels.push(ch);
    const s = await signIn(url_(), person(1, 2), { proveNode: true });
    const busy = await post("/api/viewers/elsewhere/close", { channelId: hashOf(0xd001) }, s.auth);
    expect(busy.status).toBe(409);
    expect(ApiError.parse(await busy.json()).message).toMatch(/payment/);
    ch.pending_tlcs = [];
    const forced = await post("/api/viewers/elsewhere/close", { channelId: hashOf(0xd001) }, s.auth);
    expect(await forced.json()).toEqual({ how: "force" });
    expect(hub.shutdowns).toEqual([{ channel_id: hashOf(0xd001), force: true }]);
  });

  it("counts a node as the viewer's only if it signed for them: not one named without a proof, or with another node's", async () => {
    const { hub, get, post } = await boot();
    const victim = person(2, 1);
    hub.channels.push(theirs(victim.node, 2));
    hub.peers.push(victim.node);
    // Someone signs in with their own passkey but names the victim's node: no proof, or a proof from their own node.
    const mallory = { ...person(3, 1), node: victim.node };
    expect((await signIn(url_(), mallory)).status).toBe(200);
    expect((await signIn(url_(), mallory, { proveWith: person(3, 1) })).status).toBe(200);
    const s = await signIn(url_(), person(3, 2), { proveNode: true });
    expect((await elsewhere(get, s.auth)).channels).toEqual([]);
    expect((await post("/api/viewers/elsewhere/close", { channelId: hashOf(0xd002) }, s.auth)).status).toBe(404);
    // A node that signed without a proof (an older page) isn't kept either.
    const old = person(4, 1);
    await signIn(url_(), old);
    hub.channels.push(theirs(old.node, 4));
    expect((await elsewhere(get, (await signIn(url_(), person(4, 2), { proveNode: true })).auth)).channels).toEqual([]);
    expect(hub.shutdowns).toEqual([]);
    expect((await get("/api/viewers/elsewhere")).status).toBe(401);
  });
});

describe("signing in", () => {
  it("gives a viewer who signs the nonce a session, and says what they may have", async () => {
    const { url, get } = await boot(SPONSOR);
    const who = person(1);
    const challenge = ViewerChallenge.parse(await (await fetch(`${url}/api/viewers/challenge`, { method: "POST" })).json());
    expect(challenge.hub).toBe(HUB_PUBKEY);
    const s = await signIn(url, who);
    expect(s.status).toBe(200);
    const session = ViewerSession.parse(s.body);
    expect(session.account).toEqual({ lockArgs: who.args, sponsored: { left: 5, perViewer: 5, maxPrice: "100000000" }, funding: null, fundingToken: null, watchtower: null });
    expect(session.hub.pubkey).toBe(HUB_PUBKEY);
    expect(session.expiresAt).toBeGreaterThan(Date.now() + 3600_000);
    expect(ViewerAccount.parse(await (await get("/api/viewers/me", s.auth)).json()).lockArgs).toBe(who.args);
  });

  it("gives each signed-in viewer its own URL at the watch proxy, for the node it signed in with and its own lock", async () => {
    const secret = "w".repeat(40);
    const { get } = await boot({ watchtower: { url: "wss://watch.example/", secret } });
    const who = person(1);
    const s = await signIn(url_(), who);
    const token = watchToken(secret, who.node, who.args);
    const path = `${who.node}/${who.args.slice(2)}/${token}`;
    expect(ViewerSession.parse(s.body).account.watchtower).toEqual({ url: `wss://watch.example/w/${path}`, health: `https://watch.example/health/${path}` });
    expect(ViewerAccount.parse(await (await get("/api/viewers/me", s.auth)).json()).watchtower?.url).toContain(token);
    // Another viewer's URL is another token.
    expect(ViewerSession.parse((await signIn(url_(), person(2))).body).account.watchtower?.url).not.toContain(token);
  });

  it("refuses a signature from another key, a made-up nonce, and a missing or altered token", async () => {
    const { url, get, post } = await boot(SPONSOR);
    const who = person(1);
    const wrongKey = await signIn(url, who, { signWith: person(2) });
    expect(wrongKey.status).toBe(401);
    expect(ApiError.parse(wrongKey.body).error).toBe("unauthorized");

    const forged = await post("/api/viewers/session", { nonce: "abcdefghijklmnop.qrstuvwx.yz0123456789", ckbPubkey: who.ckbPubkey, nodePubkey: who.node, signature: `0x${"11".repeat(64)}` });
    expect(forged.status).toBe(401);

    const good = await signIn(url, who);
    for (const headers of [{}, { authorization: "Bearer nonsense" }, { authorization: `${good.auth.authorization}x` }, { authorization: good.auth.authorization!.replace(who.args, person(2).args) }]) {
      expect((await get("/api/viewers/me", headers as Record<string, string>)).status).toBe(401);
    }
  });

  it("stops a passkey that now derives other keys than the first time", async () => {
    const { url, log } = await boot(SPONSOR);
    const first = person(1);
    expect((await signIn(url, first)).status).toBe(200);
    // The same passkey on a device that didn't get its PRF secret: same credential, different keys.
    const moved = await signIn(url, person(2), { credential: first.credential });
    expect(moved.status).toBe(409);
    expect(ApiError.parse(moved.body).error).toBe("keys_changed");
    expect(log.lines.some((l) => l.msg.includes("different keys"))).toBe(true);
    // The first device still works, and a wallet without a passkey is never checked this way.
    expect((await signIn(url, first)).status).toBe(200);
    expect((await signIn(url, person(3), { credential: null })).status).toBe(200);
  });

  it("limits sign-ins per IP address", async () => {
    const { url } = await boot({ ...SPONSOR, limits: { sessionsPerMinute: 4 } });
    expect((await signIn(url, person(1))).status).toBe(200);
    expect((await signIn(url, person(2))).status).toBe(200);
    const third = await fetch(`${url}/api/viewers/challenge`, { method: "POST" });
    expect(third.status).toBe(429);
    expect(ApiError.parse(await third.json())).toMatchObject({ error: "rate_limited" });
  });
});

describe("free taps", () => {
  it("tells the pay page about them before anyone signs in", async () => {
    const on = await boot(SPONSOR);
    await on.live();
    expect(StreamerInfo.parse(await (await on.get("/api/s/demo")).json()).sponsored).toEqual({ perViewer: 5, maxPrice: "100000000" });
    await agents.splice(0)[0]!.close();
    await relay!.close();
    const off = await boot();
    await off.live();
    expect(StreamerInfo.parse(await (await off.get("/api/s/demo")).json()).sponsored).toBeUndefined();
  });

  it("has the hub pay the streamer's invoice, and uses the free tap up when the effect fires", async () => {
    const { url, hub, live, free, account, end, get } = await boot(SPONSOR);
    const agent = await live();
    const who = person(1);
    const { auth } = await signIn(url, who);
    const res = await free(auth);
    expect(res.status).toBe(200);
    const tap = SponsoredTap.parse(await res.json());
    expect(tap).toMatchObject({ effectId: "wave", amount: "1000000" });
    // The hub's own node was asked to pay exactly the invoice the agent pooled, and the agent heard who it is for.
    expect(hub.sent).toHaveLength(1);
    expect(agent.of("handed").at(-1)).toMatchObject({ hash: tap.hash, viewer: who.node });
    // In flight: set aside, so it can't be started twice.
    expect((await account(auth)).sponsored?.left).toBe(4);
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json()).state).toBe("handed");

    agent.send({ type: "fired", hash: tap.hash, effectId: "wave", at: Date.now() });
    end(tap.hash, "Success");
    await until(() => relay!.sponsor.counters.fired === 1);
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json()).state).toBe("fired");
    expect((await account(auth)).sponsored?.left).toBe(4);
    expect(relay!.store.viewer(who.args)?.sponsoredFired).toBe(1);
  });

  it("gives the free tap back when the effect didn't fire", async () => {
    const { url, live, free, account, end, get } = await boot(SPONSOR);
    const agent = await live();
    const { auth } = await signIn(url, person(1));
    const tap = SponsoredTap.parse(await (await free(auth)).json());
    agent.send({ type: "released", hash: tap.hash, effectId: "wave", reason: "vts_queue_full" });
    end(tap.hash, "Failed");
    await until(() => relay!.sponsor.counters.notFired === 1 && relay!.sponsor.stats().inFlight === 0, 4000);
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json())).toEqual({ state: "released", reason: "vts_queue_full" });
    expect((await account(auth)).sponsored?.left).toBe(5);
  });

  it("says so when the hub's payment never reached the streamer, and cancels the invoice", async () => {
    const { url, live, free, account, end, get } = await boot(SPONSOR);
    const agent = await live();
    const { auth } = await signIn(url, person(1));
    const tap = SponsoredTap.parse(await (await free(auth)).json());
    end(tap.hash, "Failed");
    await until(() => relay!.sponsor.stats().inFlight === 0, 4000);
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json())).toEqual({ state: "released", reason: "sponsor_unpaid" });
    expect(agent.of("abandoned").map((m) => m.hash)).toContain(tap.hash);
    expect((await account(auth)).sponsored?.left).toBe(5);
  });

  it("answers with an error and keeps the free tap when the hub can't send at all", async () => {
    const { url, hub, live, free, account } = await boot(SPONSOR);
    const agent = await live();
    const { auth } = await signIn(url, person(1));
    hub.failSend = "Failed to build route, PathFind error: no path found";
    const res = await free(auth);
    expect(res.status).toBe(503);
    expect(ApiError.parse(await res.json()).error).toBe("internal");
    await until(() => agent.of("abandoned").length === 1);
    expect((await account(auth)).sponsored?.left).toBe(5);
    expect(relay!.sponsor.stats().inFlight).toBe(0);
  });

  it("answers before a slow hub takes the payment, and the tap's status still says it fired", async () => {
    const { url, hub, live, free, account, end, get } = await boot({ sponsor: { enabled: true, answerWithinMs: 50 } });
    const agent = await live();
    const who = person(1);
    const { auth } = await signIn(url, who);
    let open!: () => void;
    hub.sendGate = new Promise((r) => (open = r));
    const asked = Date.now();
    const res = await free(auth);
    expect(res.status).toBe(200);
    expect(Date.now() - asked).toBeLessThan(2000);
    const tap = SponsoredTap.parse(await res.json());
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json()).state).toBe("handed");
    expect((await account(auth)).sponsored?.left).toBe(4);

    open();
    await until(() => hub.payments.has(tap.hash));
    agent.send({ type: "fired", hash: tap.hash, effectId: "wave", at: Date.now() });
    end(tap.hash, "Success");
    await until(() => relay!.sponsor.counters.fired === 1);
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json()).state).toBe("fired");
    expect(relay!.store.viewer(who.args)?.sponsoredFired).toBe(1);
  });

  it("a slow hub that then says no: the tap ends not charged, and the free tap comes back", async () => {
    const { url, hub, live, free, account, get } = await boot({ sponsor: { enabled: true, answerWithinMs: 50 } });
    const agent = await live();
    const { auth } = await signIn(url, person(1));
    let open!: () => void;
    hub.sendGate = new Promise((r) => (open = r));
    hub.failSend = "Failed to build route, PathFind error: no path found";
    const res = await free(auth);
    expect(res.status).toBe(200);
    const tap = SponsoredTap.parse(await res.json());

    open();
    await until(() => relay!.sponsor.stats().inFlight === 0);
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json())).toEqual({ state: "released", reason: "sponsor_unpaid" });
    expect(agent.of("abandoned").map((m) => m.hash)).toContain(tap.hash);
    expect((await account(auth)).sponsored?.left).toBe(5);
    expect(relay!.sponsor.counters.sendFailed).toBe(1);
  });

  it("follows a payment the hub never answered for, rather than calling it unsent", async () => {
    const { url, hub, live, free, end, get } = await boot(SPONSOR);
    const agent = await live();
    const { auth } = await signIn(url, person(1));
    // The node took the payment but the call timed out, and it can't be asked either just now.
    hub.sendUnanswered = true;
    hub.getUnanswered = true;
    const res = await free(auth);
    expect(res.status).toBe(200);
    const tap = SponsoredTap.parse(await res.json());
    expect(relay!.sponsor.counters.sendFailed).toBe(0);

    hub.getUnanswered = false;
    agent.send({ type: "fired", hash: tap.hash, effectId: "wave", at: Date.now() });
    end(tap.hash, "Success");
    await until(() => relay!.sponsor.counters.fired === 1);
    expect(TapStatus.parse(await (await get(`/api/taps/${tap.hash}`)).json()).state).toBe("fired");
  });

  it("stops at the viewer's allowance, counting taps still in flight", async () => {
    const { url, live, free, account, end, hub } = await boot({ sponsor: { enabled: true, tapsPerViewer: 2 }, limits: { tapsPerSecond: 100, tapBurst: 100 } });
    await live();
    const { auth } = await signIn(url, person(1));
    // Three at once with two allowed: the third is refused while the first two are in flight.
    const three = await Promise.all([free(auth), free(auth), free(auth)]);
    expect(three.map((r) => r.status).sort()).toEqual([200, 200, 403]);
    const refused = three.find((r) => r.status === 403)!;
    expect(ApiError.parse(await refused.json()).error).toBe("no_free_taps");
    for (const hash of hub.payments.keys()) end(hash, "Success");
    await until(() => relay!.sponsor.counters.fired === 2);
    expect((await account(auth)).sponsored?.left).toBe(0);
    expect((await free(auth)).status).toBe(403);
    // Another viewer has their own.
    const other = await signIn(url, person(2));
    expect((await account(other.auth)).sponsored?.left).toBe(2);
  });

  it("needs a session, an effect that exists, and a price a free tap covers", async () => {
    const { url, live, free } = await boot({ sponsor: { enabled: true, maxPrice: "2000000" } });
    await live();
    expect((await free({})).status).toBe(401);
    const { auth } = await signIn(url, person(1));
    const unknown = await free(auth, "nope");
    expect(unknown.status).toBe(404);
    expect(ApiError.parse(await unknown.json()).error).toBe("unknown_effect");
    const dear = await free(auth, "hat");
    expect(dear.status).toBe(403);
    expect(ApiError.parse(await dear.json()).error).toBe("too_expensive");
  });

  it("never pays for a message or a song: a free tap can't carry one", async () => {
    const { url, free } = await boot({ sponsor: { enabled: true, maxPrice: "2000000" } });
    const song = { id: "song", name: "Song", price: "1000000", cooldownMs: 0, request: { review: false, reviewMs: 60_000, turnMs: 1_800_000, tracks: [{ id: "rain", title: "Rain" }] } };
    const a = await TestAgent.connect(url, { effects: [...EFFECTS, song, { id: "say", name: "Say", price: "1000000", cooldownMs: 0, message: { maxChars: 150, review: true, reviewMs: 60_000, turnMs: 600_000 } }] });
    agents.push(a);
    await until(() => relay!.sessions.get("demo")!.routeReady);
    a.goLive(2);
    await until(() => relay!.sessions.get("demo")!.paused === null);
    const { auth } = await signIn(url, person(1));
    const r = await free(auth, "say");
    expect(r.status).toBe(409);
    expect(ApiError.parse(await r.json())).toMatchObject({ error: "unavailable", message: "a free tap can't carry a message" });
    const r2 = await free(auth, "song");
    expect(r2.status).toBe(409);
    expect(ApiError.parse(await r2.json())).toMatchObject({ error: "unavailable", message: "a free tap can't request a song" });
    expect(a.of("handed")).toHaveLength(0);
  });

  it("is off unless the operator turned it on", async () => {
    const { url, live, free } = await boot();
    await live();
    const s = await signIn(url, person(1));
    expect(ViewerSession.parse(s.body).account.sponsored).toBeNull();
    expect((await free(s.auth)).status).toBe(404);
  });

  it("limits free taps per IP address per day", async () => {
    const { url, live, free, end, hub } = await boot({ sponsor: { enabled: true, perIpPerDay: 1 }, trustProxy: true, limits: { tapsPerSecond: 100, tapBurst: 100 } });
    await live();
    const a = await signIn(url, person(1), { headers: { "x-forwarded-for": "203.0.113.7" } });
    const first = await free(a.auth, "wave", { "x-forwarded-for": "203.0.113.7" });
    expect(first.status).toBe(200);
    for (const hash of hub.payments.keys()) end(hash, "Success");
    await until(() => relay!.sponsor.counters.fired === 1);
    // A second viewer behind the same address is over the address's limit; one elsewhere is not.
    const b = await signIn(url, person(2), { headers: { "x-forwarded-for": "203.0.113.7" } });
    const second = await free(b.auth, "wave", { "x-forwarded-for": "203.0.113.7" });
    expect(second.status).toBe(429);
    expect(ApiError.parse(await second.json()).error).toBe("sponsor_limit");
    expect((await free(b.auth, "wave", { "x-forwarded-for": "198.51.100.9" })).status).toBe(200);
  });

  it("remembers used free taps, and keeps sessions good, across a restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "crowdcue-relay-"));
    const first = await boot({ ...SPONSOR, dataDir });
    await first.live();
    const who = person(1);
    const { auth } = await signIn(first.url, who);
    const tap = SponsoredTap.parse(await (await first.free(auth)).json());
    first.end(tap.hash, "Success");
    await until(() => relay!.sponsor.counters.fired === 1);
    await agents.splice(0)[0]!.close();
    await relay!.close();

    const second = await boot({ ...SPONSOR, dataDir });
    // The token from before the restart still names the viewer: the secret is kept beside the state.
    expect((await second.account(auth)).sponsored?.left).toBe(4);
    expect(relay!.store.viewer(who.args)?.sponsoredFired).toBe(1);
  });
});

describe("funded channels over HTTP", () => {
  it("reserves a slot, signs the viewer's funding transaction, and marks the viewer funded once it confirms", async () => {
    const { url, post, hub, chain, account } = await boot(treasuryConfig());
    await relay!.treasury!.tick();
    chain.commit();
    await relay!.treasury!.tick();
    const who = person(1);
    const s = await signIn(url, who);
    expect(ViewerSession.parse(s.body).account.funding).toEqual({ state: "available", amount: (300n * CKB).toString(), expectedMs: 100_000 });

    const g = FundingGrant.parse(await (await post("/api/viewers/funding", {}, s.auth)).json());
    expect(g.fundingAmount).toBe((300n * CKB).toString());
    // The hub will now accept a channel from this node.
    expect(relay!.hub.isRegistered(who.node)).toBe(true);

    // The viewer's node opened the channel; the hub has accepted it and is building the transaction.
    hub.channels.push(channel({ pubkey: who.node, channel_id: hashOf(0x51), state: { state_name: "CollaboratingFundingTx" } }));
    const tx = fundingTx(g.fundingLock, 1);
    const signed = await post(`/api/viewers/funding/${g.id}/sign`, { channelId: hashOf(0x51), tx }, s.auth);
    expect(signed.status).toBe(200);
    expect(((await signed.json()) as any).tx.witnesses).toEqual([`signed:${chain.slotKey(0)}`]);
    expect((await account(s.auth)).funding?.state).toBe("busy");

    chain.broadcast(tx);
    chain.commit();
    await relay!.treasury!.tick();
    expect((await account(s.auth)).funding?.state).toBe("used");
    const again = await post("/api/viewers/funding", {}, s.auth);
    expect(again.status).toBe(403);
    expect(ApiError.parse(await again.json()).error).toBe("funding_used");
  });

  it("refuses to sign without a session, for a channel the hub hasn't accepted, or a transaction that fails the checks", async () => {
    const { url, post, hub, chain } = await boot(treasuryConfig());
    await relay!.treasury!.tick();
    chain.commit();
    await relay!.treasury!.tick();
    const who = person(1);
    const s = await signIn(url, who);
    expect((await post("/api/viewers/funding", {})).status).toBe(401);
    const g = FundingGrant.parse(await (await post("/api/viewers/funding", {}, s.auth)).json());
    const tx = fundingTx(g.fundingLock, 1);

    // The hub lists the channel, but hasn't accepted it yet.
    hub.channels.push(channel({ pubkey: who.node, channel_id: hashOf(0x51), state: { state_name: "NegotiatingFunding" } }));
    const early = await post(`/api/viewers/funding/${g.id}/sign`, { channelId: hashOf(0x51), tx }, s.auth);
    expect(early.status).toBe(409);
    hub.channels.at(-1)!.state = { state_name: "CollaboratingFundingTx" };

    const greedy = await post(`/api/viewers/funding/${g.id}/sign`, { channelId: hashOf(0x51), tx: fundingTx(g.fundingLock, 2, { spend: 900n * CKB }) }, s.auth);
    expect(greedy.status).toBe(422);
    expect(ApiError.parse(await greedy.json())).toMatchObject({ error: "funding_refused", message: expect.stringContaining("exceeds cap") });
    expect((await post(`/api/viewers/funding/${g.id}/sign`, { channelId: hashOf(0x51), tx: { inputs: [], outputs: [] } }, s.auth)).status).toBe(400);
    expect(chain.signedWith).toHaveLength(0);
    expect((await post(`/api/viewers/funding/${g.id}/sign`, { channelId: hashOf(0x51), tx }, s.auth)).status).toBe(200);
  });

  it("funds a channel in the token when the viewer asks for one, beside the CKB offer", async () => {
    const usd = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` } as const;
    const chain = new FakeChain();
    chain.balances.set(chain.lockOf(TREASURY_KEY).args, 10_000n * CKB);
    chain.tokens.set(chain.lockOf(TREASURY_KEY).args, 1000_000_000n);
    const { url, post, hub, account } = await boot(treasuryConfig({ udt: { script: usd, cellDep: { txHash: hashOf(0xd0), index: 0 }, slots: 1 } }), { chain });
    await relay!.treasury!.tick();
    chain.commit();
    await relay!.treasury!.tick();
    const who = person(1);
    const s = await signIn(url, who);
    const offer = ViewerSession.parse(s.body).account;
    expect(offer.funding?.state).toBe("available");
    expect(offer.fundingToken).toEqual({ state: "available", amount: "20000000", expectedMs: 100_000, udt: usd });

    const g = FundingGrant.parse(await (await post("/api/viewers/funding", { asset: "udt" }, s.auth)).json());
    expect(g).toMatchObject({ fundingAmount: "20000000", udt: usd });
    hub.channels.push(channel({ pubkey: who.node, channel_id: hashOf(0x52), state: { state_name: "CollaboratingFundingTx" }, funding_udt_type_script: usd }));
    const tx = fundingTx(g.fundingLock, 1, { spend: 182n * CKB, udt: 20_000_000n });
    expect((await post(`/api/viewers/funding/${g.id}/sign`, { channelId: hashOf(0x52), tx }, s.auth)).status).toBe(200);
    chain.broadcast(tx);
    chain.commit();
    await relay!.treasury!.tick();
    const after = await account(s.auth);
    expect(after.fundingToken?.state).toBe("used");
    expect(after.funding?.state).toBe("available");
    expect((await post("/api/viewers/funding", { asset: "gold" }, s.auth)).status).toBe(400);
  });

  it("answers 404 when this relay has no treasury", async () => {
    const { url, post } = await boot(SPONSOR);
    const s = await signIn(url, person(1));
    expect((await post("/api/viewers/funding", {}, s.auth)).status).toBe(404);
  });
});

describe("a streamer's start-up grant", () => {
  it("goes to the wallet the agent names on its first connect, and the agent is told when it's sent, on chain, and on every connect after", async () => {
    const { url, chain } = await boot(treasuryConfig({ streamerGrant: (270n * CKB).toString(), tickMs: 200 }));
    // The slots' first top-up goes out at start; the grant goes in the treasury's next transaction.
    await until(() => chain.paid.length === 1);
    chain.commit();
    const wallet = { code_hash: hashOf(0x5ec), hash_type: "type" as const, args: `0x${"ab".repeat(20)}` as `0x${string}` };
    const a = await TestAgent.connect(url, { wallet });
    agents.push(a);
    const sent = await a.next("grant");
    expect(sent).toMatchObject({ type: "grant", amount: (270n * CKB).toString(), state: "sent" });
    expect(chain.paid.flatMap((p) => p.outputs).filter((o) => o.lock.args === wallet.args)).toEqual([{ lock: wallet, capacity: 270n * CKB }]);
    chain.commit();
    await until(() => a.of("grant").some((m) => m.state === "done"), 3000);
    expect(a.of("grant").at(-1)).toMatchObject({ txHash: sent.txHash, state: "done" });
    await a.close();
    // Connected again (a restart): told, not paid again.
    const b = await TestAgent.connect(url, { wallet });
    agents.push(b);
    expect(await b.next("grant")).toEqual({ type: "grant", amount: (270n * CKB).toString(), txHash: sent.txHash, state: "done" });
    expect(chain.paid.flatMap((p) => p.outputs).filter((o) => o.lock.args === wallet.args)).toHaveLength(1);
    expect((relay!.health().treasury as { streamerGrants: number }).streamerGrants).toBe(1);
  });
});

describe("the overlay's link", () => {
  it("tells the agent where this streamer's pay page is", async () => {
    const local = await boot();
    const a = await local.live();
    expect(a.of("welcome")[0]?.payUrl).toBe(`http://localhost:${relay!.port}/s/demo`);
    expect(relay!.publicUrl).toBe(`http://localhost:${relay!.port}`);
    await agents.splice(0)[0]!.close();
    await relay!.close();

    const hosted = await boot({ publicUrl: "https://pay.example/" });
    const b = await hosted.live();
    expect(b.of("welcome")[0]?.payUrl).toBe("https://pay.example/s/demo");
  });
});

describe("the pilot's activity record", () => {
  const PILOT_TOKEN = "pilot-token-for-the-tests-0123456789";

  it("keeps the stream going live, a visit, a sign-in, and a free and a paid tap under one pseudonym, and hands it only to the operator's token", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "relay-activity-"));
    const { url, hub, live, free, end, get, post } = await boot({ ...SPONSOR, dataDir, pilot: { token: PILOT_TOKEN } });
    const agent = await live();
    const who = person(1);
    const { auth } = await signIn(url, who, { proveNode: true });
    expect((await get("/api/s/demo")).status).toBe(200);
    expect((await get("/api/s/demo")).status).toBe(200);

    const tap = SponsoredTap.parse(await (await free(auth)).json());
    agent.send({ type: "fired", hash: tap.hash, effectId: "wave", at: Date.now() });
    end(tap.hash, "Success");
    await until(() => relay!.sponsor.counters.fired === 1);

    hub.ready(who.node);
    const res = await post("/api/s/demo/taps", { effectId: "wave", viewer: who.node }, auth);
    expect(res.status).toBe(200);
    const grant = TapGrant.parse(await res.json());
    agent.send({ type: "released", hash: grant.hash, effectId: "wave", reason: "vts_cooldown" });
    await until(() => relay!.sessions.get("demo")!.counters.released === 1);

    expect((await get("/api/pilot/activity")).status).toBe(401);
    expect((await get("/api/pilot/activity", { authorization: "Bearer not-the-token-not-the-token-not" })).status).toBe(401);
    const got = await get("/api/pilot/activity", { authorization: `Bearer ${PILOT_TOKEN}` });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("application/x-ndjson");
    const text = await got.text();
    const events = text.trim().split("\n").map((l) => ActivityEvent.parse(JSON.parse(l)));
    expect(events.map((e) => e.e)).toEqual(["start", "live", "signin", "visit", "tap", "tap"]);
    expect(events[1]).toMatchObject({ slug: "demo", live: true, symbol: "CKB", decimals: 8 });
    const taps = events.filter((e): e is Extract<ActivityEvent, { e: "tap" }> => e.e === "tap");
    expect(taps.map((t) => [t.paid, t.state, t.reason ?? null])).toEqual([
      [false, "fired", null],
      [true, "released", "vts_cooldown"],
    ]);
    const signin = events.find((e): e is Extract<ActivityEvent, { e: "signin" }> => e.e === "signin")!;
    expect(new Set(taps.map((t) => t.who))).toEqual(new Set([signin.who]));
    // Pseudonymous: neither the viewer's lock args nor their node's key is in it.
    expect(text).not.toContain(who.args.slice(2));
    expect(text).not.toContain(who.node.slice(4));
  });

  it("has no route to it without a token in the config", async () => {
    const { get } = await boot({ dataDir: mkdtempSync(join(tmpdir(), "relay-activity-")) });
    expect((await get("/api/pilot/activity", { authorization: `Bearer ${PILOT_TOKEN}` })).status).toBe(404);
  });
});
