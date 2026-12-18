/**
 * Messages between Crowdcue's parts. Every message is JSON with a `type`.
 *
 *   pay page  --HTTP-->  relay  <--WS--  cue agent  <--WS--  overlay
 *
 * The agent dials the relay and the overlay dials the agent, so neither the streaming PC nor the
 * streamer's node needs an inbound port for the other side.
 *
 * Amounts are decimal strings in the asset's smallest unit (shannons for CKB), because they can
 * exceed 2^53. A tap is identified everywhere by its payment hash.
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

// ---- Primitives ---------------------------------------------------------------------------------
export const Hash = z.string().regex(/^0x[0-9a-f]{64}$/, "32-byte 0x hex");
/** A Fiber node's public key as `node_info` returns it: 33 bytes, hex, no 0x. */
export const NodePubkey = z.string().regex(/^[0-9a-f]{66}$/, "33-byte hex without 0x");
export const Amount = z.string().regex(/^(0|[1-9]\d*)$/, "decimal integer string");
export const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/, "3-32 chars: a-z, 0-9, -");
export const EffectId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const EpochMs = z.number().int().nonnegative();

export const Script = z.object({
  code_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
  hash_type: z.enum(["type", "data", "data1", "data2"]),
  args: z.string().regex(/^0x([0-9a-f]{2})*$/),
});

/** What effects are priced in. `decimals` and `symbol` are display only. */
export const Asset = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ckb"), symbol: z.literal("CKB").default("CKB"), decimals: z.literal(8).default(8) }),
  z.object({ kind: z.literal("udt"), script: Script, symbol: z.string().min(1).max(12), decimals: z.number().int().min(0).max(18) }),
]);
export type Asset = z.infer<typeof Asset>;

// ---- Effects ------------------------------------------------------------------------------------
/** How long a timed change (an expression, a tint, a post-processing preset) stays on. */
const EffectDurationMs = z.number().int().min(500).max(600_000);

/** A VTube Studio hotkey, by id (stable) or by name. */
const VtsHotkey = z.object({ kind: z.literal("vts.hotkey"), hotkeyId: z.string().min(1).optional(), hotkeyName: z.string().min(1).optional() });
/** One of the model's expressions, on for `durationMs` and then off again. */
const VtsExpression = z.object({
  kind: z.literal("vts.expression"),
  /** As VTube Studio lists it, ending in .exp3.json. */
  expressionFile: z.string().min(1).max(128).regex(/\.exp3\.json$/i, "an expression file ends in .exp3.json"),
  durationMs: EffectDurationMs.default(5000),
  /** VTube Studio's fade-in, 0 to 2 s; it fades out the same way. */
  fadeTime: z.number().min(0).max(2).default(0.25),
});
/**
 * An item thrown at the model: loaded just off one side of the screen, flown at the model, a knock
 * of the head, then it drops away and is unloaded. The file must be in VTube Studio's Items folder.
 */
const VtsItem = z.object({
  kind: z.literal("vts.item"),
  /** The item's file (or folder, for animated and Live2D items) in VTube Studio's Items folder. */
  fileName: z.string().min(1).max(128),
  /** VTube Studio's item size, 0 to 1 (about 0.32 is its default). */
  size: z.number().min(0.02).max(1).default(0.25),
  /** How long until the item is unloaded again. */
  durationMs: z.number().int().min(1000).max(30_000).default(3000),
  /** The item's layer: VTube Studio moves it to the nearest free one. */
  order: z.number().int().min(-100).max(100).default(10),
  /** How far the model's head turns from the hit, in degrees (added to tracking). 0 for none. */
  knock: z.number().min(0).max(30).default(12),
});
/** The model tinted a colour for `durationMs`, then back to normal. */
const VtsTint = z.object({
  kind: z.literal("vts.tint"),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "a colour like #ff3355"),
  alpha: z.number().int().min(0).max(255).default(255),
  /** 1: the colour overrides the scene's lighting; 0: the lighting wins. */
  mix: z.number().min(0).max(1).default(1),
  durationMs: EffectDurationMs.default(5000),
  /** Only the parts whose ArtMesh name or tag contains one of these (case-insensitive); left out, the whole model. */
  match: z.object({ nameContains: z.array(z.string().min(1).max(64)).max(20).optional(), tagContains: z.array(z.string().min(1).max(64)).max(20).optional() }).optional(),
});
/** A post-processing preset the streamer saved in VTube Studio, for `durationMs`; then what was on before. */
const VtsPostProcessing = z.object({
  kind: z.literal("vts.postprocessing"),
  preset: z.string().min(1).max(64),
  fadeTime: z.number().min(0).max(2).default(0.5),
  durationMs: EffectDurationMs.default(8000),
});
/**
 * The model moved through its tracking parameters for `durationMs`: a nod, a headbang, a bounce, a
 * sway. `add` puts the movement on top of face tracking, so the streamer's own face still shows
 * through; `set` takes the parameter over (eased in and out against tracking). VTube Studio's
 * default parameters (FaceAngleX/Y/Z, FacePositionX/Y/Z, MouthOpen, …) or the streamer's own.
 */
const VtsParameter = z.object({
  kind: z.literal("vts.parameter"),
  /** Each parameter and how far it goes (degrees for the face angles). */
  moves: z
    .array(z.object({ id: z.string().regex(/^[A-Za-z0-9]{4,32}$/, "a VTube Studio parameter name: 4 to 32 letters and digits"), value: z.number().min(-1_000_000).max(1_000_000) }))
    .min(1)
    .max(6),
  mode: z.enum(["add", "set"]).default("add"),
  /** `wave`: back and forth `hz` times a second; `hold`: there for the whole time; `fade`: there at once, then back to nothing. */
  shape: z.enum(["wave", "hold", "fade"]).default("wave"),
  hz: z.number().min(0.2).max(6).default(1.5),
  durationMs: z.number().int().min(300).max(30_000).default(3000),
});
/** Things one effect can do in VTube Studio. */
export const VtsStep = z.discriminatedUnion("kind", [VtsHotkey, VtsExpression, VtsItem, VtsTint, VtsPostProcessing, VtsParameter]);
export type VtsStep = z.infer<typeof VtsStep>;

// OBS, through obs-websocket 5 (built into OBS 28 and later, ws://localhost:4455). Names are as OBS shows them.
const ObsName = z.string().min(1).max(256);
/** A filter the streamer set up on a source or scene (a shake, a colour, a blur), on for `durationMs` and then off. */
const ObsFilter = z.object({ kind: z.literal("obs.filter"), sourceName: ObsName, filterName: ObsName, durationMs: EffectDurationMs.default(5000) });
/**
 * A source in a scene, shown for `durationMs` and then hidden again: an image, a video, a browser
 * source. Without `sceneName`, the scene that is live when the effect fires.
 */
const ObsSource = z.object({ kind: z.literal("obs.source"), sceneName: ObsName.optional(), sourceName: ObsName, durationMs: EffectDurationMs.default(5000) });
/** Another scene for `durationMs`, then back to the scene that was live, unless the streamer has moved on meanwhile. */
const ObsScene = z.object({ kind: z.literal("obs.scene"), sceneName: ObsName, durationMs: z.number().int().min(1000).max(60_000).default(8000) });
/** A media source (a sound, a clip) played from the start. Fired once OBS reports it playing; it must be in the live scene. */
const ObsMedia = z.object({ kind: z.literal("obs.media"), inputName: ObsName });
/** Things one effect can do in OBS. */
export const ObsStep = z.discriminatedUnion("kind", [ObsFilter, ObsSource, ObsScene, ObsMedia]);
export type ObsStep = z.infer<typeof ObsStep>;

/** An action a game offers through Crowdcue Game Link: lowercase letters, digits, `_`, `.` and `-`. */
export const GameActionId = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,39}$/, "an action id is lowercase letters, digits, _, . and - (at most 40)");
/** Values passed with a game action, as the game defines them: at most 10, each small. */
export const GameParams = z
  .record(z.string().regex(/^[A-Za-z0-9_]{1,32}$/), z.union([z.string().max(200), z.number().finite(), z.boolean()]))
  .refine((p) => Object.keys(p).length <= 10, "at most 10 params");
export type GameParams = z.infer<typeof GameParams>;

/**
 * Something a game does: a game (or a mod for one) on the streaming PC listens for Crowdcue Game
 * Link, and the overlay asks it to run the action. It fired once the game says it happened.
 */
const GameAction = z.object({
  kind: z.literal("game.action"),
  action: GameActionId,
  params: GameParams.optional(),
});

/** Streamer.bot's WebSocket server, as it is set up out of the box (Servers/Clients > WebSocket Server). */
export const STREAMERBOT_URL = "ws://127.0.0.1:8080/";
/** An action's name, as Streamer.bot shows it. */
export const StreamerbotActionName = z.string().trim().min(1).max(200);

/**
 * An action the streamer made in Streamer.bot (which can drive VNyan, Warudo, OBS, sounds, a game,
 * anything it reaches). The overlay asks Streamer.bot's WebSocket server to run it, with `args` and the
 * tap's effect and viewer as arguments (`%crowdcueEffect%`, `%crowdcueViewer%`). It fired once
 * Streamer.bot accepts the request: Streamer.bot answers then, not when the action's last step ends.
 * An action that doesn't exist or is turned off is never asked for.
 */
const StreamerbotAction = z.object({
  kind: z.literal("streamerbot.action"),
  action: StreamerbotActionName,
  args: GameParams.optional(),
});

/** One part of a combo: anything VTube Studio or OBS can do. */
export const ComboStep = z.discriminatedUnion("kind", [VtsHotkey, VtsExpression, VtsItem, VtsTint, VtsPostProcessing, VtsParameter, ObsFilter, ObsSource, ObsScene, ObsMedia]);
export type ComboStep = z.infer<typeof ComboStep>;

/**
 * What the overlay checks exists in OBS for one step, as a string both the overlay and the agent
 * compute. A source without a scene is looked for in the live scene.
 */
export function obsKey(step: ObsStep): string {
  switch (step.kind) {
    case "obs.filter":
      return JSON.stringify(["filter", step.sourceName, step.filterName]);
    case "obs.source":
      return JSON.stringify(["source", step.sceneName ?? null, step.sourceName]);
    case "obs.scene":
      return JSON.stringify(["scene", step.sceneName]);
    case "obs.media":
      return JSON.stringify(["media", step.inputName]);
  }
}

/**
 * The viewer's message, read aloud by the overlay's browser with a caption on screen. It fired once
 * speech has started (or, caption only, once the caption is up). One message is read at a time.
 */
const OverlayTts = z.object({
  kind: z.literal("overlay.tts"),
  /** A voice by name, as the browser lists it (the overlay reports the list); left out, the default voice for `lang`. */
  voice: z.string().min(1).max(100).optional(),
  /** BCP 47, like en-US: picks the default voice and how the text is pronounced. */
  lang: z.string().min(2).max(35).optional(),
  rate: z.number().min(0.5).max(2).default(1),
  pitch: z.number().min(0).max(2).default(1),
  volume: z.number().min(0).max(1).default(1),
  /** false: the caption only, nothing spoken. */
  speak: z.boolean().default(true),
});

/**
 * A song the viewer picked from the streamer's list, played by the overlay. It fired once the song
 * is playing. One song plays at a time. The list holds only music the streamer may play on stream.
 */
const OverlayTrack = z.object({
  kind: z.literal("overlay.track"),
  volume: z.number().min(0).max(1).default(0.8),
});

/**
 * An effect that carries a message from the viewer (overlay.tts). Each message can wait for the
 * streamer to approve it; one that is skipped, or not approved in time, is released.
 */
export const MessageSettings = z.object({
  /** The longest message, in characters. */
  maxChars: z.number().int().min(10).max(300).default(150),
  /** Each message waits for the streamer's approve or skip before it is read. */
  review: z.boolean().default(true),
  /** How long a message may wait for approval before it is released. */
  reviewMs: z.number().int().min(5000).max(600_000).default(120_000),
  /** How long an approved message may wait for its turn before it is released. */
  turnMs: z.number().int().min(30_000).max(3_600_000).default(600_000),
});
export type MessageSettings = z.infer<typeof MessageSettings>;

export const TrackId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "a song id is lowercase letters, digits, - and _ (at most 32)");

/** A song as viewers see it in the list. */
export const PublicTrack = z.object({
  id: TrackId,
  title: z.string().min(1).max(80),
  artist: z.string().min(1).max(80).optional(),
  /** How long it plays. Shown to viewers, and the longest the overlay may hold the player for it. */
  durationMs: z.number().int().min(1000).max(1_800_000).optional(),
});
export type PublicTrack = z.infer<typeof PublicTrack>;

/** A song in the streamer's list: a file in the agent's music folder (`music.dir`). */
export const Track = PublicTrack.extend({
  /** A path inside the music folder, like "intro.mp3" or "chill/rain.ogg". */
  file: z
    .string()
    .min(1)
    .max(200)
    .refine((f) => !f.startsWith("/") && !f.includes("\\") && !f.split("/").some((part) => part === ".." || part === "." || part === ""), "a path inside the music folder"),
});
export type Track = z.infer<typeof Track>;

/**
 * An effect that plays a song the viewer picks (overlay.track). A request can wait for the
 * streamer to approve it, then waits for its turn; the viewer is charged once it is playing.
 */
export const RequestSettings = z.object({
  /** Each request waits for the streamer's approve or skip before it joins the line. */
  review: z.boolean().default(false),
  reviewMs: z.number().int().min(5000).max(600_000).default(120_000),
  /** How long a request may wait for its turn before it is released. */
  turnMs: z.number().int().min(30_000).max(7_200_000).default(1_800_000),
  tracks: z.array(Track).min(1).max(200),
});
export type RequestSettings = z.infer<typeof RequestSettings>;

export const PublicRequestSettings = RequestSettings.extend({ tracks: z.array(PublicTrack).min(1).max(200) });
export type PublicRequestSettings = z.infer<typeof PublicRequestSettings>;

const needsHotkey = (t: { kind: string; hotkeyId?: string; hotkeyName?: string }) => t.kind !== "vts.hotkey" || Boolean(t.hotkeyId || t.hotkeyName);

/** What the overlay does when an effect fires. */
export const EffectTarget = z
  .discriminatedUnion("kind", [
    VtsHotkey,
    VtsExpression,
    VtsItem,
    VtsTint,
    VtsPostProcessing,
    VtsParameter,
    ObsFilter,
    ObsSource,
    ObsScene,
    ObsMedia,
    /**
     * Several at once ("boss mode": a tint, a preset, an expression and an OBS filter). It fired if
     * at least one step did: something visibly happened on stream.
     */
    z.object({ kind: z.literal("combo"), steps: z.array(ComboStep).min(1).max(4) }),
    /** Only the on-screen alert; nothing outside the browser source. */
    z.object({ kind: z.literal("overlay.alert") }),
    OverlayTts,
    OverlayTrack,
    GameAction,
    StreamerbotAction,
  ])
  .refine((t) => (t.kind === "combo" ? t.steps.every(needsHotkey) : needsHotkey(t)), "vts.hotkey needs hotkeyId or hotkeyName")
  .refine((t) => t.kind !== "combo" || t.steps.filter((x) => x.kind === "obs.scene").length <= 1, "a combo switches to one scene at most");
export type EffectTarget = z.infer<typeof EffectTarget>;

/** A per-viewer limit on one effect: at most `count` fired in any `windowMs`. */
export const ViewerLimit = z.object({
  count: z.number().int().min(1).max(1000),
  windowMs: z.number().int().min(60_000).max(86_400_000),
});
export type ViewerLimit = z.infer<typeof ViewerLimit>;

/** What viewers see in the catalogue. */
export const PublicEffect = z.object({
  id: EffectId,
  name: z.string().min(1).max(40),
  emoji: z.string().max(8).optional(),
  description: z.string().max(140).optional(),
  price: Amount,
  /** The effect can fire at most once per this many ms, for the whole stream. */
  cooldownMs: z.number().int().min(0).max(3_600_000).default(0),
  /**
   * Each viewer (each wallet) can fire it at most `count` times in any `windowMs`. The relay keeps
   * the count, since only it knows which viewer a tap is from; taps still in flight count too.
   */
  viewerLimit: ViewerLimit.optional(),
  /** Set when a tap carries a message from the viewer (overlay.tts): how long it may be, and whether the streamer reviews it. */
  message: MessageSettings.optional(),
  /** Set when a tap requests a song (overlay.track): the list to pick from, and whether the streamer reviews requests. */
  request: PublicRequestSettings.optional(),
});
export type PublicEffect = z.infer<typeof PublicEffect>;

/** The streamer's full definition; `target` never leaves the agent and overlay. */
export const Effect = PublicEffect.extend({
  target: EffectTarget,
  /** On-screen alert shown when the effect fires. `false` turns it off. */
  alert: z.union([z.literal(false), z.object({ text: z.string().max(80).optional(), durationMs: z.number().int().min(500).max(30_000).default(4000) })]).default({}),
  /** overlay.track: the songs, with their files. */
  request: RequestSettings.optional(),
});
export type Effect = z.infer<typeof Effect>;

/** What a request or a message waits in: one line per kind, one at a time in each. */
export type Line = "voice" | "music";
export const lineOf = (e: Pick<Effect, "target">): Line | null => (e.target.kind === "overlay.tts" ? "voice" : e.target.kind === "overlay.track" ? "music" : null);
/** The settings a line effect waits by: review, and how long it may wait for its turn. */
export const lineSettings = (e: Pick<PublicEffect, "message" | "request">): { review: boolean; reviewMs: number; turnMs: number } | null => e.message ?? e.request ?? null;

/** The longest a message may hold the speaker once it is being read, if the overlay never says it ended. */
export const MAX_READING_MS = 60_000;
/** The longest a song may hold the player once it is playing, if the overlay never says it ended. */
export const MAX_PLAYING_MS = 1_800_000;
/** How long a message that fired may hold the speaker: about 120 ms a character, at most a minute. */
export const readingCapMs = (text: string): number => Math.min(MAX_READING_MS, 5000 + [...text].length * 120);
/** How long a song that fired may hold the player: its length (10 minutes if not given) and 15 s, at most 30 minutes. */
export const playingCapMs = (track: Pick<PublicTrack, "durationMs"> | undefined): number => Math.min(MAX_PLAYING_MS, (track?.durationMs ?? 600_000) + 15_000);
/**
 * The longest a line tap's money may stay held: the streamer's review, its wait for a turn, then
 * reading it out or playing the song. Null for an effect that doesn't wait in a line.
 */
export function lineHoldMs(e: Pick<PublicEffect, "message" | "request">, track?: Pick<PublicTrack, "durationMs">): number | null {
  const s = lineSettings(e);
  if (!s) return null;
  return (s.review ? s.reviewMs : 0) + s.turnMs + (e.request ? playingCapMs(track) : MAX_READING_MS);
}

export const publicEffect = (e: Effect): PublicEffect => ({
  id: e.id,
  name: e.name,
  ...(e.emoji ? { emoji: e.emoji } : {}),
  ...(e.description ? { description: e.description } : {}),
  price: e.price,
  cooldownMs: e.cooldownMs,
  ...(e.viewerLimit ? { viewerLimit: e.viewerLimit } : {}),
  ...(e.message ? { message: e.message } : {}),
  // The files stay with the agent; viewers see titles.
  ...(e.request ? { request: { ...e.request, tracks: e.request.tracks.map(({ file: _file, ...t }) => t) } } : {}),
});

/** What is wrong with an effect beyond its schema: a message goes with overlay.tts, a song list with overlay.track. */
export function effectProblems(e: Effect): string[] {
  const out: string[] = [];
  if (e.target.kind === "overlay.tts" && !e.message) out.push(`effect ${e.id}: overlay.tts needs "message" settings`);
  if (e.target.kind !== "overlay.tts" && e.message) out.push(`effect ${e.id}: only an overlay.tts effect carries a message`);
  if (e.target.kind === "overlay.track" && !e.request) out.push(`effect ${e.id}: overlay.track needs "request" settings with its songs`);
  if (e.target.kind !== "overlay.track" && e.request) out.push(`effect ${e.id}: only an overlay.track effect has songs`);
  if (e.request) {
    const ids = e.request.tracks.map((t) => t.id);
    const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (twice.length) out.push(`effect ${e.id}: song ids must differ (${[...new Set(twice)].join(", ")})`);
  }
  return out;
}

/** A streamer's effects, as the agent's config or the studio's editor gives them. */
export const MAX_EFFECTS = 64;
export const EffectList = z.array(Effect).min(1).max(MAX_EFFECTS);

/** What is wrong with a list of effects beyond its schema: ids twice, a free effect, or any effect's own problems. */
export function effectListProblems(effects: Effect[]): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  for (const e of effects) {
    if (ids.has(e.id)) out.push(`duplicate effect id ${e.id}`);
    ids.add(e.id);
    if (BigInt(e.price) <= 0n) out.push(`effect ${e.id}: price must be above 0`);
    out.push(...effectProblems(e));
  }
  return out;
}

/** A schema problem in a list of effects, named by the effect it is in: "effect wave: target.hotkeyName: Required". */
export function effectIssueText(raw: unknown, path: Array<string | number>, message: string): string {
  if (typeof path[0] !== "number") return `${path.join(".") || "effects"}: ${message}`;
  const id = Array.isArray(raw) ? (raw[path[0]] as { id?: unknown } | undefined)?.id : undefined;
  const rest = path.slice(1).join(".");
  return `effect ${typeof id === "string" && id ? id : `#${path[0] + 1}`}${rest ? `: ${rest}` : ""}: ${message}`;
}

/** Checks a list of effects as the agent does, schema first, then `effectListProblems`. At most 20 issues. */
export function checkEffectList(raw: unknown): { ok: true; effects: Effect[] } | { ok: false; issues: string[] } {
  const parsed = EffectList.safeParse(raw);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.slice(0, 20).map((i) => effectIssueText(raw, i.path, i.message)) };
  const issues = effectListProblems(parsed.data);
  return issues.length ? { ok: false, issues: issues.slice(0, 20) } : { ok: true, effects: parsed.data };
}

// ---- Viewer messages ----------------------------------------------------------------------------
/** Web addresses, which a message may not carry: a link read out on stream, or shown in its caption, is an ad or a trap. */
const LINK = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|gg|tv|me|ly|co|xyz|app|dev|link|live|site|online|shop|ru|cn|info|biz|uk|de|fr|be|cc|sh|fm|gl|gd|ai)\b(?:[/:?#]|\s|$))/i;

/**
 * A viewer's message as it is stored and read: Unicode NFC, without control and formatting
 * characters (text direction overrides, zero-width characters other than the emoji joiner), with
 * runs of combining marks cut to two and all whitespace turned into single spaces.
 */
export function cleanMessage(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cs}\p{Co}\p{Cn}]/gu, " ")
    .replace(/(?!\u200d)\p{Cf}/gu, "")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Characters as a viewer counts them: code points, so an emoji is one (or a few, for joined ones), never half. */
export const messageLength = (text: string): number => [...text].length;

export type MessageProblem = "empty" | "too_long" | "link";
/** Why a cleaned message can't be sent, or null. */
export function messageProblem(text: string, maxChars: number): MessageProblem | null {
  if (!/[\p{L}\p{N}\p{So}]/u.test(text)) return "empty";
  if (messageLength(text) > maxChars) return "too_long";
  if (LINK.test(text)) return "link";
  return null;
}

export const MESSAGE_PROBLEM_COPY: Record<MessageProblem, string> = {
  empty: "Write a message first",
  too_long: "That message is too long",
  link: "Messages can't contain links",
};

// ---- Goals and votes ----------------------------------------------------------------------------
/**
 * A goal collects refundable pledges toward one target; a vote collects them on 2-6 options. Each
 * pledge is a hold invoice on S, like an effect. At the end S settles the pledges that count and
 * releases the rest: a goal that misses releases every pledge, a vote settles only the winner's.
 */
export const GoalId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
export const OptionId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
/** refundable: a missed goal releases every pledge. all_pay: the streamer keeps pledges even on a miss. */
export const GoalMode = z.enum(["refundable", "all_pay"]);
export type GoalMode = z.infer<typeof GoalMode>;
export const GoalKind = z.enum(["goal", "vote"]);
export type GoalKind = z.infer<typeof GoalKind>;
/** A goal window is at most 30 minutes, so a pledge is never held for long (design §3). */
export const MAX_GOAL_MS = 30 * 60_000;

export const GoalOption = z.object({
  id: OptionId,
  label: z.string().min(1).max(40),
  emoji: z.string().max(8).optional(),
  /** Vote only: the effect fired when this option wins. Its pledges are charged only once it has. */
  effectId: EffectId.optional(),
});
export type GoalOption = z.infer<typeof GoalOption>;

/** What a streamer starts. */
export const GoalSpec = z
  .object({
    kind: GoalKind,
    title: z.string().min(1).max(80),
    mode: GoalMode.default("refundable"),
    /** Goal: the total to reach. Vote: the least the winning option must reach (optional). */
    target: Amount.optional(),
    options: z.array(GoalOption).min(1).max(6),
    durationMs: z.number().int().min(10_000).max(MAX_GOAL_MS),
    minPledge: Amount,
    maxPledge: Amount,
    /** Amounts the pay page offers as one-tap buttons. */
    suggested: z.array(Amount).max(4).default([]),
    /** Goal only: the effect fired when it hits. Pledges are charged only once it has. */
    rewardEffectId: EffectId.optional(),
  })
  .superRefine((g, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    if (BigInt(g.minPledge) <= 0n) bad("minPledge must be above 0");
    if (BigInt(g.minPledge) > BigInt(g.maxPledge)) bad("minPledge must not be above maxPledge");
    for (const s of g.suggested) if (BigInt(s) < BigInt(g.minPledge) || BigInt(s) > BigInt(g.maxPledge)) bad(`suggested amount ${s} is outside minPledge..maxPledge`);
    if (new Set(g.options.map((o) => o.id)).size !== g.options.length) bad("option ids must differ");
    if (g.kind === "goal") {
      if (g.options.length !== 1) bad("a goal has exactly one option");
      if (!g.target || BigInt(g.target) <= 0n) bad("a goal needs a target above 0");
      if (g.options.some((o) => o.effectId)) bad("a goal's reward is rewardEffectId, not an option effect");
    } else {
      if (g.options.length < 2) bad("a vote needs 2 to 6 options");
      if (g.mode !== "refundable") bad("a vote charges only the winning option's pledges; all_pay doesn't apply");
      if (g.rewardEffectId) bad("a vote's effects are per option (options[].effectId)");
    }
  });
export type GoalSpec = z.infer<typeof GoalSpec>;

export const GoalResult = z.enum(["hit", "missed", "cancelled"]);
export type GoalResult = z.infer<typeof GoalResult>;

/** A goal as viewers and the overlay see it, live. Totals are what S holds right now. */
export const GoalView = z.object({
  id: GoalId,
  kind: GoalKind,
  title: z.string(),
  mode: GoalMode,
  target: Amount.optional(),
  options: z.array(GoalOption.extend({ total: Amount, pledges: z.number().int().min(0) })),
  startedAt: EpochMs,
  endsAt: EpochMs,
  /** When it stopped taking pledges: endsAt, or earlier if the streamer closed or cancelled it. Ended goals stay listed for a while after this. */
  closedAt: EpochMs.optional(),
  minPledge: Amount,
  maxPledge: Amount,
  suggested: z.array(Amount),
  /** Goal only: what fires when it hits. */
  reward: z.object({ effectId: EffectId, name: z.string() }).optional(),
  /** open: taking pledges. closing: the time is up and S is deciding. ended: every pledge is settled or released. */
  phase: z.enum(["open", "closing", "ended"]),
  result: GoalResult.optional(),
  /** Vote: the option whose pledges were charged. */
  winner: OptionId.optional(),
  /** What S was paid in the end. */
  charged: Amount.optional(),
});
export type GoalView = z.infer<typeof GoalView>;

/** Why a pledge was released: the viewer was not charged. */
export const PledgeReleaseReason = z.enum([
  "missed", // the goal didn't reach its target
  "lost", // vote: another option was picked
  "cancelled", // the streamer cancelled the goal
  "late", // the payment arrived after the goal closed
  "expiry", // the payment's lock time didn't fit the goal (too long or too short)
  "reward_failed", // the goal hit, but its effect couldn't fire, so nobody was charged
  "gone", // the payment was no longer held when the goal closed
  "unknown_goal", // money arrived for a pledge the streamer's node doesn't know
]);
export type PledgeReleaseReason = z.infer<typeof PledgeReleaseReason>;

const Signature = z.string().regex(/^0x[0-9a-f]{128}$/, "64-byte signature, 0x hex");
/** A secp256k1 public key, compressed: 33 bytes, 0x hex. */
const CompressedKey = z.string().regex(/^0x0[23][0-9a-f]{64}$/, "33-byte compressed public key, 0x hex");

/**
 * H's own count of a goal's pledges, taken from its channels to S when the goal closes and before S
 * settles or releases anything. It counts only fully committed TLCs for hashes the relay handed out
 * for this goal. The relay signs it with its count key.
 */
export const HubCount = z.object({
  v: z.literal(1),
  slug: Slug,
  goalId: GoalId,
  hub: NodePubkey,
  streamerNode: NodePubkey,
  at: EpochMs,
  /** Sorted by hash. */
  held: z.array(z.object({ hash: Hash, amount: Amount })).max(2000),
  count: z.number().int().min(0),
  total: Amount,
});
export type HubCount = z.infer<typeof HubCount>;

/** S's signed account of how a goal ended: every pledge it held and what happened to it. */
export const GoalRecord = z.object({
  v: z.literal(1),
  slug: Slug,
  streamerNode: NodePubkey,
  goal: z.object({
    id: GoalId,
    kind: GoalKind,
    title: z.string(),
    mode: GoalMode,
    target: Amount.optional(),
    options: z.array(z.object({ id: OptionId, label: z.string() })),
    startedAt: EpochMs,
    endsAt: EpochMs,
  }),
  closedAt: EpochMs,
  /** Sorted by hash. */
  pledges: z.array(z.object({ hash: Hash, option: OptionId, amount: Amount, outcome: z.enum(["settled", "released"]) })).max(2000),
  totals: z.array(z.object({ option: OptionId, total: Amount, pledges: z.number().int().min(0) })),
  result: GoalResult,
  winner: OptionId.optional(),
  /** The effect that had to fire before anyone was charged, and whether it did. */
  reward: z.object({ effectId: EffectId, fired: z.boolean() }).optional(),
  /** Binds this record to H's count: sha256 of the count's canonical JSON. Absent if H didn't answer in time. */
  hubCount: z.object({ count: z.number().int().min(0), total: Amount, digest: Hash }).optional(),
});
export type GoalRecord = z.infer<typeof GoalRecord>;

/** GET /api/s/:slug/goals/:id/log: the public record of one goal, with both signatures. */
export const GoalLog = z.object({
  record: GoalRecord,
  signature: Signature,
  /** S's outcome key, as its agent first announced it to the relay. */
  outcomeKey: CompressedKey,
  count: HubCount.optional(),
  countSignature: Signature.optional(),
  countKey: CompressedKey.optional(),
});
export type GoalLog = z.infer<typeof GoalLog>;

/** One ended goal in GET /api/s/:slug/goals. Its full record is at …/goals/:id/log. */
export const GoalHistoryEntry = z.object({ id: GoalId, title: z.string(), kind: GoalKind, result: GoalResult, closedAt: EpochMs, charged: Amount });
export type GoalHistoryEntry = z.infer<typeof GoalHistoryEntry>;

/** GET /api/s/:slug/goals */
export const GoalsList = z.object({ goals: z.array(GoalView), history: z.array(GoalHistoryEntry) });
export type GoalsList = z.infer<typeof GoalsList>;

/**
 * JSON with object keys sorted at every level and no spaces: the bytes that are signed and hashed.
 * Undefined properties are left out, as JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

// ---- Why a tap was released (viewer not charged) ------------------------------------------------
export const ReleaseReason = z.enum([
  // decided by the overlay
  "vts_offline", // VTube Studio isn't reachable from the overlay
  "vts_unauthenticated", // the streamer hasn't clicked Allow in VTube Studio
  "vts_queue_full", // VTube Studio's hotkey queue (32) is full
  "vts_cooldown", // VTube Studio: this hotkey fired less than 5 frames ago
  "vts_no_model", // no model loaded
  "vts_hotkey_not_found",
  "vts_not_found", // the model has no such expression, the Items folder no such item, or VTube Studio no such preset
  "vts_busy", // VTube Studio can't do it right now: a menu is open, or the scene is full of items
  "vts_error", // any other VTube Studio error
  "obs_offline", // OBS isn't reachable from the overlay (obs-websocket off, or OBS closed)
  "obs_unauthenticated", // the overlay has no obs-websocket password, or the wrong one
  "obs_not_found", // OBS has no such scene, source, filter or media source, or the media isn't in the live scene
  "obs_busy", // OBS can't do it right now, or the streamer already has that on
  "obs_error", // any other OBS error
  "tts_unavailable", // the overlay's browser can't speak (no voices)
  "tts_failed", // speech didn't start
  "player_unavailable", // the overlay's browser can't play songs (it wants a click first)
  "track_failed", // the song didn't start playing
  "game_offline", // no game is reachable from the overlay
  "game_unauthenticated", // the overlay has no Game Link key, or the wrong one
  "game_not_found", // the game doesn't offer that action right now
  "game_busy", // the game can't do it right now (a menu, a loading screen, the same action still running)
  "game_error", // the game refused, or hit an error
  "sb_offline", // Streamer.bot's WebSocket server isn't reachable from the overlay
  "sb_unauthenticated", // Streamer.bot wants a password the overlay doesn't have, or refused it
  "sb_not_found", // Streamer.bot has no action by that name, or it is turned off
  "sb_error", // Streamer.bot refused the request, or didn't answer
  "unknown_target", // the overlay doesn't know this effect kind
  "overlay_error",
  // decided by the agent
  "no_overlay", // no overlay connected
  "off_air", // the overlay says its source isn't on air
  "ack_timeout", // the overlay didn't answer in time
  "cooldown", // the effect's own cooldown
  "busy", // more effects in flight than the stream's limit
  "draining", // the streamer ended the stream
  "restart", // the agent restarted while this tap was held
  "settle_failed", // the effect fired, but the payment had already been released (viewer not charged)
  "unknown_invoice", // money arrived for an invoice the agent has no effect for
  "effect_removed", // the streamer removed the effect after the viewer paid for it
  "skipped", // the streamer skipped the message or request
  "review_timeout", // the streamer didn't approve it in time
  "turn_timeout", // it waited too long for its turn
  "no_message", // the message never reached the agent
  "blocked", // the message has a word the streamer blocks
  "unknown_track", // the request names a song the streamer's list doesn't have
  // decided by the relay
  "sponsor_unpaid", // a free tap: the hub's own payment didn't reach the streamer
]);
export type ReleaseReason = z.infer<typeof ReleaseReason>;

// ---- The pilot's activity record (relay -> pilot report) ----------------------------------------
/**
 * One line of the relay's activity record: what the pilot report (tools/pilot) counts. Pseudonymous:
 * a viewer is `who`, a keyed hash the relay makes from their CKB lock args (or, before they sign in,
 * from their node's key); a page visit is a keyed hash of an IP address. Neither can be turned back
 * into an address or a key without the relay's secret. Amounts are in the asset's smallest unit.
 */
export const ActivityEvent = z.discriminatedUnion("e", [
  /** The relay started: a stream it had as live and didn't see end may have ended while it was down. */
  z.object({ t: EpochMs, e: z.literal("start") }),
  /** A streamer went live (taps are taken) or stopped. Live carries the unit their prices are in. */
  z.object({ t: EpochMs, e: z.literal("live"), slug: Slug, live: z.boolean(), symbol: z.string().max(12).optional(), decimals: z.number().int().min(0).max(18).optional() }),
  /** Someone loaded a streamer's pay page: once per address, streamer and day. */
  z.object({ t: EpochMs, e: z.literal("visit"), slug: Slug, ip: z.string().max(32) }),
  /** A viewer signed in: once per viewer and day. */
  z.object({ t: EpochMs, e: z.literal("signin"), who: z.string().max(32) }),
  /** How a tap ended. `paid` false: a free tap, paid by the hub. `id` is the start of the payment hash, to count each tap once. */
  z.object({
    t: EpochMs,
    e: z.literal("tap"),
    slug: Slug,
    who: z.string().max(32),
    id: z.string().max(16),
    effect: EffectId,
    paid: z.boolean(),
    state: z.enum(["fired", "released"]),
    reason: ReleaseReason.optional(),
    amount: Amount,
  }),
  /** The hub accepted a viewer's channel. */
  z.object({ t: EpochMs, e: z.literal("channel"), who: z.string().max(32), asset: z.enum(["ckb", "udt"]) }),
  /**
   * How a goal ended, from S's signed record. `unrecorded`: pledges H saw paid that the record
   * leaves out (should be 0). `hubCount`: the pledges H counted at the close, or null without a count.
   */
  z.object({
    t: EpochMs,
    e: z.literal("goal"),
    slug: Slug,
    goal: GoalId,
    kind: GoalKind,
    mode: GoalMode,
    result: GoalResult,
    target: Amount.optional(),
    pledges: z.number().int().min(0),
    pledgers: z.number().int().min(0),
    total: Amount,
    charged: Amount,
    unrecorded: z.number().int().min(0),
    hubCount: z.number().int().min(0).nullable(),
  }),
]);
export type ActivityEvent = z.infer<typeof ActivityEvent>;

// ---- Agent <-> overlay --------------------------------------------------------------------------
export const VtsStatus = z.object({
  state: z.enum(["disconnected", "connecting", "unauthenticated", "ready"]),
  modelLoaded: z.boolean().optional(),
  modelName: z.string().optional(),
  /** Names of the hotkeys in the loaded model, for the studio's checks. */
  hotkeys: z.array(z.object({ id: z.string(), name: z.string() })).max(500).optional(),
  /** The loaded model's expression files. Read only when an effect uses one. */
  expressions: z.array(z.string()).max(500).optional(),
  /** Files in VTube Studio's Items folder. Read only when an effect throws one (it reads the disk). */
  items: z.array(z.string()).max(1000).optional(),
  /** Saved post-processing presets. Read only when an effect uses one. */
  presets: z.array(z.string()).max(500).optional(),
  /** Tracking parameters, default and custom, that an effect can move. Read only when an effect moves one. */
  parameters: z.array(z.string()).max(1000).optional(),
});
export type VtsStatus = z.infer<typeof VtsStatus>;

export const ObsStatus = z.object({
  state: z.enum(["disconnected", "connecting", "unauthenticated", "ready"]),
  /** OBS's version, once connected. */
  version: z.string().max(40).optional(),
  /** The scene live right now. */
  scene: z.string().max(256).optional(),
  /** `obsKey`s of the steps in the streamer's effects that OBS doesn't have. Left out until checked. */
  missing: z.array(z.string().max(800)).max(200).optional(),
});
export type ObsStatus = z.infer<typeof ObsStatus>;

/** What the overlay's browser can say aloud. Reported only when an effect reads messages. */
export const SpeechStatus = z.object({
  available: z.boolean(),
  /** The browser's voices, for the studio's voice picker. */
  voices: z.array(z.object({ name: z.string().max(100), lang: z.string().max(35), default: z.boolean().optional() })).max(400).optional(),
});
export type SpeechStatus = z.infer<typeof SpeechStatus>;

/** The game the overlay reaches through Game Link. Reported only when an effect uses a game. */
export const GameActionInfo = z.object({ id: GameActionId, name: z.string().min(1).max(60).optional() });
export type GameActionInfo = z.infer<typeof GameActionInfo>;
export const GameStatus = z.object({
  state: z.enum(["disconnected", "connecting", "unauthenticated", "ready"]),
  /** The game's name, once connected. */
  game: z.string().max(60).optional(),
  /** The actions the game offers right now. An effect whose action isn't listed can't fire. */
  actions: z.array(GameActionInfo).max(200).optional(),
});
export type GameStatus = z.infer<typeof GameStatus>;

/** Streamer.bot, as the overlay reaches it. Reported only when an effect runs a Streamer.bot action. */
export const StreamerbotStatus = z.object({
  state: z.enum(["disconnected", "connecting", "unauthenticated", "ready"]),
  /** Streamer.bot's version, once connected. */
  version: z.string().max(40).optional(),
  /** Its actions, by name, and whether each is turned on. An effect whose action isn't listed, or is off, can't fire. */
  actions: z.array(z.object({ name: z.string().max(200), enabled: z.boolean() })).max(1000).optional(),
});
export type StreamerbotStatus = z.infer<typeof StreamerbotStatus>;

/** Whether the overlay's browser can play songs. Reported only when an effect plays requests. */
export const MusicStatus = z.object({ available: z.boolean() });
export type MusicStatus = z.infer<typeof MusicStatus>;

export const OverlayToAgent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), v: z.literal(PROTOCOL_VERSION), token: z.string().min(16), inObs: z.boolean(), userAgent: z.string().max(300).optional() }),
  z.object({
    type: z.literal("status"),
    vts: VtsStatus,
    /** Only when an effect uses OBS. */
    obs: ObsStatus.optional(),
    /** Only when an effect reads messages. */
    speech: SpeechStatus.optional(),
    /** Only when an effect plays requests. */
    music: MusicStatus.optional(),
    /** Only when an effect uses a game. */
    game: GameStatus.optional(),
    /** Only when an effect runs a Streamer.bot action. */
    streamerbot: StreamerbotStatus.optional(),
    /** From `window.obsstudio`: is the browser source in the live scene? `null` outside OBS. */
    onAir: z.boolean().nullable(),
    /**
     * Outside OBS: the page is hidden (a background tab, a minimized window). Browsers stop
     * animating hidden pages, so its effects can't play or confirm: the agent pauses taps as off air.
     */
    hidden: z.boolean().optional(),
  }),
  /** The effect fired. */
  z.object({ type: z.literal("ack"), id: Hash, tookMs: z.number().nonnegative().optional() }),
  /** The effect did not fire. */
  z.object({ type: z.literal("nack"), id: Hash, reason: ReleaseReason, detail: z.string().max(300).optional() }),
  /** A message or song that fired has finished (read out, caption gone, song over): the next one can go. */
  z.object({ type: z.literal("ended"), id: Hash }),
  z.object({ type: z.literal("pong"), t: z.number() }),
]);
export type OverlayToAgent = z.infer<typeof OverlayToAgent>;

export const FireMessage = z.object({
  type: z.literal("fire"),
  /** The tap's payment hash. The overlay fires each id at most once and re-sends the same ack or nack if asked again. */
  id: Hash,
  effectId: EffectId,
  name: z.string(),
  emoji: z.string().optional(),
  target: EffectTarget,
  alert: z.union([z.literal(false), z.object({ text: z.string().optional(), durationMs: z.number() })]),
  viewerName: z.string().max(40).optional(),
  /** overlay.tts: the viewer's message, as the relay cleaned it. */
  message: z.string().max(300).optional(),
  /** overlay.track: the song. The overlay fetches its file from the agent by id. */
  track: PublicTrack.optional(),
  /** The agent releases the tap if no ack arrives by this time (the agent's clock; for logs). */
  deadline: EpochMs,
  /**
   * The same limit as a duration from when the message was sent. The overlay times itself with
   * this, because the streaming PC's clock and the agent's can differ by seconds.
   */
  ttlMs: z.number().int().positive().default(10_000),
});
export type FireMessage = z.infer<typeof FireMessage>;

export const AgentToOverlay = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    v: z.literal(PROTOCOL_VERSION),
    streamer: z.object({ slug: Slug, name: z.string() }),
    effects: z.array(Effect),
    /** Where viewers pay for this streamer's effects; the overlay shows it as a QR code. Sent again when it becomes known. */
    payUrl: z.string().url().max(300).optional(),
    /** How to show amounts (goal bars): the asset's symbol and decimals. */
    units: z.object({ symbol: z.string().min(1).max(12), decimals: z.number().int().min(0).max(18) }).optional(),
  }),
  FireMessage,
  /** A goal or vote as it stands; sent at the start, on every change, and when it ends. */
  z.object({ type: z.literal("goal"), goal: GoalView }),
  /** A newer overlay connected; this one must stop firing and may close. */
  z.object({ type: z.literal("replaced") }),
  z.object({ type: z.literal("ping"), t: z.number() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type AgentToOverlay = z.infer<typeof AgentToOverlay>;

// ---- Agent <-> relay ----------------------------------------------------------------------------
export const PooledInvoice = z.object({
  hash: Hash,
  /** The encoded invoice (`fibt1…`). */
  invoice: z.string().min(20),
  /** When fnn will stop accepting payment for it. */
  expiresAt: EpochMs,
  /** What it asks for: the relay never hands out one whose amount isn't the effect's price now. */
  amount: Amount.optional(),
});
export type PooledInvoice = z.infer<typeof PooledInvoice>;

/** Why the streamer isn't taking taps right now; `null` when they are. */
export const PauseReason = z.enum(["agent_offline", "no_overlay", "off_air", "vts_unavailable", "obs_unavailable", "effects_unavailable", "draining", "ended", "starting"]);
export type PauseReason = z.infer<typeof PauseReason>;

// ---- Chat names (claim codes) -------------------------------------------------------------------
/**
 * Where a chatter is. Kept for the viewer's own page and the agent's replies, never shown on stream:
 * on a simulcast, names appear without their platform (Twitch ToS s.11).
 */
export const ChatPlatform = z.enum(["twitch", "youtube", "kick"]);
export type ChatPlatform = z.infer<typeof ChatPlatform>;
/** What a viewer types in the streamer's chat, alone for the pay page's link or before a claim code. */
export const CHAT_COMMAND = "!cue";
/** 31 characters that can't be mistaken for one another in a chat font: no 0, O, 1, I or L. */
export const CLAIM_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/** The one-time code a viewer types in the streamer's chat (`!cue 7KQ2`): four of CLAIM_ALPHABET. */
export const ClaimCode = z.string().regex(/^[2-9A-HJKMNP-Z]{4}$/);
/** A code as a chatter typed it: case and surrounding spaces don't matter. Null if it can't be one. */
export function normaliseClaimCode(raw: string): string | null {
  const c = raw.trim().toUpperCase();
  return c.length === 4 && [...c].every((ch) => CLAIM_ALPHABET.includes(ch)) ? c : null;
}
/** Characters (code points, so an emoji counts once) a chat name may have. */
export const CHAT_NAME_MAX = 25;
/**
 * A chat display name as the overlay may show it: no control or invisible characters, spaces
 * collapsed, at most CHAT_NAME_MAX characters, not cut inside an emoji. Null if nothing is left.
 */
export function cleanChatName(raw: string): string | null {
  const plain = raw
    .normalize("NFC")
    .replace(/[\s\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  const cut = [...plain].slice(0, CHAT_NAME_MAX).join("").trim();
  return cut.length ? cut : null;
}
/** A chat name as cleanChatName leaves it. */
export const ChatName = z
  .string()
  .min(1)
  .max(CHAT_NAME_MAX * 2)
  .refine((n) => cleanChatName(n) === n, "not a clean chat name");
/** POST /api/s/:slug/link: a code for this viewer and streamer, good until `expiresAt`. */
export const LinkCode = z.object({ code: ClaimCode, command: z.string(), expiresAt: EpochMs });
export type LinkCode = z.infer<typeof LinkCode>;
export const ChatLink = z.object({ name: ChatName, platform: ChatPlatform, at: EpochMs });
export type ChatLink = z.infer<typeof ChatLink>;
/** GET /api/s/:slug/link: the name this viewer's taps carry for this streamer, and their code if one is outstanding. */
export const LinkStatus = z.object({ linked: ChatLink.nullable(), code: LinkCode.nullable() });
export type LinkStatus = z.infer<typeof LinkStatus>;
/**
 * The streamer's Kick chat as the relay runs it. Kick delivers chat by webhook to one public
 * address per app, so the relay holds the Kick app and the streamer's Kick token; the agent still
 * decides every reply.
 */
export const KickChat = z.object({
  type: z.literal("kick"),
  /** unavailable: this relay has no Kick app. authorizing: waiting for the streamer on Kick's page. */
  state: z.enum(["unavailable", "off", "authorizing", "connecting", "listening", "error"]),
  /** The connected Kick account's name. */
  account: z.string().min(1).max(100).nullable(),
  /** While authorizing: the Kick page where the streamer allows Crowdcue, good until `expiresAt`. */
  authorize: z.object({ url: z.string().url().max(2000), expiresAt: EpochMs }).nullable(),
  problem: z.string().max(200).nullable(),
});
export type KickChat = z.infer<typeof KickChat>;

export const AgentToRelay = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    v: z.literal(PROTOCOL_VERSION),
    slug: Slug,
    token: z.string().min(16),
    name: z.string().min(1).max(40),
    /** S's Fiber node key: the payee the pay page pins. */
    nodePubkey: NodePubkey,
    asset: Asset,
    effects: z.array(PublicEffect).max(MAX_EFFECTS),
    /** The key S signs goal outcomes with. The relay keeps the first one it sees for this streamer. */
    outcomeKey: CompressedKey.optional(),
    /** The streamer ended the stream: it takes no taps, and the hub keeps no channel to it topped up, until they go live again. */
    ended: z.boolean().optional(),
    /** S's own lock (its default funding lock): where the operator's start-up grant goes, if the relay gives one. */
    wallet: Script.optional(),
  }),
  /** The streamer changed their effects (the studio's editor). Invoices for a removed effect, or at an old price, are revoked separately. */
  z.object({ type: z.literal("effects"), effects: z.array(PublicEffect).max(MAX_EFFECTS) }),
  /** Fresh hold invoices for one effect. The relay hands each to at most one viewer. */
  z.object({ type: z.literal("invoices"), effectId: EffectId, items: z.array(PooledInvoice).max(200) }),
  /** These invoices were cancelled or are about to expire; never hand them out. */
  z.object({ type: z.literal("revoke"), hashes: z.array(Hash).max(1000) }),
  /** `paused` stops every effect; `unavailable` lists single effects that can't fire right now. */
  z.object({ type: z.literal("status"), paused: PauseReason.nullable(), unavailable: z.array(EffectId).max(64).default([]) }),
  /** How a paid tap ended, so the relay can tell the viewer why. `at` is when the effect was sent to the overlay. */
  z.object({ type: z.literal("fired"), hash: Hash, effectId: EffectId, at: EpochMs }),
  z.object({ type: z.literal("released"), hash: Hash, effectId: EffectId, reason: ReleaseReason }),
  /** A paid message or request is waiting: for the streamer's review (until when), or for its turn (how many are ahead). */
  z.object({ type: z.literal("waiting"), hash: Hash, effectId: EffectId, stage: z.enum(["review", "queue"]), until: EpochMs.optional(), ahead: z.number().int().min(0).max(1000).optional() }),
  /** A goal as it stands (see GoalView). The relay shows the latest to viewers. */
  z.object({ type: z.literal("goal"), goal: GoalView }),
  /** The invoice for a `pledge_request`. */
  z.object({ type: z.literal("pledge_grant"), reqId: z.string().min(1).max(64), hash: Hash, invoice: z.string().min(20), expiresAt: EpochMs }),
  z.object({ type: z.literal("pledge_refused"), reqId: z.string().min(1).max(64), reason: z.enum(["closed", "full", "unknown_goal", "bad_request", "internal"]) }),
  /** A pledge's money is held, or it ended. */
  z.object({ type: z.literal("pledge"), hash: Hash, goalId: GoalId, state: z.enum(["held", "settled", "released"]), reason: PledgeReleaseReason.optional() }),
  /** The goal's time is up: count its pledges on H's side now, before S settles or releases any. */
  z.object({ type: z.literal("goal_close"), goalId: GoalId }),
  /** S's signed record of how the goal ended. */
  z.object({ type: z.literal("goal_outcome"), record: GoalRecord, signature: Signature }),
  /** Whether a chat bot is listening for claim codes, on any platform (which ones isn't told to viewers). */
  z.object({ type: z.literal("chat"), listening: z.boolean() }),
  /** A chatter typed a claim code (as typed: the relay normalises it). The relay answers `claim_result` with the same id. */
  z.object({ type: z.literal("claim"), id: z.string().min(1).max(64), code: z.string().max(32), platform: ChatPlatform, chatter: z.string().min(1).max(100), name: ChatName }),
  /** The streamer pressed Connect for Kick: the relay answers with `kick` (authorizing, and the link to Kick's page). */
  z.object({ type: z.literal("kick_connect") }),
  /** Forget the Kick account: the relay stops reading its chat and gives the token back to Kick. */
  z.object({ type: z.literal("kick_disconnect") }),
  /** A reply for the relay to post in the streamer's Kick chat, as the streamer. Answered with `chat_sent`. */
  z.object({ type: z.literal("chat_reply"), id: z.string().min(1).max(64), platform: z.literal("kick"), text: z.string().min(1).max(500), replyTo: z.string().min(1).max(100).optional() }),
  z.object({ type: z.literal("pong"), t: z.number() }),
]);
export type AgentToRelay = z.infer<typeof AgentToRelay>;

/** A price of 1 CKB in US dollars, as of a moment. */
export const CkbPrice = z.object({ usd: z.number().positive().finite(), at: EpochMs });
export type CkbPrice = z.infer<typeof CkbPrice>;

export const RelayToAgent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    v: z.literal(PROTOCOL_VERSION),
    hubPubkey: NodePubkey,
    /** Where the streamer's node dials the hub (a TCP multiaddr), so the hub can open its channel to the streamer. */
    hubP2pAddress: z.string().min(10).optional(),
    /** Changes each time the relay process starts. A new value means the relay has forgotten which invoices it handed out. */
    boot: z.string().min(1).max(64),
    /** This streamer's pay page, for the overlay's QR code. */
    payUrl: z.string().url().max(300).optional(),
    /** The key the relay signs H's goal counts with. */
    countKey: CompressedKey.optional(),
    /** The hub operator's price of 1 CKB in dollars (HubInfo.ckbPrice), for the studio's "≈" figures. Display only. */
    ckbPrice: CkbPrice.optional(),
  }),
  /** The pool for this effect is running low; send `count` more. */
  z.object({ type: z.literal("need"), effectId: EffectId, count: z.number().int().min(1).max(100) }),
  /** An invoice went to a viewer. Informational: the agent fires on payment whether or not this arrived. */
  /** `namePlatform`: where the viewer linked `viewerName` (a streamer who simulcasts to Twitch shows only Twitch names on stream). */
  z.object({ type: z.literal("handed"), hash: Hash, effectId: EffectId, viewer: NodePubkey, viewerName: z.string().max(40).optional(), namePlatform: ChatPlatform.optional(), message: z.string().max(300).optional(), trackId: TrackId.optional() }),
  /** The viewer gave up on this invoice. Cancel it if it hasn't been paid, so a late payment can't fire anything. */
  z.object({ type: z.literal("abandoned"), hash: Hash }),
  /** A viewer wants to pledge `amount` to one option of a goal: issue one hold invoice for it. */
  z.object({ type: z.literal("pledge_request"), reqId: z.string().min(1).max(64), goalId: GoalId, optionId: OptionId, amount: Amount, viewer: NodePubkey }),
  /** H's count of a goal's pledges, answering `goal_close`. */
  z.object({ type: z.literal("goal_count"), count: HubCount, signature: Signature }),
  /**
   * The operator's one-time grant to S's wallet, so it can accept the hub's channel: "sent" when the
   * transaction is out, "done" once it is on chain. Sent again whenever the agent connects.
   */
  z.object({ type: z.literal("grant"), amount: Amount, txHash: Hash, state: z.enum(["sent", "done"]) }),
  /** linked: the chatter's name now goes with that viewer's taps. too_many: this chatter tried too many wrong codes lately. */
  z.object({ type: z.literal("claim_result"), id: z.string().min(1).max(64), result: z.enum(["linked", "unknown_code", "too_many"]) }),
  /** How the streamer's Kick chat stands. Sent when the agent connects and whenever it changes. */
  KickChat,
  /** A message from the streamer's own Kick chat, checked as Kick's (its signature) before it is passed on. */
  z.object({ type: z.literal("chat_message"), platform: z.literal("kick"), id: z.string().min(1).max(100), chatter: z.string().min(1).max(100), name: z.string().min(1).max(100), text: z.string().max(500) }),
  /** Whether Kick posted a `chat_reply`. */
  z.object({ type: z.literal("chat_sent"), id: z.string().min(1).max(64), sent: z.boolean() }),
  z.object({ type: z.literal("ping"), t: z.number() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type RelayToAgent = z.infer<typeof RelayToAgent>;

// ---- Pay page <-> relay (HTTP) ------------------------------------------------------------------
/**
 * What a hub that carries real money (relay config `realMoney`, required on mainnet) caps, in
 * shannons. It funds nobody and gives no free taps; every amount here is the viewer's own CKB.
 */
export const RealMoneyCaps = z.object({
  /** The most a viewer may put into one channel with the hub, its 100 CKB deposit included. */
  maxChannel: Amount,
  /** Effects priced above this aren't offered, and no pledge may be larger. */
  maxPrice: Amount,
  /** The most one wallet may spend in a UTC day, the hub's fee included. */
  perViewerPerDay: Amount,
  /** The most one streamer may take in a UTC day. */
  perStreamerPerDay: Amount,
});
export type RealMoneyCaps = z.infer<typeof RealMoneyCaps>;

export const HubInfo = z.object({
  pubkey: NodePubkey,
  /** Multiaddr the browser node dials, e.g. `/dns4/hub.example/tcp/443/wss/p2p/Qm…`. */
  address: z.string().min(10),
  /** Set when this hub carries real money: its caps. Viewers agree to them before they bring any. */
  realMoney: RealMoneyCaps.optional(),
  /**
   * The hub operator's price of 1 CKB in US dollars, and when it was taken: the pay page shows
   * "≈" dollar figures beside CKB amounts with it. Display only: every charge is exact CKB.
   */
  ckbPrice: CkbPrice.optional(),
});
export type HubInfo = z.infer<typeof HubInfo>;

/** An effect as the pay page shows it right now. */
export const LiveEffect = PublicEffect.extend({
  /** False while this one effect can't fire (for example VTube Studio isn't connected). */
  available: z.boolean(),
  /** Set while the effect is cooling down: when it can be tapped again. */
  readyAt: EpochMs.optional(),
});
export type LiveEffect = z.infer<typeof LiveEffect>;

/** GET /api/s/:slug */
export const StreamerInfo = z.object({
  slug: Slug,
  name: z.string(),
  nodePubkey: NodePubkey,
  hub: HubInfo,
  asset: Asset,
  effects: z.array(LiveEffect),
  paused: PauseReason.nullable(),
  /** The hub's fee on each tap, in millionths (50,000 = 5%). */
  hubFeeMillionths: z.number().int(),
  /** Set when this relay pays for a new viewer's first taps: how many, and up to what price each. */
  sponsored: z.object({ perViewer: z.number().int().min(1), maxPrice: Amount }).optional(),
  /** Open goals and votes, and ones that ended in the last few minutes. */
  goals: z.array(GoalView).default([]),
  /** A chat bot is listening: a viewer can link their chat name with a claim code. */
  chatNames: z.boolean().optional(),
  /** Under real-money caps (hub.realMoney): what this streamer has taken today, and when the day ends (midnight UTC). */
  realMoney: z.object({ takenToday: Amount, resetsAt: EpochMs }).optional(),
});
export type StreamerInfo = z.infer<typeof StreamerInfo>;

/** POST /api/s/:slug/taps */
export const TapRequest = z.object({
  effectId: EffectId,
  viewer: NodePubkey,
  /**
   * Ignored: a name a page asserts could be anyone's. A tap carries the viewer's linked chat name
   * only when it comes with their session token (Authorization) and the session's node is `viewer`.
   */
  viewerName: z.string().max(40).optional(),
  /** The viewer's message, for an effect that carries one (`message` in its PublicEffect). The relay cleans it (cleanMessage). */
  message: z.string().max(2000).optional(),
  /** The song, for an effect that plays requests (`request` in its PublicEffect). */
  trackId: TrackId.optional(),
  /** The price the viewer's page showed. If the streamer changed it since, the relay answers `price_changed` instead of an invoice. */
  price: Amount.optional(),
});
export type TapRequest = z.infer<typeof TapRequest>;

export const TapGrant = z.object({
  hash: Hash,
  invoice: z.string(),
  effectId: EffectId,
  /** What the streamer receives. */
  amount: Amount,
  /** What the hub takes on top: ceil(5%). The viewer pays amount + fee. */
  fee: Amount,
  expiresAt: EpochMs,
});
export type TapGrant = z.infer<typeof TapGrant>;

export const ApiError = z.object({
  error: z.enum([
    "not_found",
    "bad_request",
    "paused",
    "unavailable",
    "cooldown",
    "viewer_limit", // this viewer has fired the effect as often as the streamer allows for now (retryAfterMs says when)
    "rate_limited",
    "too_many_open",
    "no_channel",
    "busy",
    "unknown_effect",
    "price_changed", // the streamer changed the effect's price since the page showed it
    "bad_message", // the message is empty, too long or has a link (`message` says which)
    "bad_track", // no song picked, or one the streamer's list doesn't have
    "internal",
    // viewer sessions, free taps and funded channels
    "unauthorized", // no session, or it has expired: sign in again
    "keys_changed", // this passkey was first seen with other keys
    "no_free_taps", // this viewer has used their free taps
    "sponsor_limit", // the relay's own limit on free taps (per address or per day) is reached
    "too_expensive", // the effect costs more than a free tap covers
    "funding_used", // this viewer's channel was already funded once
    "funding_limit", // the relay's own limit on funded channels is reached
    "funding_refused", // the funding transaction isn't one the treasury signs
    // goals
    "unknown_goal",
    "goal_closed", // the goal isn't taking pledges any more
    "goal_full", // the goal holds as many pledges as it can
    "bad_amount", // the pledge is below the goal's minimum or above its maximum
    // real money (hub.realMoney)
    "spend_cap", // a daily cap is reached: `cap` says whose; retryAfterMs is the time to midnight UTC
  ]),
  message: z.string().optional(),
  /** With spend_cap: this wallet's daily cap, or the streamer's. */
  cap: z.enum(["viewer", "streamer"]).optional(),
  paused: PauseReason.optional(),
  retryAfterMs: z.number().int().optional(),
});
export type ApiError = z.infer<typeof ApiError>;

/** GET /api/taps/:hash. The viewer's own node is the authority on whether they paid; this adds the why. */
export const TapStatus = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unknown") }),
  z.object({ state: z.literal("handed") }),
  /** A paid message waiting for the streamer's review, or for its turn to be read. */
  z.object({ state: z.literal("waiting"), stage: z.enum(["review", "queue"]), until: EpochMs.optional(), ahead: z.number().int().min(0).optional() }),
  z.object({ state: z.literal("fired") }),
  z.object({ state: z.literal("released"), reason: ReleaseReason }),
]);
export type TapStatus = z.infer<typeof TapStatus>;

/** POST /api/s/:slug/goals/:goalId/pledges */
export const PledgeRequest = z.object({ optionId: OptionId, amount: Amount, viewer: NodePubkey });
export type PledgeRequest = z.infer<typeof PledgeRequest>;

export const PledgeGrant = z.object({
  hash: Hash,
  invoice: z.string(),
  goalId: GoalId,
  optionId: OptionId,
  /** What the streamer receives if the pledge counts. */
  amount: Amount,
  /** What the hub takes on top, also only if it counts. */
  fee: Amount,
  /** When fnn stops accepting payment for it: just after the goal ends. */
  expiresAt: EpochMs,
  endsAt: EpochMs,
});
export type PledgeGrant = z.infer<typeof PledgeGrant>;

/** GET /api/pledges/:hash. The viewer's own node says whether they paid; this adds where the goal stands. */
export const PledgeStatus = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unknown") }),
  z.object({ state: z.literal("handed"), goalId: GoalId }),
  z.object({ state: z.literal("held"), goalId: GoalId }),
  z.object({ state: z.literal("settled"), goalId: GoalId }),
  z.object({ state: z.literal("released"), goalId: GoalId, reason: PledgeReleaseReason }),
]);
export type PledgeStatus = z.infer<typeof PledgeStatus>;

/** POST /api/taps/:hash/abandon. Only the viewer who was handed the invoice knows its hash. */
export const TapAbandoned = z.object({ ok: z.literal(true) });

/** POST /api/viewers: tells the relay which node is about to open a channel to the hub. */
export const ViewerRegistration = z.object({ pubkey: NodePubkey });
export const ViewerRegistered = z.object({ ok: z.literal(true), hub: HubInfo });

// ---- Viewer sessions (pay page <-> relay) -------------------------------------------------------
/** A secp256k1 public key, compressed: 33 bytes, 0x hex. */
export const CkbPubkey = z.string().regex(/^0x0[23][0-9a-f]{64}$/, "33-byte compressed public key, 0x hex");
/** The args of a secp256k1-blake160 lock: 20 bytes. A viewer's id at the relay. */
export const LockArgs = z.string().regex(/^0x[0-9a-f]{40}$/, "20-byte 0x hex");

/** POST /api/viewers/challenge: something for the viewer to sign. */
export const ViewerChallenge = z.object({ nonce: z.string().min(16).max(200), hub: NodePubkey, expiresAt: EpochMs });
export type ViewerChallenge = z.infer<typeof ViewerChallenge>;

/**
 * POST /api/viewers/session: the viewer proves it holds its CKB key (see `authMessage` in
 * @crowdcue/keys) and names the Fiber node it will pay from.
 */
export const ViewerSessionRequest = z.object({
  nonce: z.string().min(16).max(200),
  ckbPubkey: CkbPubkey,
  nodePubkey: NodePubkey,
  /** SHA-256 of the passkey's credential id. Left out by a wallet whose keys live in the browser. */
  credential: Hash.optional(),
  /** 64 bytes, r then s, over the challenge text. */
  signature: z.string().regex(/^0x[0-9a-f]{128}$/),
  /**
   * The node's own signature over the same nonce, naming the viewer's CKB key (keys: signNodeProof).
   * With it the relay keeps the node as one of this viewer's devices, and can close that device's
   * channel when the viewer asks from another one. Left out by older pages.
   */
  nodeSignature: z.string().regex(/^0x[0-9a-f]{128}$/).optional(),
});
export type ViewerSessionRequest = z.infer<typeof ViewerSessionRequest>;

/**
 * GET /api/viewers/elsewhere: the hub's channels with this viewer's other devices (nodes that proved
 * they are the viewer's at sign-in). A passkey that syncs gives the same wallet on another device,
 * but each device runs a node of its own, so a channel opened on one isn't usable on another.
 *  - balance: the viewer's side of the channel, deposit not counted
 *  - online: that device's node is connected to the hub right now (it can then be closed together, at once)
 */
/** `balance`: the viewer's side, in CKB shannons, or in the token's smallest units for a channel in a token (`udt`). */
export const ElsewhereChannel = z.object({ channelId: Hash, node: NodePubkey, balance: Amount, state: z.enum(["ready", "closing"]), online: z.boolean(), udt: Script.optional() });
export type ElsewhereChannel = z.infer<typeof ElsewhereChannel>;
/** `force`: the hub can close a channel whose device is offline, and the watchtower returns the viewer's share. */
export const ViewerElsewhere = z.object({ channels: z.array(ElsewhereChannel).max(20), force: z.boolean() });
export type ViewerElsewhere = z.infer<typeof ViewerElsewhere>;
/**
 * POST /api/viewers/elsewhere/close: the hub closes that device's channel, and the viewer's balance
 * plus deposit go to the lock the wallet set when it opened it: this wallet's own address.
 *  - cooperative: the device was online; the money is on its way now
 *  - force: it wasn't; the watchtower returns it once the chain's waiting period is over
 */
export const ElsewhereCloseRequest = z.object({ channelId: Hash });
export const ElsewhereClosed = z.object({ how: z.enum(["cooperative", "force"]) });
export type ElsewhereClosed = z.infer<typeof ElsewhereClosed>;

/** What the relay will do for this viewer right now. */
export const ViewerAccount = z.object({
  lockArgs: LockArgs,
  /** Free taps. Null when this relay doesn't pay for any. */
  sponsored: z.object({ left: z.number().int().min(0), perViewer: z.number().int().min(1), maxPrice: Amount }).nullable(),
  /**
   * A channel funded for the viewer. Null when this relay has no treasury.
   *  - available: ask for it now
   *  - busy: every funding slot is in use; ask again shortly
   *  - used: this viewer's channel was funded before
   *  - limit: the relay's limit for the day (or for this address) is reached
   */
  funding: z.object({ state: z.enum(["available", "busy", "used", "limit"]), amount: Amount, expectedMs: z.number().int().min(0) }).nullable(),
  /**
   * The same for a channel in a token (`udt`, in its smallest units), for streamers who price
   * effects in it. A viewer may have one of each. Null or left out: this relay funds CKB only.
   */
  fundingToken: z.object({ state: z.enum(["available", "busy", "used", "limit"]), amount: Amount, expectedMs: z.number().int().min(0), udt: Script }).nullable().optional(),
  /**
   * This viewer's way to the operator's watchtower W, through the watch proxy. Null (or left out)
   * when this relay has none. `url` goes into the node's config in place of `${WATCHTOWER_URL}`;
   * `health` says whether the node's socket to it is still there (see the watch proxy).
   */
  watchtower: z.object({ url: z.string().url(), health: z.string().url() }).nullable().optional(),
});
export type ViewerAccount = z.infer<typeof ViewerAccount>;

export const ViewerSession = z.object({ token: z.string().min(16).max(600), expiresAt: EpochMs, account: ViewerAccount, hub: HubInfo });
export type ViewerSession = z.infer<typeof ViewerSession>;

/**
 * A signed-in page saying whether it is on screen, every 10 s while it is and once when it is hidden.
 * The hub drops a node whose page went quiet, before a goal it pledged to is settled (fnn #1791).
 */
export const ViewerPresence = z.object({ visible: z.boolean() });
export type ViewerPresence = z.infer<typeof ViewerPresence>;
export const PresenceAck = z.object({ ok: z.literal(true) });

/** POST /api/s/:slug/sponsored: a tap the hub pays for. It ends at GET /api/taps/:hash like any other. */
export const SponsoredTapRequest = z.object({ effectId: EffectId });
export const SponsoredTap = z.object({ hash: Hash, effectId: EffectId, amount: Amount });
export type SponsoredTap = z.infer<typeof SponsoredTap>;

/**
 * POST /api/viewers/funding: the treasury will fund this viewer's channel to the hub. The viewer's
 * node opens the channel with `funding_lock_script` set to `fundingLock`, then sends the unsigned
 * funding transaction to POST /api/viewers/funding/:id/sign before `expiresAt`. With `udt`, the
 * channel is in that token (`funding_udt_type_script`) and `fundingAmount` counts its smallest units.
 */
export const FundingGrant = z.object({ id: z.string().min(8).max(64), fundingAmount: Amount, fundingLock: Script, expiresAt: EpochMs, expectedMs: z.number().int().min(0), udt: Script.optional() });
export type FundingGrant = z.infer<typeof FundingGrant>;
/** POST /api/viewers/funding's body: which kind of channel. Left out, CKB. */
export const FundingRequest = z.object({ asset: z.enum(["ckb", "udt"]).default("ckb") });

/** A CKB transaction as fnn's JSON-RPC writes it. The relay checks what it spends before signing. */
const JsonTransaction = z.object({ inputs: z.array(z.unknown()).min(1).max(64), outputs: z.array(z.unknown()).min(1).max(64) }).passthrough();
export const FundingSignRequest = z.object({ channelId: Hash, tx: JsonTransaction });
export const FundingSigned = z.object({ tx: JsonTransaction });

/**
 * GET /api/node: what a viewer's browser node (fiber-js) is started with. It comes from the relay
 * because it names this deployment's chain, CKB endpoint and hub.
 */
/**
 * In a ViewerNodeConfig's YAML, stands for the viewer's own watch-proxy URL (ViewerAccount.watchtower.url).
 * A config that has it must not start a node without one: the node's channels would go unwatched.
 */
export const WATCHTOWER_URL_PLACEHOLDER = "${WATCHTOWER_URL}";

export const ViewerNodeConfig = z.object({
  chain: z.enum(["dev", "testnet", "mainnet"]),
  /** fiber-js config, YAML. The hub is its bootnode. */
  config: z.string().min(1),
  /** The chain spec, when the chain is neither testnet nor mainnet. */
  spec: z.string().optional(),
  /** CKB JSON-RPC the browser can call (the same one the node uses). */
  ckbRpcUrl: z.string().url(),
});
export type ViewerNodeConfig = z.infer<typeof ViewerNodeConfig>;

// ---- Helpers ------------------------------------------------------------------------------------
export function parseMessage<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const r = schema.safeParse(value);
  return r.success ? r.data : null;
}

/** What to tell a viewer when a tap is released. Short, and always ends in "not charged" at the call site. */
export const RELEASE_COPY: Record<ReleaseReason, string> = {
  vts_offline: "The streamer's avatar app isn't connected",
  vts_unauthenticated: "The streamer's avatar app hasn't allowed effects yet",
  vts_queue_full: "Too many effects at once",
  vts_cooldown: "That effect was still cooling down",
  vts_no_model: "No avatar is loaded right now",
  vts_hotkey_not_found: "The streamer's avatar doesn't have that effect",
  vts_not_found: "The streamer's avatar doesn't have that effect",
  vts_busy: "The streamer's avatar app is busy right now",
  vts_error: "The avatar app refused the effect",
  obs_offline: "The streamer's OBS isn't connected",
  obs_unauthenticated: "The overlay can't sign in to the streamer's OBS",
  obs_not_found: "The streamer's OBS doesn't have that effect set up",
  obs_busy: "The streamer's OBS is busy right now",
  obs_error: "OBS refused the effect",
  tts_unavailable: "The streamer's overlay can't read messages aloud",
  tts_failed: "The message couldn't be read aloud",
  unknown_target: "The overlay doesn't support that effect yet",
  overlay_error: "The overlay hit an error",
  no_overlay: "The streamer's overlay is offline",
  off_air: "The overlay isn't on air",
  ack_timeout: "The overlay didn't answer in time",
  cooldown: "That effect was still cooling down",
  busy: "Too many effects at once",
  draining: "The stream is ending",
  restart: "The streamer's node restarted",
  settle_failed: "The payment had already been released",
  unknown_invoice: "That tap had expired",
  effect_removed: "The streamer removed that effect",
  player_unavailable: "The streamer's overlay can't play songs right now",
  track_failed: "The song couldn't be played",
  game_offline: "The streamer's game isn't connected",
  game_unauthenticated: "The overlay can't sign in to the streamer's game",
  game_not_found: "The streamer's game can't do that right now",
  game_busy: "The streamer's game is busy right now",
  game_error: "The game refused the effect",
  sb_offline: "The streamer's Streamer.bot isn't connected",
  sb_unauthenticated: "The overlay can't sign in to the streamer's Streamer.bot",
  sb_not_found: "The streamer's Streamer.bot can't do that right now",
  sb_error: "Streamer.bot refused the effect",
  skipped: "The streamer skipped it",
  review_timeout: "The streamer didn't get to it in time",
  turn_timeout: "It waited too long for its turn",
  unknown_track: "That song isn't on the streamer's list",
  no_message: "The message didn't reach the streamer",
  blocked: "The message has a word the streamer doesn't allow",
  sponsor_unpaid: "The free tap couldn't be sent",
};

/** What to tell a viewer when a pledge is released. Always followed by "not charged" at the call site. */
export const PLEDGE_RELEASE_COPY: Record<PledgeReleaseReason, string> = {
  missed: "It didn't reach its target in time",
  lost: "Another option was picked",
  cancelled: "The streamer cancelled the goal",
  late: "The pledge arrived after the goal closed",
  expiry: "The payment's lock time didn't fit the goal",
  reward_failed: "The goal's effect couldn't fire",
  gone: "The pledge was no longer held when the goal closed",
  unknown_goal: "The streamer's node didn't know that pledge",
};

export const PAUSE_COPY: Record<PauseReason, string> = {
  agent_offline: "The streamer is offline",
  no_overlay: "The streamer's overlay is offline",
  off_air: "The overlay isn't on air",
  vts_unavailable: "The streamer's avatar app isn't ready",
  obs_unavailable: "The streamer's OBS isn't ready",
  effects_unavailable: "None of the streamer's effects can run right now",
  draining: "The stream is ending",
  ended: "The stream has ended",
  starting: "Getting ready…",
};

// ---- Crowdcue Game Link: the overlay <-> a game on the streaming PC ------------------------------
/**
 * A game, or a mod for one, listens on this machine (ws://localhost:7400 by default). The overlay
 * connects, says hello with the key the game gave the streamer, and asks it to run actions. The
 * viewer is charged only when the game answers that the action happened.
 */
export const GAME_LINK_VERSION = 1;
export const GAME_LINK_PORT = 7400;

export const GameLinkToGame = z.discriminatedUnion("type", [
  /** First message on a new connection. `key` is the game's secret, so other pages on this machine can't run actions. */
  z.object({ type: z.literal("hello"), v: z.literal(GAME_LINK_VERSION), key: z.string().max(200).optional(), client: z.string().max(60) }),
  /**
   * Run an action. `id` is unique per tap: a game that sees the same id again answers as it did the
   * first time and doesn't run the action twice. `timeoutMs`: an answer after this is too late (not charged).
   */
  z.object({
    type: z.literal("run"),
    id: z.string().min(1).max(80),
    action: GameActionId,
    params: GameParams.optional(),
    effect: z.string().max(40),
    viewer: z.string().max(40).optional(),
    timeoutMs: z.number().int().positive(),
  }),
]);
export type GameLinkToGame = z.infer<typeof GameLinkToGame>;

export const GameLinkToOverlay = z.discriminatedUnion("type", [
  z.object({ type: z.literal("welcome"), v: z.literal(GAME_LINK_VERSION), game: z.string().min(1).max(60), actions: z.array(GameActionInfo).max(200) }),
  /** The hello was refused: a wrong key, or a version the game doesn't speak. The game then closes the connection. */
  z.object({ type: z.literal("denied"), reason: z.enum(["bad_key", "version"]), detail: z.string().max(200).optional() }),
  /** The actions on offer changed (a new level, a menu opened). */
  z.object({ type: z.literal("actions"), actions: z.array(GameActionInfo).max(200) }),
  /** How a run ended: done, or why not. */
  z.object({ type: z.literal("result"), id: z.string().min(1).max(80), ok: z.boolean(), reason: z.enum(["busy", "not_found", "error"]).optional(), detail: z.string().max(200).optional() }),
]);
export type GameLinkToOverlay = z.infer<typeof GameLinkToOverlay>;
