import { generateKeyPairSync } from "node:crypto";
import { KickChat } from "@crowdcue/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { type Relay, startRelay } from "../src/index.js";
import { KickApp, type KickView } from "../src/kick.js";
import { memoryLogger } from "../src/log.js";
import { RelayStore } from "../src/store.js";
import { FakeKick } from "./fake-kick.js";
import { FakeHub, STREAMER_PUBKEY, TOKEN, TestAgent, config, until } from "./fakes.js";

const OTHER_TOKEN = "other-token-0123456789";

describe("Kick chat through the relay", () => {
  let kick: FakeKick;
  let relay: Relay | null = null;
  const agents: TestAgent[] = [];
  beforeEach(async () => {
    kick = await new FakeKick().start();
  });
  afterEach(async () => {
    for (const a of agents.splice(0)) await a.close();
    await relay?.close();
    relay = null;
    await kick.stop();
  });

  async function boot(over: { kick?: boolean } = {}) {
    const hub = new FakeHub();
    hub.route(STREAMER_PUBKEY);
    relay = await startRelay(
      config({
        streamers: [
          { slug: "demo", token: TOKEN },
          { slug: "other", token: OTHER_TOKEN },
        ],
        ...(over.kick === false ? {} : { kick: { clientId: kick.clientId, clientSecret: kick.clientSecret, authUrl: kick.url, apiUrl: `${kick.url}/public/v1`, retryMs: 1000 } }),
      }),
      { hub, log: memoryLogger() },
    );
    kick.webhookUrl = `${relay.url}/kick/webhook`;
    const a = await TestAgent.connect(relay.url);
    agents.push(a);
    return { relay, a };
  }
  /** The next `kick` message after `from` that passes `test`. */
  const kickState = async (a: TestAgent, test: (k: KickView) => boolean, from = 0): Promise<KickView> => {
    await until(() => a.of("kick").slice(from).some(test), 3000);
    const { type: _, ...view } = a.of("kick").slice(from).find(test)!;
    return view;
  };
  /** Connects the agent's streamer to Kick, as the streamer would in their studio and on Kick's page. */
  async function connect(a: TestAgent) {
    const from = a.of("kick").length;
    a.send({ type: "kick_connect" });
    const authorizing = await kickState(a, (k) => k.state === "authorizing", from);
    const page = await kick.authorize(authorizing.authorize!.url);
    const listening = await kickState(a, (k) => k.state === "listening", from);
    return { authorizing, page, listening };
  }
  let replies = 0;
  const reply = async (a: TestAgent, text: string, replyTo?: string) => {
    const id = `r${++replies}`;
    a.send({ type: "chat_reply", id, platform: "kick", text, ...(replyTo ? { replyTo } : {}) });
    await until(() => a.of("chat_sent").some((m) => m.id === id), 3000);
    return a.of("chat_sent").find((m) => m.id === id)!.sent;
  };

  it("tells the agent Kick isn't offered when the relay has no Kick app, and refuses replies", async () => {
    const { a, relay } = await boot({ kick: false });
    expect(KickChat.parse(await a.next("kick"))).toEqual({ type: "kick", state: "unavailable", account: null, authorize: null, problem: null });
    a.send({ type: "kick_connect" });
    await until(() => a.of("kick").length === 2);
    expect(a.of("kick")[1]!.state).toBe("unavailable");
    expect(await reply(a, "@Ann hi")).toBe(false);
    expect((await fetch(`${relay.url}/kick/webhook`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${relay.url}/kick/callback?state=x&code=y`)).status).toBe(404);
  });

  it("connects a streamer through Kick's sign-in with PKCE, subscribes to their own chat, and says so", async () => {
    const { a, relay } = await boot();
    expect(KickChat.parse(await a.next("kick"))).toMatchObject({ state: "off", account: null });
    const { authorizing, page, listening } = await connect(a);
    const link = new URL(authorizing.authorize!.url);
    expect(link.origin + link.pathname).toBe(`${kick.url}/oauth/authorize`);
    expect(Object.fromEntries(link.searchParams)).toMatchObject({ response_type: "code", client_id: kick.clientId, redirect_uri: `${relay.publicUrl}/kick/callback`, scope: "user:read chat:write events:subscribe", code_challenge_method: "S256" });
    expect(link.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(link.searchParams.get("state")).toMatch(/^[\w-]{32}$/);
    expect(authorizing.authorize!.expiresAt).toBeGreaterThan(Date.now() + 9 * 60_000);
    // The page after Kick's says so, loads nothing, and never passes the sign-in code on.
    expect(page.status).toBe(200);
    expect(page.html).toContain("Kick is connected");
    expect(page.html).toContain("NovaOnKick");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(listening).toEqual({ state: "listening", account: "NovaOnKick", authorize: null, problem: null });
    expect([...kick.subscriptions.values()]).toEqual([{ broadcaster_user_id: 4242, event: "chat.message.sent" }]);
    expect(relay.store.kickAccount("demo")).toMatchObject({ userId: 4242, name: "NovaOnKick", subscriptionId: [...kick.subscriptions.keys()][0] });
    // Health counts accounts; it names nobody and holds no token.
    const health = JSON.stringify(relay.health());
    expect(relay.health().kick).toMatchObject({ accounts: 1, listening: 1 });
    expect(health).not.toContain("NovaOnKick");
    expect(health).not.toContain(relay.store.kickAccount("demo")!.access);
    // A link works once.
    const again = await fetch(`${relay.publicUrl}/kick/callback?state=${link.searchParams.get("state")}&code=x`);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("That link ran out");
    // The agent reconnecting is told again.
    await a.close();
    const b = await TestAgent.connect(relay.url);
    agents.push(b);
    expect((await b.next("kick")).state).toBe("listening");
  });

  it("passes chat from the streamer's own channel to their agent, only if Kick signed it, once, and not late", async () => {
    const { a } = await boot();
    await connect(a);
    expect(await kick.chat("!cue")).toBe(200);
    await until(() => a.of("chat_message").length === 1);
    const first = a.of("chat_message")[0]!;
    expect(first).toMatchObject({ type: "chat_message", platform: "kick", chatter: "77", name: "Ann", text: "!cue" });
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);

    expect(await kick.chat("!cue FAKE", { tamper: true })).toBe(403);
    const forger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect(await kick.chat("!cue FAKE", { signWith: forger })).toBe(403);
    const dup = kick.delivery("!cue AAAA");
    const post = () => fetch(kick.webhookUrl, { method: "POST", headers: dup.headers, body: dup.body }).then((r) => r.status);
    expect(await post()).toBe(200);
    expect(await post()).toBe(200);
    expect(await kick.chat("!cue OLD1", { timestamp: new Date(Date.now() - 11 * 60_000).toISOString() })).toBe(200);
    expect(await kick.chat("followed", { type: "channel.followed" })).toBe(200);
    expect((await fetch(kick.webhookUrl, { method: "POST", body: dup.body })).status).toBe(400);
    await new Promise((r) => setTimeout(r, 100));
    expect(a.of("chat_message").map((m) => m.text)).toEqual(["!cue", "!cue AAAA"]);
    expect(relay!.health().kick).toMatchObject({ messages: 2, badSignatures: 2, duplicates: 1, stale: 1 });
    // A forger's many tries don't make the relay fetch Kick's key each time.
    for (let i = 0; i < 5; i++) await kick.chat("!cue FAKE", { signWith: forger });
    expect(kick.publicKeyFetches).toBeLessThanOrEqual(2);
  });

  it("posts the agent's replies in the streamer's chat as the streamer, answering the message when it can", async () => {
    const { a } = await boot();
    await connect(a);
    const to = "0d7f6b0e-1f62-4b8e-9d8b-3f1a2c4d5e6f";
    expect(await reply(a, "@Ann you're linked: your taps now show as Ann.", to)).toBe(true);
    expect(await reply(a, "@Bob hi", "not-a-uuid")).toBe(true);
    expect(kick.posted.map(({ token: _, ...p }) => p)).toEqual([
      { type: "user", content: "@Ann you're linked: your taps now show as Ann.", broadcaster_user_id: 4242, reply_to_message_id: to },
      { type: "user", content: "@Bob hi", broadcaster_user_id: 4242 },
    ]);
    kick.chatSent = false;
    expect(await reply(a, "@Cat hi")).toBe(false);
  });

  it("refreshes a token Kick calls no good and tries again; a refused refresh signs the streamer out", async () => {
    const { a, relay } = await boot();
    await connect(a);
    const before = relay.store.kickAccount("demo")!;
    kick.expireTokens();
    expect(await reply(a, "@Ann hi")).toBe(true);
    const after = relay.store.kickAccount("demo")!;
    expect(after.access).not.toBe(before.access);
    expect(after.refresh).not.toBe(before.refresh);
    expect(kick.calls.filter((c) => c === "POST /oauth/token")).toHaveLength(2);

    kick.failRefresh = true;
    kick.expireTokens();
    const from = a.of("kick").length;
    expect(await reply(a, "@Ann hi")).toBe(false);
    expect(await kickState(a, (k) => k.state === "off", from)).toEqual({ state: "off", account: null, authorize: null, problem: "Kick signed Crowdcue out: connect again" });
    expect(relay.store.kickAccount("demo")).toBeNull();
  });

  it("stops reading on disconnect: ends the subscription and gives both tokens back", async () => {
    const { a, relay } = await boot();
    await connect(a);
    const account = relay.store.kickAccount("demo")!;
    const from = a.of("kick").length;
    a.send({ type: "kick_disconnect" });
    expect(await kickState(a, (k) => k.state === "off", from)).toEqual({ state: "off", account: null, authorize: null, problem: null });
    await until(() => kick.revoked.length === 2);
    expect(kick.subscriptions.size).toBe(0);
    expect(kick.revoked).toEqual([account.refresh, account.access]);
    expect(relay.store.kickAccount("demo")).toBeNull();
    // Chat from that channel, if Kick still sent any, goes nowhere.
    expect(await kick.chat("!cue", { always: true })).toBe(200);
    expect(relay.health().kick).toMatchObject({ orphans: 1, messages: 0 });
    expect(a.of("chat_message")).toHaveLength(0);
  });

  it("says when the streamer said no on Kick's page, or allowed too little", async () => {
    const { a } = await boot();
    kick.decision = "deny";
    let from = a.of("kick").length;
    a.send({ type: "kick_connect" });
    let link = (await kickState(a, (k) => k.state === "authorizing", from)).authorize!.url;
    const page = await kick.authorize(link);
    expect(page.html).toContain("Kick wasn&#39;t connected");
    expect(await kickState(a, (k) => k.state === "off" && !!k.problem, from)).toMatchObject({ problem: "You said no on Kick's page" });

    kick.decision = "approve";
    kick.grantScope = "user:read";
    from = a.of("kick").length;
    a.send({ type: "kick_connect" });
    link = (await kickState(a, (k) => k.state === "authorizing", from)).authorize!.url;
    await kick.authorize(link);
    expect(await kickState(a, (k) => k.state === "off" && !!k.problem, from)).toMatchObject({ problem: "Crowdcue's Kick access can't read and answer chat: connect again" });
    expect(kick.revoked).toHaveLength(2);
    expect(kick.subscriptions.size).toBe(0);
  });

  it("moves a Kick channel to the stream that connects it last, keeping its one subscription", async () => {
    const { a, relay } = await boot();
    await connect(a);
    const b = await TestAgent.connect(relay.url, { slug: "other", token: OTHER_TOKEN });
    agents.push(b);
    const from = a.of("kick").length;
    await connect(b);
    expect(await kickState(a, (k) => k.state === "off", from)).toMatchObject({ problem: "That Kick account was connected to another stream: connect again" });
    expect(relay.store.kickAccount("demo")).toBeNull();
    expect(relay.store.kickSlugOf(4242)).toBe("other");
    expect(kick.subscriptions.size).toBe(1);
    await kick.chat("!cue");
    await until(() => b.of("chat_message").length === 1);
    expect(a.of("chat_message")).toHaveLength(0);
  });

  it("is configured from the environment, the secret kept out of the config file", () => {
    const c = loadConfig(null, { CROWDCUE_KICK_CLIENT_ID: "id", CROWDCUE_KICK_CLIENT_SECRET: "secret" });
    expect(c.kick).toEqual({ clientId: "id", clientSecret: "secret", authUrl: "https://id.kick.com", apiUrl: "https://api.kick.com/public/v1", checkMs: 3_600_000, retryMs: 60_000 });
    expect(loadConfig(null, { CROWDCUE_KICK_CLIENT_ID: "id" }).kick).toBeUndefined();
  });
});

describe("the relay's Kick app over time", () => {
  let kick: FakeKick;
  beforeEach(async () => {
    kick = await new FakeKick().start();
  });
  afterEach(async () => {
    await kick.stop();
  });

  function app() {
    const clock = { t: Date.now() };
    const store = new RelayStore(null);
    const told: Array<[string, KickView]> = [];
    const heard: string[] = [];
    const k = new KickApp({
      config: { clientId: kick.clientId, clientSecret: kick.clientSecret, authUrl: kick.url, apiUrl: `${kick.url}/public/v1`, checkMs: 3_600_000, retryMs: 60_000 },
      redirectUri: () => "http://localhost:9/kick/callback",
      store,
      log: memoryLogger(),
      tell: (slug, view) => told.push([slug, view]),
      deliver: (_slug, m) => heard.push(m.text),
      now: () => clock.t,
    });
    const deliver = (d: { headers: Record<string, string>; body: string }) => k.webhook(Object.fromEntries(Object.entries(d.headers).map(([h, v]) => [h.toLowerCase(), v])), Buffer.from(d.body));
    const connect = async (slug = "demo") => {
      const link = k.connect(slug).authorize!.url;
      const back = (await fetch(link, { redirect: "manual" })).headers.get("location")!;
      return k.callback(new URL(back).searchParams);
    };
    return { k, clock, store, told, heard, deliver, connect };
  }

  it("lets a link to Kick's page run out after ten minutes", async () => {
    const { k, clock } = app();
    const link = k.connect("demo").authorize!.url;
    expect(k.view("demo").state).toBe("authorizing");
    clock.t += 10 * 60_000;
    expect(k.view("demo")).toEqual({ state: "off", account: null, authorize: null, problem: "The link ran out: connect again" });
    const back = (await fetch(link, { redirect: "manual" })).headers.get("location")!;
    expect((await k.callback(new URL(back).searchParams)).status).toBe(400);
    k.stop();
  });

  it("checks each subscription hourly, makes it again if Kick dropped it, and keeps exactly one", async () => {
    const { k, clock, store, connect } = app();
    expect((await connect()).status).toBe(200);
    const first = store.kickAccount("demo")!.subscriptionId;
    kick.dropSubscriptions();
    await k.check();
    expect(store.kickAccount("demo")!.subscriptionId).toBe(first); // not due yet
    clock.t += 3_600_000;
    await k.check();
    const second = store.kickAccount("demo")!.subscriptionId;
    expect(second).not.toBe(first);
    expect([...kick.subscriptions.keys()]).toEqual([second]);
    expect(k.counters.resubscribed).toBe(1);
    // A duplicate (say, from before the relay lost its state) is ended.
    kick.addSubscription(4242);
    clock.t += 3_600_000;
    await k.check();
    expect([...kick.subscriptions.keys()]).toEqual([second]);
    k.stop();
  });

  it("tries a refused subscription again every minute, and says so meanwhile", async () => {
    const { k, store, connect } = app();
    kick.refuseSubscribe = true;
    expect((await connect()).status).toBe(200);
    expect(k.view("demo")).toEqual({ state: "error", account: "NovaOnKick", authorize: null, problem: "Kick hasn't let Crowdcue read your chat yet; trying again every minute" });
    kick.refuseSubscribe = false;
    await k.check(); // due at once: no subscription
    expect(store.kickAccount("demo")!.subscriptionId).toBeTruthy();
    expect(k.view("demo").state).toBe("listening");
    k.stop();
  });

  it("refreshes a token before it runs out", async () => {
    const { k, clock, store, connect } = app();
    await connect();
    const before = store.kickAccount("demo")!;
    clock.t = before.expiresAt - 4 * 60_000;
    expect(await k.send("demo", "@Ann hi")).toBe(true);
    expect(store.kickAccount("demo")!.access).not.toBe(before.access);
    expect(kick.posted[0]!.token).toBe(store.kickAccount("demo")!.access);
    k.stop();
  });

  it("takes Kick's new key after it rotates", async () => {
    const { k, clock, heard, deliver, connect } = app();
    await connect();
    expect(await deliver(kick.delivery("!cue"))).toBe(200);
    kick.rotateKey();
    // Within a minute of the last fetch, the old key is kept: a stream of bad signatures can't make the relay hammer Kick.
    expect(await deliver(kick.delivery("!cue AAAA"))).toBe(403);
    clock.t += 61_000;
    expect(await deliver(kick.delivery("!cue BBBB"))).toBe(200);
    expect(heard).toEqual(["!cue", "!cue BBBB"]);
    expect(kick.publicKeyFetches).toBe(2);
    k.stop();
  });
});
