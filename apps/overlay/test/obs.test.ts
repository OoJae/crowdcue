import { createHash } from "node:crypto";
import { MEDIA, MockObs, OBS_STATUS } from "@crowdcue/mock-obs";
import { type ObsStatus, type ObsStep, obsKey } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ObsClient, obsAuthentication, reasonForStatus } from "../src/obs.js";
import type { SocketFactory, SocketLike } from "../src/socket.js";
import type { UndoStore } from "../src/timed.js";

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

const memoryStore = (): UndoStore & { value: string | null } => {
  const s = { value: null as string | null, get: () => s.value, set: (v: string | null) => void (s.value = v) };
  return s;
};

const SHAKE: ObsStep = { kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 200 };
const CONFETTI: ObsStep = { kind: "obs.source", sourceName: "Confetti", durationMs: 200 };
const JUMPSCARE: ObsStep = { kind: "obs.scene", sceneName: "Jumpscare", durationMs: 250 };
const HORN: ObsStep = { kind: "obs.media", inputName: "Horn" };

function client(obs: MockObs, opts: { password?: string; store?: UndoStore } = {}) {
  const statuses: ObsStatus[] = [];
  const c = new ObsClient({ url: obs.url, ...(opts.password !== undefined ? { password: opts.password } : {}), socket, onStatus: (s) => void statuses.push(s), ...(opts.store ? { undoStore: opts.store } : {}) });
  cleanup.push(() => c.stop());
  return { c, statuses };
}

/** A signed-in client, with these steps checked. */
async function ready(steps: ObsStep[] = [SHAKE, CONFETTI, JUMPSCARE, HORN], opts: { store?: UndoStore; obs?: MockObs } = {}) {
  const obs = opts.obs ?? (await new MockObs({ port: 0, password: "pw" }).start());
  if (!opts.obs) cleanup.push(() => obs.stop());
  const { c, statuses } = client(obs, { password: "pw", ...(opts.store ? { store: opts.store } : {}) });
  c.start();
  c.need(steps);
  await until(() => c.status().state === "ready" && c.status().missing !== undefined);
  return { obs, c, statuses };
}

describe("signing in to OBS", () => {
  it("computes the protocol's sign-in string", async () => {
    const h = (s: string) => createHash("sha256").update(s).digest("base64");
    expect(await obsAuthentication("supersecretpassword", "salt=", "challenge=")).toBe(h(h("supersecretpassword" + "salt=") + "challenge="));
  });

  it("connects only once an effect uses OBS, signs in with the password, and reports the version and live scene", async () => {
    const obs = await new MockObs({ port: 0, password: "pw" }).start();
    cleanup.push(() => obs.stop());
    const { c } = client(obs, { password: "pw" });
    c.start();
    await wait(100);
    expect(obs.signIns.ok).toBe(0);
    c.need([SHAKE]);
    await until(() => c.status().state === "ready" && c.status().missing !== undefined);
    expect(c.status()).toEqual({ state: "ready", version: "31.0.2", scene: "Main", missing: [] });
    c.need([]);
    await until(() => obs.clients === 0);
    expect(c.status().state).toBe("disconnected");
  });

  it("says why when the password is wrong or missing, and refuses effects as unauthenticated", async () => {
    const obs = await new MockObs({ port: 0, password: "pw" }).start();
    cleanup.push(() => obs.stop());
    const wrong = client(obs, { password: "nope" });
    wrong.c.start();
    wrong.c.need([SHAKE]);
    await until(() => wrong.c.status().state === "unauthenticated");
    expect(wrong.c.hint).toBe("wrong_password");
    expect(await wrong.c.perform(SHAKE)).toMatchObject({ ok: false, reason: "obs_unauthenticated" });

    const none = client(obs);
    none.c.start();
    none.c.need([SHAKE]);
    await until(() => none.c.status().state === "unauthenticated");
    expect(none.c.hint).toBe("password_needed");
    expect(obs.signIns.ok).toBe(0);
  });
});

describe("what exists in OBS", () => {
  it("lists the effects' steps OBS doesn't have, and checks again when the setup changes", async () => {
    const missingFilter: ObsStep = { kind: "obs.filter", sourceName: "Webcam", filterName: "Glow", durationMs: 200 };
    const nowhere: ObsStep = { kind: "obs.scene", sceneName: "Nowhere", durationMs: 1000 };
    const hiddenMedia: ObsStep = { kind: "obs.media", inputName: "Confetti" };
    const { obs, c } = await ready([SHAKE, missingFilter, nowhere, CONFETTI, HORN, hiddenMedia]);
    expect(c.status().missing).toEqual([obsKey(missingFilter), obsKey(nowhere), obsKey(hiddenMedia)]);

    obs.addFilter("Webcam", { name: "Glow", kind: "glow", enabled: false });
    await until(() => !c.status().missing!.includes(obsKey(missingFilter)));
    // In the jumpscare scene there is no confetti and no horn.
    obs.setScene("Jumpscare");
    await until(() => c.status().scene === "Jumpscare" && c.status().missing!.includes(obsKey(CONFETTI)));
    expect(c.status().missing).toEqual([obsKey(nowhere), obsKey(CONFETTI), obsKey(HORN), obsKey(hiddenMedia)]);
  });
});

describe("OBS steps", () => {
  it("turns a filter on, extends it for a second effect, and turns it off once", async () => {
    const { obs, c } = await ready([SHAKE]);
    expect(await c.perform(SHAKE)).toEqual({ ok: true, hotkeyId: "Shake" });
    expect(obs.filter("Webcam", "Shake")!.enabled).toBe(true);
    await wait(100);
    expect(await c.perform({ ...SHAKE, durationMs: 300 })).toMatchObject({ ok: true });
    await wait(200);
    expect(obs.filter("Webcam", "Shake")!.enabled).toBe(true);
    await until(() => !obs.filter("Webcam", "Shake")!.enabled);
    expect(obs.actions.filter((a) => a.type === "filter").map((a) => a.type === "filter" && a.enabled)).toEqual([true, true, false]);
  });

  it("leaves a filter the streamer turned on alone, and says which ones don't exist", async () => {
    const { obs, c } = await ready([SHAKE]);
    obs.setFilter("Webcam", "Shake", true);
    expect(await c.perform(SHAKE)).toMatchObject({ ok: false, reason: "obs_busy" });
    expect(await c.perform({ ...SHAKE, filterName: "Glow" })).toMatchObject({ ok: false, reason: "obs_not_found" });
    expect(await c.perform({ ...SHAKE, sourceName: "Nope" })).toMatchObject({ ok: false, reason: "obs_not_found" });
  });

  it("shows a source in the live scene or a named one, then hides it", async () => {
    const { obs, c } = await ready([CONFETTI]);
    expect(await c.perform(CONFETTI)).toMatchObject({ ok: true });
    expect(obs.scene("Main")!.items.find((i) => i.sourceName === "Confetti")!.enabled).toBe(true);
    await until(() => !obs.scene("Main")!.items.find((i) => i.sourceName === "Confetti")!.enabled);
    expect(await c.perform({ kind: "obs.source", sceneName: "Jumpscare", sourceName: "Confetti", durationMs: 200 })).toMatchObject({ ok: false, reason: "obs_not_found" });
    // The webcam is already showing: not the effect's to hide later.
    expect(await c.perform({ kind: "obs.source", sourceName: "Webcam", durationMs: 200 })).toMatchObject({ ok: false, reason: "obs_busy" });
  });

  it("switches scenes and back, follows a second scene effect, and doesn't undo the streamer's own switch", async () => {
    const { obs, c } = await ready([JUMPSCARE]);
    expect(await c.perform(JUMPSCARE)).toMatchObject({ ok: true });
    expect(obs.program).toBe("Jumpscare");
    expect(await c.perform({ kind: "obs.scene", sceneName: "Be right back", durationMs: 100 })).toMatchObject({ ok: true });
    expect(obs.program).toBe("Be right back");
    // The first effect's time is longer; when it ends, the streamer's own scene comes back.
    await until(() => obs.program === "Main");
    expect(obs.actions.filter((a) => a.type === "scene").map((a) => a.type === "scene" && a.scene)).toEqual(["Jumpscare", "Be right back", "Main"]);

    expect(await c.perform(JUMPSCARE)).toMatchObject({ ok: true });
    obs.setScene("Be right back");
    await wait(400);
    expect(obs.program).toBe("Be right back");
    expect(await c.perform({ kind: "obs.scene", sceneName: "Be right back", durationMs: 1000 })).toMatchObject({ ok: false, reason: "obs_busy" });
  });

  it("plays a media source and answers once OBS says it started; refuses one that isn't live or isn't media", async () => {
    const { obs, c } = await ready([HORN]);
    expect(await c.perform(HORN)).toEqual({ ok: true, hotkeyId: "Horn" });
    expect(obs.mediaState("Horn")).toBe(MEDIA.playing);
    expect(await c.perform({ kind: "obs.media", inputName: "Confetti" })).toMatchObject({ ok: false, reason: "obs_not_found", detail: "that media source isn't in the live scene" });
    expect(await c.perform({ kind: "obs.media", inputName: "Webcam" })).toMatchObject({ ok: false, reason: "obs_not_found" });
  });

  it("maps OBS's refusals: not ready and can't act are busy; no answer is an error", async () => {
    expect([600, 602, 207, 604, 701, 703, 205, 300].map(reasonForStatus)).toEqual(["obs_not_found", "obs_not_found", "obs_busy", "obs_busy", "obs_busy", "obs_busy", "obs_error", "obs_error"]);
    const { obs, c } = await ready([SHAKE]);
    obs.failNext.push({ requestType: "SetSourceFilterEnabled", code: OBS_STATUS.CannotAct });
    expect(await c.perform(SHAKE)).toMatchObject({ ok: false, reason: "obs_busy" });
    obs.notReady = true;
    expect(await c.perform(SHAKE)).toMatchObject({ ok: false, reason: "obs_busy" });
    obs.notReady = false;
    obs.silent = true;
    expect(await c.perform(SHAKE, 300)).toMatchObject({ ok: false, reason: "obs_error" });
    expect(obs.filter("Webcam", "Shake")!.enabled).toBe(false);
  });
});

describe("undoing after OBS or the page goes away", () => {
  it("turns a filter off once OBS is back, if it was gone when the effect ended", async () => {
    const { obs, c } = await ready([SHAKE]);
    expect(await c.perform({ ...SHAKE, durationMs: 150 })).toMatchObject({ ok: true });
    obs.dropClients();
    await until(() => c.status().state !== "ready");
    await wait(250);
    expect(obs.filter("Webcam", "Shake")!.enabled).toBe(true);
    await until(() => !obs.filter("Webcam", "Shake")!.enabled, 8000);
  });

  it("turns off what a reloaded page left on, from what it wrote down", async () => {
    const store = memoryStore();
    const first = await ready([SHAKE, CONFETTI], { store });
    expect(await first.c.perform({ ...SHAKE, durationMs: 60_000 })).toMatchObject({ ok: true });
    expect(await first.c.perform({ ...CONFETTI, durationMs: 100 })).toMatchObject({ ok: true });
    // The page goes away mid-effect (OBS reloads the browser source).
    first.c.stop();
    expect(JSON.parse(store.value!)).toMatchObject({ [`filter:${JSON.stringify(["Webcam", "Shake"])}`]: { d: { t: "filter" } } });
    await wait(150);
    expect(first.obs.filter("Webcam", "Shake")!.enabled).toBe(true);
    expect(first.obs.scene("Main")!.items.find((i) => i.sourceName === "Confetti")!.enabled).toBe(true);

    // The new page undoes the source at once (its time is up) and keeps the filter for the rest of its minute.
    const second = await ready([SHAKE, CONFETTI], { store, obs: first.obs });
    await until(() => !first.obs.scene("Main")!.items.find((i) => i.sourceName === "Confetti")!.enabled);
    expect(first.obs.filter("Webcam", "Shake")!.enabled).toBe(true);
    expect(Object.keys(JSON.parse(store.value!))).toEqual([`filter:${JSON.stringify(["Webcam", "Shake"])}`]);
    second.c.stop();
  });
});
