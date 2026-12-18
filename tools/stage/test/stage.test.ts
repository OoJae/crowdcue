import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Server } from "node:http";
import { PROTOCOL_VERSION } from "@crowdcue/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { STAGE_EFFECTS, STAGE_GOAL } from "../src/effects.ts";
import { goalLoop } from "../src/goals.ts";
import { startServer } from "../src/server.ts";
import { Stage, type StageEvent } from "../src/stage.ts";

const TOKEN = "t".repeat(32);
const PAY = "https://hub.example/s/demo";
const hash = () => `0x${randomBytes(32).toString("hex")}`;
const until = async <T>(what: string, f: () => T | undefined | null | false, ms = 8000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** The agent's side of the overlay's socket: a welcome, then fires; collects the answers. */
let wss: WebSocketServer;
let agent: WebSocket | null = null;
const answers: Array<Record<string, any>> = [];
const statuses: Array<Record<string, any>> = [];
let stage: Stage;
let server: Server;
let base: string;
const events: StageEvent[] = [];

const fire = (effectId: string) => {
  const e = STAGE_EFFECTS.find((x) => x.id === effectId)!;
  const id = hash();
  agent!.send(JSON.stringify({ type: "fire", id, effectId, name: e.name, emoji: e.emoji, target: e.target, alert: { durationMs: 1000 }, deadline: Date.now() + 10_000, ttlMs: 10_000 }));
  return id;
};
const answerTo = (id: string) => until(`the answer to ${id.slice(0, 10)}`, () => answers.find((a) => a.id === id));

beforeAll(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === "hello") {
        if (m.token !== TOKEN) return ws.close(4001);
        agent = ws;
        ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, streamer: { slug: "demo", name: "Crowdcue demo" }, effects: STAGE_EFFECTS, payUrl: PAY, units: { symbol: "CKB", decimals: 8 } }));
      } else if (m.type === "status") statuses.push(m);
      else if (m.type === "ack" || m.type === "nack") answers.push(m);
    });
  });
  await new Promise((r) => wss.once("listening", r));
  const port = (wss.address() as AddressInfo).port;
  stage = new Stage({ agentUrl: `http://127.0.0.1:${port}`, overlayToken: TOKEN, refuseForMs: 5000, reclaimMs: 1500, goalGapMs: 60_000 });
  stage.on((e) => events.push(e));
  await stage.start();
  server = await startServer({ stage, pagePath: join(import.meta.dirname, "../public/index.html"), port: 0, host: "127.0.0.1", refuseEveryMs: 0 });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Ready once the overlay has told the agent that VTube Studio and OBS are connected.
  await until("VTube Studio and OBS connected", () => statuses.find((s) => s.vts?.state === "ready" && s.obs?.state === "ready"), 10_000);
}, 20_000);

afterAll(async () => {
  await stage.stop();
  await new Promise((r) => server.close(r));
  await new Promise((r) => wss.close(r));
});

describe("the stage", () => {
  it("connects to the agent as the overlay, with the streamer's effects and pay page", () => {
    expect(stage.state.connection).toBe("live");
    expect(stage.state.streamer).toEqual({ slug: "demo", name: "Crowdcue demo" });
    expect(stage.state.payUrl).toBe(PAY);
    expect(stage.state.effects.map((e) => e.id)).toEqual(STAGE_EFFECTS.map((e) => e.id));
    // What viewers can't see stays off the public page.
    expect(JSON.stringify(stage.state.effects)).not.toContain("target");
  });

  it("serves the brand's fonts and marks from /brand/, and nothing else from there", async () => {
    const mark = await fetch(`${base}/brand/mark.svg`);
    expect(mark.status).toBe(200);
    expect(mark.headers.get("content-type")).toBe("image/svg+xml");
    expect(await mark.text()).toContain("<svg");
    const font = await fetch(`${base}/brand/fraunces-latin-soft-normal.woff2`);
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect((await fetch(`${base}/brand/index.html`)).status).toBe(404);
    expect((await fetch(`${base}/brand/..%2Findex.html`)).status).toBe(404);
    expect((await fetch(`${base}/brand/nope.svg`)).status).toBe(404);
  });

  it("fires a hotkey tap, acks it and records it as fired", async () => {
    const id = fire("wave");
    expect((await answerTo(id)).type).toBe("ack");
    expect(stage.state.taps[0]).toMatchObject({ id, effectId: "wave", outcome: "fired" });
    // VTube Studio runs a hotkey a frame after it accepts it, so the event comes just after the ack.
    await until("the Wave hotkey run", () => events.some((e) => e.type === "hotkey" && e.name === "Wave"));
    expect(stage.state.counts.fired).toBe(1);
  });

  it("toggles the hat with each Hat tap", async () => {
    await answerTo(fire("hat"));
    await until("the hat on", () => stage.state.avatar.hat);
    await new Promise((r) => setTimeout(r, 3100)); // the effect's cooldown
    await answerTo(fire("hat"));
    await until("the hat off", () => !stage.state.avatar.hat);
  });

  it("refuses the next hotkey on request: that tap is nacked and not charged, the next fires", async () => {
    const r = await fetch(`${base}/api/refuse`, { method: "POST" });
    expect(r.status).toBe(200);
    expect(stage.state.refuseNext).not.toBeNull();
    const refused = fire("spin");
    expect(await answerTo(refused)).toMatchObject({ type: "nack", reason: "vts_queue_full" });
    expect(stage.state.taps[0]).toMatchObject({ id: refused, outcome: "not_charged", reason: "vts_queue_full" });
    expect(stage.state.refuseNext).toBeNull();
    expect((await answerTo(fire("spin"))).type).toBe("ack");
  });

  it("throws the tomato: loaded, flown at the model, then unloaded", async () => {
    const id = fire("tomato");
    expect((await answerTo(id)).type).toBe("ack");
    await until("the tomato unloaded", () => events.find((e) => e.type === "item" && e.phase === "unload"), 6000);
    const phases = events.filter((e) => e.type === "item").map((e) => (e as Extract<StageEvent, { type: "item" }>).phase);
    expect(phases[0]).toBe("load");
    expect(phases).toContain("move");
  });

  it("rocks Cue from the tomato's hit, and headbangs: poses from the parameters, back to rest after", async () => {
    const poses = () => events.filter((e): e is Extract<StageEvent, { type: "pose" }> => e.type === "pose").map((e) => e.pose);
    // The tomato above hit Cue: its head turned and came back.
    expect(poses().some((p) => p.angleX !== 0)).toBe(true);
    expect(poses().at(-1)).toEqual({ angleX: 0, angleY: 0, angleZ: 0, posX: 0, posY: 0 });
    const before = poses().length;
    expect((await answerTo(fire("headbang"))).type).toBe("ack");
    await until("the headbang to end", () => poses().length > before + 10 && poses().at(-1)!.angleY === 0 && poses().at(-1)!.posY === 0, 6000);
    const ys = poses().slice(before).map((p) => p.angleY);
    expect(Math.max(...ys)).toBeGreaterThan(10);
    expect(Math.min(...ys)).toBeLessThan(-10);
  }, 10_000);

  it("runs OBS effects and boss mode, and puts everything back after", async () => {
    expect((await answerTo(fire("confetti"))).type).toBe("ack");
    expect(events.some((e) => e.type === "obs" && e.action.type === "item" && e.action.source === "Confetti" && e.action.enabled)).toBe(true);
    expect((await answerTo(fire("boss"))).type).toBe("ack");
    await until("boss mode on", () => stage.state.avatar.tint === "#ff2a2a" && stage.state.avatar.look === "Boss" && stage.state.avatar.expressions.includes("Angry.exp3.json"));
    await until("boss mode off", () => stage.state.avatar.tint === null && stage.state.avatar.look === null && stage.state.avatar.expressions.length === 0, 7000);
  }, 15_000);

  it("counts a re-sent answer once", async () => {
    const before = stage.state.taps.length;
    const id = fire("cheer");
    await answerTo(id);
    // The agent asks again (as after a reconnect): the overlay answers the same, once more.
    agent!.send(JSON.stringify({ type: "fire", id, effectId: "cheer", name: "Cheer", target: { kind: "overlay.alert" }, alert: { durationMs: 1000 }, deadline: Date.now() + 10_000, ttlMs: 10_000 }));
    await until("the second answer", () => answers.filter((a) => a.id === id).length >= 2);
    expect(stage.state.taps.length).toBe(before + 1);
  });

  it("stands aside when another overlay takes the node, then takes it back", async () => {
    const was = agent;
    // What the agent tells the older overlay when a newer one connects.
    was!.send(JSON.stringify({ type: "replaced" }));
    was!.close(4000, "replaced");
    await until("the stage to stand aside", () => stage.state.connection === "replaced");
    // reclaimMs is 1500 in this test.
    await until("the stage to connect again", () => agent !== was && stage.state.connection === "live", 6000);
  }, 10_000);

  it("shows goals as the agent sends them", async () => {
    const now = Date.now();
    const goal = { id: "g1", kind: "goal", title: STAGE_GOAL.title, mode: "refundable", target: STAGE_GOAL.target, options: [{ id: "boss", label: "Boss mode", total: "50000000", pledges: 1 }], startedAt: now, endsAt: now + 60_000, minPledge: STAGE_GOAL.minPledge, maxPledge: STAGE_GOAL.maxPledge, suggested: [], phase: "open" };
    agent!.send(JSON.stringify({ type: "goal", goal }));
    await until("the goal on the stage", () => stage.state.goals[0]?.id === "g1");
    agent!.send(JSON.stringify({ type: "goal", goal: { ...goal, phase: "ended", result: "missed", closedAt: now + 1 } }));
    await until("the goal ended", () => stage.state.goals[0]?.phase === "ended");
  });

  it("serves the page, the state, the feed and the pay page's QR code", async () => {
    const page = await fetch(base);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Tap an effect on your phone");
    const st = (await (await fetch(`${base}/api/state`)).json()) as { connection: string; goalGapMs: number | null };
    expect(st.connection).toBe("live");
    // The page counts down to the next goal from this.
    expect(st.goalGapMs).toBe(60_000);
    const qr = await fetch(`${base}/qr.svg`);
    expect(qr.headers.get("content-type")).toBe("image/svg+xml");
    expect(await qr.text()).toContain("<svg");
    const feed = await fetch(`${base}/events`);
    const reader = feed.body!.getReader();
    let text = "";
    while (!text.includes("event: state")) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(text).toContain('"connection":"live"');
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/demo`)).status).toBe(404);
  });

  it("serves the demo video's page and the video in ranges, when it has one", async () => {
    const video = join(mkdtempSync(join(tmpdir(), "stage-demo-")), "demo.mp4");
    const bytes = randomBytes(1000);
    writeFileSync(video, bytes);
    const s2 = await startServer({ stage, pagePath: join(import.meta.dirname, "../public/index.html"), demoPath: video, port: 0, host: "127.0.0.1" });
    try {
      const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
      const page = await fetch(`${b2}/demo`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('src="/demo.mp4"');
      const all = await fetch(`${b2}/demo.mp4`);
      expect(all.status).toBe(200);
      expect(all.headers.get("accept-ranges")).toBe("bytes");
      expect(Buffer.from(await all.arrayBuffer()).equals(bytes)).toBe(true);
      const part = await fetch(`${b2}/demo.mp4`, { headers: { range: "bytes=100-199" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 100-199/1000");
      expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(100, 200))).toBe(true);
      const tail = await fetch(`${b2}/demo.mp4`, { headers: { range: "bytes=-10" } });
      expect(tail.headers.get("content-range")).toBe("bytes 990-999/1000");
      expect((await fetch(`${b2}/demo.mp4`, { headers: { range: "bytes=2000-" } })).status).toBe(416);
      const head = await fetch(`${b2}/demo.mp4`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe("video/mp4");
      expect(head.headers.get("content-length")).toBe("1000");
    } finally {
      await new Promise((r) => s2.close(r));
    }
  });
});

describe("the goal loop", () => {
  const fakeAgent = (goals: unknown[], post: { status: number; body: unknown }) => {
    const calls: Array<{ method: string; auth: string | null; body: unknown }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, auth: (init?.headers as Record<string, string> | undefined)?.authorization ?? null, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (method === "GET") return new Response(JSON.stringify(goals));
      return new Response(JSON.stringify(post.body), { status: post.status });
    }) as unknown as typeof fetch;
    return { f, calls };
  };

  it("starts the stage's goal when none is open, with the dock key", async () => {
    const a = fakeAgent([], { status: 201, body: { id: "x", title: STAGE_GOAL.title, endsAt: Date.now() + 1000 } });
    const loop = goalLoop({ agentUrl: "http://agent", key: "dock-key", spec: STAGE_GOAL, gapMs: 60_000, fetch: a.f });
    expect(await loop.tick()).toBe("started");
    loop.stop();
    expect(a.calls[1]).toMatchObject({ method: "POST", auth: "Bearer dock-key", body: STAGE_GOAL });
  });

  it("leaves an open goal alone, and waits out the gap after one ends", async () => {
    const open = fakeAgent([{ id: "a", phase: "open", endsAt: Date.now() + 1000 }], { status: 201, body: {} });
    const l1 = goalLoop({ agentUrl: "http://agent", key: "k", spec: STAGE_GOAL, gapMs: 60_000, fetch: open.f });
    expect(await l1.tick()).toBe("open");
    l1.stop();
    const ended = fakeAgent([{ id: "a", phase: "ended", endsAt: Date.now() - 1000, closedAt: Date.now() - 1000 }], { status: 201, body: {} });
    const l2 = goalLoop({ agentUrl: "http://agent", key: "k", spec: STAGE_GOAL, gapMs: 60_000, fetch: ended.f });
    expect(await l2.tick()).toBe("waiting");
    l2.stop();
    expect(ended.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("reports a refusal (the stream has ended) without throwing", async () => {
    const a = fakeAgent([], { status: 409, body: { error: "refused" } });
    const loop = goalLoop({ agentUrl: "http://agent", key: "k", spec: STAGE_GOAL, gapMs: 0, fetch: a.f });
    expect(await loop.tick()).toBe("refused");
    loop.stop();
  });
});
