import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { MockVts, type MockVtsOptions, VTS_ERROR } from "../src/index.js";

const PLUGIN = { pluginName: "Crowdcue", pluginDeveloper: "Crowdcue" };
let vts: MockVts | null = null;
const open: WebSocket[] = [];

async function start(opts: MockVtsOptions = {}): Promise<MockVts> {
  vts = await new MockVts({ port: 0, ...opts }).start();
  return vts;
}

/** A plugin's connection: `call` resolves with the reply, or null when none came in time. */
async function connect(url: string) {
  const ws = new WebSocket(url);
  open.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  let n = 0;
  const waiting = new Map<string, (m: any) => void>();
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw));
    waiting.get(m.requestID)?.(m);
    waiting.delete(m.requestID);
  });
  const call = (messageType: string, data: unknown = {}, timeoutMs = 1000): Promise<any> =>
    new Promise((resolve) => {
      const requestID = `r${++n}`;
      const timer = setTimeout(() => {
        waiting.delete(requestID);
        resolve(null);
      }, timeoutMs);
      waiting.set(requestID, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      ws.send(JSON.stringify({ apiName: "VTubeStudioPublicAPI", apiVersion: "1.0", requestID, messageType, data }));
    });
  const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
  return { ws, call, closed };
}

/** Connected and allowed, as a plugin is after the user clicked Allow. */
async function plugin(url: string) {
  const c = await connect(url);
  const token = (await c.call("AuthenticationTokenRequest", PLUGIN)).data.authenticationToken as string;
  const auth = await c.call("AuthenticationRequest", { ...PLUGIN, authenticationToken: token });
  expect(auth.data.authenticated).toBe(true);
  return { ...c, token };
}

afterEach(async () => {
  for (const ws of open.splice(0)) ws.terminate();
  await vts?.stop();
  vts = null;
});

describe("the stand-in VTube Studio API", () => {
  it("answers a state request, and refuses everything else until the plugin is authenticated", async () => {
    const v = await start();
    const c = await connect(v.url);
    const state = await c.call("APIStateRequest");
    expect(state.messageType).toBe("APIStateResponse");
    expect(state.data).toMatchObject({ active: true, currentSessionAuthenticated: false });
    for (const type of ["HotkeyTriggerRequest", "HotkeysInCurrentModelRequest", "CurrentModelRequest"]) {
      const r = await c.call(type, { hotkeyID: "Wave" });
      expect(r.messageType).toBe("APIError");
      expect(r.data.errorID).toBe(VTS_ERROR.RequestRequiresAuthetication);
    }
    expect(v.triggered).toEqual([]);
  });

  it("gives a token when the user allows, and the token works only for the plugin that asked", async () => {
    const v = await start();
    const c = await plugin(v.url);
    expect((await c.call("APIStateRequest")).data.currentSessionAuthenticated).toBe(true);

    const other = await connect(v.url);
    const wrongName = await other.call("AuthenticationRequest", { pluginName: "Someone else", pluginDeveloper: "Crowdcue", authenticationToken: c.token });
    expect(wrongName.data.authenticated).toBe(false);
    const madeUp = await other.call("AuthenticationRequest", { ...PLUGIN, authenticationToken: "not-a-token" });
    expect(madeUp.data.authenticated).toBe(false);
  });

  it("answers with the documented errors for a denied popup, a popup already open and bad names", async () => {
    const v = await start({ popup: "deny" });
    const c = await connect(v.url);
    expect((await c.call("AuthenticationTokenRequest", PLUGIN)).data.errorID).toBe(VTS_ERROR.TokenRequestDenied);
    expect((await c.call("AuthenticationTokenRequest", { pluginName: "ab", pluginDeveloper: "Crowdcue" })).data.errorID).toBe(VTS_ERROR.TokenRequestPluginNameInvalid);
    expect((await c.call("AuthenticationTokenRequest", { pluginName: "Crowdcue", pluginDeveloper: "x".repeat(33) })).data.errorID).toBe(VTS_ERROR.TokenRequestDeveloperNameInvalid);

    v.popup = "wait";
    const first = c.call("AuthenticationTokenRequest", PLUGIN, 3000);
    await new Promise((r) => setTimeout(r, 30));
    expect((await c.call("AuthenticationTokenRequest", PLUGIN)).data.errorID).toBe(VTS_ERROR.TokenRequestCurrentlyOngoing);
    v.answerPopup(true);
    expect((await first).data.authenticationToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists the model's hotkeys and runs one by id or by name, whatever the case", async () => {
    const v = await start({ frameMs: 2 });
    const seen: string[] = [];
    v.onTrigger = (t) => seen.push(t.name);
    const c = await plugin(v.url);
    const list = await c.call("HotkeysInCurrentModelRequest");
    expect(list.data.modelLoaded).toBe(true);
    expect(list.data.availableHotkeys.map((h: { name: string }) => h.name)).toEqual(["Wave", "Hat", "Blush", "Spin"]);

    const byName = await c.call("HotkeyTriggerRequest", { hotkeyID: "wAvE" });
    expect(byName.messageType).toBe("HotkeyTriggerResponse");
    expect(byName.data.hotkeyID).toBe(list.data.availableHotkeys[0].hotkeyID);
    const byId = await c.call("HotkeyTriggerRequest", { hotkeyID: list.data.availableHotkeys[1].hotkeyID });
    expect(byId.messageType).toBe("HotkeyTriggerResponse");

    await new Promise((r) => setTimeout(r, 80));
    expect(seen).toEqual(["Wave", "Hat"]);
    expect(v.triggered.map((t) => [t.name, t.plugin])).toEqual([
      ["Wave", "Crowdcue"],
      ["Hat", "Crowdcue"],
    ]);
  });

  it("refuses a hotkey again within 5 frames, an unknown hotkey, and any hotkey with no model", async () => {
    const v = await start({ frameMs: 100 });
    const c = await plugin(v.url);
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Wave" })).messageType).toBe("HotkeyTriggerResponse");
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Wave" })).data.errorID).toBe(VTS_ERROR.HotkeyCooldownNotOver);
    // Another hotkey isn't held up by the first one's cooldown.
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Hat" })).messageType).toBe("HotkeyTriggerResponse");
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Backflip" })).data.errorID).toBe(VTS_ERROR.HotkeyIDNotFoundInModel);

    v.modelLoaded = false;
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Blush" })).data.errorID).toBe(VTS_ERROR.HotkeyExecutionFailedBecauseNoModelLoaded);
    const list = await c.call("HotkeysInCurrentModelRequest");
    expect(list.data).toMatchObject({ modelLoaded: false, availableHotkeys: [] });
    expect((await c.call("CurrentModelRequest")).data.modelLoaded).toBe(false);
  });

  it("refuses a hotkey when its queue is full", async () => {
    // One hotkey leaves the queue every 5 frames: at 1 s a frame, nothing leaves during this test.
    const v = await start({ frameMs: 1000, queueSize: 2 });
    const c = await plugin(v.url);
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Wave" })).messageType).toBe("HotkeyTriggerResponse");
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Hat" })).messageType).toBe("HotkeyTriggerResponse");
    expect(v.queued).toBe(2);
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Blush" })).data.errorID).toBe(VTS_ERROR.HotkeyQueueFull);
    expect(v.triggered).toEqual([]);
  });

  it("can be told to fail the next hotkey, to stop answering, and to turn its API off", async () => {
    const v = await start({ frameMs: 2 });
    const c = await plugin(v.url);
    v.failNext.push(VTS_ERROR.HotkeyQueueFull);
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Wave" })).data.errorID).toBe(VTS_ERROR.HotkeyQueueFull);
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Wave" })).messageType).toBe("HotkeyTriggerResponse");

    v.silent = true;
    expect(await c.call("HotkeyTriggerRequest", { hotkeyID: "Hat" }, 150)).toBeNull();
    v.silent = false;
    expect((await c.call("HotkeyTriggerRequest", { hotkeyID: "Hat" })).messageType).toBe("HotkeyTriggerResponse");

    v.apiEnabled = false;
    expect((await c.call("APIStateRequest")).data.errorID).toBe(VTS_ERROR.APIAccessDeactivated);
  });

  it("keeps tokens when it drops its connections, and forgets them when the user revokes access", async () => {
    const v = await start();
    const c = await plugin(v.url);
    v.dropClients();
    await c.closed;

    const again = await connect(v.url);
    expect((await again.call("AuthenticationRequest", { ...PLUGIN, authenticationToken: c.token })).data.authenticated).toBe(true);
    v.revokeTokens();
    const after = await connect(v.url);
    expect((await after.call("AuthenticationRequest", { ...PLUGIN, authenticationToken: c.token })).data.authenticated).toBe(false);
  });

  it("answers bad envelopes with an API error instead of closing", async () => {
    const v = await start();
    const c = await connect(v.url);
    const reply = new Promise<any>((resolve) => c.ws.once("message", (raw) => resolve(JSON.parse(String(raw)))));
    c.ws.send("not json");
    expect((await reply).data.errorID).toBe(2);
    const wrongApi = new Promise<any>((resolve) => c.ws.once("message", (raw) => resolve(JSON.parse(String(raw)))));
    c.ws.send(JSON.stringify({ apiName: "SomethingElse", apiVersion: "1.0", requestID: "x", messageType: "APIStateRequest" }));
    expect((await wrongApi).data.errorID).toBe(3);
    expect((await c.call("APIStateRequest")).messageType).toBe("APIStateResponse");
  });
});
