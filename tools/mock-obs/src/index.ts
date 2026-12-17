/**
 * A stand-in for OBS's obs-websocket 5 server, following
 * https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md:
 *
 *  - every message is `{op, d}`. The server says Hello (op 0), the client answers Identify (op 1),
 *    the server confirms with Identified (op 2). Requests are op 6, their answers op 7, events op 5;
 *  - with a password set, Hello carries a salt and a challenge, and Identify must carry
 *    base64(sha256(base64(sha256(password + salt)) + challenge)). A wrong one closes the
 *    connection with 4009;
 *  - each answer has `requestStatus: {result, code, comment?}`, with the codes the protocol lists
 *    (100 success, 207 not ready, 600 not found …).
 *
 * Scenes hold scene items; inputs and scenes can carry filters; media inputs play, end, and send
 * MediaInputPlaybackStarted and MediaInputPlaybackEnded. What a real OBS would visibly do is
 * written to `actions`.
 *
 * It implements only what Crowdcue's overlay uses.
 */
import { createHash, randomBytes } from "node:crypto";
import { type WebSocket, WebSocketServer } from "ws";

export const OBS_OP = { Hello: 0, Identify: 1, Identified: 2, Reidentify: 3, Event: 5, Request: 6, RequestResponse: 7 } as const;
export const OBS_CLOSE = { UnknownReason: 4000, MessageDecodeError: 4002, MissingDataField: 4003, UnknownOpCode: 4006, NotIdentified: 4007, AlreadyIdentified: 4008, AuthenticationFailed: 4009, UnsupportedRpcVersion: 4010 } as const;
export const OBS_STATUS = {
  Success: 100,
  UnknownRequestType: 204,
  GenericError: 205,
  NotReady: 207,
  MissingRequestField: 300,
  InvalidRequestFieldType: 401,
  ResourceNotFound: 600,
  InvalidResourceType: 602,
  InvalidResourceState: 604,
  ResourceActionFailed: 701,
  CannotAct: 703,
} as const;
/** EventSubscription bits. */
export const OBS_EVENTS = { General: 1, Config: 2, Scenes: 4, Inputs: 8, Transitions: 16, Filters: 32, Outputs: 64, SceneItems: 128, MediaInputs: 256 } as const;

export const MEDIA = {
  none: "OBS_MEDIA_STATE_NONE",
  playing: "OBS_MEDIA_STATE_PLAYING",
  stopped: "OBS_MEDIA_STATE_STOPPED",
  ended: "OBS_MEDIA_STATE_ENDED",
} as const;
const MEDIA_KINDS = new Set(["ffmpeg_source", "vlc_source"]);

export interface MockFilter {
  name: string;
  kind: string;
  enabled: boolean;
}
export interface MockItem {
  sceneItemId: number;
  sourceName: string;
  enabled: boolean;
}
export interface MockScene {
  name: string;
  uuid: string;
  items: MockItem[];
}
export interface MockInput {
  name: string;
  uuid: string;
  kind: string;
  /** Media inputs only: how long one play lasts. */
  mediaMs?: number;
}

export type ObsAction =
  | { type: "filter"; source: string; filter: string; enabled: boolean; at: number }
  | { type: "item"; scene: string; source: string; enabled: boolean; at: number }
  | { type: "scene"; scene: string; at: number }
  | { type: "media"; input: string; action: string; at: number };

export interface MockObsOptions {
  port?: number;
  host?: string;
  /** obs-websocket's server password; null (the default) turns authentication off. */
  password?: string | null;
  scenes?: MockScene[];
  inputs?: MockInput[];
  /** Filters by the name of the source (an input or a scene) they are on. */
  filters?: Record<string, MockFilter[]>;
  /** The scene live at the start; the first scene if left out. */
  scene?: string;
}

const uuid = () => {
  const h = randomBytes(16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** A streamer's ordinary setup: a main scene with a webcam and the avatar, a jumpscare scene, a hidden confetti video and a horn. */
export function defaultSetup(): Required<Pick<MockObsOptions, "scenes" | "inputs" | "filters">> {
  return {
    scenes: [
      {
        name: "Main",
        uuid: uuid(),
        items: [
          { sceneItemId: 1, sourceName: "Webcam", enabled: true },
          { sceneItemId: 2, sourceName: "Avatar", enabled: true },
          { sceneItemId: 3, sourceName: "Crowdcue", enabled: true },
          { sceneItemId: 4, sourceName: "Confetti", enabled: false },
          { sceneItemId: 5, sourceName: "Horn", enabled: true },
        ],
      },
      {
        name: "Jumpscare",
        uuid: uuid(),
        items: [
          { sceneItemId: 1, sourceName: "Scary face", enabled: true },
          { sceneItemId: 2, sourceName: "Crowdcue", enabled: true },
        ],
      },
      { name: "Be right back", uuid: uuid(), items: [] },
    ],
    inputs: [
      { name: "Webcam", uuid: uuid(), kind: "av_capture_input_v2" },
      { name: "Avatar", uuid: uuid(), kind: "syphon-input" },
      { name: "Crowdcue", uuid: uuid(), kind: "browser_source" },
      { name: "Confetti", uuid: uuid(), kind: "ffmpeg_source", mediaMs: 2500 },
      { name: "Horn", uuid: uuid(), kind: "ffmpeg_source", mediaMs: 1200 },
      { name: "Scary face", uuid: uuid(), kind: "image_source" },
    ],
    filters: {
      Webcam: [
        { name: "Shake", kind: "move_value_filter", enabled: false },
        { name: "Red", kind: "color_filter_v2", enabled: false },
      ],
      Main: [{ name: "Blur", kind: "blur_filter", enabled: false }],
    },
  };
}

interface Session {
  ws: WebSocket;
  identified: boolean;
  subscriptions: number;
}

export class MockObs {
  scenes: MockScene[];
  inputs: MockInput[];
  filters: Record<string, MockFilter[]>;
  /** The scene live in OBS. */
  program: string;
  password: string | null;
  /** Every request received, in order. */
  readonly requests: Array<{ requestType: string; requestData: any }> = [];
  /** What a real OBS would visibly have done, in order. */
  readonly actions: ObsAction[] = [];
  onAction: (a: ObsAction) => void = () => undefined;
  /** The next requests fail with these, in order, if their type matches (or no type is given). */
  failNext: Array<{ requestType?: string; code: number; comment?: string }> = [];
  /** Requests get no answer at all, as from a hung OBS. */
  silent = false;
  /** Every request answers 207, as while OBS loads a scene collection. */
  notReady = false;
  /** OBS isn't running: new connections are closed at once. */
  down = false;
  /** Sign-ins seen, and how many failed. */
  readonly signIns = { ok: 0, failed: 0 };
  private readonly media = new Map<string, { state: string; startedAt: number; timer: ReturnType<typeof setTimeout> | null }>();
  private readonly sessions = new Set<Session>();
  private wss: WebSocketServer | null = null;
  private readonly o: { port: number; host: string };
  port = 0;

  constructor(opts: MockObsOptions = {}) {
    const d = defaultSetup();
    this.scenes = opts.scenes ?? d.scenes;
    this.inputs = opts.inputs ?? d.inputs;
    this.filters = opts.filters ?? d.filters;
    this.program = opts.scene ?? this.scenes[0]?.name ?? "";
    this.password = opts.password ?? null;
    this.o = { port: opts.port ?? 4455, host: opts.host ?? "127.0.0.1" };
  }

  get url(): string {
    return `ws://${this.o.host === "0.0.0.0" ? "127.0.0.1" : this.o.host}:${this.port}`;
  }

  get clients(): number {
    return [...this.sessions].filter((s) => s.identified).length;
  }

  async start(): Promise<this> {
    this.wss = new WebSocketServer({ port: this.o.port, host: this.o.host });
    await new Promise<void>((resolve, reject) => {
      this.wss!.once("listening", () => resolve());
      this.wss!.once("error", reject);
    });
    const address = this.wss.address();
    this.port = typeof address === "object" && address ? address.port : this.o.port;
    this.wss.on("connection", (ws) => this.accept(ws));
    return this;
  }

  async stop(): Promise<void> {
    for (const m of this.media.values()) if (m.timer) clearTimeout(m.timer);
    for (const s of this.sessions) s.ws.terminate();
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    this.wss = null;
  }

  /** Drops every connection, as when OBS quits. */
  dropClients(): void {
    for (const s of this.sessions) s.ws.terminate();
  }

  // ---- What the streamer does by hand in OBS (each sends the event OBS would) --------------------

  /** The streamer switches scenes. */
  setScene(name: string): void {
    this.program = name;
    this.emit("CurrentProgramSceneChanged", OBS_EVENTS.Scenes, { sceneName: name, sceneUuid: this.scene(name)?.uuid ?? "" });
  }

  /** The streamer turns a filter on or off. */
  setFilter(source: string, filter: string, enabled: boolean): void {
    const f = this.filter(source, filter);
    if (!f) throw new Error(`no filter ${filter} on ${source}`);
    f.enabled = enabled;
    this.emit("SourceFilterEnableStateChanged", OBS_EVENTS.Filters, { sourceName: source, filterName: filter, filterEnabled: enabled });
  }

  /** The streamer shows or hides a source in a scene. */
  setItem(scene: string, source: string, enabled: boolean): void {
    const item = this.scene(scene)?.items.find((i) => i.sourceName === source);
    if (!item) throw new Error(`no ${source} in ${scene}`);
    item.enabled = enabled;
    this.emit("SceneItemEnableStateChanged", OBS_EVENTS.SceneItems, { sceneName: scene, sceneUuid: this.scene(scene)!.uuid, sceneItemId: item.sceneItemId, sceneItemEnabled: enabled });
  }

  /** The streamer deletes a filter. */
  removeFilter(source: string, filter: string): void {
    this.filters[source] = (this.filters[source] ?? []).filter((f) => f.name !== filter);
    this.emit("SourceFilterRemoved", OBS_EVENTS.Filters, { sourceName: source, filterName: filter });
  }

  /** The streamer adds a filter. */
  addFilter(source: string, filter: MockFilter): void {
    (this.filters[source] ??= []).push(filter);
    this.emit("SourceFilterCreated", OBS_EVENTS.Filters, { sourceName: source, filterName: filter.name, filterKind: filter.kind, filterIndex: this.filters[source]!.length - 1, filterSettings: {}, defaultFilterSettings: {} });
  }

  /** The streamer removes a source from a scene. */
  removeItem(scene: string, source: string): void {
    const s = this.scene(scene);
    const item = s?.items.find((i) => i.sourceName === source);
    if (!s || !item) throw new Error(`no ${source} in ${scene}`);
    s.items = s.items.filter((i) => i !== item);
    const input = this.input(source);
    this.emit("SceneItemRemoved", OBS_EVENTS.SceneItems, { sceneName: scene, sceneUuid: s.uuid, sourceName: source, sourceUuid: input?.uuid ?? "", sceneItemId: item.sceneItemId });
  }

  /** OBS starts shutting down: it says so, then the connections close. */
  exit(): void {
    this.emit("ExitStarted", OBS_EVENTS.General, undefined);
    setTimeout(() => this.dropClients(), 20);
  }

  /** Where a media input is, as GetMediaInputStatus reports it. */
  mediaState(input: string): string {
    return this.media.get(input)?.state ?? MEDIA.none;
  }

  // ---- Lookups ----------------------------------------------------------------------------------

  scene(name: string | undefined): MockScene | undefined {
    return this.scenes.find((s) => s.name === name);
  }
  input(name: string | undefined): MockInput | undefined {
    return this.inputs.find((i) => i.name === name);
  }
  filter(source: string, filter: string): MockFilter | undefined {
    return this.filters[source]?.find((f) => f.name === filter);
  }
  private sourceExists(name: string): boolean {
    return this.input(name) !== undefined || this.scene(name) !== undefined;
  }
  /** In the live scene and shown (nested scenes aren't followed). */
  private active(source: string): boolean {
    if (source === this.program) return true;
    return this.scene(this.program)?.items.some((i) => i.sourceName === source && i.enabled) ?? false;
  }

  private act(a: ObsAction extends infer A ? (A extends ObsAction ? Omit<A, "at"> : never) : never): void {
    const full = { ...a, at: Date.now() } as ObsAction;
    this.actions.push(full);
    this.onAction(full);
  }

  private emit(eventType: string, category: number, eventData: unknown): void {
    for (const s of this.sessions) {
      if (!s.identified || (s.subscriptions & category) === 0 || s.ws.readyState !== s.ws.OPEN) continue;
      s.ws.send(JSON.stringify({ op: OBS_OP.Event, d: { eventType, eventIntent: category, ...(eventData === undefined ? {} : { eventData }) } }));
    }
  }

  // ---- The server -------------------------------------------------------------------------------

  private accept(ws: WebSocket): void {
    if (this.down) return void ws.terminate();
    const session: Session = { ws, identified: false, subscriptions: 0 };
    this.sessions.add(session);
    ws.on("close", () => this.sessions.delete(session));
    const salt = randomBytes(32).toString("base64");
    const challenge = randomBytes(32).toString("base64");
    const send = (op: number, d: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op, d }));
    };
    send(OBS_OP.Hello, { obsStudioVersion: "31.0.2", obsWebSocketVersion: "5.5.4", rpcVersion: 1, ...(this.password !== null ? { authentication: { challenge, salt } } : {}) });

    ws.on("message", (raw, binary) => {
      if (binary) return ws.close(OBS_CLOSE.MessageDecodeError, "binary frame on the json subprotocol");
      let msg: { op?: unknown; d?: any };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return ws.close(OBS_CLOSE.MessageDecodeError, "not JSON");
      }
      if (typeof msg.op !== "number" || typeof msg.d !== "object" || msg.d === null) return ws.close(OBS_CLOSE.MissingDataField, "op and d are required");
      if (!session.identified) {
        if (msg.op !== OBS_OP.Identify) return ws.close(OBS_CLOSE.NotIdentified, "identify first");
        if (msg.d.rpcVersion !== 1) return ws.close(OBS_CLOSE.UnsupportedRpcVersion, "rpcVersion 1 only");
        if (this.password !== null) {
          const secret = createHash("sha256").update(this.password + salt).digest("base64");
          const expected = createHash("sha256").update(secret + challenge).digest("base64");
          if (msg.d.authentication !== expected) {
            this.signIns.failed++;
            return ws.close(OBS_CLOSE.AuthenticationFailed, "Authentication failed.");
          }
        }
        this.signIns.ok++;
        session.identified = true;
        session.subscriptions = typeof msg.d.eventSubscriptions === "number" ? msg.d.eventSubscriptions : 0x7ff;
        return send(OBS_OP.Identified, { negotiatedRpcVersion: 1 });
      }
      if (msg.op === OBS_OP.Identify) return ws.close(OBS_CLOSE.AlreadyIdentified, "already identified");
      if (msg.op === OBS_OP.Reidentify) {
        if (typeof msg.d.eventSubscriptions === "number") session.subscriptions = msg.d.eventSubscriptions;
        return send(OBS_OP.Identified, { negotiatedRpcVersion: 1 });
      }
      if (msg.op !== OBS_OP.Request) return ws.close(OBS_CLOSE.UnknownOpCode, "unknown op");
      const requestType = String(msg.d.requestType ?? "");
      const requestId = String(msg.d.requestId ?? "");
      const requestData = typeof msg.d.requestData === "object" && msg.d.requestData !== null ? msg.d.requestData : {};
      this.requests.push({ requestType, requestData });
      if (this.silent) return;
      const answer = (code: number, responseData?: unknown, comment?: string) =>
        send(OBS_OP.RequestResponse, { requestType, requestId, requestStatus: { result: code === OBS_STATUS.Success, code, ...(comment ? { comment } : {}) }, ...(responseData === undefined ? {} : { responseData }) });
      const forced = this.failNext.findIndex((f) => !f.requestType || f.requestType === requestType);
      if (forced >= 0) {
        const f = this.failNext.splice(forced, 1)[0]!;
        return answer(f.code, undefined, f.comment ?? "forced by the test");
      }
      if (this.notReady) return answer(OBS_STATUS.NotReady, undefined, "OBS is not ready to perform the request.");
      try {
        const r = this.handle(requestType, requestData);
        answer(r.code, r.data, r.comment);
      } catch (e) {
        answer(OBS_STATUS.GenericError, undefined, e instanceof Error ? e.message : String(e));
      }
    });
  }

  private handle(type: string, d: any): { code: number; data?: unknown; comment?: string } {
    const ok = (data?: unknown) => ({ code: OBS_STATUS.Success, data });
    const missing = (field: string) => ({ code: OBS_STATUS.MissingRequestField, comment: `Your request is missing a required field: ${field}` });
    const notFound = (what: string) => ({ code: OBS_STATUS.ResourceNotFound, comment: `No ${what} was found.` });
    const sceneOf = () => (typeof d.sceneName === "string" ? this.scene(d.sceneName) : this.scenes.find((s) => s.uuid === d.sceneUuid));
    switch (type) {
      case "GetVersion":
        return ok({ obsVersion: "31.0.2", obsWebSocketVersion: "5.5.4", rpcVersion: 1, availableRequests: [], supportedImageFormats: ["png"], platform: "macos", platformDescription: "mock" });
      case "GetSceneList":
        return ok({
          currentProgramSceneName: this.program,
          currentProgramSceneUuid: this.scene(this.program)?.uuid ?? null,
          currentPreviewSceneName: null,
          currentPreviewSceneUuid: null,
          scenes: this.scenes.map((s, i) => ({ sceneIndex: this.scenes.length - 1 - i, sceneName: s.name, sceneUuid: s.uuid })),
        });
      case "GetCurrentProgramScene": {
        const s = this.scene(this.program);
        return ok({ sceneName: this.program, sceneUuid: s?.uuid ?? "", currentProgramSceneName: this.program, currentProgramSceneUuid: s?.uuid ?? "" });
      }
      case "SetCurrentProgramScene": {
        const s = sceneOf();
        if (!s) return notFound("scene");
        this.act({ type: "scene", scene: s.name });
        this.setScene(s.name);
        return ok();
      }
      case "GetSceneItemList": {
        const s = sceneOf();
        if (!s) return notFound("scene");
        return ok({ sceneItems: s.items.map((i, n) => ({ sceneItemId: i.sceneItemId, sceneItemIndex: n, sourceName: i.sourceName, sourceUuid: this.input(i.sourceName)?.uuid ?? "", sceneItemEnabled: i.enabled, inputKind: this.input(i.sourceName)?.kind ?? null, isGroup: false })) });
      }
      case "GetSceneItemId": {
        if (typeof d.sourceName !== "string") return missing("sourceName");
        const s = sceneOf();
        if (!s) return notFound("scene");
        const item = s.items.find((i) => i.sourceName === d.sourceName);
        if (!item) return notFound("scene items were found in the specified scene by that name or offset");
        return ok({ sceneItemId: item.sceneItemId });
      }
      case "GetSceneItemEnabled":
      case "SetSceneItemEnabled": {
        if (typeof d.sceneItemId !== "number") return missing("sceneItemId");
        const s = sceneOf();
        if (!s) return notFound("scene");
        const item = s.items.find((i) => i.sceneItemId === d.sceneItemId);
        if (!item) return notFound("scene item");
        if (type === "GetSceneItemEnabled") return ok({ sceneItemEnabled: item.enabled });
        if (typeof d.sceneItemEnabled !== "boolean") return missing("sceneItemEnabled");
        this.act({ type: "item", scene: s.name, source: item.sourceName, enabled: d.sceneItemEnabled });
        this.setItem(s.name, item.sourceName, d.sceneItemEnabled);
        return ok();
      }
      case "GetSourceFilterList": {
        if (typeof d.sourceName !== "string") return missing("sourceName");
        if (!this.sourceExists(d.sourceName)) return notFound("source");
        return ok({ filters: (this.filters[d.sourceName] ?? []).map((f, i) => ({ filterEnabled: f.enabled, filterIndex: i, filterKind: f.kind, filterName: f.name, filterSettings: {} })) });
      }
      case "GetSourceFilter":
      case "SetSourceFilterEnabled": {
        if (typeof d.sourceName !== "string") return missing("sourceName");
        if (typeof d.filterName !== "string") return missing("filterName");
        if (!this.sourceExists(d.sourceName)) return notFound("source");
        const f = this.filter(d.sourceName, d.filterName);
        if (!f) return notFound("filter");
        if (type === "GetSourceFilter") return ok({ filterEnabled: f.enabled, filterIndex: this.filters[d.sourceName]!.indexOf(f), filterKind: f.kind, filterSettings: {} });
        if (typeof d.filterEnabled !== "boolean") return missing("filterEnabled");
        this.act({ type: "filter", source: d.sourceName, filter: d.filterName, enabled: d.filterEnabled });
        this.setFilter(d.sourceName, d.filterName, d.filterEnabled);
        return ok();
      }
      case "GetInputList":
        return ok({ inputs: this.inputs.filter((i) => !d.inputKind || i.kind === d.inputKind).map((i) => ({ inputName: i.name, inputUuid: i.uuid, inputKind: i.kind, unversionedInputKind: i.kind.replace(/_v\d+$/, "") })) });
      case "GetSourceActive": {
        if (typeof d.sourceName !== "string") return missing("sourceName");
        if (!this.sourceExists(d.sourceName)) return notFound("source");
        const active = this.active(d.sourceName);
        return ok({ videoActive: active, videoShowing: active });
      }
      case "GetMediaInputStatus": {
        const input = this.input(d.inputName);
        if (!input) return notFound("input");
        if (!MEDIA_KINDS.has(input.kind)) return { code: OBS_STATUS.InvalidResourceType, comment: "The specified input does not support media." };
        const m = this.media.get(input.name);
        const playing = m?.state === MEDIA.playing;
        return ok({ mediaState: m?.state ?? MEDIA.none, mediaDuration: playing ? (input.mediaMs ?? 0) : null, mediaCursor: playing ? Date.now() - m!.startedAt : null });
      }
      case "TriggerMediaInputAction": {
        const input = this.input(d.inputName);
        if (!input) return notFound("input");
        if (typeof d.mediaAction !== "string") return missing("mediaAction");
        if (!MEDIA_KINDS.has(input.kind)) return { code: OBS_STATUS.InvalidResourceType, comment: "The specified input does not support media." };
        this.act({ type: "media", input: input.name, action: d.mediaAction });
        if (d.mediaAction === "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART" || d.mediaAction === "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY") this.play(input);
        else if (d.mediaAction === "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP") this.endMedia(input, MEDIA.stopped);
        return ok();
      }
      default:
        return { code: OBS_STATUS.UnknownRequestType, comment: `Your request type is not valid: ${type}` };
    }
  }

  /** OBS opens the file and starts playing a moment later, then says so. */
  private play(input: MockInput): void {
    const old = this.media.get(input.name);
    if (old?.timer) clearTimeout(old.timer);
    const m = { state: MEDIA.none as string, startedAt: Date.now(), timer: null as ReturnType<typeof setTimeout> | null };
    this.media.set(input.name, m);
    m.timer = setTimeout(() => {
      m.state = MEDIA.playing;
      m.startedAt = Date.now();
      this.emit("MediaInputPlaybackStarted", OBS_EVENTS.MediaInputs, { inputName: input.name, inputUuid: input.uuid });
      m.timer = setTimeout(() => this.endMedia(input, MEDIA.ended), input.mediaMs ?? 1000);
    }, 30);
  }

  private endMedia(input: MockInput, state: string): void {
    const m = this.media.get(input.name);
    if (!m) return;
    if (m.timer) clearTimeout(m.timer);
    m.timer = null;
    const was = m.state;
    m.state = state;
    if (was === MEDIA.playing) this.emit("MediaInputPlaybackEnded", OBS_EVENTS.MediaInputs, { inputName: input.name, inputUuid: input.uuid });
  }
}
