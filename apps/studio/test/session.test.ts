import { type StudioChallenge, verifyStudioAuth } from "@crowdcue/keys";
import { type Effect, EffectTarget, checkEffectList } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { amount, figure, money, parseAmount, wait } from "../src/format.js";
import { type PasskeyPort, passkeyHost } from "../src/passkey.js";
import { type CashoutView, type ChatPanel, type EffectsDoc, type Fetch, type Live, StudioSession, type TestResult } from "../src/session.js";
import { type Card, KINDS, build, formProblems, slugId, toCards, withKind } from "../src/ui/editor.js";
import { checks, testText } from "../src/ui/live.js";

const ORIGIN = "https://mira.example";
const HELLO = { slug: "mira", name: "Mira", node: "0x02" + "ab".repeat(32), unit: { symbol: "CKB", decimals: 8 } };
const CODE = "setup-code-0123456789";

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

/** A passkey whose PRF output is fixed: the same key on every "device" that has it. */
function passkey(prf = new Uint8Array(32).fill(7)): PasskeyPort & { made: number; used: number } {
  const id = new Uint8Array([1, 2, 3]);
  const port = {
    made: 0,
    used: 0,
    prfSupport: async () => true,
    create: async () => {
      port.made++;
      return { rawId: id, prf: null, prfEnabled: true };
    },
    get: async () => {
      port.used++;
      return { rawId: id, prf };
    },
  };
  return port;
}

const LIVE: Live = {
  at: 0,
  streamer: { slug: "mira", name: "Mira" },
  unit: HELLO.unit,
  overlay: { connected: true, onAir: true, vts: { state: "ready", modelLoaded: true, modelName: "Mira v3" }, obs: null, speech: null, music: null, game: null },
  relay: { connected: true },
  hub: { connected: true, ready: 1, opening: 0, accepted: 0 },
  channels: [{ state: "ChannelReady", received: "1500000000", inFlight: 2 }],
  status: { paused: null, unavailable: [] },
  stats: { queued: 0, firing: 1, settling: 0, draining: false, reviewing: 0, toRead: 0, speaking: false, toPlay: 0, playing: false },
  stream: { phase: "live", startedAt: 1_000, fired: 2, notCharged: 1, earned: "200000000", viewers: 2 },
  wallet: { address: "ckt1qexample", spendable: "50000000000", needed: "16200000000", grant: null },
  effects: [],
  day: { fired: 3, notCharged: 1, earned: "300000000" },
  taps: [],
  review: [],
  goals: [],
};

const WAVE: Effect = { id: "wave", name: "Wave", emoji: "👋", price: "10000000", cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyName: "Wave" }, alert: { durationMs: 4000 } };
const SPIN: Effect = { id: "spin", name: "Spin", price: "50000000", cooldownMs: 30_000, target: { kind: "obs.filter", sourceName: "Camera", filterName: "Spin", durationMs: 5000 }, alert: false };

/** The agent's studio endpoints, in memory: signatures are checked for real. */
function fakeAgent(o: { hasOwner?: boolean; dockKey?: string } = {}) {
  const owners = new Map<string, string>();
  const tokens = new Map<string, "owner" | "dock">();
  if (o.dockKey) tokens.set(o.dockKey, "dock");
  let nonce = 0;
  const nonces = new Set<string>();
  const calls: Array<{ method: string; path: string; body?: unknown; auth?: string }> = [];
  let hasOwner = !!o.hasOwner;
  let goalReply: { status: number; data: unknown } = { status: 201, data: {} };
  let reviewStatus = 200;
  const config = [WAVE, SPIN];
  let doc: EffectsDoc = { effects: config, source: "config", musicDir: false };
  let effectsReply: { status: number; data: unknown } | null = null;
  const tests: Array<{ id: string; answer: (r: { status: number; data: unknown }) => void }> = [];
  let live: Live = LIVE;
  let endReply: { status: number; data: unknown } | null = null;
  let cashoutReply: { status: number; data: unknown } | null = null;
  const own = "ckt1q-the-nodes-own";
  const off = (platform: "twitch" | "youtube" | "kick", state: "off" | "unavailable" = "off") => ({ platform, state, account: null, device: null, problem: null });
  let chat: ChatPanel = { listening: false, platforms: [off("twitch"), off("youtube", "unavailable"), off("kick", "unavailable")] };
  let cashout: CashoutView = { network: "testnet", unit: HELLO.unit, ownAddress: own, open: { channels: 2, amount: "500000000", inFlight: 0 }, last: null };
  const json = (status: number, data: unknown) => ({ status, json: async () => data, text: async () => (typeof data === "string" ? data : JSON.stringify(data)) });
  const signedOk = (b: { publicKey: string; nonce: string; signature: string }) => {
    if (!nonces.delete(b.nonce)) return false;
    const c: StudioChallenge = { slug: HELLO.slug, node: HELLO.node, origin: ORIGIN, nonce: b.nonce };
    return verifyStudioAuth(b.publicKey, c, b.signature);
  };
  const fetch: Fetch = async (url, init = {}) => {
    const path = url.slice(ORIGIN.length);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const auth = init.headers?.authorization?.replace(/^Bearer /, "");
    calls.push({ method, path, body, ...(auth ? { auth } : {}) });
    const role = auth ? tokens.get(auth) : undefined;
    if (path === "/studio/api/hello") return json(200, { ...HELLO, hasOwner });
    if (path === "/studio/api/challenge") {
      const n = `n${++nonce}`;
      nonces.add(n);
      return json(200, { nonce: n });
    }
    if (path === "/studio/api/owners" && method === "POST") {
      if (!(role === "owner" || body.setupCode === CODE)) return json(401, { error: "bad_code" });
      if (!signedOk(body)) return json(401, { error: "bad_signature" });
      owners.set(body.publicKey, body.label);
      hasOwner = true;
      const t = `tok${tokens.size + 1}`;
      tokens.set(t, "owner");
      return json(201, { token: t });
    }
    if (path === "/studio/api/session") {
      if (body.setupCode !== undefined) {
        if (body.setupCode !== CODE) return json(401, { error: "bad_code" });
      } else {
        if (!owners.has(body.publicKey)) return json(401, { error: "unknown_key" });
        if (!signedOk(body)) return json(401, { error: "bad_signature" });
      }
      const t = `tok${tokens.size + 1}`;
      tokens.set(t, "owner");
      return json(200, { token: t });
    }
    if (!role) return json(401, { error: "unauthorized" });
    if (path === "/studio/api/live") return json(200, live);
    if (path === "/studio/api/stream/end" && method === "POST") {
      if (endReply) return json(endReply.status, endReply.data);
      live = { ...live, stream: { ...live.stream, phase: "ended", endedAt: 9_000 }, status: { paused: "ended", unavailable: [] } };
      return json(200, live.stream);
    }
    if (path === "/studio/api/stream/live" && method === "POST") {
      live = { ...live, stream: { phase: "live", startedAt: 10_000, fired: 0, notCharged: 0, earned: "0", viewers: 0 }, status: { paused: null, unavailable: [] } };
      return json(200, live.stream);
    }
    if (path.startsWith("/review/")) return json(reviewStatus, reviewStatus === 200 ? { ok: true } : { error: "not_found" });
    const test = /^\/studio\/api\/effects\/([^/]+)\/test$/.exec(path);
    if (test && method === "POST") return new Promise((resolve) => tests.push({ id: decodeURIComponent(test[1]!), answer: (r) => resolve(json(r.status, r.data)) }));
    if (path === "/goals") return json(goalReply.status, goalReply.data);
    if (role !== "owner") return json(403, { error: "owner_only" });
    if (path === "/studio/api/owners") return json(200, [...owners].map(([publicKey, label]) => ({ publicKey, label, addedAt: 1 })));
    if (path === "/studio/api/dock") return json(200, { key: "dock-key-1" });
    if (path === "/studio/api/overlay") return json(200, { token: "over lay/1", served: true });
    if (path.startsWith("/studio/api/fired.csv")) return json(200, "fired_at,effect_id\n");
    if (path === "/studio/api/chat") return json(200, chat);
    if (path === "/studio/api/chat/simulcast" && method === "PUT") {
      chat = { ...chat, simulcast: (body as { on: boolean }).on };
      return json(200, chat);
    }
    const chatAction = /^\/studio\/api\/chat\/([^/]+)\/(connect|disconnect)$/.exec(path);
    if (chatAction && method === "POST") {
      const [, platform, how] = chatAction;
      if (platform !== "twitch") return json(404, { error: "not_found" });
      const twitch = how === "connect" ? { platform: "twitch" as const, state: "authorizing" as const, account: null, device: { userCode: "ABCDEFGH", verificationUri: "https://www.twitch.tv/activate?device-code=ABCDEFGH", expiresAt: 1_800_000 }, problem: null } : off("twitch");
      chat = { ...chat, platforms: [twitch, ...chat.platforms.slice(1)] };
      return json(200, chat);
    }
    if (path === "/studio/api/cashout") {
      if (method === "GET") return json(200, cashout);
      if (cashoutReply) return json(cashoutReply.status, cashoutReply.data);
      cashout = { ...cashout, open: { channels: 0, amount: "0", inFlight: 0 }, last: { at: 5, to: body.to ?? own, own: !body.to, channels: [{ id: "0x01", amount: "500000000", state: "closing", tx: "0x99", link: null }] } };
      return json(202, cashout);
    }
    if (path === "/studio/api/effects") {
      if (effectsReply && method !== "GET") return json(effectsReply.status, effectsReply.data);
      if (method === "PUT") doc = { ...doc, effects: body.effects, source: "studio" };
      if (method === "DELETE") doc = { ...doc, effects: config, source: "config" };
      return json(200, doc);
    }
    return json(404, { error: "not_found" });
  };
  return {
    fetch,
    calls,
    owners,
    tokens,
    setGoalReply: (r: { status: number; data: unknown }) => void (goalReply = r),
    setReviewStatus: (s: number) => void (reviewStatus = s),
    setEffectsReply: (r: { status: number; data: unknown } | null) => void (effectsReply = r),
    setEndReply: (r: { status: number; data: unknown } | null) => void (endReply = r),
    setCashoutReply: (r: { status: number; data: unknown } | null) => void (cashoutReply = r),
    /** What the chat bot is doing now, as the agent would report it. */
    setChat: (c: ChatPanel) => void (chat = c),
    /** Fire tests waiting for the overlay's answer. */
    tests,
  };
}

function session(agent: ReturnType<typeof fakeAgent>, o: { store?: ReturnType<typeof memStore>; passkeys?: PasskeyPort | null; dockKey?: string; rpId?: string } = {}) {
  const s = new StudioSession({ fetch: agent.fetch, store: o.store ?? memStore(), passkeys: o.passkeys === undefined ? passkey() : o.passkeys, origin: ORIGIN, rpId: o.rpId ?? "mira.example", ...(o.dockKey ? { dockKey: o.dockKey } : {}), pollMs: 60_000 });
  return s;
}

describe("signing in to the studio", () => {
  it("sets up with the code and a new passkey, then signs in later with the passkey alone", async () => {
    const agent = fakeAgent();
    const store = memStore();
    const key = passkey();
    const a = session(agent, { store, passkeys: key });
    await a.start();
    expect(a.state.stage).toBe("setup");
    expect(await a.setUp(` ${CODE} `, "Mac")).toBe(true);
    expect(a.state.stage).toBe("ready");
    expect(a.state.role).toBe("owner");
    expect(key.made).toBe(1);
    expect(agent.owners.size).toBe(1);
    // The code went once, trimmed; the agent checked the passkey's signature over its own nonce.
    expect(agent.calls.find((c) => c.path === "/studio/api/owners")?.body).toMatchObject({ setupCode: CODE, label: "Mac" });
    a.stop();

    // Another device with the same passkey (synced): a new key prompt, no code.
    const b = session(agent, { passkeys: passkey() });
    await b.start();
    expect(b.state.stage).toBe("signin");
    expect(await b.signIn()).toBe(true);
    expect(b.state.stage).toBe("ready");
    expect(agent.calls.filter((c) => c.path === "/studio/api/session").at(-1)?.body).not.toHaveProperty("setupCode");
    b.stop();
  });

  it("stays signed in on this browser, and drops a token the agent no longer takes", async () => {
    const agent = fakeAgent({ hasOwner: true });
    const store = memStore();
    const a = session(agent, { store });
    await a.start();
    await a.signInWithCode(CODE);
    a.stop();
    const again = session(agent, { store, passkeys: null });
    await again.start();
    expect(again.state.stage).toBe("ready");
    expect(again.state.live?.day.fired).toBe(3);
    again.stop();

    agent.tokens.clear();
    const after = session(agent, { store });
    await after.start();
    expect(after.state.stage).toBe("signin");
    expect(store.m.has("crowdcue.studio.token.v1")).toBe(false);
  });

  it("says why a sign-in was refused, in words", async () => {
    const agent = fakeAgent({ hasOwner: true });
    const a = session(agent);
    await a.start();
    expect(await a.signInWithCode("wrong")).toBe(false);
    expect(a.state.notice).toEqual({ kind: "bad", text: "That isn't this agent's setup code." });
    expect(await a.signIn()).toBe(false);
    expect(a.state.notice?.text).toMatch(/isn't registered with this studio yet/);
    expect(a.state.stage).toBe("signin");
  });

  it("a different passkey gives a different key, which the agent doesn't know", async () => {
    const agent = fakeAgent();
    const a = session(agent, { passkeys: passkey(new Uint8Array(32).fill(1)) });
    await a.start();
    await a.setUp(CODE, "Mac");
    a.stop();
    const other = session(agent, { passkeys: passkey(new Uint8Array(32).fill(2)) });
    await other.start();
    expect(await other.signIn()).toBe(false);
    expect(other.state.notice?.text).toMatch(/isn't registered/);
  });

  it("knows passkeys need a domain name", async () => {
    expect(passkeyHost("localhost")).toBe(true);
    expect(passkeyHost("mira.up.railway.app")).toBe(true);
    expect(passkeyHost("127.0.0.1")).toBe(false);
    expect(passkeyHost("[::1]")).toBe(false);
    const agent = fakeAgent();
    const a = session(agent, { rpId: "127.0.0.1" });
    expect(a.state.passkeys).toBe(false);
    await a.start();
    expect(await a.setUp(CODE, "Mac")).toBe(false);
    expect(a.state.notice?.text).toMatch(/can't use passkeys/);
    expect(session(agent, { passkeys: null }).state.passkeys).toBe(false);
  });

  it("can't reach the agent: says so", async () => {
    const a = new StudioSession({ fetch: async () => Promise.reject(new Error("connection refused")), store: memStore(), passkeys: null, origin: ORIGIN, rpId: "x.example" });
    await a.start();
    expect(a.state.stage).toBe("unreachable");
    expect(a.state.liveError).toBe("connection refused");
  });
});

describe("the OBS dock", () => {
  it("signs in with its key alone and can't manage devices", async () => {
    const agent = fakeAgent({ hasOwner: true, dockKey: "dock-key-1" });
    const store = memStore();
    const d = session(agent, { dockKey: "dock-key-1", store });
    await d.start();
    expect(d.state.stage).toBe("ready");
    expect(d.state.role).toBe("dock");
    await d.loadOwners();
    expect(d.state.owners).toBeNull();
    // The dock's key is never kept as the browser's sign-in.
    expect(store.m.size).toBe(0);
    d.stop();
  });

  it("an old dock link says it no longer works", async () => {
    const agent = fakeAgent({ hasOwner: true });
    const d = session(agent, { dockKey: "old-key" });
    await d.start();
    expect(d.state.stage).toBe("dock_denied");
  });
});

describe("acting from the studio", () => {
  async function signedIn(agent = fakeAgent()) {
    const s = session(agent);
    await s.start();
    await s.signInWithCode(CODE);
    s.stop();
    return s;
  }

  it("approves and skips, and says when it was already decided", async () => {
    const agent = fakeAgent();
    const s = await signedIn(agent);
    expect(await s.decide("0xabc", "approve")).toBe(true);
    expect(agent.calls.at(-2)).toMatchObject({ method: "POST", path: "/review/0xabc/approve" });
    agent.setReviewStatus(404);
    await s.decide("0xabc", "skip");
    expect(s.state.notice?.text).toBe("That one was already decided, or its time ran out.");
  });

  it("starts a goal, and shows why the agent refused one", async () => {
    const agent = fakeAgent();
    const s = await signedIn(agent);
    const spec = { kind: "goal", mode: "refundable", title: "Hat rain", target: "300000000", options: [{ id: "go", label: "Hat rain" }], durationMs: 120_000, minPledge: "5000000", maxPledge: "200000000", suggested: [] } as const;
    expect(await s.startGoal({ ...spec, options: [...spec.options], suggested: [] })).toBe(true);
    expect(s.state.notice).toEqual({ kind: "ok", text: "“Hat rain” is open on the overlay and every viewer's page." });
    agent.setGoalReply({ status: 400, data: { error: "bad_request", issues: ["target: a goal needs a target above 0"] } });
    expect(await s.startGoal({ ...spec, options: [...spec.options], suggested: [] })).toBe(false);
    expect(s.state.notice).toEqual({ kind: "bad", text: "target: a goal needs a target above 0" });
    agent.setGoalReply({ status: 409, data: { error: "refused", message: "a goal with that id is open" } });
    await s.startGoal({ ...spec, options: [...spec.options], suggested: [] });
    expect(s.state.notice?.text).toBe("a goal with that id is open");
  });

  it("adds a passkey while signed in, without the code", async () => {
    const agent = fakeAgent();
    const s = await signedIn(agent);
    expect(await s.addPasskey("iPhone")).toBe(true);
    expect(s.state.owners?.map((o) => o.label)).toEqual(["iPhone"]);
    expect(agent.calls.find((c) => c.path === "/studio/api/owners" && c.method === "POST")?.body).not.toHaveProperty("setupCode");
  });

  it("makes the dock link on the studio's own address", async () => {
    const s = await signedIn();
    await s.loadDock();
    expect(s.state.dockUrl).toBe(`${ORIGIN}/studio/#dock=dock-key-1`);
  });

  it("makes the overlay's OBS link on the studio's own address, with the token escaped", async () => {
    const s = await signedIn();
    await s.loadOverlay();
    expect(s.state.overlayUrl).toBe(`${ORIGIN}/overlay/?token=over%20lay%2F1`);
  });

  it("remembers stream-safe", async () => {
    const store = memStore();
    const agent = fakeAgent();
    session(agent, { store }).setStreamSafe(true);
    expect(session(agent, { store }).state.streamSafe).toBe(true);
  });

  it("runs one action at a time", async () => {
    const s = await signedIn();
    const first = s.decide("0x1", "approve");
    expect(await s.decide("0x2", "approve")).toBe(false);
    expect(await first).toBe(true);
  });
});

describe("ending the stream and cashing out", () => {
  async function owner() {
    const agent = fakeAgent({ hasOwner: true });
    const s = session(agent);
    await s.start();
    await s.signInWithCode(CODE);
    return { agent, s };
  }

  it("ends the stream, says why the agent refused, and goes live again", async () => {
    const { agent, s } = await owner();
    agent.setEndReply({ status: 409, data: { error: "goal_open", message: "“Hat rain” is still open. Close it or call it off first, so its pledges are charged or released." } });
    expect(await s.endStream()).toBe(false);
    expect(s.state.notice).toEqual({ kind: "bad", text: "“Hat rain” is still open. Close it or call it off first, so its pledges are charged or released." });
    agent.setEndReply(null);
    expect(await s.endStream()).toBe(true);
    expect(s.state.live?.stream).toMatchObject({ phase: "ended", endedAt: 9_000 });
    expect(s.state.live?.status.paused).toBe("ended");
    expect(s.state.notice?.kind).toBe("ok");
    expect(await s.goLive()).toBe(true);
    expect(s.state.live?.stream).toMatchObject({ phase: "live", startedAt: 10_000 });
    s.stop();
  });

  it("downloads one stream's log, from when it went live to when it ended", async () => {
    const { agent, s } = await owner();
    await s.firedLog(1_000, 9_000);
    await s.firedLog(10_000);
    await s.firedLog();
    expect(agent.calls.filter((c) => c.path.startsWith("/studio/api/fired.csv")).map((c) => c.path)).toEqual(["/studio/api/fired.csv?since=1000&until=9000", "/studio/api/fired.csv?since=10000", "/studio/api/fired.csv"]);
    s.stop();
  });

  it("cashes out to the node's own address or one given, and shows the agent's reason when it can't", async () => {
    const { agent, s } = await owner();
    expect(await s.loadCashout()).toBe(true);
    expect(s.state.cashout?.open).toEqual({ channels: 2, amount: "500000000", inFlight: 0 });

    agent.setCashoutReply({ status: 400, data: { error: "bad_address", message: "That's a mainnet address, and this node is on a test network." } });
    expect(await s.cashOut("ckb1qyq…")).toBe(false);
    expect(s.state.notice).toEqual({ kind: "bad", text: "That's a mainnet address, and this node is on a test network." });
    agent.setCashoutReply({ status: 409, data: { error: "live", message: "End the stream first: cashing out closes the channels viewers pay you through." } });
    expect(await s.cashOut()).toBe(false);
    expect(s.state.notice?.text).toMatch(/^End the stream first/);

    agent.setCashoutReply(null);
    expect(await s.cashOut("  ")).toBe(true);
    // Blank means the node's own address: nothing is sent for "to".
    expect(agent.calls.filter((c) => c.path === "/studio/api/cashout" && c.method === "POST").at(-1)?.body).toEqual({});
    expect(s.state.cashout?.last).toMatchObject({ own: true, channels: [{ state: "closing", tx: "0x99" }] });
    expect(s.state.notice?.kind).toBe("ok");
    expect(await s.cashOut(" ckt1qelsewhere ")).toBe(true);
    expect(agent.calls.filter((c) => c.path === "/studio/api/cashout" && c.method === "POST").at(-1)?.body).toEqual({ to: "ckt1qelsewhere" });
    s.stop();
  });

  it("says so when a channel didn't close", async () => {
    const { agent, s } = await owner();
    const failed: CashoutView = { network: "testnet", unit: HELLO.unit, ownAddress: null, open: { channels: 0, amount: "0", inFlight: 0 }, last: { at: 1, to: "ckt1q", own: false, channels: [{ id: "0x01", amount: "1", state: "failed", error: "busy", tx: null, link: null }, { id: "0x02", amount: "1", state: "closing", tx: null, link: null }] } };
    agent.setCashoutReply({ status: 202, data: failed });
    expect(await s.cashOut("ckt1q")).toBe(true);
    expect(s.state.notice).toEqual({ kind: "bad", text: "1 of your channels didn't close: see below. Try again in a minute." });
    s.stop();
  });

  it("is the owner's: the dock can end the stream and go live, but not see or move the money", async () => {
    const agent = fakeAgent({ hasOwner: true, dockKey: "dock-key-1" });
    const d = session(agent, { dockKey: "dock-key-1" });
    await d.start();
    expect(await d.endStream()).toBe(true);
    expect(await d.goLive()).toBe(true);
    expect(await d.loadCashout()).toBe(false);
    expect(await d.cashOut()).toBe(false);
    expect(d.state.cashout).toBeNull();
    d.stop();
  });
});

describe("the setup checks", () => {
  it("names what isn't connected, in setup order", () => {
    const off = checks({ ...LIVE, relay: { connected: false }, channels: [], overlay: { ...LIVE.overlay, connected: false } });
    expect(off.map((c) => [c.name, c.ok])).toEqual([
      ["Relay", false],
      ["Node wallet", true],
      ["Hub channel", false],
      ["Overlay", false],
    ]);
    const on = checks(LIVE);
    expect(on.find((c) => c.name === "Hub channel")?.text).toBe("ready · 15 CKB received on it · 2 in flight");
    expect(on.find((c) => c.name === "VTube Studio")).toEqual({ name: "VTube Studio", ok: true, text: "ready · Mira v3" });
    const game = checks({ ...LIVE, overlay: { ...LIVE.overlay, game: { state: "unauthenticated" } } });
    expect(game.find((c) => c.name === "Game")).toMatchObject({ ok: false, text: "refused the overlay's key" });
  });

  it("asks for CKB in the node's wallet when it can't accept the hub's channel, and says how much", () => {
    const empty = { ...LIVE, channels: [], wallet: { ...LIVE.wallet, spendable: "6000000000" } };
    const c = checks(empty);
    expect(c.find((x) => x.name === "Node wallet")).toEqual({
      name: "Node wallet",
      ok: false,
      text: "60 CKB: send at least 102 CKB more to your node's address, so it can accept the hub's channel. What it puts in comes back when you cash out.",
      address: "ckt1qexample",
    });
    expect(c.find((x) => x.name === "Hub channel")?.text).toBe("none yet: your node needs CKB to accept it (see Node wallet)");
    // Once the channel is there the wallet's job is done, however little is left in it.
    expect(checks({ ...LIVE, wallet: { ...LIVE.wallet, spendable: "6000000000" } }).find((x) => x.name === "Node wallet")).toMatchObject({ ok: true, text: "60 CKB spendable · your node's address:" });
    expect(checks({ ...LIVE, wallet: { ...LIVE.wallet, spendable: null } }).find((x) => x.name === "Node wallet")).toMatchObject({ ok: null, text: "balance unknown · your node's address:" });
    expect(checks({ ...LIVE, wallet: { address: null, spendable: null, needed: "1", grant: null } }).find((x) => x.name === "Node wallet")).toBeUndefined();
  });

  it("says the hub's start-up grant is on its way, then where the CKB came from", () => {
    const grant = { amount: "27000000000", txHash: `0x${"77".repeat(32)}`, link: null };
    const sending = checks({ ...LIVE, channels: [], wallet: { ...LIVE.wallet, spendable: "0", grant: { ...grant, state: "sent" } } });
    expect(sending.find((x) => x.name === "Node wallet")).toMatchObject({ ok: null, text: "the hub is sending your node 270 CKB to start you off: it's on chain in a minute" });
    expect(sending.find((x) => x.name === "Hub channel")?.text).toBe("none yet: your node accepts it once the hub's grant is on chain");
    const landed = checks({ ...LIVE, channels: [], wallet: { ...LIVE.wallet, spendable: "27000000000", grant: { ...grant, state: "done" } } });
    expect(landed.find((x) => x.name === "Node wallet")).toMatchObject({ ok: true, text: "270 CKB spendable · the hub sent 270 CKB to start you off · your node's address:" });
    expect(landed.find((x) => x.name === "Hub channel")?.text).toBe("none yet: the hub opens one once your node is connected");
  });

  it("doesn't flag a missing hub channel while the stream is ended: a cash-out closed it", () => {
    const ended = { ...LIVE, stream: { ...LIVE.stream, phase: "ended" as const, endedAt: 2_000 } };
    expect(checks({ ...ended, channels: [{ state: "ShuttingDown", received: "0", inFlight: 0 }] }).find((c) => c.name === "Hub channel")).toEqual({ name: "Hub channel", ok: null, text: "closing: your cash-out is going on chain" });
    expect(checks({ ...ended, channels: [] }).find((c) => c.name === "Hub channel")).toEqual({ name: "Hub channel", ok: null, text: "none: the hub opens a fresh one when you go live" });
    expect(checks({ ...LIVE, channels: [] }).find((c) => c.name === "Hub channel")?.ok).toBe(false);
  });
});

describe("amounts and times", () => {
  it("writes and reads amounts exactly", () => {
    expect(amount("10500000", 8)).toBe("0.105");
    expect(amount(123456789000000n, 8)).toBe("1,234,567.89");
    expect(parseAmount("2.5", 8)).toBe(250000000n);
    expect(parseAmount("0", 8)).toBeNull();
    expect(parseAmount("1.123456789", 8)).toBeNull();
    expect(parseAmount("-1", 8)).toBeNull();
    expect(wait(4200)).toBe("5s");
    expect(wait(65_000)).toBe("1m 05s");
    expect(wait(-5)).toBe("0s");
  });
});

async function owner(agent = fakeAgent({ hasOwner: true })) {
  const a = session(agent);
  await a.start();
  expect(await a.signInWithCode(CODE)).toBe(true);
  return { a, agent };
}

/** Lets the session's awaits run. */
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the effect editor's session", () => {
  it("loads the effects in full, saves a changed list live, and goes back to the config file's", async () => {
    const { a, agent } = await owner();
    expect(await a.loadEffects()).toBe(true);
    expect(a.state.effects).toMatchObject({ source: "config", effects: [{ id: "wave" }, { id: "spin" }] });
    const cheaper = [{ ...WAVE, price: "5000000" }, SPIN];
    expect(await a.saveEffects(cheaper)).toBe(true);
    expect(agent.calls.find((c) => c.method === "PUT")?.body).toEqual({ effects: cheaper });
    expect(a.state.effects?.source).toBe("studio");
    expect(a.state.effects?.effects[0]?.price).toBe("5000000");
    expect(a.state.notice).toMatchObject({ kind: "ok", text: expect.stringMatching(/new effects now/) });
    expect(await a.resetEffects()).toBe(true);
    expect(agent.calls.at(-2)).toMatchObject({ method: "DELETE", path: "/studio/api/effects" });
    expect(a.state.effects).toMatchObject({ source: "config", effects: [{ price: "10000000" }, {}] });
  });

  it("checks the list with the agent's own rules before sending it", async () => {
    const { a, agent } = await owner();
    expect(await a.saveEffects([WAVE, { ...SPIN, id: "wave", price: "0" }])).toBe(false);
    expect(agent.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(a.state.effectIssues).toEqual(expect.arrayContaining(["duplicate effect id wave", "effect wave: price must be above 0"]));
    expect(a.state.notice?.kind).toBe("bad");
    // A schema problem names the effect it is in.
    expect(await a.saveEffects([{ ...WAVE, target: { kind: "vts.hotkey" } } as Effect])).toBe(false);
    expect(a.state.effectIssues?.[0]).toMatch(/^effect wave: target: vts.hotkey needs hotkeyId or hotkeyName/);
    a.clearEffectIssues();
    expect(a.state.effectIssues).toBeNull();
  });

  it("shows what the agent refuses: its own issues, or an effect an open goal still needs", async () => {
    const { a, agent } = await owner();
    agent.setEffectsReply({ status: 400, data: { error: "bad_request", issues: ["effect songs: song a's file a.mp3 isn't in the music folder"] } });
    expect(await a.saveEffects([WAVE])).toBe(false);
    expect(a.state.effectIssues).toEqual(["effect songs: song a's file a.mp3 isn't in the music folder"]);
    agent.setEffectsReply({ status: 409, data: { error: "in_use", message: "“Spin” fires when “Hat rain” ends, so it can't be removed yet." } });
    expect(await a.saveEffects([WAVE])).toBe(false);
    expect(a.state.effectIssues).toBeNull();
    expect(a.state.notice).toEqual({ kind: "bad", text: "“Spin” fires when “Hat rain” ends, so it can't be removed yet." });
  });

  it("is the owner's: the dock can't load or change effects", async () => {
    const agent = fakeAgent({ hasOwner: true, dockKey: "dock-key-1" });
    const dock = session(agent, { dockKey: "dock-key-1" });
    await dock.start();
    expect(await dock.loadEffects()).toBe(false);
    expect(dock.state.effects).toBeNull();
  });
});

describe("fire tests", () => {
  it("runs one at a time, from the studio or the dock, and keeps what the overlay answered", async () => {
    const agent = fakeAgent({ hasOwner: true, dockKey: "dock-key-1" });
    const dock = session(agent, { dockKey: "dock-key-1" });
    await dock.start();
    const first = dock.testEffect("wave");
    await tick();
    expect(dock.state.tests.wave).toEqual({ state: "running" });
    expect(await dock.testEffect("spin")).toBeNull();
    expect(agent.tests.map((t) => t.id)).toEqual(["wave"]);
    agent.tests.shift()!.answer({ status: 200, data: { ok: true, ms: 182 } });
    expect(await first).toEqual({ ok: true, ms: 182 });
    expect(dock.state.tests.wave).toMatchObject({ state: "done", result: { ok: true, ms: 182 } });

    const second = dock.testEffect("spin");
    await tick();
    agent.tests.shift()!.answer({ status: 200, data: { ok: false, reason: "obs_not_found", detail: "no filter Spin on Camera" } });
    expect(await second).toEqual({ ok: false, reason: "obs_not_found", detail: "no filter Spin on Camera" });

    const third = dock.testEffect("wave");
    await tick();
    agent.tests.shift()!.answer({ status: 500, data: { error: "internal" } });
    expect(await third).toBeNull();
    expect(dock.state.tests.wave).toMatchObject({ state: "failed", error: "the agent answered 500" });
  });

  it("says what happened in the streamer's words", () => {
    const at = 1_000_000;
    const done = (result: TestResult) => testText({ state: "done", at, result }, at + 1000);
    expect(done({ ok: true, ms: 182 })).toBe("Fired on the overlay in 182 ms · just now");
    expect(done({ ok: false, reason: "vts_unauthenticated" })).toBe("Didn't fire: VTube Studio hasn't allowed the overlay yet: click Allow in VTube Studio");
    expect(done({ ok: false, reason: "obs_not_found", detail: "no filter Spin" })).toMatch(/^Didn't fire: OBS has no such .*\(no filter Spin\)$/);
    expect(testText({ state: "running" }, at)).toBe("Testing…");
    expect(testText({ state: "failed", at, error: "the agent answered 500" }, at)).toBe("Couldn't test: the agent answered 500");
    expect(testText(undefined, at)).toBeNull();
  });

  it("forgets the test of an effect a save took away", async () => {
    const { a, agent } = await owner();
    const t = a.testEffect("spin");
    await tick();
    agent.tests.shift()!.answer({ status: 200, data: { ok: true, ms: 90 } });
    await t;
    expect(a.state.tests.spin).toBeDefined();
    expect(await a.saveEffects([WAVE])).toBe(true);
    expect(a.state.tests.spin).toBeUndefined();
  });
});

describe("the effect editor's form", () => {
  /** Fills the names a form leaves empty, as a streamer would. */
  const filled = (e: Effect): Effect => {
    const fill = (t: Record<string, unknown>) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v === "" ? (k === "expressionFile" ? "smile.exp3.json" : k === "action" ? "jump" : "Thing") : v]));
    const t = fill(e.target as unknown as Record<string, unknown>);
    if (Array.isArray(t.steps)) t.steps = (t.steps as Array<Record<string, unknown>>).map(fill);
    return { ...e, target: t as unknown as Effect["target"] };
  };

  it("offers only kinds the schema knows, and each makes a valid effect once its names are filled in", () => {
    const schemaKinds = new Set(EffectTarget.innerType().innerType().options.map((o) => o.shape.kind.value));
    expect(new Set(KINDS.map((k) => k.kind))).toEqual(schemaKinds);
    for (const { kind } of KINDS) {
      const e = withKind(WAVE, kind);
      expect(checkEffectList([filled(e)]), kind).toMatchObject({ ok: true });
      // The kinds that name something say so in words before the schema does.
      const names = Object.values(e.target).includes("") || kind === "combo";
      if (kind !== "combo") expect(formProblems(e).length > 0, kind).toBe(names);
    }
    expect(withKind(WAVE, "overlay.tts").message).toBeDefined();
    expect(withKind(withKind(WAVE, "overlay.tts"), "vts.tint").message).toBeUndefined();
    const nod = withKind(WAVE, "vts.parameter");
    expect(nod.target).toMatchObject({ kind: "vts.parameter", moves: [{ id: "FaceAngleY", value: 20 }], shape: "wave" });
    expect(formProblems({ ...nod, target: { ...nod.target, moves: [{ id: "", value: 5 }] } as Effect["target"] })).toEqual(["effect wave: name the VTube Studio parameter to move, as VTube Studio lists it (like FaceAngleY)"]);
  });

  it("turns the cards into a list: prices from the unit, empty words left out, and what to fix first", () => {
    const cards = toCards([WAVE, SPIN], 8);
    expect(cards.map((c) => c.price)).toEqual(["0.1", "0.5"]);
    cards[0] = { ...cards[0]!, price: "0.25", effect: { ...cards[0]!.effect, emoji: "", description: "" } };
    cards[1] = { ...cards[1]!, effect: { ...SPIN, target: { kind: "obs.source", sourceName: "Hat", sceneName: "", durationMs: 4000 } } };
    const ok = build(cards, 8, "CKB");
    expect(ok.problems).toEqual([]);
    expect(ok.effects[0]).toEqual({ ...WAVE, price: "25000000", emoji: undefined } as unknown as Effect);
    expect("emoji" in ok.effects[0]!).toBe(false);
    expect(ok.effects[1]!.target).toEqual({ kind: "obs.source", sourceName: "Hat", durationMs: 4000 });
    expect(checkEffectList(ok.effects).ok).toBe(true);

    const bad: Card[] = [{ ...cards[0]!, price: "1,5" }, { ...cards[1]!, json: "{" }];
    expect(build(bad, 8, "CKB").problems).toEqual(["effect wave: the price is an amount of CKB, like 0.5", "effect spin: apply or cancel its JSON first"]);
    expect(build([{ ...cards[0]!, effect: withKind(WAVE, "obs.filter") }], 8, "CKB").problems).toEqual(["effect wave: name the OBS source and its filter"]);
  });

  it("names a new effect's id after it, without taking one in use", () => {
    expect(slugId("Hat rain!", new Set())).toBe("hat-rain");
    expect(slugId("Hat rain", new Set(["hat-rain", "hat-rain-2"]))).toBe("hat-rain-3");
    expect(slugId("Ünïcode Spin", new Set())).toBe("unicode-spin");
    expect(slugId("🎉", new Set())).toBe("effect");
    expect(slugId("x".repeat(60), new Set())).toHaveLength(28);
  });
});

describe("the chat bot panel", () => {
  it("loads the bots' state, signs one in and out, and keeps it fresh with the live view once loaded", async () => {
    const agent = fakeAgent();
    const s = new StudioSession({ fetch: agent.fetch, store: memStore(), passkeys: passkey(), origin: ORIGIN, rpId: "mira.example", pollMs: 10 });
    await s.start();
    await s.signInWithCode(CODE);
    // Not asked for until the panel is shown.
    await new Promise((r) => setTimeout(r, 40));
    expect(agent.calls.some((c) => c.path === "/studio/api/chat")).toBe(false);
    expect(await s.loadChat()).toBe(true);
    expect(s.state.chat?.platforms.map((p) => [p.platform, p.state])).toEqual([
      ["twitch", "off"],
      ["youtube", "unavailable"],
      ["kick", "unavailable"],
    ]);
    expect(await s.connectChat("twitch")).toBe(true);
    expect(agent.calls.at(-1)).toMatchObject({ method: "POST", path: "/studio/api/chat/twitch/connect" });
    expect(s.state.chat?.platforms[0]).toMatchObject({ state: "authorizing", device: { userCode: "ABCDEFGH" } });
    // The streamer typed the code: the next poll shows the bot reading chat.
    agent.setChat({ listening: true, platforms: [{ platform: "twitch", state: "listening", account: "mira", device: null, problem: null }, ...s.state.chat!.platforms.slice(1)] });
    await new Promise((r) => setTimeout(r, 60));
    expect(s.state.chat?.listening).toBe(true);
    expect(s.state.chat?.platforms[0]).toMatchObject({ state: "listening", account: "mira" });
    expect(await s.disconnectChat("twitch")).toBe(true);
    expect(s.state.chat?.platforms[0]).toMatchObject({ state: "off", account: null });
    expect(await s.connectChat("kick")).toBe(false);
    expect(s.state.notice).toEqual({ kind: "bad", text: "The agent refused (404: not_found)." });
    // A simulcast to Twitch and elsewhere: the agent is told, and the panel shows it.
    expect(await s.setSimulcast(true)).toBe(true);
    expect(agent.calls.at(-1)).toMatchObject({ method: "PUT", path: "/studio/api/chat/simulcast" });
    expect(s.state.chat?.simulcast).toBe(true);
    expect(await s.setSimulcast(false)).toBe(true);
    expect(s.state.chat?.simulcast).toBe(false);
    s.stop();
  });

  it("isn't for the OBS dock, and is forgotten on sign-out", async () => {
    const agent = fakeAgent({ dockKey: "dock-key-1" });
    const dock = session(agent, { dockKey: "dock-key-1" });
    await dock.start();
    expect(await dock.loadChat()).toBe(false);
    expect(dock.state.chat).toBeNull();
    dock.stop();

    const s = session(agent);
    await s.start();
    await s.signInWithCode(CODE);
    await s.loadChat();
    expect(s.state.chat).not.toBeNull();
    s.signOut();
    expect(s.state.chat).toBeNull();
    s.stop();
  });
});

describe("money in the streamer's unit", () => {
  it("writes dollars with a sign and cents, and CKB as before", () => {
    const USD = { symbol: "USD", decimals: 6 };
    expect(money(420_000n, USD)).toBe("$0.42");
    expect(money(105_000n, USD)).toBe("$0.105");
    expect(money("500000000", USD)).toBe("$500.00");
    expect(figure(3_000_000n, USD)).toBe("$3.00");
    expect(money(10_000_000n, { symbol: "CKB", decimals: 8 })).toBe("0.1 CKB");
    expect(figure(10_000_000n, { symbol: "CKB", decimals: 8 })).toBe("0.1");
  });
});

