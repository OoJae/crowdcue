import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentToRelay, PROTOCOL_VERSION } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { Chat, ChatBot, type KickRelay, LINES, parseCommand } from "../src/chat/index.js";
import type { ClaimResult, HeardMessage } from "../src/chat/core.js";
import { memoryLogger } from "../src/log.js";
import { RelayLink } from "../src/relay-link.js";
import { FakeTwitch, FakeYouTube } from "./fake-chat.js";

const PAY = "https://pay.example/s/mira";
const until = async (what: string, cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function msg(text: string, over: Partial<HeardMessage> = {}): HeardMessage {
  return { platform: "twitch", id: `m-${Math.random()}`, chatter: "2002", name: "Ann", text, ...over };
}

describe("the chat bot's brain", () => {
  it("reads !cue alone or with one word, and nothing else", () => {
    expect(parseCommand("!cue")).toEqual({ kind: "link" });
    expect(parseCommand("  !CUE  ")).toEqual({ kind: "link" });
    expect(parseCommand("!cue 7kq2")).toEqual({ kind: "claim", code: "7kq2" });
    for (const not of ["!cue is great", "hello !cue", "!cues", "!cue " + "x".repeat(33), "cue 7KQ2"]) expect(parseCommand(not)).toBeNull();
  });

  it("answers !cue with the pay page once per chatter per cooldown, and says nothing without a page", async () => {
    const said: string[] = [];
    let url: string | null = null;
    let t = 0;
    const bot = new ChatBot({ payUrl: () => url, claim: async () => null, log: memoryLogger(), now: () => t, gapMs: 0 });
    const reply = async (text: string) => (said.push(text), true);
    await bot.hear(msg("!cue"), reply);
    expect(said).toEqual([]);
    url = PAY;
    await bot.hear(msg("!cue"), reply);
    await bot.hear(msg("!cue"), reply);
    await bot.hear(msg("!cue", { chatter: "3003", name: "@bo" }), reply);
    await pause(10);
    expect(said).toEqual([LINES.link("Ann", PAY), LINES.link("bo", PAY)]);
    t += 30_000;
    await bot.hear(msg("!cue"), reply);
    await pause(10);
    expect(said).toHaveLength(3);
  });

  it("passes a code to the relay with the cleaned name, always answers a link, and rations the other answers", async () => {
    const said: string[] = [];
    const claims: unknown[] = [];
    const results: Array<ClaimResult | null> = ["unknown_code", "unknown_code", "linked", null];
    const bot = new ChatBot({ payUrl: () => PAY, claim: async (c) => (claims.push(c), results.shift() ?? null), log: memoryLogger(), gapMs: 0 });
    const reply = async (text: string) => (said.push(text), true);
    await bot.hear(msg("!cue zzzz", { name: "  Ann​\n the great " }), reply);
    await bot.hear(msg("!cue yyyy"), reply);
    await bot.hear(msg("!cue 7kq2"), reply);
    await bot.hear(msg("!cue 7kq2", { chatter: "3003", name: "Bo" }), reply);
    await pause(10);
    expect(claims[0]).toEqual({ platform: "twitch", chatter: "2002", name: "Ann the great", code: "zzzz" });
    // The second wrong code inside the cooldown gets no answer; the link does.
    expect(said).toEqual([LINES.unknown("Ann the great"), LINES.linked("Ann"), LINES.offline("Bo")]);
  });

  it("sends one reply at a time per platform with a gap, and drops a backlog past its limit", async () => {
    const at: number[] = [];
    const log = memoryLogger();
    const bot = new ChatBot({ payUrl: () => PAY, claim: async () => null, log, gapMs: 30, maxQueued: 2 });
    const reply = async () => (at.push(Date.now()), true);
    for (const id of ["a", "b", "c", "d"]) await bot.hear(msg("!cue", { chatter: id }), reply);
    await until("the replies", () => at.length === 2);
    await pause(60);
    // The first went out at once; one more queued; the third and fourth found the queue full.
    expect(at.length).toBeLessThanOrEqual(3);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(25);
    expect(log.lines.filter((l) => l.msg === "chat replies backed up; one dropped").length).toBeGreaterThanOrEqual(1);
  });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "crowdcue-chat-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A Chat over fake platforms. `stored` writes accounts into chat.json first, as an earlier sign-in would have. */
async function setup(opts: { twitch?: FakeTwitch; youtube?: FakeYouTube; dir?: string; stored?: Record<string, unknown>; units?: { day: string; used: number }; onAir?: () => boolean; dailyUnits?: number; claim?: (c: unknown) => Promise<ClaimResult | null>; relay?: KickRelay } = {}) {
  const dir = opts.dir ?? dataDir();
  if (opts.stored) writeFileSync(join(dir, "chat.json"), JSON.stringify({ v: 1, accounts: opts.stored, ...(opts.units ? { youtubeUnits: opts.units } : {}) }));
  const listening: boolean[] = [];
  const claims: unknown[] = [];
  const log = memoryLogger();
  const chat = new Chat({
    config: {
      ...(opts.twitch ? { twitch: { clientId: "client" } } : {}),
      ...(opts.youtube ? { youtube: { clientId: "g-client", clientSecret: "secret", dailyUnits: opts.dailyUnits ?? 4000, minPollMs: 2000 } } : {}),
      urls: { ...opts.twitch?.urls, ...opts.youtube?.urls },
    },
    dataDir: dir,
    log,
    payUrl: () => PAY,
    claim: opts.claim ?? (async (c) => (claims.push(c), "linked")),
    onListening: (l) => listening.push(l),
    onAir: opts.onAir ?? (() => true),
    relay: opts.relay ?? { connected: false, send: () => false, chatReply: async () => false },
    timing: { reconnectMs: 10, detectMs: 20, retryMs: 20, minPollMs: 5, gapMs: 0, cooldownMs: 30_000 },
  });
  chat.start();
  cleanup.push(() => chat.stop());
  return { chat, listening, claims, log, dir, store: () => JSON.parse(readFileSync(join(dir, "chat.json"), "utf8")) };
}

async function twitch(): Promise<FakeTwitch> {
  const t = await new FakeTwitch().start();
  cleanup.push(() => t.stop());
  return t;
}

const signedIn = (t: FakeTwitch, expiresAt = Date.now() + 3600_000) => {
  const tok = t.issue();
  return { twitch: { access: tok.access_token, refresh: tok.refresh_token, expiresAt, id: t.broadcaster.id, name: t.broadcaster.login } };
};

const twitchView = (chat: Chat) => chat.view().platforms.find((p) => p.platform === "twitch")!;
const youtubeView = (chat: Chat) => chat.view().platforms.find((p) => p.platform === "youtube")!;

describe("a simulcast", () => {
  it("is off until the streamer turns it on, is kept across a restart, and then lets only Twitch names on stream", async () => {
    const a = await setup();
    expect(a.chat.view().simulcast).toBe(false);
    expect(["twitch", "youtube", "kick", undefined].map((p) => a.chat.nameOnStream(p as never))).toEqual([true, true, true, true]);
    a.chat.setSimulcast(true);
    expect(a.store().simulcast).toBe(true);
    const b = await setup({ dir: a.dir });
    expect(b.chat.view().simulcast).toBe(true);
    expect(["twitch", "youtube", "kick", undefined].map((p) => b.chat.nameOnStream(p as never))).toEqual([true, false, false, false]);
    b.chat.setSimulcast(false);
    expect(b.store().simulcast).toBeUndefined();
    expect(b.chat.nameOnStream("youtube")).toBe(true);
  });
});

describe("Twitch chat", () => {
  it("signs in with a device code, keeps the tokens to itself, then reads chat and answers in it", async () => {
    const t = await twitch();
    const { chat, listening, dir, store } = await setup({ twitch: t });
    expect(twitchView(chat)).toMatchObject({ state: "off", account: null });
    expect(chat.view().platforms.map((p) => [p.platform, p.state])).toEqual([
      ["twitch", "off"],
      ["youtube", "unavailable"],
      ["kick", "unavailable"],
    ]);
    const v = await chat.connect("twitch");
    expect(v).toMatchObject({ state: "authorizing", device: { userCode: "ABCDEFGH", verificationUri: "https://www.twitch.tv/activate?device-code=ABCDEFGH" } });
    await pause(50);
    t.approved = true;
    await until("listening", () => chat.listening, 5000);
    expect(listening).toEqual([true]);
    expect(twitchView(chat)).toEqual({ platform: "twitch", state: "listening", account: "streamer", device: null, problem: null });
    expect(JSON.stringify(chat.view())).not.toContain("at-");
    expect(store().accounts.twitch).toMatchObject({ id: "1001", name: "streamer", refresh: "rt-1" });
    expect(statSync(join(dir, "chat.json")).mode & 0o777).toBe(0o600);
    expect(t.subscriptions).toEqual([{ session: "session-1", type: "channel.chat.message", condition: { broadcaster_user_id: "1001", user_id: "1001" } }]);

    t.chat("!cue", { id: "2002", name: "Ann" }, {}, "frame-1");
    await until("the reply", () => t.sent.length === 1);
    expect(t.sent[0]).toMatchObject({ broadcaster_id: "1001", sender_id: "1001", message: LINES.link("Ann", PAY) });
    expect(t.sent[0]!.reply_parent_message_id).toMatch(/^chat-/);
  });

  it("links a chat name with a code, ignoring chat shared in from other channels and frames Twitch sent twice", async () => {
    const t = await twitch();
    const { chat, claims } = await setup({ twitch: t, stored: signedIn(t) });
    await until("listening", () => chat.listening);
    t.chat("!cue 7kq2", { id: "2002", name: "Ann" }, {}, "frame-a");
    t.chat("!cue 7kq2", { id: "2002", name: "Ann" }, {}, "frame-a");
    t.chat("!cue ZZZZ", { id: "4004", name: "Guest" }, { source_broadcaster_user_id: "9999" });
    t.chat("hello chat", { id: "5005", name: "Cy" });
    await until("the reply", () => t.sent.length >= 1);
    await pause(50);
    expect(claims).toEqual([{ platform: "twitch", chatter: "2002", name: "Ann", code: "7kq2" }]);
    expect(t.sent.map((s) => s.message)).toEqual([LINES.linked("Ann")]);
  });

  it("follows Twitch to a new socket without subscribing again, and drops the old one", async () => {
    const t = await twitch();
    const { chat } = await setup({ twitch: t, stored: signedIn(t) });
    await until("listening", () => chat.listening);
    t.moveSession();
    await until("the new socket", () => t.sockets.length === 2);
    await until("the old socket to close", () => t.sockets[0]!.ws.readyState === t.sockets[0]!.ws.CLOSED);
    expect(t.sockets[1]!.url).toContain("moved=");
    expect(t.subscriptions).toHaveLength(1);
    t.chat("!cue", undefined, {}, undefined, t.sockets[1]!.ws);
    await until("the reply", () => t.sent.length === 1);
    expect(chat.listening).toBe(true);
  });

  it("reconnects and subscribes again when the socket drops", async () => {
    const t = await twitch();
    const { chat, listening } = await setup({ twitch: t, stored: signedIn(t) });
    await until("listening", () => chat.listening);
    t.sockets[0]!.ws.terminate();
    await until("a second subscription", () => t.subscriptions.length === 2);
    expect(t.subscriptions[1]!.session).toBe("session-2");
    await until("listening again", () => chat.listening);
    expect(listening).toEqual([true, false, true]);
  });

  it("refreshes a token near its end before subscribing, and is signed out when Twitch refuses the refresh", async () => {
    const t = await twitch();
    const { chat, store, listening } = await setup({ twitch: t, stored: signedIn(t, Date.now() + 60_000) });
    await until("listening", () => chat.listening);
    expect(t.refreshes).toEqual(["rt-1"]);
    expect(store().accounts.twitch.refresh).toBe("rt-2");
    // Twitch forgets every token: the next subscription is refused and so is the refresh.
    t.access.clear();
    t.refresh.clear();
    t.sockets[0]!.ws.terminate();
    await until("signed out", () => twitchView(chat).state === "off");
    expect(twitchView(chat)).toMatchObject({ account: null, problem: "Twitch signed Crowdcue out: connect again" });
    expect(store().accounts.twitch).toBeUndefined();
    expect(listening.at(-1)).toBe(false);
  });

  it("stops when Twitch revokes the subscription, forgetting the account if access was withdrawn", async () => {
    const t = await twitch();
    const { chat, store } = await setup({ twitch: t, stored: signedIn(t) });
    await until("listening", () => chat.listening);
    t.revoke("authorization_revoked");
    await until("stopped", () => !chat.listening);
    expect(twitchView(chat)).toMatchObject({ state: "off", account: null, problem: "Twitch withdrew Crowdcue's access: connect again" });
    expect(store().accounts.twitch).toBeUndefined();
  });

  it("says so when its access can't read chat, and disconnecting revokes the token", async () => {
    const t = await twitch();
    t.subscribeStatus = [403];
    const { chat, store } = await setup({ twitch: t, stored: signedIn(t) });
    await until("the error", () => twitchView(chat).state === "error");
    expect(twitchView(chat).problem).toBe("Crowdcue's Twitch access can't read chat: connect again");
    await chat.disconnect("twitch");
    expect(t.revoked).toEqual(["at-1"]);
    expect(store().accounts.twitch).toBeUndefined();
    expect(twitchView(chat)).toMatchObject({ state: "off", account: null, problem: null });
  });

  it("logs a reply Twitch dropped", async () => {
    const t = await twitch();
    t.dropReason = "msg_duplicate";
    const { chat, log } = await setup({ twitch: t, stored: signedIn(t) });
    await until("listening", () => chat.listening);
    t.chat("!cue");
    await until("the warning", () => log.lines.some((l) => l.msg === "twitch dropped a reply"));
    expect(log.lines.find((l) => l.msg === "twitch dropped a reply")!.fields).toEqual({ reason: "msg_duplicate" });
  });
});

async function youtube(): Promise<FakeYouTube> {
  const y = await new FakeYouTube().start();
  cleanup.push(() => y.stop());
  return y;
}

const ytSignedIn = (y: FakeYouTube) => {
  const tok = y.issue();
  return { youtube: { access: tok.access_token, refresh: tok.refresh_token, expiresAt: Date.now() + 3600_000, id: "UCstreamer", name: "Streamer" } };
};
const pacificDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(Date.now());
const live = (chatId: string) => ({ id: "b1", snippet: { liveChatId: chatId, title: "Live" }, status: { lifeCycleStatus: "live" } });

describe("YouTube chat", () => {
  it("signs in with the device flow and Google's client secret, naming the channel", async () => {
    const y = await youtube();
    const { chat, store } = await setup({ youtube: y, onAir: () => false });
    const v = await chat.connect("youtube");
    expect(v).toMatchObject({ state: "authorizing", device: { userCode: "GQVQ-JKEC", verificationUri: "https://www.google.com/device" } });
    y.approved = true;
    await until("connected", () => youtubeView(chat).account === "Streamer", 5000);
    expect(youtubeView(chat)).toMatchObject({ state: "waiting", device: null, problem: null });
    expect(store().accounts.youtube).toMatchObject({ id: "UCstreamer", refresh: "yr-1" });
  });

  it("looks for the live stream only while on air, skips the chat from before, and answers", async () => {
    const y = await youtube();
    let onAir = false;
    const { chat, claims } = await setup({ youtube: y, stored: ytSignedIn(y), onAir: () => onAir });
    await pause(80);
    expect(y.calls.filter((c) => c.includes("liveBroadcasts"))).toEqual([]);
    expect(youtubeView(chat).state).toBe("waiting");
    onAir = true;
    await until("a look", () => y.calls.some((c) => c.includes("liveBroadcasts")));
    expect(chat.listening).toBe(false);
    y.say("chat-1", "!cue from before");
    y.say("chat-1", "!cue");
    y.broadcasts = [live("chat-1")];
    await until("listening", () => chat.listening);
    await pause(50);
    expect(y.inserted).toEqual([]);
    y.say("chat-1", "!cue");
    y.say("chat-1", "!cue 7kq2", { channelId: "UCbo", displayName: "@bo" });
    await until("the replies", () => y.inserted.length === 2);
    expect(y.inserted).toEqual([
      { liveChatId: "chat-1", text: LINES.link("ann", PAY) },
      { liveChatId: "chat-1", text: LINES.linked("bo") },
    ]);
    expect(claims).toEqual([{ platform: "youtube", chatter: "UCbo", name: "bo", code: "7kq2" }]);
  });

  it("goes back to looking when the chat ends or goes offline", async () => {
    const y = await youtube();
    y.broadcasts = [live("chat-1")];
    const { chat } = await setup({ youtube: y, stored: ytSignedIn(y) });
    await until("listening", () => chat.listening);
    y.broadcasts = [];
    y.ended.add("chat-1");
    await until("waiting", () => youtubeView(chat).state === "waiting");
    y.ended.clear();
    y.broadcasts = [live("chat-2")];
    await until("listening to the next", () => chat.listening && y.calls.at(-1) === "GET liveChat/messages");
    y.offline.add("chat-2");
    y.broadcasts = [];
    await until("waiting again", () => youtubeView(chat).state === "waiting");
  });

  it("stops at its daily units, counted across restarts, and when Google says they're gone", async () => {
    const y = await youtube();
    y.broadcasts = [live("chat-1")];
    const dir = dataDir();
    const first = await setup({ youtube: y, stored: ytSignedIn(y), dir, dailyUnits: 12 });
    await until("out of units", () => youtubeView(first.chat).state === "quota");
    expect(youtubeView(first.chat).problem).toBe("YouTube's daily allowance is used up; chat is read again after midnight Pacific time");
    // A look (1) and two reads (5 each): a third read would pass 12.
    expect(first.store().youtubeUnits).toEqual({ day: pacificDay(), used: 11 });
    first.chat.stop();
    const callsBefore = y.calls.length;
    const again = await setup({ youtube: y, dir, dailyUnits: 12 });
    await until("out of units again", () => youtubeView(again.chat).state === "quota");
    expect(y.calls.length).toBe(callsBefore);
    again.chat.stop();

    const fresh = await setup({ youtube: y, stored: ytSignedIn(y), dailyUnits: 4000 });
    await until("listening", () => fresh.chat.listening);
    y.quotaExceeded = true;
    await until("out of units", () => youtubeView(fresh.chat).state === "quota");
    expect(fresh.store().youtubeUnits.used).toBeGreaterThanOrEqual(4000);
  });
});

describe("Kick chat, read through the relay", () => {
  /** The relay link as the Kick adapter sees it, answering Connect and Disconnect the way the relay does. */
  function fakeLink(onSend: (m: { type: string }) => void) {
    const sent: Array<{ type: string }> = [];
    const replies: Array<{ text: string; replyTo?: string }> = [];
    const link = {
      connected: true,
      posts: true,
      send(m: { type: "kick_connect" } | { type: "kick_disconnect" }) {
        if (!link.connected) return false;
        sent.push(m);
        queueMicrotask(() => onSend(m));
        return true;
      },
      async chatReply(text: string, replyTo?: string) {
        replies.push({ text, ...(replyTo ? { replyTo } : {}) });
        return link.posts;
      },
    };
    return { link, sent, replies };
  }
  const kickView = (chat: Chat) => chat.view().platforms.find((p) => p.platform === "kick")!;
  const state = (over: Record<string, unknown>) => ({ type: "kick" as const, state: "off" as const, account: null, authorize: null, problem: null, ...over });

  it("is offered once the relay says it runs Kick, signs in by the relay's link, and answers chat through the relay", async () => {
    let chat!: Chat;
    const link = "https://id.kick.com/oauth/authorize?state=s1";
    const { link: relay, sent, replies } = fakeLink((m) => chat.onKick(m.type === "kick_connect" ? state({ state: "authorizing", authorize: { url: link, expiresAt: Date.now() + 600_000 } }) : state({})));
    const s = await setup({ relay });
    chat = s.chat;
    // An older relay never says: Kick stays unavailable, and Connect asks nothing.
    expect(kickView(chat)).toEqual({ platform: "kick", state: "unavailable", account: null, device: null, authorize: null, problem: null });
    expect((await chat.connect("kick"))!.state).toBe("unavailable");
    expect(sent).toEqual([]);

    chat.onKick(state({}));
    expect(kickView(chat).state).toBe("off");
    const v = await chat.connect("kick");
    expect(sent).toEqual([{ type: "kick_connect" }]);
    expect(v).toMatchObject({ platform: "kick", state: "authorizing", device: null, authorize: { url: link } });

    chat.onKick(state({ state: "listening", account: "MiraOnKick" }));
    expect(chat.listening).toBe(true);
    expect(s.listening).toEqual([true]);
    expect(kickView(chat)).toEqual({ platform: "kick", state: "listening", account: "MiraOnKick", device: null, authorize: null, problem: null });

    chat.onKickMessage({ id: "k-1", chatter: "77", name: "Ann", text: "!cue" });
    chat.onKickMessage({ id: "k-2", chatter: "88", name: "Bo", text: "!cue 7kq2" });
    chat.onKickMessage({ id: "k-3", chatter: "99", name: "Cy", text: "hello" });
    await until("the replies", () => replies.length === 2);
    expect(replies).toEqual([
      { text: LINES.link("Ann", PAY), replyTo: "k-1" },
      { text: LINES.linked("Bo"), replyTo: "k-2" },
    ]);
    expect(s.claims).toEqual([{ platform: "kick", chatter: "88", name: "Bo", code: "7kq2" }]);

    // The relay link drops: Kick isn't read until it is back.
    relay.connected = false;
    chat.relayChanged();
    expect(chat.listening).toBe(false);
    expect(s.listening).toEqual([true, false]);
    expect(kickView(chat)).toMatchObject({ state: "connecting", account: "MiraOnKick" });
    expect((await chat.disconnect("kick"))!.problem).toBe("Crowdcue's relay isn't connected: try again in a minute");
    relay.connected = true;
    chat.relayChanged();
    expect(s.listening).toEqual([true, false, true]);

    expect(await chat.disconnect("kick")).toMatchObject({ state: "off", account: null });
    expect(sent.at(-1)).toEqual({ type: "kick_disconnect" });
    expect(s.listening).toEqual([true, false, true, false]);
  });
});

describe("claim codes over the relay link", () => {
  it("waits for the relay's answer, and gives up when it doesn't come or the link is down", async () => {
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    const got: AgentToRelay[] = [];
    let answer = true;
    server.on("upgrade", (req, socket, head) =>
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (d) => {
          const m = JSON.parse(String(d)) as AgentToRelay;
          got.push(m);
          if (m.type === "hello") ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, hubPubkey: `02${"ab".repeat(32)}`, boot: "b1" }));
          if (m.type === "claim" && answer) ws.send(JSON.stringify({ type: "claim_result", id: m.id, result: m.code === "7KQ2" ? "linked" : "unknown_code" }));
        });
      }),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(
      () => new Promise((r) => server.close(r)),
      () => wss.close(),
    );
    const link = new RelayLink({
      url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
      log: memoryLogger(),
      hello: () => ({ type: "hello", v: PROTOCOL_VERSION, slug: "mira", token: "relay-token-0123456789", name: "Mira", nodePubkey: `02${"cd".repeat(32)}`, asset: { kind: "ckb", symbol: "CKB", decimals: 8 }, effects: [] }),
      onUp: () => undefined,
      onNeed: () => undefined,
      onHanded: () => undefined,
      onAbandoned: () => undefined,
      claimWaitMs: 1000,
    });
    expect(await link.claim({ platform: "twitch", chatter: "2002", name: "Ann", code: "7KQ2" })).toBeNull();
    link.start();
    cleanup.push(() => link.stop());
    await until("the link", () => link.connected);
    expect(await link.claim({ platform: "twitch", chatter: "2002", name: "Ann", code: "7KQ2" })).toBe("linked");
    expect(await link.claim({ platform: "youtube", chatter: "UCbo", name: "bo", code: "ZZZZ" })).toBe("unknown_code");
    expect(got.filter((m) => m.type === "claim")[0]).toMatchObject({ type: "claim", platform: "twitch", chatter: "2002", name: "Ann", code: "7KQ2" });
    answer = false;
    expect(await link.claim({ platform: "twitch", chatter: "2002", name: "Ann", code: "7KQ2" })).toBeNull();
    // A link that drops answers the claims still waiting at once, not when they time out.
    const asked = Date.now();
    const waiting = link.claim({ platform: "twitch", chatter: "2002", name: "Ann", code: "7KQ2" });
    await until("the claim to reach the relay", () => got.filter((m) => m.type === "claim").length === 4);
    for (const c of wss.clients) c.terminate();
    expect(await waiting).toBeNull();
    expect(Date.now() - asked).toBeLessThan(500);
    await until("the link back", () => link.connected);
    const again = link.claim({ platform: "twitch", chatter: "2002", name: "Ann", code: "7KQ2" });
    link.stop();
    expect(await again).toBeNull();
  });

  it("passes Kick's state and chat on, and waits for the relay to say a reply was posted", async () => {
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    const got: AgentToRelay[] = [];
    let answer = true;
    server.on("upgrade", (req, socket, head) =>
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (d) => {
          const m = JSON.parse(String(d)) as AgentToRelay;
          got.push(m);
          if (m.type === "hello") {
            ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, hubPubkey: `02${"ab".repeat(32)}`, boot: "b1" }));
            ws.send(JSON.stringify({ type: "kick", state: "listening", account: "MiraOnKick", authorize: null, problem: null }));
            ws.send(JSON.stringify({ type: "chat_message", platform: "kick", id: "k-1", chatter: "77", name: "Ann", text: "!cue" }));
          }
          if (m.type === "chat_reply" && answer) ws.send(JSON.stringify({ type: "chat_sent", id: m.id, sent: !m.text.includes("refused") }));
        });
      }),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(
      () => new Promise((r) => server.close(r)),
      () => wss.close(),
    );
    const kicks: unknown[] = [];
    const messages: unknown[] = [];
    const link = new RelayLink({
      url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
      log: memoryLogger(),
      hello: () => ({ type: "hello", v: PROTOCOL_VERSION, slug: "mira", token: "relay-token-0123456789", name: "Mira", nodePubkey: `02${"cd".repeat(32)}`, asset: { kind: "ckb", symbol: "CKB", decimals: 8 }, effects: [] }),
      onUp: () => undefined,
      onNeed: () => undefined,
      onHanded: () => undefined,
      onAbandoned: () => undefined,
      onKick: (k) => kicks.push(k),
      onChatMessage: (m) => messages.push(m),
      replyWaitMs: 1000,
    });
    expect(await link.chatReply("@Ann hi")).toBe(false);
    link.start();
    cleanup.push(() => link.stop());
    await until("Kick's chat", () => messages.length === 1);
    expect(kicks).toEqual([{ type: "kick", state: "listening", account: "MiraOnKick", authorize: null, problem: null }]);
    expect(messages).toEqual([{ type: "chat_message", platform: "kick", id: "k-1", chatter: "77", name: "Ann", text: "!cue" }]);
    expect(await link.chatReply("@Ann hi", "k-1")).toBe(true);
    expect(got.find((m) => m.type === "chat_reply")).toMatchObject({ platform: "kick", text: "@Ann hi", replyTo: "k-1" });
    expect(await link.chatReply("@Ann refused")).toBe(false);
    answer = false;
    expect(await link.chatReply("@Ann hi")).toBe(false);
    // A link that drops answers the replies still waiting at once.
    const asked = Date.now();
    const waiting = link.chatReply("@Ann hi");
    await until("the reply to reach the relay", () => got.filter((m) => m.type === "chat_reply").length === 4);
    for (const c of wss.clients) c.terminate();
    expect(await waiting).toBe(false);
    expect(Date.now() - asked).toBeLessThan(500);
  });
});
