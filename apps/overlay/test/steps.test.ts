import { MockVts } from "@crowdcue/mock-vts";
import { VtsStep, type VtsStatus } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { SocketFactory, SocketLike } from "../src/socket.js";
import { VtsClient, reasonForError } from "../src/vts.js";

const socket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;
const until = async (cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** The overlay's VTube Studio client, allowed and ready, against the stand-in. `random` 0.25 throws from the left. */
async function ready(opts: ConstructorParameters<typeof MockVts>[0] = {}) {
  const vts = await new MockVts({ port: 0, frameMs: 2, ...opts }).start();
  const store = { token: null as string | null };
  const statuses: VtsStatus[] = [];
  const client = new VtsClient({ url: vts.url, pluginName: "Crowdcue", pluginDeveloper: "Crowdcue", tokens: { get: () => store.token, set: (t) => void (store.token = t) }, socket, onStatus: (s) => void statuses.push(s), random: () => 0.25 });
  cleanup.push(
    () => client.stop(),
    () => vts.stop(),
  );
  client.start();
  await until(() => client.status().state === "ready" && client.status().hotkeys !== undefined);
  return { vts, client, statuses };
}
const step = (s: Record<string, unknown>) => VtsStep.parse(s);

describe("what an effect needs from VTube Studio", () => {
  it("reads only the lists the effects use, and reports them", async () => {
    const s = await ready();
    expect(s.client.status().items).toBeUndefined();
    s.client.need({ items: true });
    await until(() => s.client.status().items !== undefined);
    expect(s.client.status().items).toEqual(["tomato.png", "heart.png", "confetti"]);
    expect(s.client.status().expressions).toBeUndefined();
    const asked = s.vts.requests.map((r) => r.messageType);
    expect(asked).toContain("ItemListRequest");
    expect(asked).not.toContain("ExpressionStateRequest");
    expect(asked).not.toContain("PostProcessingListRequest");
    s.client.need({ expressions: true, presets: true });
    await until(() => s.client.status().expressions !== undefined && s.client.status().presets !== undefined);
    expect(s.client.status()).toMatchObject({ expressions: ["Smile.exp3.json", "Angry.exp3.json"], presets: ["Boss", "Glow"] });
    // No longer needed: no longer listed.
    expect(s.client.status().items).toBeUndefined();
  });

  it("maps the new error ids to what a viewer is told", () => {
    expect([651, 751, 1203, 453, 652, 250, 753, 754, 800, 1200, 454, 1206].map(reasonForError)).toEqual(["vts_not_found", "vts_not_found", "vts_not_found", "vts_not_found", "vts_no_model", "vts_no_model", "vts_busy", "vts_busy", "vts_busy", "vts_busy", "vts_busy", "vts_error"]);
  });
});

describe("an expression", () => {
  it("goes on, and off again when its time is up; a second tap while it is on keeps it on longer", async () => {
    const s = await ready();
    const smile = step({ kind: "vts.expression", expressionFile: "Smile.exp3.json", durationMs: 500 });
    expect(await s.client.perform(smile)).toMatchObject({ ok: true });
    expect(s.vts.expressions[0]!.active).toBe(true);
    expect(s.vts.requests.find((r) => r.messageType === "ExpressionActivationRequest")!.data).toEqual({ expressionFile: "Smile.exp3.json", active: true, fadeTime: 0.25 });
    await wait(300);
    expect(await s.client.perform(smile)).toMatchObject({ ok: true });
    await wait(350);
    expect(s.vts.expressions[0]!.active).toBe(true);
    await until(() => !s.vts.expressions[0]!.active, 2000);
    expect(s.vts.actions.filter((a) => a.type === "expression").map((a) => (a as { active: boolean }).active)).toEqual([true, true, false]);
  });

  it("isn't charged when the streamer already has it on, or the model has no such expression", async () => {
    const s = await ready();
    s.vts.expressions[1]!.active = true;
    expect(await s.client.perform(step({ kind: "vts.expression", expressionFile: "Angry.exp3.json" }))).toMatchObject({ ok: false, reason: "vts_busy" });
    expect(await s.client.perform(step({ kind: "vts.expression", expressionFile: "Cry.exp3.json" }))).toMatchObject({ ok: false, reason: "vts_not_found" });
    expect(s.vts.actions).toEqual([]);
  });

  it("is still turned off when VTube Studio was away at the time", async () => {
    const s = await ready();
    expect(await s.client.perform(step({ kind: "vts.expression", expressionFile: "Smile.exp3.json", durationMs: 500 }))).toMatchObject({ ok: true });
    s.vts.dropClients();
    await until(() => s.client.status().state !== "ready");
    await wait(600);
    expect(s.vts.expressions[0]!.active).toBe(true);
    await until(() => !s.vts.expressions[0]!.active, 6000);
  });
});

describe("a thrown item", () => {
  it("loads off-screen, flies at the model, knocks its head, falls away and is unloaded", async () => {
    const s = await ready();
    const t0 = Date.now();
    const r = await s.client.perform(step({ kind: "vts.item", fileName: "tomato.png", durationMs: 1000 }));
    expect(r).toMatchObject({ ok: true });
    const load = s.vts.actions.find((a) => a.type === "item.load") as Extract<(typeof s.vts.actions)[number], { type: "item.load" }>;
    expect(load).toMatchObject({ fileName: "tomato.png", x: -1.35, size: 0.25 });
    const loadReq = s.vts.requests.find((r) => r.messageType === "ItemLoadRequest")!.data;
    expect(loadReq).toMatchObject({ unloadWhenPluginDisconnects: true, fadeTime: 0, failIfOrderTaken: false, order: 10 });
    // It was answered once it was on its way, not after the whole flight.
    expect(Date.now() - t0).toBeLessThan(400);
    const fly = s.vts.actions.find((a) => a.type === "item.move") as Extract<(typeof s.vts.actions)[number], { type: "item.move" }>;
    // At the model (position -0.2 in the stand-in), a little above its centre.
    expect(fly).toMatchObject({ x: -0.05, timeInSeconds: 0.45 });
    expect(fly.y).toBeCloseTo(0.1);
    await until(() => s.vts.items.size === 0, 4000);
    const injects = s.vts.actions.filter((a) => a.type === "inject") as Array<Extract<(typeof s.vts.actions)[number], { type: "inject" }>>;
    expect(injects.length).toBeGreaterThan(3);
    expect(injects.every((i) => i.mode === "add")).toBe(true);
    // Thrown from the left, the head turns right, then comes back to nothing.
    // The first sample can land a few ms into the knock on a busy machine (11.98).
    expect(injects[0]!.values.find((v) => v.id === "FaceAngleX")!.value).toBeCloseTo(12, 0);
    expect(injects.at(-1)!.values.find((v) => v.id === "FaceAngleX")!.value).toBe(0);
    expect(s.vts.actions.filter((a) => a.type === "item.move")).toHaveLength(2);
    expect(s.vts.actions.at(-1)).toMatchObject({ type: "item.unload", fileName: "tomato.png" });
  });

  it("isn't charged when the file isn't in the Items folder, a menu is open, or the scene is full", async () => {
    const s = await ready();
    expect(await s.client.perform(step({ kind: "vts.item", fileName: "anvil.png" }))).toMatchObject({ ok: false, reason: "vts_not_found" });
    s.vts.menuOpen = true;
    expect(await s.client.perform(step({ kind: "vts.item", fileName: "tomato.png" }))).toMatchObject({ ok: false, reason: "vts_busy" });
    s.vts.menuOpen = false;
    s.vts.maxItems = 0;
    expect(await s.client.perform(step({ kind: "vts.item", fileName: "tomato.png" }))).toMatchObject({ ok: false, reason: "vts_busy" });
    expect(s.vts.items.size).toBe(0);
  });
});

describe("a move of the model's parameters", () => {
  type Inject = Extract<(typeof MockVts.prototype.actions)[number], { type: "inject" }>;
  const injects = (vts: MockVts) => vts.actions.filter((a): a is Inject => a.type === "inject");
  const valueOf = (i: Inject, id: string) => i.values.find((v) => v.id === id)?.value;

  it("swings back and forth on top of tracking, sent often enough that VTube Studio keeps it, and ends at nothing", async () => {
    const s = await ready();
    const r = await s.client.perform(step({ kind: "vts.parameter", moves: [{ id: "FaceAngleY", value: 20 }], hz: 2, durationMs: 1000 }));
    expect(r).toEqual({ ok: true, hotkeyId: "FaceAngleY" });
    await until(() => injects(s.vts).length > 3 && valueOf(injects(s.vts).at(-1)!, "FaceAngleY") === 0 && Date.now() - injects(s.vts)[0]!.at > 1000, 3000);
    const all = injects(s.vts);
    expect(all.every((i) => i.mode === "add")).toBe(true);
    const ys = all.map((i) => valueOf(i, "FaceAngleY")!);
    expect(Math.max(...ys)).toBeGreaterThan(12);
    expect(Math.min(...ys)).toBeLessThan(-12);
    expect(Math.max(...ys.map(Math.abs))).toBeLessThanOrEqual(20);
    // Never a second without a value while it runs.
    const gaps = all.slice(1).map((i, k) => i.at - all[k]!.at);
    expect(Math.max(...gaps)).toBeLessThan(500);
    await wait(200);
    expect(injects(s.vts)).toHaveLength(all.length);
  });

  it("stacks two taps of the same move, and moves several parameters at once", async () => {
    const s = await ready();
    const nod = step({ kind: "vts.parameter", moves: [{ id: "FaceAngleZ", value: 10 }, { id: "FacePositionY", value: 2 }], shape: "hold", durationMs: 800 });
    expect(await s.client.perform(nod)).toMatchObject({ ok: true });
    expect(await s.client.perform(nod)).toMatchObject({ ok: true });
    await until(() => injects(s.vts).some((i) => (valueOf(i, "FaceAngleZ") ?? 0) > 15), 2000);
    const peak = injects(s.vts).find((i) => (valueOf(i, "FaceAngleZ") ?? 0) > 15)!;
    expect(valueOf(peak, "FacePositionY")).toBeGreaterThan(3);
    await until(() => valueOf(injects(s.vts).at(-1)!, "FaceAngleZ") === 0, 3000);
  });

  it("takes a parameter over in set mode, eased in and out against tracking", async () => {
    const s = await ready();
    expect(await s.client.perform(step({ kind: "vts.parameter", moves: [{ id: "MouthOpen", value: 1 }], mode: "set", shape: "hold", durationMs: 600 }))).toMatchObject({ ok: true });
    await until(() => injects(s.vts).some((i) => i.values[0]!.weight === 0 && i.at - injects(s.vts)[0]!.at > 500), 3000);
    const all = injects(s.vts);
    expect(all.every((i) => i.mode === "set" && valueOf(i, "MouthOpen") === 1)).toBe(true);
    const weights = all.map((i) => i.values[0]!.weight!);
    expect(weights[0]).toBe(0);
    expect(Math.max(...weights)).toBe(1);
    expect(weights.at(-1)).toBe(0);
  });

  it("isn't charged for a parameter VTube Studio doesn't have, or one another plugin holds", async () => {
    const s = await ready();
    expect(await s.client.perform(step({ kind: "vts.parameter", moves: [{ id: "TailWag", value: 1 }] }))).toMatchObject({ ok: false, reason: "vts_not_found" });
    s.vts.heldParameters.add("MouthOpen");
    expect(await s.client.perform(step({ kind: "vts.parameter", moves: [{ id: "MouthOpen", value: 1 }], mode: "set" }))).toMatchObject({ ok: false, reason: "vts_busy" });
    await wait(150);
    expect(injects(s.vts)).toEqual([]);
  });

  it("lists the parameters an effect could move, default and custom, only when an effect moves one", async () => {
    const s = await ready();
    expect(s.client.status().parameters).toBeUndefined();
    s.client.need({ parameters: true });
    await until(() => s.client.status().parameters !== undefined);
    expect(s.client.status().parameters).toEqual(expect.arrayContaining(["FaceAngleX", "FacePositionY", "MouthOpen", "CueBounce"]));
    expect(s.vts.requests.map((r) => r.messageType)).not.toContain("ItemListRequest");
  });
});

describe("a tint", () => {
  it("colours the model, or the matching parts, and puts it back to white", async () => {
    const s = await ready();
    expect(await s.client.perform(step({ kind: "vts.tint", color: "#ff2040", durationMs: 500 }))).toMatchObject({ ok: true });
    expect(s.vts.actions.at(-1)).toMatchObject({ type: "tint", rgba: [255, 32, 64, 255], matched: 8 });
    await until(() => (s.vts.actions.at(-1) as { rgba?: number[] }).rgba?.join() === "255,255,255,255", 2000);
    expect(await s.client.perform(step({ kind: "vts.tint", color: "#00ff00", durationMs: 500, match: { nameContains: ["hair"] } }))).toMatchObject({ ok: true });
    expect(s.vts.actions.at(-1)).toMatchObject({ matched: 2 });
    expect(await s.client.perform(step({ kind: "vts.tint", color: "#00ff00", match: { nameContains: ["tail"] } }))).toMatchObject({ ok: false, reason: "vts_not_found" });
  });
});

describe("a post-processing preset", () => {
  it("switches to the preset, then turns post-processing off again if it was off", async () => {
    const s = await ready();
    expect(await s.client.perform(step({ kind: "vts.postprocessing", preset: "Boss", durationMs: 500 }))).toMatchObject({ ok: true });
    expect(s.vts.postProcessing).toEqual({ on: true, preset: "Boss" });
    await until(() => !s.vts.postProcessing.on, 2000);
  });

  it("goes back to the streamer's own preset afterwards", async () => {
    const s = await ready();
    s.vts.postProcessing = { on: true, preset: "Glow" };
    expect(await s.client.perform(step({ kind: "vts.postprocessing", preset: "Boss", durationMs: 500 }))).toMatchObject({ ok: true });
    expect(s.vts.postProcessing.preset).toBe("Boss");
    await until(() => s.vts.postProcessing.preset === "Glow", 2000);
    expect(s.vts.postProcessing.on).toBe(true);
  });

  it("leaves settings it couldn't put back alone, and isn't charged for a missing preset or an open window", async () => {
    const s = await ready();
    s.vts.postProcessing = { on: true, preset: null };
    expect(await s.client.perform(step({ kind: "vts.postprocessing", preset: "Boss" }))).toMatchObject({ ok: false, reason: "vts_busy" });
    s.vts.postProcessing = { on: false, preset: null };
    expect(await s.client.perform(step({ kind: "vts.postprocessing", preset: "Nope" }))).toMatchObject({ ok: false, reason: "vts_not_found" });
    s.vts.menuOpen = true;
    expect(await s.client.perform(step({ kind: "vts.postprocessing", preset: "Boss" }))).toMatchObject({ ok: false, reason: "vts_busy" });
    expect(s.vts.actions).toEqual([]);
  });
});
