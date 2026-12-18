import { MockObs } from "@crowdcue/mock-obs";
import { MockVts, VTS_ERROR } from "@crowdcue/mock-vts";
import { type AgentToOverlay, Effect, type FireMessage, type GameStatus, type GoalView, type OverlayToAgent } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { type Connection, OverlayCore } from "../src/core.js";
import type { GameLike, GameResult } from "../src/game.js";
import { MockStreamerbot } from "@crowdcue/mock-streamerbot";
import { StreamerbotClient, type StreamerbotLike } from "../src/streamerbot.js";
import type { PlayResult, PlayerLike } from "../src/music.js";
import { ObsClient } from "../src/obs.js";
import type { SocketFactory, SocketLike } from "../src/socket.js";
import type { SayResult, SpeechLike, TtsTarget } from "../src/speech.js";
import { VtsClient, reasonForError } from "../src/vts.js";

const socket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;
const TOKEN = "overlay-token-0123456789";
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const EFFECTS = [Effect.parse({ id: "wave", name: "Wave", emoji: "👋", price: "1000000", target: { kind: "vts.hotkey", hotkeyName: "wave" } }), Effect.parse({ id: "cheer", name: "Cheer", price: "500000", target: { kind: "overlay.alert" } })];

/** The cue agent's end of the overlay link. */
class FakeAgent {
  wss = new WebSocketServer({ port: 0 });
  got: OverlayToAgent[] = [];
  conns: WebSocket[] = [];
  accept = true;
  effects: Effect[] = EFFECTS;
  get url() {
    return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}`;
  }
  constructor() {
    this.wss.on("connection", (ws) => {
      this.conns.push(ws);
      ws.on("message", (data) => {
        const m = JSON.parse(String(data)) as OverlayToAgent;
        this.got.push(m);
        if (m.type !== "hello") return;
        if (!this.accept || m.token !== TOKEN) return ws.close(4003, "bad token");
        this.send({ type: "welcome", v: 1, streamer: { slug: "demo", name: "Demo" }, effects: this.effects }, ws);
      });
    });
  }
  send(m: AgentToOverlay | Record<string, unknown>, ws = this.conns.at(-1)!) {
    ws.send(JSON.stringify(m));
  }
  fire(n: number, over: Partial<FireMessage> = {}) {
    const effect = EFFECTS[0]!;
    this.send({ type: "fire", id: hash(n), effectId: effect.id, name: effect.name, emoji: "👋", target: effect.target, alert: { durationMs: 4000 }, deadline: Date.now() + 10_000, ttlMs: 10_000, ...over });
  }
  answers() {
    return this.got.filter((m): m is Extract<OverlayToAgent, { type: "ack" | "nack" }> => m.type === "ack" || m.type === "nack");
  }
  statuses() {
    return this.got.filter((m): m is Extract<OverlayToAgent, { type: "status" }> => m.type === "status");
  }
  async close() {
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(opts: { vts?: ConstructorParameters<typeof MockVts>[0]; token?: string; storedToken?: string | null; onAir?: boolean | null; effects?: Effect[]; obs?: boolean; speech?: SpeechLike; player?: PlayerLike; game?: GameLike; streamerbot?: StreamerbotLike } = {}) {
  const vts = await new MockVts({ port: 0, frameMs: 2, ...opts.vts }).start();
  const agent = new FakeAgent();
  if (opts.effects) agent.effects = opts.effects;
  const obs = opts.obs ? await new MockObs({ port: 0, password: "pw" }).start() : null;
  const store = { token: opts.storedToken ?? null };
  const alerts: FireMessage[] = [];
  const connections: Connection[] = [];
  const welcomes: Array<{ streamer: { slug: string; name: string }; payUrl?: string; units?: { symbol: string; decimals: number } }> = [];
  const goals: GoalView[] = [];
  const captions: Array<{ id: string; text: string; gone: boolean }> = [];
  const playing: Array<{ id: string; title: string; gone: boolean }> = [];
  const client = new VtsClient({ url: vts.url, pluginName: "Crowdcue", pluginDeveloper: "Crowdcue", tokens: { get: () => store.token, set: (t) => void (store.token = t) }, socket, onStatus: () => core.vtsChanged() });
  const obsClient = obs ? new ObsClient({ url: obs.url, password: "pw", socket, onStatus: () => core.obsChanged() }) : null;
  const core: OverlayCore = new OverlayCore({
    agentUrl: agent.url,
    token: opts.token ?? TOKEN,
    socket,
    vts: client,
    ...(obsClient ? { obs: obsClient } : {}),
    ...(opts.speech ? { speech: opts.speech } : {}),
    ...(opts.player ? { player: opts.player, musicUrl: (effectId: string, trackId: string) => `http://agent.test/overlay/music/${effectId}/${trackId}?token=t` } : {}),
    ...(opts.game ? { game: opts.game } : {}),
    ...(opts.streamerbot ? { streamerbot: opts.streamerbot } : {}),
    inObs: true,
    onAir: opts.onAir === undefined ? true : opts.onAir,
    ui: {
      connection: (c) => void connections.push(c),
      welcome: (w) => void welcomes.push(w),
      alert: (f) => void alerts.push(f),
      goal: (g) => void goals.push(g),
      caption: (f, text, ends) => {
        const c = { id: f.id, text, gone: false };
        captions.push(c);
        void ends.then(() => (c.gone = true));
      },
      nowPlaying: (f, track, ends) => {
        const p = { id: f.id, title: track.title, gone: false };
        playing.push(p);
        void ends.then(() => (p.gone = true));
      },
    },
  });
  cleanup.push(
    () => core.stop(),
    () => client.stop(),
    () => obsClient?.stop(),
    () => agent.close(),
    () => vts.stop(),
    () => obs?.stop(),
  );
  const start = async () => {
    client.start();
    obsClient?.start();
    core.start();
    await until(() => connections.includes("live")).catch(() => {
      throw new Error(`the overlay never went live: ${connections.join(" > ") || "no connection attempt"}; the agent saw ${agent.got.map((m) => m.type).join(", ") || "nothing"} on ${agent.conns.length} connection(s)`);
    });
  };
  const ready = async () => {
    await start();
    await until(() => client.status().state === "ready" && client.status().hotkeys !== undefined);
    await until(() => agent.statuses().at(-1)?.vts.hotkeys !== undefined);
  };
  return { vts, obs, agent, store, alerts, connections, welcomes, goals, captions, playing, client, core, start, ready };
}

describe("VTube Studio errors", () => {
  it("map to the reason a viewer is shown", () => {
    expect([200, 201, 202, 203, 8, 50, 1, 206, 999].map(reasonForError)).toEqual(["vts_queue_full", "vts_no_model", "vts_hotkey_not_found", "vts_cooldown", "vts_unauthenticated", "vts_unauthenticated", "vts_offline", "vts_error", "vts_error"]);
  });
});

describe("getting VTube Studio's permission", () => {
  it("asks for a token once, keeps it, and reports the model's hotkeys to the agent", async () => {
    const s = await setup();
    await s.ready();
    expect(s.store.token).toMatch(/^[0-9a-f]{64}$/);
    expect(s.vts.requests.map((r) => r.messageType).slice(0, 3)).toEqual(["AuthenticationTokenRequest", "AuthenticationRequest", "HotkeysInCurrentModelRequest"]);
    expect(s.vts.requests[0]!.data).toEqual({ pluginName: "Crowdcue", pluginDeveloper: "Crowdcue" });
    const last = s.agent.statuses().at(-1)!;
    expect(last).toMatchObject({ onAir: true, vts: { state: "ready", modelLoaded: true, modelName: "Mock Model" } });
    expect(last.vts.hotkeys!.map((h) => h.name)).toEqual(["Wave", "Hat", "Blush", "Spin"]);
  });

  it("reuses a stored token after VTube Studio restarts, without a second popup", async () => {
    const s = await setup();
    await s.ready();
    const token = s.store.token;
    s.vts.dropClients();
    await until(() => s.client.status().state !== "ready");
    await until(() => s.client.status().state === "ready", 5000);
    expect(s.store.token).toBe(token);
    expect(s.vts.requests.filter((r) => r.messageType === "AuthenticationTokenRequest")).toHaveLength(1);
  });

  it("stays unauthenticated while the popup is open, and becomes ready when the streamer clicks Allow", async () => {
    const s = await setup({ vts: { popup: "wait" } });
    await s.start();
    await until(() => s.client.status().state === "unauthenticated");
    expect(s.client.hint).toBe("waiting_for_allow");
    await until(() => s.agent.statuses().at(-1)?.vts.state === "unauthenticated");
    s.vts.answerPopup(true);
    await until(() => s.client.status().state === "ready");
    expect(s.client.hint).toBeNull();
  });

  it("says so when the streamer denies, and asks again only when told to", async () => {
    const s = await setup({ vts: { popup: "deny" } });
    await s.start();
    await until(() => s.client.hint === "denied");
    expect(s.client.status().state).toBe("unauthenticated");
    await new Promise((r) => setTimeout(r, 60));
    expect(s.vts.requests.filter((r) => r.messageType === "AuthenticationTokenRequest")).toHaveLength(1);
    s.vts.popup = "allow";
    s.client.retryPermission();
    await until(() => s.client.status().state === "ready");
  });

  it("asks again when the stored token was revoked", async () => {
    const s = await setup({ storedToken: "f".repeat(64) });
    await s.ready();
    expect(s.store.token).not.toBe("f".repeat(64));
    expect(s.vts.requests.map((r) => r.messageType).slice(0, 2)).toEqual(["AuthenticationRequest", "AuthenticationTokenRequest"]);
  });

  it("tells the streamer when VTube Studio's API is switched off", async () => {
    const s = await setup();
    s.vts.apiEnabled = false;
    await s.start();
    await until(() => s.client.hint === "api_off");
  });
});

describe("firing", () => {
  it("triggers the hotkey, shows the alert and acks", async () => {
    const s = await setup();
    await s.ready();
    s.agent.fire(1);
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack", id: hash(1) });
    await until(() => s.vts.triggered.length === 1);
    expect(s.vts.triggered[0]).toMatchObject({ name: "Wave", plugin: "Crowdcue" });
    expect(s.alerts.map((a) => a.id)).toEqual([hash(1)]);
  });

  it("fires an id only once and repeats its first answer", async () => {
    const s = await setup();
    await s.ready();
    s.agent.fire(1);
    await until(() => s.agent.answers().length === 1);
    s.agent.fire(1);
    s.agent.fire(1);
    await until(() => s.agent.answers().length === 3);
    await new Promise((r) => setTimeout(r, 40));
    expect(s.vts.triggered).toHaveLength(1);
    expect(s.alerts).toHaveLength(1);
    expect(new Set(s.agent.answers().map((a) => a.type))).toEqual(new Set(["ack"]));
    expect(s.core.counters).toEqual({ fired: 1, refused: 0, duplicates: 2 });
  });

  it.each([
    [VTS_ERROR.HotkeyQueueFull, "vts_queue_full"],
    [VTS_ERROR.HotkeyCooldownNotOver, "vts_cooldown"],
    [VTS_ERROR.HotkeyUnknownExecutionFailure, "vts_error"],
  ])("answers not fired when VTube Studio refuses with error %i", async (errorID, reason) => {
    const s = await setup();
    await s.ready();
    s.vts.failNext.push(errorID);
    s.agent.fire(1);
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", id: hash(1), reason });
    expect(s.alerts).toEqual([]);
    expect(s.vts.triggered).toEqual([]);
  });

  it("answers not fired for a hotkey the model doesn't have, or when no model is loaded", async () => {
    const s = await setup();
    await s.ready();
    s.agent.fire(1, { target: { kind: "vts.hotkey", hotkeyName: "Backflip" } });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", reason: "vts_hotkey_not_found" });
    s.vts.modelLoaded = false;
    s.agent.fire(2);
    await until(() => s.agent.answers().length === 2);
    expect(s.agent.answers()[1]).toMatchObject({ type: "nack", reason: "vts_no_model" });
    // The refusal made the overlay look again, and the agent hears there is no model.
    await until(() => s.agent.statuses().at(-1)?.vts.modelLoaded === false);
  });

  it("really fills VTube Studio's queue under a burst and reports each refusal", async () => {
    const s = await setup({ vts: { frameMs: 40, queueSize: 3, hotkeys: Array.from({ length: 8 }, (_, i) => ({ hotkeyID: `id${i}`, name: `k${i}` })) } });
    await s.ready();
    for (let i = 0; i < 8; i++) s.agent.fire(100 + i, { target: { kind: "vts.hotkey", hotkeyId: `id${i}` } });
    await until(() => s.agent.answers().length === 8);
    const acks = s.agent.answers().filter((a) => a.type === "ack");
    const nacks = s.agent.answers().filter((a) => a.type === "nack");
    expect(acks.length).toBeGreaterThanOrEqual(3);
    expect(nacks.length).toBeGreaterThanOrEqual(1);
    expect(nacks.every((a) => a.type === "nack" && a.reason === "vts_queue_full")).toBe(true);
    // Everything acked is executed; nothing refused is.
    await until(() => s.vts.triggered.length === acks.length, 5000);
    expect(s.alerts).toHaveLength(acks.length);
  });

  it("answers not fired when VTube Studio is frozen, within the time the agent allows", async () => {
    const s = await setup();
    await s.ready();
    s.vts.silent = true;
    const t0 = Date.now();
    s.agent.fire(1, { ttlMs: 1200 });
    await until(() => s.agent.answers().length === 1);
    expect(Date.now() - t0).toBeLessThan(1200);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", reason: "vts_error" });
    expect(s.alerts).toEqual([]);
  });

  it("answers not fired when VTube Studio isn't running or hasn't allowed the plugin", async () => {
    const s = await setup({ vts: { popup: "wait" } });
    await s.start();
    await until(() => s.client.status().state === "unauthenticated");
    s.agent.fire(1);
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", reason: "vts_unauthenticated" });
    await s.vts.stop();
    await until(() => s.client.status().state === "disconnected" || s.client.status().state === "connecting");
    s.agent.fire(2);
    await until(() => s.agent.answers().length === 2);
    expect(s.agent.answers()[1]).toMatchObject({ type: "nack", reason: "vts_offline" });
  });

  it("fires an alert-only effect without VTube Studio", async () => {
    const s = await setup({ vts: { popup: "wait" } });
    await s.start();
    s.agent.fire(1, { effectId: "cheer", name: "Cheer", target: { kind: "overlay.alert" } });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack" });
    expect(s.alerts).toHaveLength(1);
  });

  it("answers not fired for an effect kind it doesn't know, instead of leaving the viewer waiting", async () => {
    const s = await setup();
    await s.ready();
    s.agent.send({ type: "fire", id: hash(9), effectId: "laser", name: "Laser", target: { kind: "obs.filter", filter: "laser" }, alert: false, deadline: Date.now() + 10_000, ttlMs: 10_000 });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toEqual({ type: "nack", id: hash(9), reason: "unknown_target" });
  });

  it("does not show an alert the streamer turned off", async () => {
    const s = await setup();
    await s.ready();
    s.agent.fire(1, { alert: false });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack" });
    expect(s.alerts).toEqual([]);
  });
});

describe("the link to the agent", () => {
  it("reports going off air and back on", async () => {
    const s = await setup({ onAir: null });
    await s.ready();
    expect(s.agent.statuses().at(-1)!.onAir).toBeNull();
    s.core.setOnAir(false);
    await until(() => s.agent.statuses().at(-1)!.onAir === false);
    s.core.setOnAir(true);
    await until(() => s.agent.statuses().at(-1)!.onAir === true);
  });

  it("says when its page is hidden, and when it is shown again", async () => {
    const s = await setup({ onAir: null });
    await s.ready();
    expect(s.agent.statuses().at(-1)!.hidden).toBeUndefined();
    s.core.setHidden(true);
    await until(() => s.agent.statuses().at(-1)!.hidden === true);
    s.core.setHidden(false);
    await until(() => s.agent.statuses().at(-1)!.hidden === undefined);
  });

  it("reconnects after the agent drops and sends its status again", async () => {
    const s = await setup();
    await s.ready();
    const before = s.agent.statuses().length;
    s.agent.conns.at(-1)!.terminate();
    await until(() => s.connections.includes("offline"));
    await until(() => s.connections.filter((c) => c === "live").length === 2, 5000);
    await until(() => s.agent.statuses().length > before);
    expect(s.agent.statuses().at(-1)!.vts.state).toBe("ready");
  });

  it("answers pings", async () => {
    const s = await setup();
    await s.ready();
    s.agent.send({ type: "ping", t: 42 });
    await until(() => s.agent.got.some((m) => m.type === "pong" && m.t === 42));
  });

  it("stands by when a newer overlay takes over, and takes the stream back when its source goes on air", async () => {
    const s = await setup();
    await s.ready();
    const ws = s.agent.conns.at(-1)!;
    s.agent.send({ type: "replaced" }, ws);
    ws.close(4000, "replaced");
    await until(() => s.connections.includes("replaced"));
    await new Promise((r) => setTimeout(r, 700));
    expect(s.agent.conns).toHaveLength(1); // no reconnect while standing by
    s.core.setOnAir(true);
    await until(() => s.agent.conns.length === 2);
    await until(() => s.connections.filter((c) => c === "live").length === 2);
  });

  it("shows a refused token and keeps the overlay quiet", async () => {
    const s = await setup({ token: "wrong-token-0123456789" });
    s.client.start();
    s.core.start();
    await until(() => s.connections.includes("refused"));
    expect(s.connections).not.toContain("live");
  });
});

describe("the pay link", () => {
  it("reaches the page when the agent learns it after the overlay connected", async () => {
    const s = await setup();
    await s.start();
    expect(s.welcomes.at(-1)?.payUrl).toBeUndefined();
    s.agent.send({ type: "welcome", v: 1, streamer: { slug: "demo", name: "Demo" }, effects: EFFECTS, payUrl: "https://pay.example/s/demo" });
    await until(() => s.welcomes.length === 2);
    expect(s.welcomes[1]).toMatchObject({ streamer: { slug: "demo" }, payUrl: "https://pay.example/s/demo" });
    // A second welcome changes nothing else: still live, nothing to answer.
    expect(s.connections.at(-1)).toBe("live");
    expect(s.agent.answers()).toEqual([]);
  });
});

describe("goals", () => {
  it("passes goal updates and the amount units to the page, and keeps the agent's clock from its pings", async () => {
    const s = await setup();
    await s.start();
    s.agent.send({ type: "welcome", v: 1, streamer: { slug: "demo", name: "Demo" }, effects: EFFECTS, units: { symbol: "CKB", decimals: 8 } });
    await until(() => s.welcomes.length === 2);
    expect(s.welcomes[1]!.units).toEqual({ symbol: "CKB", decimals: 8 });

    const view: GoalView = { id: "g1", kind: "goal", title: "Hat rain", mode: "refundable", target: "30000000", options: [{ id: "go", label: "Hat rain", total: "0", pledges: 0 }], startedAt: Date.now(), endsAt: Date.now() + 60_000, minPledge: "1000000", maxPledge: "10000000", suggested: [], phase: "open" };
    s.agent.send({ type: "goal", goal: view });
    await until(() => s.goals.length === 1);
    expect(s.goals[0]).toEqual(view);

    // The agent's clock runs 90 s ahead of this one.
    const before = s.agent.got.filter((m) => m.type === "pong").length;
    s.agent.send({ type: "ping", t: Date.now() + 90_000 });
    await until(() => s.agent.got.filter((m) => m.type === "pong").length > before);
    expect(Math.abs(s.core.agentNow() - (Date.now() + 90_000))).toBeLessThan(500);
  });
});

describe("combo effects", () => {
  it("fire every step at once, and count as fired when any step did", async () => {
    const s = await setup();
    await s.ready();
    s.agent.fire(1, { target: { kind: "combo", steps: [{ kind: "vts.tint", color: "#ff0000", alpha: 255, mix: 1, durationMs: 5000 }, { kind: "vts.hotkey", hotkeyName: "Wave" }, { kind: "vts.expression", expressionFile: "Cry.exp3.json", durationMs: 5000, fadeTime: 0.25 }] } as never });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack", id: hash(1) });
    expect(s.vts.actions.some((a) => a.type === "tint")).toBe(true);
    await until(() => s.vts.triggered.length === 1);
  });

  it("are not charged when no step could run, with the first step's reason", async () => {
    const s = await setup();
    await s.ready();
    s.agent.fire(2, { target: { kind: "combo", steps: [{ kind: "vts.expression", expressionFile: "Cry.exp3.json", durationMs: 5000, fadeTime: 0.25 }, { kind: "vts.item", fileName: "anvil.png", size: 0.25, durationMs: 3000, order: 10, knock: 12 }] } as never });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", id: hash(2), reason: "vts_not_found" });
    expect(s.alerts).toEqual([]);
  });

  it("make the overlay read only the lists its effects use", async () => {
    const s = await setup();
    await s.ready();
    // The test agent's effects are a hotkey and an alert: nothing to read.
    await new Promise((r) => setTimeout(r, 100));
    expect(s.vts.requests.map((r) => r.messageType)).not.toContain("ItemListRequest");
    expect(s.client.status().items).toBeUndefined();
  });
});

describe("OBS effects", () => {
  const shake = Effect.parse({ id: "shake", name: "Shake", price: "1000000", target: { kind: "obs.filter", sourceName: "Webcam", filterName: "Shake" } });
  const boss = Effect.parse({ id: "boss", name: "Boss", price: "1000000", target: { kind: "combo", steps: [{ kind: "vts.tint", color: "#ff0000" }, { kind: "obs.filter", sourceName: "Webcam", filterName: "Red" }] } });

  it("connect to OBS only when an effect uses it, report its state, and run its steps", async () => {
    const s = await setup({ effects: [...EFFECTS, shake, boss], obs: true });
    await s.ready();
    await until(() => s.agent.statuses().at(-1)?.obs?.state === "ready" && s.agent.statuses().at(-1)?.obs?.missing !== undefined);
    expect(s.agent.statuses().at(-1)!.obs).toEqual({ state: "ready", version: "31.0.2", scene: "Main", missing: [] });
    s.agent.fire(1, { effectId: "shake", target: shake.target });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack", id: hash(1) });
    expect(s.obs!.filter("Webcam", "Shake")!.enabled).toBe(true);

    // A combo of a VTube Studio tint and an OBS filter: fired if either ran.
    s.obs!.removeFilter("Webcam", "Red");
    s.agent.fire(2, { effectId: "boss", target: boss.target });
    await until(() => s.agent.answers().length === 2);
    expect(s.agent.answers()[1]).toMatchObject({ type: "ack", id: hash(2) });
    expect(s.vts.actions.some((a) => a.type === "tint")).toBe(true);
  });

  it("leave OBS out of the status when no effect uses it, and refuse an OBS step with no OBS link as offline", async () => {
    const s = await setup();
    await s.ready();
    expect(s.agent.statuses().every((m) => !("obs" in m))).toBe(true);
    s.agent.fire(3, { effectId: "shake", target: shake.target });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", reason: "obs_offline" });
  });
});

/** Speech the test controls: each say() waits for the test to start it, fail it, or let it time out. */
class FakeSpeech implements SpeechLike {
  available = true;
  said: Array<{ text: string; target: TtsTarget; start: () => void; fail: (detail: string) => void; end: () => void }> = [];
  cancelled = 0;
  status() {
    return this.available ? { available: true, voices: [{ name: "Samantha", lang: "en-US", default: true }] } : { available: false };
  }
  say(text: string, target: TtsTarget, timeoutMs: number): Promise<SayResult> {
    return new Promise((resolve) => {
      let end!: () => void;
      const done = new Promise<void>((r) => (end = r));
      const timer = setTimeout(() => resolve({ ok: false, reason: "tts_failed", detail: "speech didn't start in time" }), timeoutMs);
      this.said.push({ text, target, start: () => (clearTimeout(timer), resolve({ ok: true, done })), fail: (detail) => (clearTimeout(timer), resolve({ ok: false, reason: "tts_failed", detail })), end });
    });
  }
  cancel() {
    this.cancelled++;
  }
}

describe("messages read aloud", () => {
  const say = Effect.parse({ id: "say", name: "Say it", emoji: "💬", price: "1000000", target: { kind: "overlay.tts", voice: "Samantha" }, message: {} });
  const captionOnly = Effect.parse({ id: "show", name: "Show it", price: "1000000", target: { kind: "overlay.tts", speak: false }, message: {} });
  const ttsFire = (s: Awaited<ReturnType<typeof setup>>, n: number, message: string | undefined, e = say) => s.agent.fire(n, { effectId: e.id, name: e.name, target: e.target, ...(message === undefined ? {} : { message }) });
  const ended = (s: Awaited<ReturnType<typeof setup>>) => s.agent.got.filter((m) => m.type === "ended");

  it("reports what the browser can say, only when an effect reads messages", async () => {
    const speech = new FakeSpeech();
    const s = await setup({ effects: [...EFFECTS, say], speech });
    await s.ready();
    expect(s.agent.statuses().at(-1)!.speech).toEqual({ available: true, voices: [{ name: "Samantha", lang: "en-US", default: true }] });
    speech.available = false;
    s.core.speechChanged();
    await until(() => s.agent.statuses().at(-1)!.speech?.available === false);
    const plain = await setup({ speech: new FakeSpeech() });
    await plain.ready();
    expect(plain.agent.statuses().every((m) => !("speech" in m))).toBe(true);
  });

  it("acks once speech has started, shows the caption while it is read, and says when it has ended", async () => {
    const speech = new FakeSpeech();
    const s = await setup({ effects: [...EFFECTS, say], speech });
    await s.ready();
    ttsFire(s, 1, "hello chat");
    await until(() => speech.said.length === 1);
    expect(speech.said[0]).toMatchObject({ text: "hello chat", target: { voice: "Samantha" } });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.agent.answers()).toHaveLength(0); // not before speech starts
    speech.said[0]!.start();
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack", id: hash(1) });
    expect(s.captions).toEqual([{ id: hash(1), text: "hello chat", gone: false }]);
    expect(ended(s)).toHaveLength(0);
    speech.said[0]!.end();
    await until(() => ended(s).length === 1);
    expect(ended(s)[0]).toEqual({ type: "ended", id: hash(1) });
    expect(s.captions[0]!.gone).toBe(true);
  });

  it("nacks when speech fails or never starts, or there is no text or no speech; nothing is shown", async () => {
    const speech = new FakeSpeech();
    const s = await setup({ effects: [...EFFECTS, say], speech });
    await s.ready();
    ttsFire(s, 1, "one");
    await until(() => speech.said.length === 1);
    speech.said[0]!.fail("speech error: synthesis-failed");
    ttsFire(s, 2, "two", say);
    ttsFire(s, 3, undefined);
    await until(() => s.agent.answers().length === 3, 6000); // two times out (4 s budget)
    const byId = Object.fromEntries(s.agent.answers().map((a) => [a.id, a]));
    expect(byId[hash(1)]).toMatchObject({ type: "nack", reason: "tts_failed", detail: "speech error: synthesis-failed" });
    expect(byId[hash(2)]).toMatchObject({ type: "nack", reason: "tts_failed", detail: "speech didn't start in time" });
    expect(byId[hash(3)]).toMatchObject({ type: "nack", reason: "tts_failed", detail: "the message has no text" });
    expect(s.captions).toEqual([]);
    const mute = await setup({ effects: [...EFFECTS, say] });
    await mute.ready();
    ttsFire(mute, 4, "hi");
    await until(() => mute.agent.answers().length === 1);
    expect(mute.agent.answers()[0]).toMatchObject({ type: "nack", reason: "tts_unavailable" });
  }, 10_000);

  it("shows a caption-only message at once, with no speech needed", async () => {
    const s = await setup({ effects: [...EFFECTS, captionOnly] });
    await s.ready();
    ttsFire(s, 5, "just text", captionOnly);
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack", id: hash(5) });
    expect(s.captions).toEqual([{ id: hash(5), text: "just text", gone: false }]);
  });

  it("stops reading when another overlay takes over", async () => {
    const speech = new FakeSpeech();
    const s = await setup({ effects: [...EFFECTS, say], speech });
    await s.ready();
    s.agent.send({ type: "replaced" });
    await until(() => speech.cancelled === 1);
  });
});

class FakePlayer implements PlayerLike {
  available = true;
  played: Array<{ url: string; volume: number; start: () => void; fail: (detail: string) => void; end: () => void }> = [];
  stopped = 0;
  status() {
    return { available: this.available };
  }
  play(url: string, volume: number, timeoutMs: number): Promise<PlayResult> {
    return new Promise((resolve) => {
      let end!: () => void;
      const done = new Promise<void>((r) => (end = r));
      const timer = setTimeout(() => resolve({ ok: false, reason: "track_failed", detail: "the song didn't start in time" }), timeoutMs);
      this.played.push({ url, volume, start: () => (clearTimeout(timer), resolve({ ok: true, done })), fail: (detail) => (clearTimeout(timer), resolve({ ok: false, reason: "track_failed", detail })), end });
    });
  }
  stop() {
    this.stopped++;
  }
}

describe("song requests", () => {
  const song = Effect.parse({ id: "song", name: "Song request", emoji: "🎵", price: "1000000", target: { kind: "overlay.track", volume: 0.5 }, request: { tracks: [{ id: "rain", title: "Rain", artist: "Me", file: "rain.ogg" }] } });
  const songFire = (s: Awaited<ReturnType<typeof setup>>, n: number, track: { id: string; title: string; artist?: string } | undefined) => s.agent.fire(n, { effectId: song.id, name: song.name, target: song.target, ...(track ? { track } : {}) });
  const ended = (s: Awaited<ReturnType<typeof setup>>) => s.agent.got.filter((m) => m.type === "ended");

  it("reports whether the browser may play, only when an effect plays songs", async () => {
    const player = new FakePlayer();
    const s = await setup({ effects: [...EFFECTS, song], player });
    await s.ready();
    expect(s.agent.statuses().at(-1)!.music).toEqual({ available: true });
    player.available = false;
    s.core.musicChanged();
    await until(() => s.agent.statuses().at(-1)!.music?.available === false);
    const plain = await setup({ player: new FakePlayer() });
    await plain.ready();
    expect(plain.agent.statuses().every((m) => !("music" in m))).toBe(true);
    const noPlayer = await setup({ effects: [...EFFECTS, song] });
    await noPlayer.ready();
    expect(noPlayer.agent.statuses().at(-1)!.music).toEqual({ available: false });
  });

  it("plays the song's file from the agent, acks once it is playing, shows it, and says when it is over", async () => {
    const player = new FakePlayer();
    const s = await setup({ effects: [...EFFECTS, song], player });
    await s.ready();
    songFire(s, 1, { id: "rain", title: "Rain", artist: "Me" });
    await until(() => player.played.length === 1);
    expect(player.played[0]).toMatchObject({ url: "http://agent.test/overlay/music/song/rain?token=t", volume: 0.5 });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.agent.answers()).toHaveLength(0); // not before it plays
    player.played[0]!.start();
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack", id: hash(1) });
    expect(s.playing).toEqual([{ id: hash(1), title: "Rain", gone: false }]);
    expect(s.captions).toEqual([]);
    player.played[0]!.end();
    await until(() => ended(s).length === 1);
    expect(s.playing[0]!.gone).toBe(true);
  });

  it("nacks when the song fails, names none, or there is no player; nothing is shown", async () => {
    const player = new FakePlayer();
    const s = await setup({ effects: [...EFFECTS, song], player });
    await s.ready();
    songFire(s, 1, { id: "rain", title: "Rain" });
    await until(() => player.played.length === 1);
    player.played[0]!.fail("the song couldn't be loaded");
    songFire(s, 2, undefined);
    await until(() => s.agent.answers().length === 2);
    expect(s.agent.answers()).toEqual([
      { type: "nack", id: hash(1), reason: "track_failed", detail: "the song couldn't be loaded" },
      { type: "nack", id: hash(2), reason: "track_failed", detail: "the request names no song" },
    ]);
    const bare = await setup({ effects: [...EFFECTS, song] });
    await bare.ready();
    songFire(bare, 3, { id: "rain", title: "Rain" });
    await until(() => bare.agent.answers().length === 1);
    expect(bare.agent.answers()[0]).toMatchObject({ type: "nack", reason: "player_unavailable" });
    expect([...s.playing, ...bare.playing, ...s.alerts, ...bare.alerts]).toEqual([]);
  });

  it("stops the song when another overlay takes over, or this one stops", async () => {
    const player = new FakePlayer();
    const s = await setup({ effects: [...EFFECTS, song], player });
    await s.ready();
    s.agent.send({ type: "replaced" });
    await until(() => player.stopped === 1);
    s.core.stop();
    expect(player.stopped).toBe(2);
  });
});

/** A game that answers each run when the test says, or at once with `answer`. */
class FakeGame implements GameLike {
  state: GameStatus = { state: "ready", game: "Test Garden", actions: [{ id: "spawn-slime" }] };
  wanted: boolean | null = null;
  answer: GameResult | null = null;
  readonly runs: Array<{ id: string; action: string; params: unknown; tap: { effect: string; viewer?: string }; timeoutMs: number; finish: (r: GameResult) => void }> = [];
  status(): GameStatus {
    return this.state;
  }
  need(on: boolean): void {
    this.wanted = on;
  }
  run(id: string, action: string, params: unknown, tap: { effect: string; viewer?: string }, timeoutMs: number): Promise<GameResult> {
    return new Promise((resolve) => {
      this.runs.push({ id, action, params, tap, timeoutMs, finish: resolve });
      if (this.answer) resolve(this.answer);
    });
  }
}

describe("game actions", () => {
  const slime = Effect.parse({ id: "slime", name: "Slime", emoji: "🟢", price: "1000000", target: { kind: "game.action", action: "spawn-slime", params: { count: 3 } } });
  const fireSlime = (s: Awaited<ReturnType<typeof setup>>, n: number) => s.agent.fire(n, { effectId: slime.id, name: slime.name, target: slime.target, viewerName: "ann" });

  it("connects to the game and reports it only when an effect uses one", async () => {
    const game = new FakeGame();
    const s = await setup({ effects: [...EFFECTS, slime], game });
    await s.ready();
    expect(game.wanted).toBe(true);
    expect(s.agent.statuses().at(-1)!.game).toEqual({ state: "ready", game: "Test Garden", actions: [{ id: "spawn-slime" }] });
    game.state = { state: "disconnected" };
    s.core.gameChanged();
    await until(() => s.agent.statuses().at(-1)!.game?.state === "disconnected");
    const plainGame = new FakeGame();
    const plain = await setup({ game: plainGame });
    await plain.ready();
    expect(plainGame.wanted).toBe(false);
    expect(plain.agent.statuses().every((m) => !("game" in m))).toBe(true);
  });

  it("acks only once the game says the action happened, with the params and who sent it", async () => {
    const game = new FakeGame();
    const s = await setup({ effects: [...EFFECTS, slime], game });
    await s.ready();
    fireSlime(s, 1);
    await until(() => game.runs.length === 1);
    expect(game.runs[0]).toMatchObject({ action: "spawn-slime", params: { count: 3 }, tap: { effect: "Slime", viewer: "ann" } });
    expect(game.runs[0]!.timeoutMs).toBeLessThanOrEqual(4000);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.agent.answers()).toHaveLength(0); // not before the game answers
    game.runs[0]!.finish({ ok: true });
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack" });
    expect(s.alerts.map((a) => a.name)).toEqual(["Slime"]);
  });

  it("is not charged when the game is busy, doesn't offer it, or isn't there", async () => {
    const game = new FakeGame();
    const s = await setup({ effects: [...EFFECTS, slime], game });
    await s.ready();
    game.answer = { ok: false, reason: "game_busy", detail: "a boss fight is on" };
    fireSlime(s, 1);
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", reason: "game_busy", detail: "a boss fight is on" });
    const none = await setup({ effects: [...EFFECTS, slime] });
    await none.ready();
    expect(none.agent.statuses().at(-1)!.game).toEqual({ state: "disconnected" });
    fireSlime(none, 2);
    await until(() => none.agent.answers().length === 1);
    expect(none.agent.answers()[0]).toMatchObject({ type: "nack", reason: "game_offline" });
    expect(s.alerts).toHaveLength(0);
  });
});

describe("Streamer.bot actions", () => {
  const cake = Effect.parse({ id: "cake", name: "Cake", emoji: "🎂", price: "1000000", target: { kind: "streamerbot.action", action: "VNyan: throw a cake", args: { size: 2 } } });
  const fireCake = (s: Awaited<ReturnType<typeof setup>>, n: number) => s.agent.fire(n, { effectId: cake.id, name: cake.name, target: cake.target, viewerName: "ann" });
  async function withBot(o: ConstructorParameters<typeof MockStreamerbot>[0] = {}) {
    const bot = new MockStreamerbot({ actions: [{ name: "VNyan: throw a cake" }], ...o });
    await bot.start();
    let core: { streamerbotChanged(): void } | null = null;
    const client = new StreamerbotClient({ url: bot.url, socket, onStatus: () => core?.streamerbotChanged() });
    client.start();
    const s = await setup({ effects: [...EFFECTS, cake], streamerbot: client });
    core = s.core;
    cleanup.push(async () => {
      client.stop();
      await bot.stop();
    });
    await s.ready();
    return { s, bot, client };
  }

  it("connects to Streamer.bot only when an effect runs one of its actions, and reports what it has", async () => {
    const { s } = await withBot();
    await until(() => s.agent.statuses().at(-1)!.streamerbot?.state === "ready");
    expect(s.agent.statuses().at(-1)!.streamerbot).toEqual({ state: "ready", version: "0.2.6", actions: [{ name: "VNyan: throw a cake", enabled: true }] });
    const bot = new MockStreamerbot({ actions: [{ name: "A" }] });
    await bot.start();
    const idle = new StreamerbotClient({ url: bot.url, socket, onStatus: () => undefined });
    idle.start();
    cleanup.push(async () => {
      idle.stop();
      await bot.stop();
    });
    const plain = await setup({ streamerbot: idle });
    await plain.ready();
    await new Promise((r) => setTimeout(r, 100));
    expect(bot.counters.connections).toBe(0);
    expect(plain.agent.statuses().every((m) => !("streamerbot" in m))).toBe(true);
  });

  it("acks once Streamer.bot takes the request, which carries the arguments, the effect and the viewer", async () => {
    const { s, bot } = await withBot();
    await until(() => s.agent.statuses().at(-1)!.streamerbot?.state === "ready");
    fireCake(s, 1);
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "ack" });
    expect(bot.runs[0]).toMatchObject({ name: "VNyan: throw a cake", args: { size: 2, crowdcueEffect: "Cake", crowdcueViewer: "ann" } });
    expect(s.alerts.map((a) => a.name)).toEqual(["Cake"]);
  });

  it("is not charged when the action is turned off, Streamer.bot hangs, or no Streamer.bot is there", async () => {
    const { s, bot } = await withBot();
    await until(() => s.agent.statuses().at(-1)!.streamerbot?.state === "ready");
    bot.setEnabled("VNyan: throw a cake", false);
    fireCake(s, 1);
    await until(() => s.agent.answers().length === 1);
    expect(s.agent.answers()[0]).toMatchObject({ type: "nack", reason: "sb_error" });
    const none = await setup({ effects: [...EFFECTS, cake] });
    await none.ready();
    expect(none.agent.statuses().at(-1)!.streamerbot).toEqual({ state: "disconnected" });
    fireCake(none, 2);
    await until(() => none.agent.answers().length === 1);
    expect(none.agent.answers()[0]).toMatchObject({ type: "nack", reason: "sb_offline" });
    expect(s.alerts).toHaveLength(0);
  });
});
