/**
 * The OBS browser source. URL: https://<agent>/overlay/?token=<overlay token>
 *
 *   &pos=top-right|top-left|bottom-right|bottom-left   where alerts appear (default top-right)
 *   &scale=1.25                                        alert size
 *   &vts=ws://localhost:8001                           VTube Studio's API address
 *   &obs=ws://127.0.0.1:4455                           obs-websocket's address (OBS: Tools > WebSocket Server Settings)
 *   #obsPassword=…                                     obs-websocket's password. In the fragment, after #, so it is
 *                                                      never sent to any server; only needed when an effect uses OBS
 *   &game=ws://127.0.0.1:7400                          a game's Crowdcue Game Link address, when an effect uses a game
 *   #gameKey=…                                         the key the game gave the streamer. In the fragment too
 *   &sb=ws://127.0.0.1:8080/                           Streamer.bot's WebSocket server, when an effect runs a Streamer.bot action
 *   #sbPassword=…                                      its password, if it has one set. In the fragment too
 *   &agent=wss://…/overlay/ws                          the agent, when the page is served from elsewhere
 *   &qr=bottom-right|bottom-left|top-left|top-right|off where the "scan to fire effects" code sits
 *                                                      (default: a bottom corner away from the alerts)
 *   &qrSize=150                                        the code's width in pixels, before &scale
 *   &goals=top-left|top-right|top-center|bottom-left|bottom-right|off
 *                                                      where goal and vote bars sit (default: the top
 *                                                      corner away from the alerts)
 *   &caption=bottom|top|off                            where a viewer's message is shown while it is read
 *                                                      out (default bottom). Off still reads it aloud.
 *   &proof=off                                         no QR code on an ended goal's card (by default it links
 *                                                      to the goal's public proof page while the card is shown)
 *
 * In OBS, leave "Shutdown source when not visible" off: the overlay must stay connected to answer
 * for effects, and the agent pauses taps by itself while the source is off air.
 */
import type { Effect, FireMessage, GoalView } from "@crowdcue/protocol";
import { type Connection, OverlayCore } from "./core.js";
import { GameClient } from "./game.js";
import { GoalBoard, type GoalCardModel, type Units, goalCard, proofUrl } from "./goals.js";
import { ObsClient } from "./obs.js";
import { qrCode, shortLink } from "./qr.js";
import { type AudioLike, WebPlayer } from "./music.js";
import type { SocketLike } from "./socket.js";
import { type SynthLike, type UtteranceLike, WebSpeech } from "./speech.js";
import { StreamerbotClient } from "./streamerbot.js";
import type { UndoStore } from "./timed.js";
import { VtsClient } from "./vts.js";

const params = new URLSearchParams(location.search.slice(1) + (location.hash.length > 1 ? `&${location.hash.slice(1)}` : ""));
const token = params.get("token") ?? "";
const agentUrl = params.get("agent") ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/overlay/ws`;
const vtsUrl = params.get("vts") ?? "ws://localhost:8001";
const obsUrl = params.get("obs") ?? "ws://127.0.0.1:4455";
const obsPassword = params.get("obsPassword") ?? undefined;
const gameUrl = params.get("game") ?? undefined;
const gameKey = params.get("gameKey") ?? undefined;
const sbUrl = params.get("sb") ?? undefined;
const sbPassword = params.get("sbPassword") ?? undefined;
const pos = params.get("pos") ?? "top-right";
const scale = Number(params.get("scale") ?? 1) || 1;
const qrPos = params.get("qr") ?? (pos === "bottom-right" ? "bottom-left" : "bottom-right");
const qrSize = Math.min(600, Math.max(80, Number(params.get("qrSize") ?? 150) || 150));
const goalsPos = params.get("goals") ?? (pos === "top-left" ? "top-right" : "top-left");
const captionPos = params.get("caption") ?? "bottom";
const proofOn = params.get("proof") !== "off";

interface ObsStudio {
  pluginVersion?: string;
}
const obs = (window as unknown as { obsstudio?: ObsStudio }).obsstudio;
const inObs = obs !== undefined;

const root = document.getElementById("alerts")!;
const hint = document.getElementById("hint")!;
const cue = document.getElementById("cue")!;
const goalsRoot = document.getElementById("goals")!;
const captionRoot = document.getElementById("caption")!;
const playingRoot = document.getElementById("playing")!;
document.documentElement.dataset.pos = pos;
document.documentElement.dataset.caption = captionPos;
document.documentElement.dataset.goals = goalsPos;
document.documentElement.dataset.qr = qrPos;
document.documentElement.style.setProperty("--qr", `${qrSize}px`);
document.documentElement.style.setProperty("--scale", String(scale));

// ---- What the streamer sees while setting up (hidden while the source is on air) -----------------
let connection: Connection = "connecting";
let streamerName = "";
let effects: Effect[] = [];
let onAir: boolean | null = null;

function renderHint(): void {
  const vts = vtsClient.status();
  const lines: Array<[string, "ok" | "wait" | "bad"]> = [];
  if (!token) lines.push(["This URL has no token. Copy the overlay URL from your Crowdcue studio again.", "bad"]);
  else if (connection === "refused") lines.push(["Your node refused this overlay's token. Copy the overlay URL again.", "bad"]);
  else if (connection === "replaced") lines.push(["Another copy of this overlay is on air. This one is standing by.", "wait"]);
  else if (connection !== "live") lines.push(["Connecting to your Crowdcue node…", "wait"]);
  else lines.push([`Connected${streamerName ? ` as ${streamerName}` : ""} · ${effects.length} effect${effects.length === 1 ? "" : "s"}`, "ok"]);

  const kinds = effects.flatMap((e) => (e.target.kind === "combo" ? e.target.steps : [e.target]).map((t) => t.kind));
  const needsVts = effects.length === 0 || kinds.some((k) => k.startsWith("vts."));
  if (needsVts) {
    if (vts.state === "ready") {
      if (vts.modelLoaded === false) lines.push(["VTube Studio is connected, but no model is loaded.", "wait"]);
      else {
        const have = new Set((vts.hotkeys ?? []).flatMap((h) => [h.id, h.name.toLowerCase()]));
        const missing = effects.filter((e) => e.target.kind === "vts.hotkey" && !have.has(e.target.hotkeyId ?? "") && !have.has((e.target.hotkeyName ?? "").toLowerCase()));
        if (missing.length && vts.hotkeys) lines.push([`This model has no hotkey for: ${missing.map((e) => e.name).join(", ")}`, "bad"]);
        else lines.push([`VTube Studio ready${vts.modelName ? ` · ${vts.modelName}` : ""}`, "ok"]);
      }
    } else if (vts.state === "unauthenticated") {
      if (vtsClient.hint === "api_off") lines.push(["In VTube Studio, turn on “Start API (allow plugins)” in Settings.", "bad"]);
      else if (vtsClient.hint === "denied") lines.push(["VTube Studio access was denied. Reload this source to be asked again.", "bad"]);
      else lines.push(["Click “Allow” on the Crowdcue popup in VTube Studio.", "wait"]);
    } else lines.push([`Looking for VTube Studio on ${vtsUrl} … (is it running, with the API turned on?)`, "wait"]);
  }

  if (kinds.some((k) => k.startsWith("obs."))) {
    const o = obsClient.status();
    if (o.state === "ready") {
      const n = o.missing?.length ?? 0;
      lines.push(n ? [`OBS is connected, but ${n} effect step${n === 1 ? "" : "s"} name${n === 1 ? "s" : ""} a scene, source or filter OBS doesn't have (or media that isn't in this scene).`, "bad"] : [`OBS ready${o.version ? ` · ${o.version}` : ""}`, "ok"]);
    } else if (o.state === "unauthenticated") {
      if (obsClient.hint === "password_needed") lines.push(["OBS wants a password: add #obsPassword=… to this source's URL (OBS: Tools > WebSocket Server Settings > Show Connect Info).", "bad"]);
      else if (obsClient.hint === "wrong_password") lines.push(["OBS refused the password in this source's URL. Copy it again from Tools > WebSocket Server Settings.", "bad"]);
      else lines.push(["This OBS's WebSocket server is too old. Use OBS 28 or later.", "bad"]);
    } else lines.push([`Looking for OBS on ${obsUrl} … (Tools > WebSocket Server Settings > Enable WebSocket server)`, "wait"]);
  }

  const plays = effects.filter((e) => e.target.kind === "game.action");
  if (plays.length) {
    const g = gameClient.status();
    if (g.state === "ready") {
      const missing = plays.filter((e) => e.target.kind === "game.action" && !g.actions?.some((a) => a.id === (e.target as { action: string }).action));
      lines.push(missing.length ? [`${g.game ?? "The game"} doesn't offer these right now: ${missing.map((e) => e.name).join(", ")}`, "wait"] : [`Game ready · ${g.game ?? "connected"} · ${g.actions?.length ?? 0} action${g.actions?.length === 1 ? "" : "s"}`, "ok"]);
    } else if (g.state === "unauthenticated") {
      if (gameClient.hint === "key_needed") lines.push(["The game wants a key: add #gameKey=… (the key your game shows) to this source's URL.", "bad"]);
      else if (gameClient.hint === "wrong_key") lines.push(["The game refused the key in this source's URL. Copy it again from the game.", "bad"]);
      else lines.push(["The game speaks another version of Crowdcue Game Link. Update the game or Crowdcue.", "bad"]);
    } else lines.push([`Looking for the game on ${gameClient.url} … (is it running, with Crowdcue Game Link on?)`, "wait"]);
  }

  const sbRuns = effects.filter((e) => e.target.kind === "streamerbot.action");
  if (sbRuns.length) {
    const b = sbClient.status();
    if (b.state === "ready") {
      const missing = sbRuns.filter((e) => e.target.kind === "streamerbot.action" && !b.actions?.some((a) => a.enabled && a.name === (e.target as { action: string }).action));
      lines.push(missing.length ? [`Streamer.bot has no action turned on for these: ${missing.map((e) => e.name).join(", ")}`, "wait"] : [`Streamer.bot ready${b.version ? ` · ${b.version}` : ""} · ${b.actions?.length ?? 0} action${b.actions?.length === 1 ? "" : "s"}`, "ok"]);
    } else if (b.state === "unauthenticated") {
      if (sbClient.hint === "password_needed") lines.push(["Streamer.bot wants a password: add #sbPassword=… to this source's URL (Streamer.bot: Servers/Clients > WebSocket Server).", "bad"]);
      else lines.push(["Streamer.bot refused the password in this source's URL. Copy it again from Servers/Clients > WebSocket Server.", "bad"]);
    } else lines.push([`Looking for Streamer.bot on ${sbClient.url} … (Servers/Clients > WebSocket Server: is it started?)`, "wait"]);
  }

  const songs = effects.filter((e) => e.target.kind === "overlay.track");
  if (songs.length) {
    const n = songs.reduce((a, e) => a + (e.request?.tracks.length ?? 0), 0);
    lines.push(player.blocked ? ["This browser tab needs one click before it may play songs: click anywhere on it. (A browser source in OBS doesn't.) Until then viewers see song requests as unavailable.", "bad"] : [`Song requests ready · ${n} song${n === 1 ? "" : "s"}. In OBS, tick “Control audio via OBS” on this source to hear them on stream.`, "ok"]);
  }
  const reads = effects.filter((e) => e.target.kind === "overlay.tts" && e.target.speak);
  if (reads.length) {
    const sp = speech.status();
    if (speech.blocked) lines.push(["This browser tab needs one click before it may read messages aloud: click anywhere on it. (A browser source in OBS doesn't.) Until then viewers see read-aloud effects as unavailable.", "bad"]);
    else lines.push(sp.available ? [`Read aloud ready · ${sp.voices?.length ?? 0} voice${sp.voices?.length === 1 ? "" : "s"}`, "ok"] : ["This browser source has no voices, so messages can't be read aloud. Viewers see read-aloud effects as unavailable.", "bad"]);
  }

  hint.replaceChildren(
    ...lines.map(([text, kind]) => {
      const row = document.createElement("div");
      row.className = `hint-row ${kind}`;
      row.textContent = text;
      return row;
    }),
  );
  // On air, viewers must never see setup text.
  hint.hidden = onAir === true;
}

// ---- Where viewers pay: a QR code and the link under it, on air ---------------------------------
const SVG = "http://www.w3.org/2000/svg";
let payUrl: string | null = null;

/** A QR code for `url` as an SVG, black on white with a quiet zone. */
function qrSvg(url: string): SVGSVGElement {
  const code = qrCode(url);
  const quiet = 2; // modules of white border; cameras need some
  const side = code.size + quiet * 2;
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${side} ${side}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `QR code for ${url}`);
  const bg = document.createElementNS(SVG, "rect");
  bg.setAttribute("width", String(side));
  bg.setAttribute("height", String(side));
  bg.setAttribute("fill", "#fff");
  const dark = document.createElementNS(SVG, "path");
  dark.setAttribute("d", code.path(quiet));
  dark.setAttribute("fill", "#111");
  svg.append(bg, dark);
  return svg;
}

function renderCue(): void {
  if (!payUrl || qrPos === "off") {
    cue.hidden = true;
    return;
  }
  const svg = qrSvg(payUrl);

  const call = document.createElement("div");
  call.className = "cue-call";
  call.textContent = "Scan to fire effects";
  const link = document.createElement("div");
  link.className = "cue-link";
  link.textContent = shortLink(payUrl);
  const words = document.createElement("div");
  words.className = "cue-words";
  words.append(call, link);
  cue.replaceChildren(svg, words);
  cue.dataset.url = payUrl;
  cue.hidden = false;
}

// ---- Alerts -------------------------------------------------------------------------------------
const MAX_ON_SCREEN = 5;

function showAlert(fire: FireMessage): void {
  if (fire.alert === false) return;
  const card = document.createElement("div");
  card.className = "alert";
  const badge = document.createElement("div");
  badge.className = "alert-emoji";
  badge.textContent = fire.emoji ?? "✨";
  const text = document.createElement("div");
  text.className = "alert-text";
  const title = document.createElement("div");
  title.className = "alert-title";
  title.textContent = fire.alert.text ?? fire.name;
  const by = document.createElement("div");
  by.className = "alert-by";
  by.textContent = `from ${fire.viewerName ?? "a viewer"}`;
  text.append(title, by);
  card.append(badge, text);

  // A few copies of the emoji drift up from the card.
  for (let i = 0; i < 6; i++) {
    const p = document.createElement("span");
    p.className = "spark";
    p.textContent = fire.emoji ?? "✨";
    p.style.setProperty("--dx", `${Math.round((Math.random() - 0.5) * 220)}px`);
    p.style.setProperty("--delay", `${Math.round(Math.random() * 250)}ms`);
    p.style.setProperty("--rot", `${Math.round((Math.random() - 0.5) * 80)}deg`);
    card.append(p);
  }

  root.prepend(card);
  while (root.children.length > MAX_ON_SCREEN) root.lastElementChild?.remove();
  const life = Math.max(500, fire.alert.durationMs);
  setTimeout(() => card.classList.add("leaving"), life);
  setTimeout(() => card.remove(), life + 450);
}

// ---- A viewer's message, while it is read -------------------------------------------------------
function showCaption(fire: FireMessage, text: string, ends: Promise<void>): void {
  const card = el("div", "caption speaking");
  const words = el("div", "caption-words");
  words.append(el("div", "caption-text", text), el("div", "caption-by", `${fire.name} · from ${fire.viewerName ?? "a viewer"}`));
  card.append(el("div", "caption-emoji", fire.emoji ?? "💬"), words);
  // One message is read at a time; a new one replaces whatever is left of the last.
  captionRoot.replaceChildren(card);
  captionRoot.hidden = false;
  void ends.then(() => {
    card.classList.remove("speaking");
    card.classList.add("leaving");
    setTimeout(() => {
      card.remove();
      if (!captionRoot.children.length) captionRoot.hidden = true;
    }, 400);
  });
}

// ---- A requested song, while it plays -----------------------------------------------------------
function showNowPlaying(fire: FireMessage, track: NonNullable<FireMessage["track"]>, ends: Promise<void>): void {
  const card = el("div", "playing");
  const words = el("div", "playing-words");
  words.append(el("div", "playing-title", track.artist ? `${track.title} — ${track.artist}` : track.title), el("div", "playing-by", `${fire.name} · from ${fire.viewerName ?? "a viewer"}`));
  card.append(el("div", "playing-emoji", fire.emoji ?? "🎵"), words);
  playingRoot.replaceChildren(card);
  playingRoot.hidden = false;
  void ends.then(() => {
    card.classList.add("leaving");
    setTimeout(() => {
      card.remove();
      if (!playingRoot.children.length) playingRoot.hidden = true;
    }, 400);
  });
}

// ---- Goal and vote bars, on air -----------------------------------------------------------------
const board = new GoalBoard();
let units: Units = { symbol: "CKB", decimals: 8 };
let goalTimer: ReturnType<typeof setInterval> | null = null;
const cards = new Map<string, { el: HTMLElement; state: string }>();

function el(tag: string, className: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Updates one card in place, so the bars' widths animate instead of jumping. */
function fillCard(card: HTMLElement, m: GoalCardModel): void {
  card.dataset.state = m.state;
  card.dataset.kind = m.kind;
  card.dataset.urgent = String(m.secondsLeft !== null && m.secondsLeft <= 10);
  card.querySelector(".goal-title")!.textContent = m.title;
  card.querySelector(".goal-amount")!.textContent = m.amountText;
  card.querySelector(".goal-status")!.textContent = m.statusText;
  const rows = card.querySelector(".goal-rows")!;
  while (rows.children.length > m.rows.length) rows.lastElementChild!.remove();
  while (rows.children.length < m.rows.length) {
    const row = el("div", "goal-row");
    const bar = el("div", "goal-bar");
    bar.append(el("div", "goal-fill"));
    row.append(el("div", "goal-row-label"), bar, el("div", "goal-row-amount"));
    rows.append(row);
  }
  // Ended: a code for the goal's public record, so anyone watching can check how it ended.
  const proof = m.state === "hit" || m.state === "missed" || m.state === "cancelled" ? goalProof(m.id) : null;
  const shown = card.querySelector<HTMLElement>(".goal-proof");
  if (!proof) shown?.remove();
  else if (shown?.dataset.url !== proof) {
    const box = el("div", "goal-proof");
    box.dataset.url = proof;
    const words = el("div", "goal-proof-words");
    words.append(el("div", "goal-proof-call", "Scan to check it"), el("div", "goal-proof-what", "the signed record of every pledge"));
    box.append(qrSvg(proof), words);
    if (shown) shown.replaceWith(box);
    else card.append(box);
  }
  m.rows.forEach((r, i) => {
    const row = rows.children[i] as HTMLElement;
    row.classList.toggle("leading", r.leading);
    row.classList.toggle("picked", r.picked);
    // A goal's one bar needs no label: the title says what it is.
    (row.querySelector(".goal-row-label") as HTMLElement).textContent = m.kind === "vote" ? `${r.emoji ? `${r.emoji} ` : ""}${r.label}` : "";
    (row.querySelector(".goal-row-amount") as HTMLElement).textContent = m.kind === "vote" ? r.amount : "";
    (row.querySelector(".goal-fill") as HTMLElement).style.setProperty("--fill", r.fill.toFixed(4));
  });
}

const goalProof = (id: string): string | null => (proofOn ? proofUrl(payUrl, id) : null);

function renderGoals(): void {
  if (goalsPos === "off") return;
  const shown = board.shown(Date.now());
  const ids = new Set(shown.map((g) => g.id));
  for (const [id, c] of cards) if (!ids.has(id)) {
    c.el.remove();
    cards.delete(id);
  }
  shown.forEach((view, i) => {
    const m = goalCard(view, core.agentNow(), units);
    let c = cards.get(view.id);
    if (!c) {
      const card = el("div", "goal");
      const head = el("div", "goal-head");
      head.append(el("div", "goal-title"), el("div", "goal-amount"));
      card.append(head, el("div", "goal-rows"), el("div", "goal-status"));
      c = { el: card, state: "" };
      cards.set(view.id, c);
    }
    // Keeps the board's order. Moving a node restarts its entrance animation, so only a card out of place moves.
    if (goalsRoot.children[i] !== c.el) goalsRoot.insertBefore(c.el, goalsRoot.children[i] ?? null);
    fillCard(c.el, m);
    // Reached or picked: a short burst, once.
    if (m.state === "hit" && c.state !== "hit") {
      c.el.classList.remove("celebrate");
      void c.el.offsetWidth;
      c.el.classList.add("celebrate");
    }
    c.state = m.state;
  });
  if (board.ticking() && !goalTimer) goalTimer = setInterval(renderGoals, 250);
  if (!board.ticking() && goalTimer) {
    clearInterval(goalTimer);
    goalTimer = null;
  }
}

function showGoal(view: GoalView): void {
  board.upsert(view, Date.now());
  renderGoals();
}

// ---- Wiring -------------------------------------------------------------------------------------
const TOKEN_KEY = "crowdcue.vts.token";
const socket = (url: string) => new WebSocket(url) as unknown as SocketLike;
/** Changes still to undo, kept in this source's storage so a reload (or an OBS restart) still undoes them. */
const storage = (key: string): UndoStore => ({
  get: () => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (v) => {
    try {
      if (v === null) localStorage.removeItem(key);
      else localStorage.setItem(key, v);
    } catch {
      // No storage: changes are still undone while this page lives.
    }
  },
});

const vtsClient = new VtsClient({
  url: vtsUrl,
  pluginName: "Crowdcue",
  pluginDeveloper: "Crowdcue",
  tokens: {
    get: () => {
      try {
        return localStorage.getItem(TOKEN_KEY);
      } catch {
        return null;
      }
    },
    set: (t) => {
      try {
        if (t === null) localStorage.removeItem(TOKEN_KEY);
        else localStorage.setItem(TOKEN_KEY, t);
      } catch {
        // No storage: VTube Studio will ask again after a reload.
      }
    },
  },
  socket,
  undoStore: storage("crowdcue.vts.undo"),
  onStatus: () => {
    core.vtsChanged();
    renderHint();
  },
});

const obsClient = new ObsClient({
  url: obsUrl,
  ...(obsPassword ? { password: obsPassword } : {}),
  socket,
  undoStore: storage("crowdcue.obs.undo"),
  onStatus: () => {
    core.obsChanged();
    renderHint();
  },
});

const gameClient = new GameClient({
  ...(gameUrl ? { url: gameUrl } : {}),
  ...(gameKey ? { key: gameKey } : {}),
  socket,
  onStatus: () => {
    core.gameChanged();
    renderHint();
  },
});

const sbClient = new StreamerbotClient({
  ...(sbUrl ? { url: sbUrl } : {}),
  ...(sbPassword ? { password: sbPassword } : {}),
  socket,
  onStatus: () => {
    core.streamerbotChanged();
    renderHint();
  },
});

const speech = new WebSpeech({
  synth: (window as unknown as { speechSynthesis?: SynthLike }).speechSynthesis,
  Utterance: (window as unknown as { SpeechSynthesisUtterance?: new (text: string) => UtteranceLike }).SpeechSynthesisUtterance,
  onStatus: () => {
    core.speechChanged();
    renderHint();
  },
});
const player = new WebPlayer({
  makeAudio: typeof Audio === "function" ? () => new Audio() as unknown as AudioLike : undefined,
  onStatus: () => {
    core.musicChanged();
    renderHint();
  },
});
/** A song's file, from the agent this page talks to. The token goes in the URL: an audio element can't send headers. */
const agentHttp = agentUrl.replace(/^ws/, "http").replace(/\/overlay\/ws$/, "");
const musicUrl = (effectId: string, trackId: string) => `${agentHttp}/overlay/music/${encodeURIComponent(effectId)}/${encodeURIComponent(trackId)}?token=${encodeURIComponent(token)}`;

// A click or a key on the page is what a browser tab waits for before it may speak or play sound.
for (const type of ["pointerdown", "keydown"])
  window.addEventListener(
    type,
    () => {
      speech.allowed();
      player.allowed();
    },
    { passive: true },
  );

const core = new OverlayCore({
  agentUrl,
  token,
  socket,
  vts: vtsClient,
  obs: obsClient,
  speech,
  player,
  musicUrl,
  game: gameClient,
  streamerbot: sbClient,
  inObs,
  onAir,
  userAgent: navigator.userAgent,
  ui: {
    connection: (state) => {
      connection = state;
      renderHint();
    },
    welcome: (info) => {
      streamerName = info.streamer.name;
      effects = info.effects;
      renderHint();
      if (info.payUrl && info.payUrl !== payUrl) {
        payUrl = info.payUrl;
        renderCue();
        renderGoals();
      }
      if (info.units) units = info.units;
    },
    alert: showAlert,
    goal: showGoal,
    caption: showCaption,
    nowPlaying: showNowPlaying,
  },
});

// Outside OBS, a hidden page (a background tab, a minimized window) can't play effects: browsers stop
// animating it, so nothing it fires would confirm. Say so, and the agent pauses taps until it is shown.
// (On 17 Dec 2026 a goal's reward timed out three times from a background tab.)
if (!inObs) {
  const visibility = () => core.setHidden(document.visibilityState === "hidden");
  document.addEventListener("visibilitychange", visibility);
  visibility();
}

// OBS tells the page when its source enters or leaves the program scene.
window.addEventListener("obsSourceActiveChanged", (ev) => {
  onAir = Boolean((ev as CustomEvent<{ active: boolean }>).detail?.active);
  core.setOnAir(onAir);
  renderHint();
});

renderHint();
if (token) core.start();
vtsClient.start();
obsClient.start();
gameClient.start();
sbClient.start();

// For the end-to-end tests and for debugging from OBS's "Interact" window.
(window as unknown as { crowdcueOverlay: unknown }).crowdcueOverlay = {
  core,
  vts: vtsClient,
  obs: obsClient,
  speech,
  player,
  game: gameClient,
  streamerbot: sbClient,
  state: () => ({ connection, onAir, payUrl, vts: vtsClient.status(), obs: obsClient.status(), speech: speech.status(), music: player.status(), game: gameClient.status(), streamerbot: sbClient.status(), caption: captionRoot.hidden ? null : (captionRoot.querySelector(".caption-text")?.textContent ?? null), playing: playingRoot.hidden ? null : (playingRoot.querySelector(".playing-title")?.textContent ?? null), counters: core.counters, goals: board.shown(Date.now()).map((g) => ({ ...goalCard(g, core.agentNow(), units), proof: cards.get(g.id)?.el.querySelector<HTMLElement>(".goal-proof")?.dataset.url ?? null })) }),
};
