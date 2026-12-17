import { type ObsStatus, type ObsStep, type ReleaseReason, obsKey } from "@crowdcue/protocol";
import { OPEN, type SocketFactory, type SocketLike } from "./socket.js";
import { TimedChanges, type UndoStore } from "./timed.js";
import type { TriggerResult } from "./vts.js";

/**
 * OBS, through obs-websocket 5 (built into OBS 28 and later; Tools > WebSocket Server Settings),
 * as far as effects need it. Protocol: github.com/obsproject/obs-websocket, docs/generated/protocol.md.
 *
 * The browser source connects to ws://localhost:4455. OBS generates a server password; the
 * streamer puts it in the overlay URL's fragment (`#obsPassword=…`), which never leaves the
 * streaming PC. The overlay connects only while an effect uses OBS.
 *
 * Each step counts as fired once OBS answered that it did the visible part: the filter is on, the
 * source is shown, the scene is live, the media reports playing. Timed ones are undone on a timer.
 * Because OBS saves filters' and sources' states in the scene collection, an undo that can't run
 * (OBS closed, the page reloaded) is written down and run when OBS is back.
 */

const STATUS = { success: 100, notReady: 207, notFound: 600, invalidResourceType: 602, invalidResourceState: 604, actionFailed: 701, cannotAct: 703 } as const;
const CLOSE = { authenticationFailed: 4009, unsupportedRpcVersion: 4010 } as const;
/** General, Scenes, Inputs, Filters, SceneItems, MediaInputs. */
const EVENT_SUBSCRIPTIONS = 1 | 4 | 8 | 32 | 128 | 256;
/** Events after which what exists in OBS may have changed. */
const SETUP_EVENTS = new Set([
  "SceneListChanged",
  "SceneCreated",
  "SceneRemoved",
  "SceneNameChanged",
  "InputCreated",
  "InputRemoved",
  "InputNameChanged",
  "SceneItemCreated",
  "SceneItemRemoved",
  "SceneItemEnableStateChanged",
  "SourceFilterCreated",
  "SourceFilterRemoved",
  "SourceFilterNameChanged",
]);
const REQUEST_TIMEOUT_MS = 4000;
const CHECK_EVERY_MS = 5 * 60_000;
const CHECK_DEBOUNCE_MS = 300;
/** A wrong or missing password won't fix itself, but OBS's settings might change: try again now and then. */
const RETRY_AUTH_MS = 30_000;
/** How long a restarted media source has to report playing. */
const MEDIA_START_MS = 2000;
const RESTART = "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART";
const PLAYING = "OBS_MEDIA_STATE_PLAYING";

/** What the overlay core needs from OBS; `ObsClient` is the real thing. */
export interface ObsLike {
  status(): ObsStatus;
  perform(step: ObsStep, timeoutMs?: number): Promise<TriggerResult>;
  /** The OBS steps in the streamer's effects: checked for existence, and the reason to connect at all. */
  need(steps: ObsStep[]): void;
}

type Failed = Extract<TriggerResult, { ok: false }>;
interface Reply {
  code: number;
  comment?: string;
  data: any;
}
type ObsUndo = { t: "filter"; source: string; filter: string } | { t: "item"; scene: string; id: number } | { t: "scene"; scene: string; before: string };

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** obs-websocket's sign-in string: base64(sha256(base64(sha256(password + salt)) + challenge)). */
export async function obsAuthentication(password: string, salt: string, challenge: string): Promise<string> {
  const sha = async (s: string) => toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  return sha((await sha(password + salt)) + challenge);
}

export function reasonForStatus(code: number): ReleaseReason {
  switch (code) {
    case STATUS.notFound:
    case STATUS.invalidResourceType:
      return "obs_not_found";
    case STATUS.notReady:
    case STATUS.invalidResourceState:
    case STATUS.actionFailed:
    case STATUS.cannotAct:
      return "obs_busy";
    default:
      return "obs_error";
  }
}

export class ObsClient implements ObsLike {
  private ws: SocketLike | null = null;
  private state: ObsStatus["state"] = "disconnected";
  private version: string | undefined;
  private scene: string | undefined;
  private missing: string[] | undefined;
  private wants: ObsStep[] = [];
  private readonly pending = new Map<string, { resolve: (r: Reply | null) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly mediaStarted = new Map<string, Set<() => void>>();
  private seq = 0;
  private started = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private checking = false;
  private lastStatus = "";
  private readonly changes: TimedChanges<ObsUndo>;
  /** Why the overlay isn't signed in, for the setup hint. */
  hint: "password_needed" | "wrong_password" | "unsupported" | null = null;

  constructor(
    private readonly d: {
      url?: string;
      password?: string;
      socket: SocketFactory;
      onStatus: (s: ObsStatus) => void;
      /** Where changes still to undo are written down, so a reloaded page undoes them. */
      undoStore?: UndoStore;
    },
  ) {
    this.changes = new TimedChanges<ObsUndo>({
      ...(d.undoStore ? { store: d.undoStore } : {}),
      revive: (u) => (u.t === "filter" ? () => this.filterOff(u.source, u.filter) : u.t === "item" ? () => this.itemOff(u.scene, u.id) : () => this.sceneBack(u.scene, u.before)),
    });
  }

  get url(): string {
    return this.d.url ?? "ws://127.0.0.1:4455";
  }

  status(): ObsStatus {
    return {
      state: this.state,
      ...(this.version ? { version: this.version } : {}),
      ...(this.scene !== undefined ? { scene: this.scene } : {}),
      ...(this.missing ? { missing: this.missing } : {}),
    };
  }

  private publish(): void {
    const s = this.status();
    const key = JSON.stringify(s) + this.hint;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.d.onStatus(s);
  }

  private set(state: ObsStatus["state"]): void {
    this.state = state;
    if (state !== "ready") {
      this.version = undefined;
      this.scene = undefined;
      this.missing = undefined;
    } else this.hint = null;
    this.publish();
  }

  /** Ready to connect; it does once an effect uses OBS. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.checkTimer = setInterval(() => {
      if (this.state === "ready") void this.check();
    }, CHECK_EVERY_MS);
    if (this.wants.length) this.connect();
  }

  stop(): void {
    this.started = false;
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = null;
    this.changes.clear();
    this.disconnect();
  }

  private disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.debounce) clearTimeout(this.debounce);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    this.failPending();
    this.set("disconnected");
  }

  need(steps: ObsStep[]): void {
    const seen = new Set<string>();
    this.wants = steps.filter((s) => {
      const k = obsKey(s);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (!this.started) return;
    if (!this.wants.length) return this.disconnect();
    if (!this.ws && !this.reconnectTimer) this.connect();
    else if (this.state === "ready") void this.check();
  }

  private failPending(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pending.clear();
  }

  private connect(): void {
    if (!this.started || !this.wants.length) return;
    this.reconnectTimer = null;
    // While the password is wrong, retries don't flip the status back and forth.
    if (this.state !== "unauthenticated") this.set("connecting");
    let ws: SocketLike;
    try {
      ws = this.d.socket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onmessage = (ev) => {
      let msg: { op?: number; d?: any };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (this.ws !== ws || typeof msg.d !== "object" || msg.d === null) return;
      if (msg.op === 0) void this.identify(ws, msg.d);
      else if (msg.op === 2) void this.identified(ws);
      else if (msg.op === 5) this.onEvent(String(msg.d.eventType ?? ""), msg.d.eventData ?? {});
      else if (msg.op === 7) {
        const p = this.pending.get(String(msg.d.requestId));
        if (!p) return;
        this.pending.delete(String(msg.d.requestId));
        clearTimeout(p.timer);
        const st = msg.d.requestStatus ?? {};
        p.resolve({ code: Number(st.code ?? 0), ...(st.comment ? { comment: String(st.comment) } : {}), data: msg.d.responseData ?? {} });
      }
    };
    ws.onerror = () => undefined;
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.failPending();
      if (ev?.code === CLOSE.authenticationFailed) {
        this.hint = this.d.password ? "wrong_password" : "password_needed";
        this.set("unauthenticated");
        return this.scheduleReconnect(RETRY_AUTH_MS);
      }
      if (ev?.code === CLOSE.unsupportedRpcVersion) {
        this.hint = "unsupported";
        this.set("unauthenticated");
        return this.scheduleReconnect(RETRY_AUTH_MS);
      }
      if (this.state === "unauthenticated" && this.hint === "password_needed") return this.scheduleReconnect(RETRY_AUTH_MS);
      this.set("disconnected");
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(waitMs?: number): void {
    if (!this.started || !this.wants.length) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const wait = waitMs ?? Math.min(5000, 1000 * 2 ** Math.min(this.attempt++, 3));
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }

  private async identify(ws: SocketLike, hello: { rpcVersion?: number; authentication?: { salt?: string; challenge?: string }; obsStudioVersion?: string }): Promise<void> {
    let authentication: string | undefined;
    if (hello.authentication) {
      if (!this.d.password) {
        // OBS wants a password this overlay doesn't have. Asking again won't help until it does.
        this.hint = "password_needed";
        this.set("unauthenticated");
        ws.close();
        return;
      }
      authentication = await obsAuthentication(this.d.password, String(hello.authentication.salt ?? ""), String(hello.authentication.challenge ?? ""));
    }
    if (this.ws !== ws || ws.readyState !== OPEN) return;
    if (hello.obsStudioVersion) this.version = String(hello.obsStudioVersion).slice(0, 40);
    ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(authentication ? { authentication } : {}), eventSubscriptions: EVENT_SUBSCRIPTIONS } }));
  }

  private async identified(ws: SocketLike): Promise<void> {
    this.attempt = 0;
    const version = this.version;
    this.set("ready");
    this.version = version;
    const r = await this.request("GetCurrentProgramScene");
    if (this.ws !== ws) return;
    if (r?.code === STATUS.success) this.scene = String(r.data.sceneName ?? r.data.currentProgramSceneName ?? "");
    this.publish();
    await this.check();
    await this.changes.runLate();
  }

  private onEvent(type: string, data: any): void {
    if (type === "CurrentProgramSceneChanged") {
      this.scene = String(data.sceneName ?? "");
      this.publish();
      // A source without a scene, and whether a media source is live, depend on the scene.
      if (this.wants.some((w) => (w.kind === "obs.source" && !w.sceneName) || w.kind === "obs.media")) this.checkSoon();
    } else if (type === "MediaInputPlaybackStarted") {
      const waiting = this.mediaStarted.get(String(data.inputName ?? ""));
      if (waiting) for (const done of [...waiting]) done();
    } else if (SETUP_EVENTS.has(type)) this.checkSoon();
  }

  private checkSoon(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.check();
    }, CHECK_DEBOUNCE_MS);
  }

  /** One request. Resolves null if the socket closes or OBS doesn't answer in time. */
  private request(requestType: string, requestData?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Reply | null> {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN || this.state !== "ready") return Promise.resolve(null);
    const requestId = `cc${(++this.seq).toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, ...(requestData === undefined ? {} : { requestData }) } }));
    });
  }

  /** Which of the effects' steps OBS doesn't have right now. Steps OBS didn't answer for stay unknown. */
  private async check(): Promise<void> {
    if (this.checking || this.state !== "ready") return;
    this.checking = true;
    const ws = this.ws;
    try {
      const missing: string[] = [];
      let unknown = false;
      let scenes: Set<string> | null = null;
      for (const step of this.wants) {
        let have: boolean | null = null;
        if (step.kind === "obs.filter") {
          const r = await this.request("GetSourceFilter", { sourceName: step.sourceName, filterName: step.filterName });
          have = r === null ? null : r.code === STATUS.success;
        } else if (step.kind === "obs.source") {
          const sceneName = step.sceneName ?? this.scene;
          const r = sceneName === undefined ? null : await this.request("GetSceneItemId", { sceneName, sourceName: step.sourceName });
          have = r === null ? null : r.code === STATUS.success;
        } else if (step.kind === "obs.scene") {
          if (!scenes) {
            const r = await this.request("GetSceneList");
            if (r?.code === STATUS.success) scenes = new Set((Array.isArray(r.data.scenes) ? r.data.scenes : []).map((s: { sceneName?: unknown }) => String(s.sceneName ?? "")));
          }
          have = scenes ? scenes.has(step.sceneName) : null;
        } else {
          const r = await this.request("GetMediaInputStatus", { inputName: step.inputName });
          if (r !== null && r.code !== STATUS.success) have = false;
          else if (r !== null) {
            const live = await this.request("GetSourceActive", { sourceName: step.inputName });
            have = live === null ? null : live.code === STATUS.success && live.data.videoActive === true;
          }
        }
        if (this.ws !== ws) return;
        if (have === false) missing.push(obsKey(step));
        if (have === null) unknown = true;
      }
      if (!unknown || missing.length) this.missing = missing;
      this.publish();
    } finally {
      this.checking = false;
    }
  }

  /** A request's failure as a result, or null if OBS answered with success. */
  private failure(r: Reply | null): Failed | null {
    if (r === null) return { ok: false, reason: this.state === "ready" ? "obs_error" : "obs_offline", detail: "OBS didn't answer" };
    if (r.code === STATUS.success) return null;
    const reason = reasonForStatus(r.code);
    if (reason === "obs_not_found") this.checkSoon();
    return { ok: false, reason, detail: `${r.code}: ${r.comment ?? ""}`.slice(0, 300) };
  }

  /** An undo is done once OBS answered, unless it said it isn't ready (then it is tried again). */
  private undone(r: Reply | null): boolean {
    return r !== null && r.code !== STATUS.notReady;
  }

  private async filterOff(source: string, filter: string): Promise<boolean> {
    return this.undone(await this.request("SetSourceFilterEnabled", { sourceName: source, filterName: filter, filterEnabled: false }));
  }

  private async itemOff(scene: string, id: number): Promise<boolean> {
    return this.undone(await this.request("SetSceneItemEnabled", { sceneName: scene, sceneItemId: id, sceneItemEnabled: false }));
  }

  /** Back to the scene that was live, unless the streamer has already moved on. */
  private async sceneBack(scene: string, before: string): Promise<boolean> {
    const cur = await this.request("GetCurrentProgramScene");
    if (!this.undone(cur)) return false;
    if (cur!.code !== STATUS.success || String(cur!.data.sceneName ?? cur!.data.currentProgramSceneName ?? "") !== scene) return true;
    return this.undone(await this.request("SetCurrentProgramScene", { sceneName: before }));
  }

  async perform(step: ObsStep, timeoutMs = REQUEST_TIMEOUT_MS): Promise<TriggerResult> {
    if (this.state === "unauthenticated") return { ok: false, reason: "obs_unauthenticated" };
    if (this.state !== "ready") return { ok: false, reason: "obs_offline" };
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(100, deadline - Date.now());
    switch (step.kind) {
      case "obs.filter":
        return this.filter(step, left);
      case "obs.source":
        return this.source(step, left);
      case "obs.scene":
        return this.switchScene(step, left);
      case "obs.media":
        return this.media(step, left);
      default:
        return { ok: false, reason: "unknown_target" };
    }
  }

  private async filter(t: Extract<ObsStep, { kind: "obs.filter" }>, left: () => number): Promise<TriggerResult> {
    const key = `filter:${JSON.stringify([t.sourceName, t.filterName])}`;
    const at = { sourceName: t.sourceName, filterName: t.filterName };
    if (!this.changes.running(key)) {
      // On already, and not by an effect: turning it on shows nothing, and turning it off afterwards would undo the streamer's choice.
      const r = await this.request("GetSourceFilter", at, left());
      const fail = this.failure(r);
      if (fail) return fail;
      if (r!.data.filterEnabled === true) return { ok: false, reason: "obs_busy", detail: "that filter is already on" };
    }
    const fail = this.failure(await this.request("SetSourceFilterEnabled", { ...at, filterEnabled: true }, left()));
    if (fail) return fail;
    this.changes.hold(key, t.durationMs, () => this.filterOff(t.sourceName, t.filterName), { t: "filter", source: t.sourceName, filter: t.filterName });
    return { ok: true, hotkeyId: t.filterName };
  }

  private async source(t: Extract<ObsStep, { kind: "obs.source" }>, left: () => number): Promise<TriggerResult> {
    let sceneName = t.sceneName ?? this.scene;
    if (sceneName === undefined) {
      const cur = await this.request("GetCurrentProgramScene", undefined, left());
      const fail = this.failure(cur);
      if (fail) return fail;
      sceneName = String(cur!.data.sceneName ?? cur!.data.currentProgramSceneName ?? "");
    }
    const found = await this.request("GetSceneItemId", { sceneName, sourceName: t.sourceName }, left());
    const failFind = this.failure(found);
    if (failFind) return failFind;
    const id = Number(found!.data.sceneItemId);
    const key = `item:${JSON.stringify([sceneName, id])}`;
    if (!this.changes.running(key)) {
      const r = await this.request("GetSceneItemEnabled", { sceneName, sceneItemId: id }, left());
      const fail = this.failure(r);
      if (fail) return fail;
      if (r!.data.sceneItemEnabled === true) return { ok: false, reason: "obs_busy", detail: "that source is already showing" };
    }
    const fail = this.failure(await this.request("SetSceneItemEnabled", { sceneName, sceneItemId: id, sceneItemEnabled: true }, left()));
    if (fail) return fail;
    const scene = sceneName;
    this.changes.hold(key, t.durationMs, () => this.itemOff(scene, id), { t: "item", scene, id });
    return { ok: true, hotkeyId: t.sourceName };
  }

  private async switchScene(t: Extract<ObsStep, { kind: "obs.scene" }>, left: () => number): Promise<TriggerResult> {
    const held = this.changes.running("scene") ? this.changes.data("scene") : undefined;
    let before: string;
    if (held?.t === "scene") before = held.before;
    else {
      const cur = await this.request("GetCurrentProgramScene", undefined, left());
      const fail = this.failure(cur);
      if (fail) return fail;
      before = String(cur!.data.sceneName ?? cur!.data.currentProgramSceneName ?? "");
      if (before === t.sceneName) return { ok: false, reason: "obs_busy", detail: "that scene is already live" };
    }
    if (held?.t !== "scene" || held.scene !== t.sceneName) {
      const fail = this.failure(await this.request("SetCurrentProgramScene", { sceneName: t.sceneName }, left()));
      if (fail) return fail;
    }
    // The undo goes back to the streamer's own scene, and only if the last effect's scene is still live.
    this.changes.hold("scene", t.durationMs, () => this.sceneBack(t.sceneName, before), { t: "scene", scene: t.sceneName, before }, { replace: held?.t === "scene" && held.scene !== t.sceneName });
    return { ok: true, hotkeyId: t.sceneName };
  }

  private async media(t: Extract<ObsStep, { kind: "obs.media" }>, left: () => number): Promise<TriggerResult> {
    const live = await this.request("GetSourceActive", { sourceName: t.inputName }, left());
    const failLive = this.failure(live);
    if (failLive) return failLive;
    // Not in the live scene: nobody would see or hear it.
    if (live!.data.videoActive !== true) return { ok: false, reason: "obs_not_found", detail: "that media source isn't in the live scene" };
    let started: () => void = () => undefined;
    const startedP = new Promise<boolean>((resolve) => (started = () => resolve(true)));
    const waiting = this.mediaStarted.get(t.inputName) ?? new Set();
    waiting.add(started);
    this.mediaStarted.set(t.inputName, waiting);
    try {
      const fail = this.failure(await this.request("TriggerMediaInputAction", { inputName: t.inputName, mediaAction: RESTART }, left()));
      if (fail) return fail;
      // OBS says MediaInputPlaybackStarted; in case that event is missed, its status says playing from near the start.
      const until = Date.now() + Math.min(left(), MEDIA_START_MS);
      let polling = true;
      const poll = (async () => {
        while (polling && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 150));
          if (!polling) return false;
          const st = await this.request("GetMediaInputStatus", { inputName: t.inputName }, Math.max(100, until - Date.now()));
          if (st?.code === STATUS.success && st.data.mediaState === PLAYING && Number(st.data.mediaCursor ?? 0) < 1500) return true;
        }
        return false;
      })();
      const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), Math.max(0, until - Date.now())));
      const playing = await Promise.race([startedP, poll, timeout]);
      polling = false;
      return playing ? { ok: true, hotkeyId: t.inputName } : { ok: false, reason: "obs_error", detail: "the media didn't start playing" };
    } finally {
      waiting.delete(started);
      if (!waiting.size) this.mediaStarted.delete(t.inputName);
    }
  }
}
