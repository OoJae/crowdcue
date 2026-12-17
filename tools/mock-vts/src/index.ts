/**
 * A stand-in for VTube Studio's public plugin API, following
 * https://github.com/DenchiSoft/VTubeStudio (README and Files/ErrorID.cs):
 *
 *  - every message is `{apiName: "VTubeStudioPublicAPI", apiVersion: "1.0", requestID, messageType, data}`;
 *  - a plugin asks for a token once (the user clicks Allow), then authenticates each session with it;
 *  - hotkeys are queued: the queue holds 32, one is executed every 5 frames, and one hotkey can't
 *    be triggered twice within 5 frames.
 *
 * Also expressions, items (load, move, unload), colour tints, parameter injection and
 * post-processing presets, with the error ids those requests document. What a real VTube Studio
 * would visibly do is written to `actions`.
 *
 * It implements only what Crowdcue's overlay uses.
 */
import { randomBytes } from "node:crypto";
import { type WebSocket, WebSocketServer } from "ws";

export const VTS_ERROR = {
  APIAccessDeactivated: 1,
  RequestTypeUnknown: 7,
  RequestRequiresAuthetication: 8,
  TokenRequestDenied: 50,
  TokenRequestCurrentlyOngoing: 51,
  TokenRequestPluginNameInvalid: 52,
  TokenRequestDeveloperNameInvalid: 53,
  HotkeyQueueFull: 200,
  HotkeyExecutionFailedBecauseNoModelLoaded: 201,
  HotkeyIDNotFoundInModel: 202,
  HotkeyCooldownNotOver: 203,
  HotkeyUnknownExecutionFailure: 206,
  ColorTintRequestNoModelLoaded: 250,
  ColorTintRequestMatchOrColorMissing: 251,
  ColorTintRequestInvalidColorValue: 252,
  InjectDataNoDataProvided: 450,
  InjectDataValueInvalid: 451,
  InjectDataWeightInvalid: 452,
  InjectDataParamNameNotFound: 453,
  InjectDataParamControlledByOtherPlugin: 454,
  InjectDataModeUnknown: 455,
  ExpressionActivationRequestInvalidFilename: 650,
  ExpressionActivationRequestFileNotFound: 651,
  ExpressionActivationRequestNoModelLoaded: 652,
  ItemFileNameMissing: 750,
  ItemFileNameNotFound: 751,
  CannotCurrentlyLoadItem: 753,
  CannotLoadItemSceneFull: 754,
  ItemLoadValuesInvalid: 757,
  CannotCurrentlyUnloadItem: 800,
  ItemMoveRequestInstanceIDNotFound: 900,
  ItemMoveRequestInvalidFadeMode: 901,
  PostProcessingUpdateReqestCannotUpdateRightNow: 1200,
  PostProcessingUpdateRequestFadeTimeInvalid: 1201,
  PostProcessingUpdateRequestLoadingPresetAndValues: 1202,
  PostProcessingUpdateRequestPresetFileLoadFailed: 1203,
} as const;

/** Something VTube Studio would visibly do, for assertions. */
export type VtsAction =
  | { type: "expression"; file: string; active: boolean; at: number }
  | { type: "item.load"; instanceID: string; fileName: string; x: number; y: number; size: number; at: number }
  | { type: "item.move"; instanceID: string; x: number; y: number; timeInSeconds: number; at: number }
  | { type: "item.unload"; instanceID: string; fileName: string; at: number }
  | { type: "tint"; rgba: [number, number, number, number]; matched: number; at: number }
  | { type: "inject"; mode: string; values: Array<{ id: string; value: number; weight?: number }>; at: number }
  | { type: "postprocessing"; on: boolean; preset: string | null; at: number };

const PARAMETERS = new Set(["FaceAngleX", "FaceAngleY", "FaceAngleZ", "FacePositionX", "FacePositionY", "FacePositionZ", "MouthOpen", "MouthSmile", "EyeOpenLeft", "EyeOpenRight", "Brows"]);
const FADE_MODES = new Set(["linear", "easeIn", "easeOut", "easeBoth", "overshoot", "zip"]);

export interface MockHotkey {
  hotkeyID: string;
  name: string;
  type?: string;
}

export interface Triggered {
  hotkeyID: string;
  name: string;
  /** When VTube Studio would have executed it (it leaves the queue), ms since epoch. */
  at: number;
  plugin: string;
}

export interface MockVtsOptions {
  port?: number;
  host?: string;
  hotkeys?: MockHotkey[];
  modelName?: string;
  /** What the "Allow plugin?" popup does: allow, deny, or stay open until `answerPopup` is called. */
  popup?: "allow" | "deny" | "wait";
  /** How long the user takes to click, in ms. */
  popupDelayMs?: number;
  /** One frame, in ms. VTube Studio runs at 60 fps by default. */
  frameMs?: number;
  queueSize?: number;
}

const DEFAULT_HOTKEYS: MockHotkey[] = [
  { hotkeyID: "a1b2c3d4e5f60718293a4b5c6d7e8f90", name: "Wave", type: "TriggerAnimation" },
  { hotkeyID: "b2c3d4e5f60718293a4b5c6d7e8f90a1", name: "Hat", type: "ToggleExpression" },
  { hotkeyID: "c3d4e5f60718293a4b5c6d7e8f90a1b2", name: "Blush", type: "ToggleExpression" },
  { hotkeyID: "d4e5f60718293a4b5c6d7e8f90a1b2c3", name: "Spin", type: "TriggerAnimation" },
];

export class MockVts {
  readonly triggered: Triggered[] = [];
  /** Every request received, for assertions. */
  readonly requests: Array<{ messageType: string; data: any }> = [];
  hotkeys: MockHotkey[];
  modelLoaded = true;
  modelName: string;
  popup: "allow" | "deny" | "wait";
  /** Answer the next hotkey triggers with these error ids instead of queueing them. */
  failNext: number[] = [];
  /** Stop answering hotkey triggers at all (a frozen VTube Studio). */
  silent = false;
  apiEnabled = true;
  onTrigger: (t: Triggered) => void = () => undefined;

  /** What it would visibly have done: expressions, items, tints, injections, post-processing. */
  readonly actions: VtsAction[] = [];
  onAction: (a: VtsAction) => void = () => undefined;
  /** The loaded model's expressions, and which are on. */
  expressions = [
    { file: "Smile.exp3.json", active: false },
    { file: "Angry.exp3.json", active: false },
  ];
  /** Files in the Items folder. */
  itemFiles = ["tomato.png", "heart.png", "confetti"];
  /** Items in the scene, by instance id. */
  readonly items = new Map<string, { fileName: string; x: number; y: number; size: number; order: number }>();
  maxItems = 60;
  /** The model's ArtMeshes, for tint matching. */
  artMeshes = ["Face", "HairFront", "HairBack", "EyeL", "EyeR", "Body", "ArmL", "ArmR"];
  modelPosition = { positionX: 0, positionY: -0.2, rotation: 0, size: -40 };
  presets = ["Boss", "Glow"];
  /** Custom tracking parameters, as plugins create them. */
  customParameters = ["CueBounce"];
  /** Parameters another plugin holds in "set" mode: a "set" from this one is refused. */
  heldParameters = new Set<string>();
  postProcessing: { on: boolean; preset: string | null } = { on: false, preset: null };
  /** A menu is open in VTube Studio: items can't be loaded or unloaded, post-processing can't change. */
  menuOpen = false;

  private wss: WebSocketServer | null = null;
  private readonly tokens = new Map<string, string>(); // token -> "name/developer"
  private readonly queue: Array<{ hotkey: MockHotkey; plugin: string }> = [];
  private readonly lastQueued = new Map<string, number>();
  private pump: ReturnType<typeof setInterval> | null = null;
  private popups: Array<(allow: boolean) => void> = [];
  private readonly o: Required<Pick<MockVtsOptions, "popupDelayMs" | "frameMs" | "queueSize">> & { port: number; host: string };
  port = 0;

  constructor(opts: MockVtsOptions = {}) {
    this.hotkeys = opts.hotkeys ?? DEFAULT_HOTKEYS.map((h) => ({ ...h }));
    this.modelName = opts.modelName ?? "Mock Model";
    this.popup = opts.popup ?? "allow";
    this.o = { port: opts.port ?? 8001, host: opts.host ?? "127.0.0.1", popupDelayMs: opts.popupDelayMs ?? 0, frameMs: opts.frameMs ?? 1000 / 60, queueSize: opts.queueSize ?? 32 };
  }

  get url(): string {
    return `ws://${this.o.host === "0.0.0.0" ? "127.0.0.1" : this.o.host}:${this.port}`;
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
    // "Once every 5 frames, one hotkey is taken from the queue and executed."
    this.pump = setInterval(() => {
      const next = this.queue.shift();
      if (!next) return;
      const t = { hotkeyID: next.hotkey.hotkeyID, name: next.hotkey.name, at: Date.now(), plugin: next.plugin };
      this.triggered.push(t);
      this.onTrigger(t);
    }, this.o.frameMs * 5);
    return this;
  }

  async stop(): Promise<void> {
    if (this.pump) clearInterval(this.pump);
    for (const c of this.wss?.clients ?? []) c.terminate();
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    this.wss = null;
  }

  /** Drops every connection, as when VTube Studio quits. Tokens are kept, as they are on disk in the real app. */
  dropClients(): void {
    for (const c of this.wss?.clients ?? []) c.terminate();
  }

  /** The user clicks Allow or Deny on every open popup. */
  answerPopup(allow: boolean): void {
    for (const p of this.popups.splice(0)) p(allow);
  }

  /** The user removes the plugin's access in VTube Studio's settings. */
  revokeTokens(): void {
    this.tokens.clear();
  }

  private act(a: VtsAction): void {
    this.actions.push(a);
    this.onAction(a);
  }

  get queued(): number {
    return this.queue.length;
  }

  private accept(ws: WebSocket): void {
    let plugin: string | null = null; // set once authenticated
    const reply = (requestID: string, messageType: string, data: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ apiName: "VTubeStudioPublicAPI", apiVersion: "1.0", timestamp: Date.now(), messageType, requestID, data }));
    };
    const error = (requestID: string, errorID: number, message: string) => reply(requestID, "APIError", { errorID, message });

    ws.on("message", (raw) => {
      let msg: { apiName?: string; apiVersion?: string; requestID?: string; messageType?: string; data?: any };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return error("", 2, "JSON invalid");
      }
      const id = msg.requestID ?? randomBytes(8).toString("hex");
      const data = msg.data ?? {};
      this.requests.push({ messageType: msg.messageType ?? "", data });
      if (msg.apiName !== "VTubeStudioPublicAPI") return error(id, 3, "API name invalid");
      if (msg.apiVersion !== "1.0") return error(id, 4, "API version invalid");
      if (!this.apiEnabled) return error(id, VTS_ERROR.APIAccessDeactivated, "API access deactivated");

      switch (msg.messageType) {
        case "APIStateRequest":
          return reply(id, "APIStateResponse", { active: true, vTubeStudioVersion: "1.32.0-mock", currentSessionAuthenticated: plugin !== null });

        case "AuthenticationTokenRequest": {
          const okLen = (s: unknown) => typeof s === "string" && s.length >= 3 && s.length <= 32;
          if (!okLen(data.pluginName)) return error(id, VTS_ERROR.TokenRequestPluginNameInvalid, "Plugin name invalid (3-32 characters)");
          if (!okLen(data.pluginDeveloper)) return error(id, VTS_ERROR.TokenRequestDeveloperNameInvalid, "Developer name invalid (3-32 characters)");
          if (this.popups.length) return error(id, VTS_ERROR.TokenRequestCurrentlyOngoing, "A token request is already being shown");
          const decide = (allow: boolean) => {
            if (!allow) return error(id, VTS_ERROR.TokenRequestDenied, "User has denied API access for your plugin.");
            const token = randomBytes(32).toString("hex");
            this.tokens.set(token, `${data.pluginName}/${data.pluginDeveloper}`);
            reply(id, "AuthenticationTokenResponse", { authenticationToken: token });
          };
          if (this.popup === "wait") this.popups.push(decide);
          else setTimeout(() => decide(this.popup === "allow"), this.o.popupDelayMs);
          return;
        }

        case "AuthenticationRequest": {
          const owner = this.tokens.get(String(data.authenticationToken ?? ""));
          const ok = owner !== undefined && owner === `${data.pluginName}/${data.pluginDeveloper}`;
          plugin = ok ? String(data.pluginName) : null;
          return reply(id, "AuthenticationResponse", { authenticated: ok, reason: ok ? "Token valid. The plugin is authenticated for the duration of this session." : "Token invalid or revoked." });
        }
      }

      if (plugin === null) return error(id, VTS_ERROR.RequestRequiresAuthetication, "This request requires authentication");

      switch (msg.messageType) {
        case "CurrentModelRequest":
          return reply(id, "CurrentModelResponse", { modelLoaded: this.modelLoaded, modelName: this.modelLoaded ? this.modelName : "", modelID: this.modelLoaded ? "mock-model-id" : "", ...(this.modelLoaded ? { modelPosition: this.modelPosition } : {}) });

        case "ExpressionStateRequest":
          return reply(id, "ExpressionStateResponse", {
            modelLoaded: this.modelLoaded,
            modelName: this.modelLoaded ? this.modelName : "",
            modelID: this.modelLoaded ? "mock-model-id" : "",
            expressions: this.modelLoaded ? this.expressions.map((e) => ({ name: e.file.replace(/\.exp3\.json$/i, ""), file: e.file, active: e.active, deactivateWhenKeyIsLetGo: false, autoDeactivateAfterSeconds: false, secondsRemaining: 0, usedInHotkeys: [], parameters: [] })) : [],
          });

        case "ExpressionActivationRequest": {
          const file = String(data.expressionFile ?? "");
          if (!file.toLowerCase().endsWith(".exp3.json")) return error(id, VTS_ERROR.ExpressionActivationRequestInvalidFilename, "Invalid expression file name");
          if (!this.modelLoaded) return error(id, VTS_ERROR.ExpressionActivationRequestNoModelLoaded, "No model loaded");
          const e = this.expressions.find((x) => x.file.toLowerCase() === file.toLowerCase());
          if (!e) return error(id, VTS_ERROR.ExpressionActivationRequestFileNotFound, `Expression ${file} not found`);
          e.active = data.active === true;
          this.act({ type: "expression", file: e.file, active: e.active, at: Date.now() });
          return reply(id, "ExpressionActivationResponse", {});
        }

        case "ItemListRequest":
          return reply(id, "ItemListResponse", {
            itemsInSceneCount: this.items.size,
            totalItemsAllowedCount: this.maxItems,
            canLoadItemsRightNow: !this.menuOpen,
            availableSpots: [],
            itemInstancesInScene: data.includeItemInstancesInScene ? [...this.items].map(([instanceID, it]) => ({ fileName: it.fileName, instanceID, order: it.order, type: "PNG", censored: false, flipped: false, locked: false, smoothing: 0, framerate: 0, frameCount: 1, currentFrame: 0, pinnedToModel: false, pinnedModelID: "", pinnedArtMeshID: "", groupName: "", sceneName: "", fromWorkshop: false })) : [],
            availableItemFiles: data.includeAvailableItemFiles ? this.itemFiles.map((fileName) => ({ fileName, type: fileName.includes(".") ? "PNG" : "AnimationFolder", loadedCount: [...this.items.values()].filter((i) => i.fileName === fileName).length })) : [],
          });

        case "ItemLoadRequest": {
          const fileName = String(data.fileName ?? "");
          if (!fileName) return error(id, VTS_ERROR.ItemFileNameMissing, "File name missing");
          if (this.menuOpen) return error(id, VTS_ERROR.CannotCurrentlyLoadItem, "Cannot load items right now");
          if (!this.itemFiles.includes(fileName)) return error(id, VTS_ERROR.ItemFileNameNotFound, `Item ${fileName} not found`);
          const num = (v: unknown, d: number) => (v === undefined ? d : Number(v));
          const x = num(data.positionX, 0);
          const y = num(data.positionY, 0);
          const size = num(data.size, 0.32);
          const fade = num(data.fadeTime, 0);
          const smoothing = num(data.smoothing, 0);
          if (![x, y].every((v) => v >= -1000 && v <= 1000) || size < 0 || size > 1 || fade < 0 || fade > 2 || smoothing < 0 || smoothing > 1) return error(id, VTS_ERROR.ItemLoadValuesInvalid, "Item load values invalid");
          if (this.items.size >= this.maxItems) return error(id, VTS_ERROR.CannotLoadItemSceneFull, "Scene is full");
          const instanceID = randomBytes(16).toString("hex");
          this.items.set(instanceID, { fileName, x, y, size, order: Number(data.order ?? 0) });
          this.act({ type: "item.load", instanceID, fileName, x, y, size, at: Date.now() });
          return reply(id, "ItemLoadResponse", { instanceID, fileName });
        }

        case "ItemMoveRequest": {
          const list: any[] = Array.isArray(data.itemsToMove) ? data.itemsToMove.slice(0, 64) : [];
          const movedItems = list.map((m) => {
            const item = this.items.get(String(m.itemInstanceID ?? ""));
            if (!item) return { itemInstanceID: m.itemInstanceID, success: false, errorID: VTS_ERROR.ItemMoveRequestInstanceIDNotFound };
            const t = Math.max(0, Math.min(30, Number(m.timeInSeconds ?? 0)));
            if (t > 0 && !FADE_MODES.has(String(m.fadeMode))) return { itemInstanceID: m.itemInstanceID, success: false, errorID: VTS_ERROR.ItemMoveRequestInvalidFadeMode };
            if (Number(m.positionX) > -1000) item.x = Number(m.positionX);
            if (Number(m.positionY) > -1000) item.y = Number(m.positionY);
            this.act({ type: "item.move", instanceID: String(m.itemInstanceID), x: item.x, y: item.y, timeInSeconds: t, at: Date.now() });
            return { itemInstanceID: m.itemInstanceID, success: true, errorID: -1 };
          });
          return reply(id, "ItemMoveResponse", { movedItems });
        }

        case "ItemUnloadRequest": {
          if (this.menuOpen) return error(id, VTS_ERROR.CannotCurrentlyUnloadItem, "Cannot unload items right now");
          const ids = new Set<string>(data.unloadAllInScene ? [...this.items.keys()] : Array.isArray(data.instanceIDs) ? data.instanceIDs.map(String) : []);
          if (!data.unloadAllInScene && Array.isArray(data.fileNames)) for (const [k, it] of this.items) if (data.fileNames.includes(it.fileName)) ids.add(k);
          const unloadedItems: Array<{ instanceID: string; fileName: string }> = [];
          for (const k of ids) {
            const it = this.items.get(k);
            if (!it) continue;
            this.items.delete(k);
            unloadedItems.push({ instanceID: k, fileName: it.fileName });
            this.act({ type: "item.unload", instanceID: k, fileName: it.fileName, at: Date.now() });
          }
          return reply(id, "ItemUnloadResponse", { unloadedItems });
        }

        case "ColorTintRequest": {
          if (!this.modelLoaded) return error(id, VTS_ERROR.ColorTintRequestNoModelLoaded, "No model loaded");
          const c = data.colorTint;
          const m = data.artMeshMatcher;
          if (!c || !m) return error(id, VTS_ERROR.ColorTintRequestMatchOrColorMissing, "Color or matcher missing");
          const rgba = [c.colorR, c.colorG, c.colorB, c.colorA];
          if (!rgba.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) return error(id, VTS_ERROR.ColorTintRequestInvalidColorValue, "Invalid color value");
          const has = (k: string) => Array.isArray(m[k]) && m[k].length > 0;
          const anyMatcher = ["artMeshNumber", "nameExact", "nameContains", "tagExact", "tagContains", "artMeshGroupIDExact"].some(has);
          const lower = (xs: unknown) => (Array.isArray(xs) ? xs.map((x) => String(x).toLowerCase()) : []);
          const matched = !anyMatcher
            ? m.tintAll === true
              ? this.artMeshes.length
              : 0
            : this.artMeshes.filter((n) => lower(m.nameContains).some((x) => n.toLowerCase().includes(x)) || lower(m.nameExact).includes(n.toLowerCase())).length;
          this.act({ type: "tint", rgba: rgba as [number, number, number, number], matched, at: Date.now() });
          return reply(id, "ColorTintResponse", { matchedArtMeshes: matched });
        }

        case "InjectParameterDataRequest": {
          const mode = data.mode ?? "set";
          if (mode !== "set" && mode !== "add") return error(id, VTS_ERROR.InjectDataModeUnknown, "Mode unknown");
          const values: any[] = Array.isArray(data.parameterValues) ? data.parameterValues : [];
          if (!values.length) return error(id, VTS_ERROR.InjectDataNoDataProvided, "No data provided");
          for (const v of values) {
            if (!PARAMETERS.has(String(v.id)) && !this.customParameters.includes(String(v.id))) return error(id, VTS_ERROR.InjectDataParamNameNotFound, `Parameter ${v.id} not found`);
            if (mode === "set" && this.heldParameters.has(String(v.id))) return error(id, VTS_ERROR.InjectDataParamControlledByOtherPlugin, `Parameter ${v.id} is controlled by another plugin`);
            if (v.weight !== undefined && (typeof v.weight !== "number" || v.weight < 0 || v.weight > 1)) return error(id, VTS_ERROR.InjectDataWeightInvalid, "Weight invalid");
            if (typeof v.value !== "number" || Math.abs(v.value) > 1_000_000) return error(id, VTS_ERROR.InjectDataValueInvalid, "Value invalid");
          }
          this.act({ type: "inject", mode, values: values.map((v) => ({ id: String(v.id), value: Number(v.value), ...(v.weight !== undefined ? { weight: Number(v.weight) } : {}) })), at: Date.now() });
          return reply(id, "InjectParameterDataResponse", {});
        }

        case "InputParameterListRequest": {
          const param = (name: string, addedBy: string) => ({ name, addedBy, value: 0, min: -100, max: 100, defaultValue: 0 });
          return reply(id, "InputParameterListResponse", {
            modelLoaded: this.modelLoaded,
            modelName: this.modelLoaded ? "Cue" : "",
            modelID: this.modelLoaded ? "cue-model" : "",
            customParameters: this.customParameters.map((n) => param(n, "Some plugin")),
            defaultParameters: [...PARAMETERS].map((n) => param(n, "VTube Studio")),
          });
        }

        case "PostProcessingListRequest":
          return reply(id, "PostProcessingListResponse", {
            postProcessingSupported: true,
            postProcessingActive: this.postProcessing.on,
            canSendPostProcessingUpdateRequestRightNow: !this.menuOpen,
            restrictedEffectsAllowed: false,
            presetIsActive: this.postProcessing.preset !== null,
            activePreset: this.postProcessing.preset ?? "",
            presetCount: this.presets.length,
            activeEffectCount: this.postProcessing.on ? 3 : 0,
            postProcessingEffects: [],
            postProcessingPresets: data.fillPostProcessingPresetsArray ? [...this.presets] : [],
          });

        case "PostProcessingUpdateRequest": {
          if (this.menuOpen) return error(id, VTS_ERROR.PostProcessingUpdateReqestCannotUpdateRightNow, "Cannot update post-processing right now");
          const fade = Number(data.postProcessingFadeTime ?? 0);
          if (!(fade >= 0 && fade <= 2)) return error(id, VTS_ERROR.PostProcessingUpdateRequestFadeTimeInvalid, "Fade time invalid");
          if (data.setPostProcessingPreset && data.setPostProcessingValues) return error(id, VTS_ERROR.PostProcessingUpdateRequestLoadingPresetAndValues, "Can't load a preset and values at once");
          if (data.setPostProcessingPreset) {
            const preset = this.presets.find((p) => p === String(data.presetToSet ?? ""));
            if (!preset) return error(id, VTS_ERROR.PostProcessingUpdateRequestPresetFileLoadFailed, `Preset ${data.presetToSet} could not be loaded`);
            this.postProcessing.preset = preset;
          }
          if (data.setPostProcessingValues) this.postProcessing.preset = null;
          this.postProcessing.on = data.postProcessingOn === true;
          this.act({ type: "postprocessing", on: this.postProcessing.on, preset: this.postProcessing.preset, at: Date.now() });
          return reply(id, "PostProcessingUpdateResponse", { postProcessingActive: this.postProcessing.on, presetIsActive: this.postProcessing.preset !== null, activePreset: this.postProcessing.preset ?? "", activeEffectCount: this.postProcessing.on ? 3 : 0 });
        }

        case "HotkeysInCurrentModelRequest":
          return reply(id, "HotkeysInCurrentModelResponse", {
            modelLoaded: this.modelLoaded,
            modelName: this.modelLoaded ? this.modelName : "",
            modelID: this.modelLoaded ? "mock-model-id" : "",
            availableHotkeys: this.modelLoaded ? this.hotkeys.map((h) => ({ name: h.name, type: h.type ?? "TriggerAnimation", description: "", file: "", hotkeyID: h.hotkeyID, keyCombination: [], onScreenButtonID: -1 })) : [],
          });

        case "HotkeyTriggerRequest": {
          if (this.silent) return;
          const forced = this.failNext.shift();
          if (forced !== undefined) return error(id, forced, `Forced error ${forced}`);
          if (!this.modelLoaded) return error(id, VTS_ERROR.HotkeyExecutionFailedBecauseNoModelLoaded, "No model loaded");
          const wanted = String(data.hotkeyID ?? "");
          // "either by their unique ID or the hotkey name (case-insensitive)"; the first match in UI order wins.
          const hotkey = this.hotkeys.find((h) => h.hotkeyID === wanted) ?? (wanted ? this.hotkeys.find((h) => h.name.toLowerCase() === wanted.toLowerCase()) : undefined);
          if (!hotkey) return error(id, VTS_ERROR.HotkeyIDNotFoundInModel, `Hotkey ${wanted} not found in the current model`);
          const now = Date.now();
          if (now - (this.lastQueued.get(hotkey.hotkeyID) ?? 0) < this.o.frameMs * 5) return error(id, VTS_ERROR.HotkeyCooldownNotOver, "Hotkey cooldown not over");
          if (this.queue.length >= this.o.queueSize) return error(id, VTS_ERROR.HotkeyQueueFull, "Hotkey queue full");
          this.lastQueued.set(hotkey.hotkeyID, now);
          this.queue.push({ hotkey, plugin });
          return reply(id, "HotkeyTriggerResponse", { hotkeyID: hotkey.hotkeyID });
        }

        default:
          return error(id, VTS_ERROR.RequestTypeUnknown, `Unknown request type ${msg.messageType}`);
      }
    });
    ws.on("error", () => undefined);
  }
}
