import type { ReleaseReason, VtsStatus, VtsStep } from "@crowdcue/protocol";
import { OPEN, type SocketFactory, type SocketLike } from "./socket.js";
import { MOTION_TICK_MS, type Motion, motionFrame } from "./motion.js";
import { TimedChanges, type UndoStore } from "./timed.js";

/**
 * VTube Studio's public API (github.com/DenchiSoft/VTubeStudio), as far as effects need it.
 *
 * VTube Studio runs on the streaming PC and listens on ws://localhost:8001. A plugin asks for a
 * token once; VTube Studio shows "Allow this plugin?" and the streamer clicks Allow. The token is
 * then good across restarts until the streamer revokes it.
 *
 * `HotkeyTriggerResponse` means VTube Studio took the hotkey into its queue (32 slots, one executed
 * every 5 frames). That is what the overlay reports as "fired".
 *
 * The other steps (an expression, a thrown item, a tint, a post-processing preset, a move of the
 * model's parameters) count as fired
 * when VTube Studio answers that it did the visible part. Timed ones are undone on a timer; an undo
 * that can't reach VTube Studio is tried again when it is back. Items are loaded with
 * `unloadWhenPluginDisconnects`, and VTube Studio drops a plugin's tints when it disconnects.
 */

const API = { apiName: "VTubeStudioPublicAPI", apiVersion: "1.0" } as const;
const ERR = { apiOff: 1, needsAuth: 8, denied: 50, popupOpen: 51, queueFull: 200, noModel: 201, notFound: 202, cooldown: 203 } as const;
/** Error ids (Files/ErrorID.cs) for the other steps, by what they mean for a viewer. */
const NOT_FOUND = new Set([453, 651, 751, 1203]);
const NO_MODEL = new Set([250, 652]);
/** 454: another plugin holds that parameter in "set" mode. */
const BUSY = new Set([454, 753, 754, 800, 903, 1200]);

const REQUEST_TIMEOUT_MS = 4000;
const HOTKEYS_EVERY_MS = 10_000;
/** Item files and presets are read from disk by VTube Studio, so not often. */
const ASSETS_EVERY_MS = 5 * 60_000;
const RETRY_DENIED_MS = 60_000;
/** A thrown item's flight to the model, then its fall, in seconds. */
const FLY_S = 0.45;
const FALL_S = 1.1;

export interface TokenStore {
  get(): string | null;
  set(token: string | null): void;
}

export type TriggerResult = { ok: true; hotkeyId: string } | { ok: false; reason: ReleaseReason; detail?: string };

/** What the overlay core needs from VTube Studio; `VtsClient` is the real thing. */
export interface VtsLike {
  status(): VtsStatus;
  trigger(target: { hotkeyId?: string; hotkeyName?: string }, timeoutMs?: number): Promise<TriggerResult>;
  /** Any VTube Studio step: a hotkey, expression, thrown item, tint, post-processing preset or parameter move. */
  perform(step: VtsStep, timeoutMs?: number): Promise<TriggerResult>;
  /** Which of VTube Studio's lists the streamer's effects need checked (reading them costs VTube Studio a disk read). */
  need(lists: VtsLists): void;
}

type Failed = Extract<TriggerResult, { ok: false }>;

export interface VtsLists {
  expressions?: boolean;
  items?: boolean;
  presets?: boolean;
  parameters?: boolean;
}

/** Changes a reloaded overlay must still undo. Tints and items need none: VTube Studio drops a plugin's own when it disconnects. */
type VtsUndo = { t: "expression"; file: string } | { t: "postprocessing"; before: { on: boolean; preset: string | null }; fadeTime: number };

interface Reply {
  messageType: string;
  data: any;
}

export function reasonForError(errorID: number): ReleaseReason {
  switch (errorID) {
    case ERR.queueFull:
      return "vts_queue_full";
    case ERR.noModel:
      return "vts_no_model";
    case ERR.notFound:
      return "vts_hotkey_not_found";
    case ERR.cooldown:
      return "vts_cooldown";
    case ERR.needsAuth:
    case ERR.denied:
      return "vts_unauthenticated";
    case ERR.apiOff:
      return "vts_offline";
    default:
      if (NOT_FOUND.has(errorID)) return "vts_not_found";
      if (NO_MODEL.has(errorID)) return "vts_no_model";
      if (BUSY.has(errorID)) return "vts_busy";
      return "vts_error";
  }
}

export class VtsClient implements VtsLike {
  private ws: SocketLike | null = null;
  private state: VtsStatus["state"] = "disconnected";
  private modelLoaded: boolean | undefined;
  private modelName: string | undefined;
  private hotkeys: Array<{ id: string; name: string }> | undefined;
  private readonly pending = new Map<string, { resolve: (r: Reply | null) => void; timer: ReturnType<typeof setTimeout> | null }>();
  private seq = 0;
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatus = "";
  private wants: Required<VtsLists> = { expressions: false, items: false, presets: false, parameters: false };
  private expressions: string[] | undefined;
  private items: string[] | undefined;
  private presets: string[] | undefined;
  private parameters: string[] | undefined;
  /** Parameter moves still running (a knocked head is one). */
  private motions: Motion[] = [];
  private motionTimer: ReturnType<typeof setInterval> | null = null;
  private assetsAt = 0;
  /** Timed changes still on, or waiting to be undone, by what they change. */
  private readonly changes: TimedChanges<VtsUndo>;
  /** What post-processing was before an effect changed it. */
  private ppBefore: { on: boolean; preset: string | null } | null = null;
  /** Why the plugin isn't allowed yet, for the setup hint. */
  hint: "waiting_for_allow" | "denied" | "api_off" | null = null;

  constructor(
    private readonly d: {
      url?: string;
      pluginName: string;
      pluginDeveloper: string;
      tokens: TokenStore;
      socket: SocketFactory;
      onStatus: (s: VtsStatus) => void;
      random?: () => number;
      /** Where changes still to undo are written down, so a reloaded page undoes them. */
      undoStore?: UndoStore;
    },
  ) {
    this.changes = new TimedChanges<VtsUndo>({
      ...(d.undoStore ? { store: d.undoStore } : {}),
      revive: (u) => (u.t === "expression" ? () => this.expressionOff(u.file) : () => this.postProcessingBack(u.before, u.fadeTime)),
    });
  }

  private random(): number {
    return (this.d.random ?? Math.random)();
  }

  status(): VtsStatus {
    return {
      state: this.state,
      ...(this.modelLoaded !== undefined ? { modelLoaded: this.modelLoaded } : {}),
      ...(this.modelName ? { modelName: this.modelName } : {}),
      ...(this.hotkeys ? { hotkeys: this.hotkeys } : {}),
      ...(this.expressions ? { expressions: this.expressions } : {}),
      ...(this.items ? { items: this.items } : {}),
      ...(this.presets ? { presets: this.presets } : {}),
      ...(this.parameters ? { parameters: this.parameters } : {}),
    };
  }

  private publish(): void {
    const s = this.status();
    const key = JSON.stringify(s) + this.hint;
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.d.onStatus(s);
  }

  private set(state: VtsStatus["state"]): void {
    this.state = state;
    if (state !== "ready") {
      this.modelLoaded = undefined;
      this.modelName = undefined;
      this.hotkeys = undefined;
      this.expressions = undefined;
      this.items = undefined;
      this.presets = undefined;
      this.parameters = undefined;
      this.assetsAt = 0;
      this.stopMotions();
    }
    if (state === "ready") this.hint = null;
    this.publish();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    this.refreshTimer = setInterval(() => {
      if (this.state !== "ready") return;
      void this.refreshHotkeys();
      if (Date.now() - this.assetsAt >= ASSETS_EVERY_MS) void this.refreshAssets();
    }, HOTKEYS_EVERY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.changes.clear();
    this.stopMotions();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    this.failPending();
    this.state = "disconnected";
  }

  private failPending(): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pending.clear();
  }

  private connect(): void {
    if (this.stopped) return;
    this.set("connecting");
    let ws: SocketLike;
    try {
      ws = this.d.socket(this.d.url ?? "ws://localhost:8001");
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      void this.authenticate();
    };
    ws.onmessage = (ev) => {
      let msg: { requestID?: string; messageType?: string; data?: unknown };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const p = msg.requestID ? this.pending.get(msg.requestID) : undefined;
      if (!p || !msg.requestID) return;
      this.pending.delete(msg.requestID);
      if (p.timer) clearTimeout(p.timer);
      p.resolve({ messageType: msg.messageType ?? "", data: msg.data ?? {} });
    };
    ws.onerror = () => undefined;
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.failPending();
      this.set("disconnected");
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.set("disconnected");
    const wait = Math.min(5000, 1000 * 2 ** Math.min(this.attempt++, 3));
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }

  /** One request. Resolves null if the socket closes or VTube Studio doesn't answer in time. */
  private request(messageType: string, data?: unknown, timeoutMs: number | null = REQUEST_TIMEOUT_MS): Promise<Reply | null> {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN) return Promise.resolve(null);
    const requestID = `cc${(++this.seq).toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
    return new Promise((resolve) => {
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              this.pending.delete(requestID);
              resolve(null);
            }, timeoutMs);
      this.pending.set(requestID, { resolve, timer });
      ws.send(JSON.stringify({ ...API, requestID, messageType, ...(data === undefined ? {} : { data }) }));
    });
  }

  private plugin() {
    return { pluginName: this.d.pluginName, pluginDeveloper: this.d.pluginDeveloper };
  }

  private async authenticate(): Promise<void> {
    const ws = this.ws;
    const token = this.d.tokens.get();
    if (token) {
      const r = await this.request("AuthenticationRequest", { ...this.plugin(), authenticationToken: token });
      if (this.ws !== ws) return;
      if (r?.messageType === "AuthenticationResponse" && r.data.authenticated === true) {
        this.set("ready");
        await this.refreshHotkeys();
        await this.refreshAssets();
        await this.changes.runLate();
        return;
      }
      if (r === null) {
        // No answer: not a verdict on the token. Start over on a fresh connection.
        ws?.close();
        return;
      }
      if (r.messageType === "APIError" && r.data.errorID === ERR.apiOff) return this.blocked("api_off");
      this.d.tokens.set(null); // revoked in VTube Studio: ask again
    }
    await this.askForToken();
  }

  /** Shows VTube Studio's "Allow this plugin?" popup and waits for the streamer, however long that takes. */
  private async askForToken(): Promise<void> {
    const ws = this.ws;
    this.hint = "waiting_for_allow";
    this.set("unauthenticated");
    const r = await this.request("AuthenticationTokenRequest", this.plugin(), null);
    if (this.ws !== ws || r === null) return;
    if (r.messageType === "AuthenticationTokenResponse" && typeof r.data.authenticationToken === "string") {
      this.d.tokens.set(r.data.authenticationToken);
      return this.authenticate();
    }
    const errorID = r.messageType === "APIError" ? Number(r.data.errorID) : -1;
    if (errorID === ERR.apiOff) return this.blocked("api_off");
    // Denied, or another popup is open. Don't nag: ask again in a minute, or when the page reloads.
    this.blocked(errorID === ERR.denied ? "denied" : "waiting_for_allow", errorID === ERR.popupOpen ? 5000 : RETRY_DENIED_MS);
  }

  private blocked(hint: NonNullable<VtsClient["hint"]>, retryMs = RETRY_DENIED_MS): void {
    this.hint = hint;
    this.lastStatus = "";
    this.set("unauthenticated");
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const ws = this.ws;
    this.retryTimer = setTimeout(() => {
      if (this.ws === ws && this.state === "unauthenticated") void this.authenticate();
    }, retryMs);
  }

  /** Ask again now (the streamer pressed "try again" after denying). */
  retryPermission(): void {
    if (this.state === "unauthenticated" && this.hint !== "waiting_for_allow") void this.authenticate();
  }

  private async refreshHotkeys(): Promise<void> {
    const ws = this.ws;
    const r = await this.request("HotkeysInCurrentModelRequest");
    if (this.ws !== ws || this.state !== "ready") return;
    if (r === null) {
      // VTube Studio stopped answering: a frozen app must not look ready.
      ws?.close();
      return;
    }
    if (r.messageType === "APIError") {
      if (r.data.errorID === ERR.needsAuth) void this.authenticate();
      return;
    }
    const before = this.modelName;
    this.modelLoaded = r.data.modelLoaded === true;
    this.modelName = this.modelLoaded ? String(r.data.modelName ?? "") : undefined;
    // Another model has other expressions.
    if (before !== undefined && before !== this.modelName && this.wants.expressions) void this.refreshAssets();
    const list: Array<{ hotkeyID?: unknown; name?: unknown }> = Array.isArray(r.data.availableHotkeys) ? r.data.availableHotkeys : [];
    this.hotkeys = list.slice(0, 500).map((h) => ({ id: String(h.hotkeyID ?? ""), name: String(h.name ?? "") }));
    this.publish();
  }

  async trigger(target: { hotkeyId?: string; hotkeyName?: string }, timeoutMs = REQUEST_TIMEOUT_MS): Promise<TriggerResult> {
    if (this.state === "unauthenticated") return { ok: false, reason: "vts_unauthenticated" };
    if (this.state !== "ready") return { ok: false, reason: "vts_offline" };
    // VTube Studio takes an id or a name (case-insensitive) in the same field.
    const hotkeyID = target.hotkeyId ?? target.hotkeyName;
    if (!hotkeyID) return { ok: false, reason: "vts_hotkey_not_found" };
    const r = await this.request("HotkeyTriggerRequest", { hotkeyID }, timeoutMs);
    if (r === null) return { ok: false, reason: this.state === "ready" ? "vts_error" : "vts_offline", detail: "VTube Studio didn't answer" };
    if (r.messageType === "HotkeyTriggerResponse") return { ok: true, hotkeyId: String(r.data.hotkeyID ?? hotkeyID) };
    const errorID = Number(r.data?.errorID ?? -1);
    if (errorID === ERR.needsAuth) void this.authenticate();
    if (errorID === ERR.noModel || errorID === ERR.notFound) void this.refreshHotkeys();
    return { ok: false, reason: reasonForError(errorID), detail: `${errorID}: ${String(r.data?.message ?? "")}`.slice(0, 300) };
  }

  need(lists: VtsLists): void {
    const next = { expressions: !!lists.expressions, items: !!lists.items, presets: !!lists.presets, parameters: !!lists.parameters };
    const more = (Object.keys(next) as Array<keyof typeof next>).some((k) => next[k] && !this.wants[k]);
    this.wants = next;
    if (!next.expressions) this.expressions = undefined;
    if (!next.items) this.items = undefined;
    if (!next.presets) this.presets = undefined;
    if (!next.parameters) this.parameters = undefined;
    if (more && this.state === "ready") void this.refreshAssets();
    else this.publish();
  }

  /** Reads the lists the effects need: the model's expressions, the Items folder, the saved presets, the parameters. */
  private async refreshAssets(): Promise<void> {
    const ws = this.ws;
    if (this.state !== "ready") return;
    this.assetsAt = Date.now();
    if (this.wants.expressions) {
      const r = await this.request("ExpressionStateRequest", { details: false });
      if (this.ws !== ws) return;
      if (r?.messageType === "ExpressionStateResponse") this.expressions = (Array.isArray(r.data.expressions) ? r.data.expressions : []).slice(0, 500).map((e: { file?: unknown }) => String(e.file ?? ""));
    }
    if (this.wants.items) {
      const r = await this.request("ItemListRequest", { includeAvailableSpots: false, includeItemInstancesInScene: false, includeAvailableItemFiles: true });
      if (this.ws !== ws) return;
      if (r?.messageType === "ItemListResponse") this.items = (Array.isArray(r.data.availableItemFiles) ? r.data.availableItemFiles : []).slice(0, 1000).map((f: { fileName?: unknown }) => String(f.fileName ?? ""));
    }
    if (this.wants.presets) {
      const r = await this.request("PostProcessingListRequest", { fillPostProcessingPresetsArray: true, fillPostProcessingEffectsArray: false, effectIDFilter: [] });
      if (this.ws !== ws) return;
      if (r?.messageType === "PostProcessingListResponse") this.presets = (Array.isArray(r.data.postProcessingPresets) ? r.data.postProcessingPresets : []).slice(0, 500).map(String);
    }
    if (this.wants.parameters) {
      const r = await this.request("InputParameterListRequest");
      if (this.ws !== ws) return;
      if (r?.messageType === "InputParameterListResponse") {
        const names = (list: unknown) => (Array.isArray(list) ? list : []).map((p: { name?: unknown }) => String(p.name ?? "")).filter(Boolean);
        this.parameters = [...names(r.data.defaultParameters), ...names(r.data.customParameters)].slice(0, 1000);
      }
    }
    this.publish();
  }

  /** A request's failure as a result, or null if VTube Studio answered with `ok`. */
  private failure(r: Reply | null, ok: string): Failed | null {
    if (r === null) return { ok: false, reason: this.state === "ready" ? "vts_error" : "vts_offline", detail: "VTube Studio didn't answer" };
    if (r.messageType === ok) return null;
    const errorID = Number(r.data?.errorID ?? -1);
    if (errorID === ERR.needsAuth) void this.authenticate();
    const reason = reasonForError(errorID);
    if (reason === "vts_not_found") void this.refreshAssets();
    return { ok: false, reason, detail: `${errorID}: ${String(r.data?.message ?? "")}`.slice(0, 300) };
  }

  async perform(step: VtsStep, timeoutMs = REQUEST_TIMEOUT_MS): Promise<TriggerResult> {
    if (step.kind === "vts.hotkey") return this.trigger(step, timeoutMs);
    if (this.state === "unauthenticated") return { ok: false, reason: "vts_unauthenticated" };
    if (this.state !== "ready") return { ok: false, reason: "vts_offline" };
    switch (step.kind) {
      case "vts.expression":
        return this.expression(step, timeoutMs);
      case "vts.item":
        return this.throwItem(step, timeoutMs);
      case "vts.tint":
        return this.tint(step, timeoutMs);
      case "vts.postprocessing":
        return this.postProcessing(step, timeoutMs);
      case "vts.parameter":
        return this.parameter(step, timeoutMs);
      default:
        return { ok: false, reason: "unknown_target" };
    }
  }

  /** An undo is done once VTube Studio answered, unless it said it can't right now (then it is tried again). */
  private undone(r: Reply | null): boolean {
    return r !== null && !(r.messageType === "APIError" && BUSY.has(Number(r.data?.errorID)));
  }

  private async expressionOff(file: string): Promise<boolean> {
    return this.undone(await this.request("ExpressionActivationRequest", { expressionFile: file, active: false }));
  }

  private async postProcessingBack(before: { on: boolean; preset: string | null }, fadeTime: number): Promise<boolean> {
    const back = before.preset ? { postProcessingOn: before.on, setPostProcessingPreset: true, presetToSet: before.preset } : { postProcessingOn: false, setPostProcessingPreset: false, presetToSet: "" };
    const r = await this.request("PostProcessingUpdateRequest", { setPostProcessingValues: false, setAllOtherValuesToDefault: false, usingRestrictedEffects: false, randomizeAll: false, randomizeAllChaosLevel: 0, postProcessingValues: [], ...back, postProcessingFadeTime: fadeTime });
    const done = this.undone(r);
    if (done) this.ppBefore = null;
    return done;
  }

  private async expression(t: Extract<VtsStep, { kind: "vts.expression" }>, timeoutMs: number): Promise<TriggerResult> {
    const key = `expression:${t.expressionFile.toLowerCase()}`;
    if (!this.changes.running(key)) {
      // Already on, and not by an effect: turning it on again shows nothing, so it isn't charged.
      const st = await this.request("ExpressionStateRequest", { details: false, expressionFile: t.expressionFile }, timeoutMs);
      const fail = this.failure(st, "ExpressionStateResponse");
      if (fail) return fail.reason === "vts_error" && /^60[01]:/.test(fail.detail ?? "") ? { ...fail, reason: "vts_not_found" } : fail;
      const e = (Array.isArray(st!.data.expressions) ? st!.data.expressions : []).find((x: { file?: string }) => String(x.file).toLowerCase() === t.expressionFile.toLowerCase());
      if (st!.data.modelLoaded === false) return { ok: false, reason: "vts_no_model" };
      if (!e) return { ok: false, reason: "vts_not_found", detail: `no expression ${t.expressionFile}` };
      if (e.active === true) return { ok: false, reason: "vts_busy", detail: "that expression is already on" };
    }
    const r = await this.request("ExpressionActivationRequest", { expressionFile: t.expressionFile, active: true, fadeTime: t.fadeTime }, timeoutMs);
    const fail = this.failure(r, "ExpressionActivationResponse");
    if (fail) return fail;
    this.changes.hold(key, t.durationMs, () => this.expressionOff(t.expressionFile), { t: "expression", file: t.expressionFile });
    return { ok: true, hotkeyId: t.expressionFile };
  }

  private async throwItem(t: Extract<VtsStep, { kind: "vts.item" }>, timeoutMs: number): Promise<TriggerResult> {
    const model = await this.request("CurrentModelRequest", undefined, timeoutMs);
    const failModel = this.failure(model, "CurrentModelResponse");
    if (failModel) return failModel;
    if (model!.data.modelLoaded === false) return { ok: false, reason: "vts_no_model" };
    const at = model!.data.modelPosition ?? {};
    const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
    const mx = num(at.positionX, 0);
    const my = num(at.positionY, 0);
    // From just off the left or right edge, at about head height, aimed a little above the model's centre.
    const side = this.random() < 0.5 ? -1 : 1;
    const rotation = Math.round(this.random() * 360);
    const hit = { x: mx + side * 0.05, y: my + 0.3 };
    const load = await this.request(
      "ItemLoadRequest",
      { fileName: t.fileName, positionX: side * 1.35, positionY: hit.y + (this.random() - 0.5) * 0.4, size: t.size, rotation, fadeTime: 0, order: t.order, failIfOrderTaken: false, smoothing: 0, censored: false, flipped: side > 0, locked: false, unloadWhenPluginDisconnects: true },
      timeoutMs,
    );
    const failLoad = this.failure(load, "ItemLoadResponse");
    if (failLoad) return failLoad;
    const instanceID = String(load!.data.instanceID ?? "");
    const unload = () => this.request("ItemUnloadRequest", { unloadAllInScene: false, unloadAllLoadedByThisPlugin: false, allowUnloadingItemsLoadedByUserOrOtherPlugins: false, instanceIDs: [instanceID], fileNames: [] });
    const move = (x: number, y: number, seconds: number, rot: number) =>
      this.request("ItemMoveRequest", { itemsToMove: [{ itemInstanceID: instanceID, timeInSeconds: seconds, fadeMode: "easeIn", positionX: x, positionY: y, size: -1000, rotation: rot, order: -1000, setFlip: false, flip: false, userCanStop: false }] }, timeoutMs);
    const fly = await move(hit.x, hit.y, FLY_S, rotation - side * 120);
    const moved = fly?.messageType === "ItemMoveResponse" ? fly.data.movedItems?.[0] : null;
    if (!moved || moved.success !== true) {
      void unload();
      return this.failure(fly?.messageType === "ItemMoveResponse" ? { messageType: "APIError", data: { errorID: moved?.errorID ?? -1, message: "the item didn't move" } } : fly, "ItemMoveResponse")!;
    }
    // It is on its way: that is the effect. The hit, the fall and the clean-up happen without waiting.
    const loadedAt = Date.now();
    setTimeout(() => {
      this.knock(-side * t.knock);
      void move(hit.x + side * 0.35, -1.6, FALL_S, rotation - side * 300);
    }, FLY_S * 1000);
    setTimeout(() => void unload(), Math.max(t.durationMs, (FLY_S + FALL_S) * 1000 + 100) - (Date.now() - loadedAt));
    return { ok: true, hotkeyId: instanceID };
  }

  /** The head turns from a hit and comes back: added to tracking, so it never fights the face. */
  private knock(degrees: number): void {
    if (!degrees) return;
    const now = Date.now();
    this.move({ moves: [{ id: "FaceAngleX", value: degrees }, { id: "FaceAngleZ", value: degrees * 0.5 }], mode: "add", shape: "fade", hz: 1, start: now, end: now + 600 });
  }

  /**
   * The model moves for a while. The first frame is sent on its own and is the check: a parameter
   * VTube Studio doesn't have, or one another plugin holds, isn't charged. Then the move runs with
   * any others until its time is up.
   */
  private async parameter(t: Extract<VtsStep, { kind: "vts.parameter" }>, timeoutMs: number): Promise<TriggerResult> {
    const now = Date.now();
    const m: Motion = { moves: t.moves, mode: t.mode, shape: t.shape, hz: t.hz, start: now, end: now + t.durationMs };
    const first = motionFrame([m], now);
    const r = await this.request("InjectParameterDataRequest", { mode: t.mode, parameterValues: t.mode === "add" ? first.add : first.set }, timeoutMs);
    const fail = this.failure(r, "InjectParameterDataResponse");
    if (fail) return fail;
    this.move(m);
    return { ok: true, hotkeyId: t.moves.map((mv) => mv.id).join("+") };
  }

  private move(m: Motion): void {
    if (this.state !== "ready") return;
    this.motions.push(m);
    if (this.motionTimer) return;
    this.tickMotions();
    this.motionTimer = setInterval(() => this.tickMotions(), MOTION_TICK_MS);
  }

  private tickMotions(): void {
    const { add, set, live } = motionFrame(this.motions, Date.now());
    this.motions = live;
    if (add.length) void this.request("InjectParameterDataRequest", { mode: "add", parameterValues: add }, 1000);
    if (set.length) void this.request("InjectParameterDataRequest", { mode: "set", parameterValues: set }, 1000);
    if (!live.length && this.motionTimer) {
      clearInterval(this.motionTimer);
      this.motionTimer = null;
    }
  }

  /** VTube Studio lets go of injected values by itself a second after the last one. */
  private stopMotions(): void {
    this.motions = [];
    if (this.motionTimer) clearInterval(this.motionTimer);
    this.motionTimer = null;
  }

  private async tint(t: Extract<VtsStep, { kind: "vts.tint" }>, timeoutMs: number): Promise<TriggerResult> {
    const matcher = t.match && (t.match.nameContains?.length || t.match.tagContains?.length) ? { tintAll: false, nameContains: t.match.nameContains ?? [], tagContains: t.match.tagContains ?? [] } : { tintAll: true };
    const hex = t.color.replace("#", "");
    const colorTint = { colorR: Number.parseInt(hex.slice(0, 2), 16), colorG: Number.parseInt(hex.slice(2, 4), 16), colorB: Number.parseInt(hex.slice(4, 6), 16), colorA: t.alpha, mixWithSceneLightingColor: t.mix };
    const r = await this.request("ColorTintRequest", { colorTint, artMeshMatcher: matcher }, timeoutMs);
    const fail = this.failure(r, "ColorTintResponse");
    if (fail) return fail;
    if (Number(r!.data.matchedArtMeshes ?? 0) === 0) return { ok: false, reason: "vts_not_found", detail: "no part of the model matched" };
    const white = { colorR: 255, colorG: 255, colorB: 255, colorA: 255, mixWithSceneLightingColor: 1 };
    this.changes.hold(`tint:${JSON.stringify(matcher)}`, t.durationMs, async () => this.undone(await this.request("ColorTintRequest", { colorTint: white, artMeshMatcher: matcher })));
    return { ok: true, hotkeyId: t.color };
  }

  private async postProcessing(t: Extract<VtsStep, { kind: "vts.postprocessing" }>, timeoutMs: number): Promise<TriggerResult> {
    const update = (data: Record<string, unknown>, ms?: number) =>
      this.request("PostProcessingUpdateRequest", { setPostProcessingValues: false, setAllOtherValuesToDefault: false, usingRestrictedEffects: false, randomizeAll: false, randomizeAllChaosLevel: 0, postProcessingValues: [], presetToSet: "", ...data }, ms);
    // What was on before the first of these effects; a reloaded page finds it written down.
    this.ppBefore ??= this.changes.data("postprocessing")?.t === "postprocessing" ? (this.changes.data("postprocessing") as Extract<VtsUndo, { t: "postprocessing" }>).before : null;
    if (!this.changes.has("postprocessing") || this.ppBefore === null) {
      const list = await this.request("PostProcessingListRequest", { fillPostProcessingPresetsArray: false, fillPostProcessingEffectsArray: false, effectIDFilter: [] }, timeoutMs);
      const fail = this.failure(list, "PostProcessingListResponse");
      if (fail) return fail;
      const d = list!.data;
      if (d.postProcessingSupported === false) return { ok: false, reason: "vts_error", detail: "post-processing isn't available in this VTube Studio" };
      if (d.canSendPostProcessingUpdateRequestRightNow === false) return { ok: false, reason: "vts_busy", detail: "a post-processing window is open" };
      const before = { on: d.postProcessingActive === true, preset: d.presetIsActive === true && d.activePreset ? String(d.activePreset) : null };
      // Settings that aren't a saved preset couldn't be put back afterwards, so they are left alone.
      if (before.on && before.preset === null) return { ok: false, reason: "vts_busy", detail: "post-processing is on without a saved preset" };
      this.ppBefore = before;
    }
    const r = await update({ postProcessingOn: true, setPostProcessingPreset: true, presetToSet: t.preset, postProcessingFadeTime: t.fadeTime }, timeoutMs);
    const fail = this.failure(r, "PostProcessingUpdateResponse");
    if (fail) return fail;
    const before = this.ppBefore ?? { on: false, preset: null };
    this.changes.hold("postprocessing", t.durationMs, () => this.postProcessingBack(before, t.fadeTime), { t: "postprocessing", before, fadeTime: t.fadeTime });
    return { ok: true, hotkeyId: t.preset };
  }
}
