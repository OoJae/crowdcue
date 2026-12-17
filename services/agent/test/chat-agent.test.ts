import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentToRelay, PROTOCOL_VERSION } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { LINES } from "../src/chat/index.js";
import { AgentConfig, memoryLogger, startAgent } from "../src/index.js";
import { FakeTwitch } from "./fake-chat.js";
import { FakeFnn, effects } from "./fakes.js";

const HUB = `03${"cd".repeat(32)}`;
const CODE = "overlay-token-123456";
const PAY = "https://pay.example/s/mira";
const until = async (what: string, cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

class NodeFnn extends FakeFnn {
  async nodeInfo() {
    return { pubkey: `02${"ab".repeat(32)}` };
  }
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/**
 * The relay's agent endpoint: welcomes the agent with the pay page, and links any claim with code
 * 7KQ2. With `kick`, it plays the relay's Kick app too: off at first, a link on Connect, and every
 * reply posted.
 */
async function fakeRelay(opts: { kick?: boolean } = {}) {
  const got: AgentToRelay[] = [];
  let kickState: Record<string, unknown> = { type: "kick", state: "off", account: null, authorize: null, problem: null };
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer();
  server.on("upgrade", (req, socket, head) =>
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (d) => {
        const m = JSON.parse(String(d)) as AgentToRelay;
        got.push(m);
        if (m.type === "hello") {
          ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, hubPubkey: HUB, boot: "b1", payUrl: PAY }));
          if (opts.kick) ws.send(JSON.stringify(kickState));
        }
        if (m.type === "claim") ws.send(JSON.stringify({ type: "claim_result", id: m.id, result: m.code.toUpperCase() === "7KQ2" ? "linked" : "unknown_code" }));
        if (m.type === "kick_connect") ws.send(JSON.stringify((kickState = { type: "kick", state: "authorizing", account: null, authorize: { url: "https://id.kick.com/oauth/authorize?state=s1", expiresAt: Date.now() + 600_000 }, problem: null })));
        if (m.type === "kick_disconnect") ws.send(JSON.stringify((kickState = { type: "kick", state: "off", account: null, authorize: null, problem: null })));
        if (m.type === "chat_reply") ws.send(JSON.stringify({ type: "chat_sent", id: m.id, sent: true }));
      });
    }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(
    () => new Promise((r) => server.close(r)),
    () => wss.close(),
  );
  /** What the relay says about Kick when the agent next connects, without telling the one connected now. */
  const kickNext = (m: Record<string, unknown>) => void (kickState = m);
  /** Sends to the connected agent; a `kick` message is also what the next agent hears on connecting. */
  const push = (m: Record<string, unknown>) => {
    if (m.type === "kick") kickState = m;
    for (const c of wss.clients) c.send(JSON.stringify(m));
  };
  return { url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/agent`, got, push, kickNext, drop: () => wss.clients.forEach((c) => c.terminate()) };
}

describe("the agent's chat bot", () => {
  it("is signed in from the studio, tells the relay it listens, and links a chat name end to end", async () => {
    const twitch = await new FakeTwitch().start();
    cleanup.push(() => twitch.stop());
    const relay = await fakeRelay();
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-chat-agent-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = AgentConfig.parse({
      slug: "mira",
      name: "Mira",
      network: "testnet",
      fnn: { wsUrl: false },
      seed: "11".repeat(32),
      relay: { url: relay.url, token: "relay-token-123456" },
      overlay: { token: CODE, host: "127.0.0.1", port: 0 },
      hub: { pubkey: HUB, accept: false },
      dataDir: dir,
      effects: effects([{ id: "wave" }]),
      chat: { twitch: { clientId: "client" }, urls: twitch.urls },
    });
    const agent = await startAgent(config, { fnn: new NodeFnn(), log: memoryLogger(), chatTiming: { gapMs: 0, reconnectMs: 10 } });
    cleanup.push(() => agent.abort());
    const call = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
      const res = await fetch(`${agent.url}${path}`, {
        method: init.method ?? "GET",
        headers: { origin: "https://studio.example", "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const owner = (await call("/studio/api/session", { method: "POST", body: { setupCode: CODE } })).body.token as string;
    const dock = (await call("/studio/api/dock", { token: owner })).body.key as string;
    await until("the relay link", () => relay.got.some((m) => m.type === "hello"));

    expect((await call("/studio/api/chat")).status).toBe(401);
    expect((await call("/studio/api/chat", { token: dock })).status).toBe(403);
    const before = await call("/studio/api/chat", { token: owner });
    expect(before.body).toEqual({
      listening: false,
      platforms: [
        { platform: "twitch", state: "off", account: null, device: null, problem: null },
        { platform: "youtube", state: "unavailable", account: null, device: null, problem: null },
        { platform: "kick", state: "unavailable", account: null, device: null, authorize: null, problem: null },
      ],
      simulcast: false,
    });
    expect((await call("/studio/api/chat/nowhere/connect", { method: "POST", token: owner })).status).toBe(404);

    const started = await call("/studio/api/chat/twitch/connect", { method: "POST", token: owner });
    expect(started.body.platforms[0]).toMatchObject({ state: "authorizing", device: { userCode: "ABCDEFGH" } });
    twitch.approved = true;
    await until("the relay to hear the bot listens", () => relay.got.some((m) => m.type === "chat" && m.listening));
    const on = (await call("/studio/api/chat", { token: owner })).body;
    expect(on.listening).toBe(true);
    expect(on.platforms[0]).toMatchObject({ platform: "twitch", state: "listening", account: "streamer" });

    const health = (await (await fetch(`${agent.url}/health`)).json()) as { chat: unknown };
    expect(health.chat).toEqual({ listening: true, twitch: "listening", youtube: "unavailable", kick: "unavailable" });
    // The account name (the login "streamer") never shows; the overlay's "streamerbot" key is no leak.
    expect(JSON.stringify(health)).not.toMatch(/\bstreamer\b/);

    twitch.chat("!cue 7kq2", { id: "2002", name: "Ann" });
    await until("the linked reply", () => twitch.sent.length === 1);
    expect(relay.got.find((m) => m.type === "claim")).toMatchObject({ platform: "twitch", chatter: "2002", name: "Ann", code: "7kq2" });
    expect(twitch.sent[0]!.message).toBe(LINES.linked("Ann"));
    twitch.chat("!cue", { id: "3003", name: "Bo" });
    await until("the link reply", () => twitch.sent.length === 2);
    expect(twitch.sent[1]!.message).toBe(LINES.link("Bo", PAY));

    // A relay that restarts is told again: it keeps no record of which streamers' chat is read.
    const hellos = relay.got.filter((m) => m.type === "hello").length;
    relay.drop();
    await until("the agent back", () => relay.got.filter((m) => m.type === "hello").length > hellos);
    const sinceBack = () => relay.got.slice(relay.got.findLastIndex((m) => m.type === "hello"));
    await until("the relay told again", () => sinceBack().some((m) => m.type === "chat" && m.listening));

    const off = await call("/studio/api/chat/twitch/disconnect", { method: "POST", token: owner });
    expect(off.body.listening).toBe(false);
    expect(off.body.platforms[0]).toMatchObject({ platform: "twitch", state: "off", account: null });
    await until("the relay to hear the bot stopped", () => relay.got.filter((m) => m.type === "chat").at(-1)?.listening === false);
  });

  it("reads and answers Kick chat through the relay, which runs Kick's side", async () => {
    const relay = await fakeRelay({ kick: true });
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-chat-agent-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = AgentConfig.parse({
      slug: "mira",
      name: "Mira",
      network: "testnet",
      fnn: { wsUrl: false },
      seed: "11".repeat(32),
      relay: { url: relay.url, token: "relay-token-123456" },
      overlay: { token: CODE, host: "127.0.0.1", port: 0 },
      hub: { pubkey: HUB, accept: false },
      dataDir: dir,
      effects: effects([{ id: "wave" }]),
    });
    const agent = await startAgent(config, { fnn: new NodeFnn(), log: memoryLogger(), chatTiming: { gapMs: 0 } });
    cleanup.push(() => agent.abort());
    const call = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
      const res = await fetch(`${agent.url}${path}`, {
        method: init.method ?? "GET",
        headers: { origin: "https://studio.example", "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const owner = (await call("/studio/api/session", { method: "POST", body: { setupCode: CODE } })).body.token as string;
    const kickView = async () => (await call("/studio/api/chat", { token: owner })).body.platforms.find((p: { platform: string }) => p.platform === "kick");
    await until("the relay to say how Kick stands", () => agent.chat.kick.view().state === "off");
    expect(await kickView()).toEqual({ platform: "kick", state: "off", account: null, device: null, authorize: null, problem: null });

    // Connect: the relay hands back the link to Kick's page.
    const started = await call("/studio/api/chat/kick/connect", { method: "POST", token: owner });
    expect(started.body.platforms[2]).toMatchObject({ platform: "kick", state: "authorizing", authorize: { url: "https://id.kick.com/oauth/authorize?state=s1" } });
    // The streamer allows it on Kick; the relay says so.
    relay.push({ type: "kick", state: "listening", account: "MiraOnKick", authorize: null, problem: null });
    await until("the relay to hear the bot listens", () => relay.got.some((m) => m.type === "chat" && m.listening));
    expect(await kickView()).toMatchObject({ state: "listening", account: "MiraOnKick" });
    const health = (await (await fetch(`${agent.url}/health`)).json()) as { chat: unknown };
    expect(health.chat).toEqual({ listening: true, twitch: "unavailable", youtube: "unavailable", kick: "listening" });

    // A claim code typed in Kick chat goes to the relay as Kick's, and the answer goes back to that message.
    const msgId = "0d7f6b0e-1f62-4b8e-9d8b-3f1a2c4d5e6f";
    relay.push({ type: "chat_message", platform: "kick", id: msgId, chatter: "77", name: "Ann", text: "!cue 7kq2" });
    await until("the reply", () => relay.got.some((m) => m.type === "chat_reply"));
    expect(relay.got.find((m) => m.type === "claim")).toMatchObject({ platform: "kick", chatter: "77", name: "Ann", code: "7kq2" });
    expect(relay.got.find((m) => m.type === "chat_reply")).toMatchObject({ platform: "kick", text: LINES.linked("Ann"), replyTo: msgId });
    relay.push({ type: "chat_message", platform: "kick", id: "m2", chatter: "88", name: "Bo", text: "!cue" });
    await until("the link reply", () => relay.got.filter((m) => m.type === "chat_reply").length === 2);
    expect(relay.got.filter((m) => m.type === "chat_reply")[1]).toMatchObject({ text: LINES.link("Bo", PAY), replyTo: "m2" });

    // Without the relay, Kick isn't read; back, it is again.
    const hellos = relay.got.filter((m) => m.type === "hello").length;
    relay.drop();
    await until("Kick to wait for the relay", () => agent.chat.kick.view().state === "connecting");
    expect(agent.chat.listening).toBe(false);
    await until("the agent back", () => relay.got.filter((m) => m.type === "hello").length > hellos);
    await until("Kick read again", () => agent.chat.listening);
    const sinceBack = () => relay.got.slice(relay.got.findLastIndex((m) => m.type === "hello"));
    await until("the relay told again", () => sinceBack().some((m) => m.type === "chat" && m.listening));

    // A relay that comes back without the Kick account (say, Kick signed the streamer out meanwhile) is told chat isn't read.
    relay.kickNext({ type: "kick", state: "off", account: null, authorize: null, problem: "Kick signed Crowdcue out: connect again" });
    const hellosAgain = relay.got.filter((m) => m.type === "hello").length;
    relay.drop();
    await until("the agent back again", () => relay.got.filter((m) => m.type === "hello").length > hellosAgain);
    await until("Kick off", () => agent.chat.kick.view().state === "off");
    await until("the relay told chat isn't read", () => sinceBack().filter((m) => m.type === "chat").at(-1)?.listening === false);
    expect(await kickView()).toMatchObject({ state: "off", problem: "Kick signed Crowdcue out: connect again" });

    const off = await call("/studio/api/chat/kick/disconnect", { method: "POST", token: owner });
    expect(off.body.platforms[2]).toMatchObject({ platform: "kick", state: "off", account: null });
    expect(relay.got.some((m) => m.type === "kick_disconnect")).toBe(true);
    await until("the relay to hear the bot stopped", () => relay.got.filter((m) => m.type === "chat").at(-1)?.listening === false);
  });
});
