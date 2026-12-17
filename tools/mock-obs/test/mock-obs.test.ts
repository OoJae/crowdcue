import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MEDIA, MockObs, OBS_CLOSE, OBS_EVENTS, OBS_STATUS } from "../src/index.js";

const b64sha = (s: string) => createHash("sha256").update(s).digest("base64");

interface Client {
  ws: WebSocket;
  hello: any;
  closed: Promise<number>;
  events: any[];
  request(requestType: string, requestData?: unknown): Promise<any>;
}

/** Connects and waits for Hello; `identify` then signs in as the protocol says. */
async function connect(obs: MockObs): Promise<Client> {
  const ws = new WebSocket(obs.url);
  const events: any[] = [];
  const waiting = new Map<string, (r: any) => void>();
  let helloResolve: (h: any) => void = () => undefined;
  const hello = new Promise<any>((r) => (helloResolve = r));
  let identified: (() => void) | null = null;
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw));
    if (m.op === 0) helloResolve(m.d);
    else if (m.op === 2) identified?.();
    else if (m.op === 5) events.push(m.d);
    else if (m.op === 7) waiting.get(m.d.requestId)?.(m.d);
  });
  let n = 0;
  const c: Client = {
    ws,
    hello: await hello,
    closed,
    events,
    request: (requestType, requestData) =>
      new Promise((resolve) => {
        const requestId = `r${++n}`;
        waiting.set(requestId, resolve);
        ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } }));
      }),
  };
  (c as Client & { identify: (password: string | null, subs?: number) => Promise<void> }).identify = (password, subs) =>
    new Promise<void>((resolve) => {
      identified = resolve;
      const a = c.hello.authentication;
      const authentication = a && password !== null ? b64sha(b64sha(password + a.salt) + a.challenge) : undefined;
      ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(authentication ? { authentication } : {}), ...(subs !== undefined ? { eventSubscriptions: subs } : {}) } }));
    });
  return c;
}
const identify = (c: Client, password: string | null, subs?: number) => (c as Client & { identify: (p: string | null, s?: number) => Promise<void> }).identify(password, subs);
const until = async (ok: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

let obs: MockObs;
afterEach(async () => {
  await obs?.stop();
});

describe("mock obs-websocket", () => {
  it("signs in with the password as the protocol describes, and closes 4009 on a wrong one", async () => {
    obs = await new MockObs({ port: 0, password: "supersecretpassword" }).start();
    const good = await connect(obs);
    expect(good.hello).toMatchObject({ rpcVersion: 1, authentication: { salt: expect.any(String), challenge: expect.any(String) } });
    await identify(good, "supersecretpassword");
    expect((await good.request("GetVersion")).requestStatus).toEqual({ result: true, code: OBS_STATUS.Success });

    const bad = await connect(obs);
    void identify(bad, "wrong");
    expect(await bad.closed).toBe(OBS_CLOSE.AuthenticationFailed);
    expect(obs.signIns).toEqual({ ok: 1, failed: 1 });

    const early = await connect(obs);
    early.ws.send(JSON.stringify({ op: 6, d: { requestType: "GetVersion", requestId: "x" } }));
    expect(await early.closed).toBe(OBS_CLOSE.NotIdentified);
  });

  it("needs no authentication when no password is set", async () => {
    obs = await new MockObs({ port: 0 }).start();
    const c = await connect(obs);
    expect(c.hello.authentication).toBeUndefined();
    await identify(c, null);
    expect((await c.request("GetCurrentProgramScene")).responseData).toMatchObject({ sceneName: "Main", currentProgramSceneName: "Main" });
  });

  it("turns filters and scene items on and off, switches scenes, and sends events to subscribers only", async () => {
    obs = await new MockObs({ port: 0 }).start();
    const all = await connect(obs);
    await identify(all, null, OBS_EVENTS.Scenes | OBS_EVENTS.Filters | OBS_EVENTS.SceneItems);
    const none = await connect(obs);
    await identify(none, null, 0);

    expect((await all.request("GetSourceFilter", { sourceName: "Webcam", filterName: "Shake" })).responseData).toMatchObject({ filterEnabled: false, filterIndex: 0 });
    expect((await all.request("SetSourceFilterEnabled", { sourceName: "Webcam", filterName: "Shake", filterEnabled: true })).requestStatus.result).toBe(true);
    expect(obs.filter("Webcam", "Shake")!.enabled).toBe(true);
    expect((await all.request("GetSourceFilter", { sourceName: "Webcam", filterName: "Nope" })).requestStatus.code).toBe(OBS_STATUS.ResourceNotFound);

    const { sceneItemId } = (await all.request("GetSceneItemId", { sceneName: "Main", sourceName: "Confetti" })).responseData;
    expect(sceneItemId).toBe(4);
    await all.request("SetSceneItemEnabled", { sceneName: "Main", sceneItemId, sceneItemEnabled: true });
    expect((await all.request("GetSceneItemEnabled", { sceneName: "Main", sceneItemId })).responseData).toEqual({ sceneItemEnabled: true });

    await all.request("SetCurrentProgramScene", { sceneName: "Jumpscare" });
    expect(obs.program).toBe("Jumpscare");
    expect((await all.request("SetCurrentProgramScene", { sceneName: "Nowhere" })).requestStatus.code).toBe(OBS_STATUS.ResourceNotFound);

    await until(() => all.events.length === 3);
    expect(all.events.map((e) => e.eventType)).toEqual(["SourceFilterEnableStateChanged", "SceneItemEnableStateChanged", "CurrentProgramSceneChanged"]);
    expect(none.events).toEqual([]);
    expect(obs.actions.map((a) => a.type)).toEqual(["filter", "item", "scene"]);
  });

  it("plays a media input, says when it starts and ends, and reports whether a source is live", async () => {
    obs = await new MockObs({ port: 0 }).start();
    const c = await connect(obs);
    await identify(c, null, OBS_EVENTS.MediaInputs);
    expect((await c.request("GetSourceActive", { sourceName: "Horn" })).responseData).toEqual({ videoActive: true, videoShowing: true });
    expect((await c.request("GetSourceActive", { sourceName: "Confetti" })).responseData.videoActive).toBe(false);
    expect((await c.request("TriggerMediaInputAction", { inputName: "Horn", mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART" })).requestStatus.result).toBe(true);
    await until(() => obs.mediaState("Horn") === MEDIA.playing);
    expect((await c.request("GetMediaInputStatus", { inputName: "Horn" })).responseData).toMatchObject({ mediaState: MEDIA.playing, mediaDuration: 1200 });
    await until(() => c.events.length === 2, 3000);
    expect(c.events.map((e) => [e.eventType, e.eventData.inputName])).toEqual([
      ["MediaInputPlaybackStarted", "Horn"],
      ["MediaInputPlaybackEnded", "Horn"],
    ]);
    expect((await c.request("TriggerMediaInputAction", { inputName: "Webcam", mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART" })).requestStatus.code).toBe(OBS_STATUS.InvalidResourceType);
  });

  it("can fail the next request, answer 207 while not ready, or go silent", async () => {
    obs = await new MockObs({ port: 0 }).start();
    const c = await connect(obs);
    await identify(c, null);
    obs.failNext.push({ requestType: "SetSourceFilterEnabled", code: OBS_STATUS.CannotAct });
    expect((await c.request("GetVersion")).requestStatus.result).toBe(true);
    expect((await c.request("SetSourceFilterEnabled", { sourceName: "Webcam", filterName: "Red", filterEnabled: true })).requestStatus.code).toBe(OBS_STATUS.CannotAct);
    obs.notReady = true;
    expect((await c.request("GetVersion")).requestStatus.code).toBe(OBS_STATUS.NotReady);
    obs.notReady = false;
    obs.silent = true;
    const answer = await Promise.race([c.request("GetVersion"), new Promise((r) => setTimeout(() => r("none"), 200))]);
    expect(answer).toBe("none");
  });
});
