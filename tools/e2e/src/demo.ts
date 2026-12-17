/**
 * The effects loop, a new viewer's first visit, and crowd goals and votes on this machine, to click
 * through by hand. Type `goal`, `vote` or `allpay` in the terminal to start one.
 *
 *   pnpm demo                           with a stand-in VTube Studio
 *   pnpm demo --real-vts                with your VTube Studio (API on ws://localhost:8001): one effect
 *                                       is made for each hotkey of the model you have loaded
 *   pnpm demo --real-vts ws://host:8001 VTube Studio on another machine
 *   pnpm demo --effects effects.json    your own effects (a JSON list, as in the agent's config)
 *   pnpm demo --verbose                 every log line of the relay and the cue agent
 *   pnpm demo:testnet [the same options] the same on the public CKB testnet, with this machine's own hub and
 *                                       streamer nodes (`pnpm testnet:init` makes them, `pnpm testnet:status`
 *                                       says what they hold)
 *
 * Needs the nodes running (`pnpm devnet:b:start`, or `pnpm testnet:start`) and the pages built (`pnpm -r build`).
 * Payments are real Fiber payments: the wallet in the browser -> hub -> streamer's node.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { ReviewItem } from "@crowdcue/agent";
import { fromHex } from "@crowdcue/fiber-rpc";
import { VtsClient } from "@crowdcue/overlay/vts";
import { GoalSpec, type GoalView, MAX_GOAL_MS, PAUSE_COPY, RELEASE_COPY } from "@crowdcue/protocol";
import { readObsSetup } from "./obs-setup.ts";
import { CKB, DEVNET, EFFECTS, ROOT, type Stack, devKeys, onChainCkb, onTestnet, socket, startStack, until } from "./stack.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string): string | undefined => {
  const next = args[args.indexOf(`--${name}`) + 1];
  return args.includes(`--${name}`) && next && !next.startsWith("--") ? next : undefined;
};
const verbose = flag("verbose");
const realVts = flag("real-vts") ? (value("real-vts") ?? "ws://localhost:8001") : undefined;
const realObs = flag("real-obs") ? (value("real-obs") ?? "ws://127.0.0.1:4455") : undefined;
/** obs-websocket's password (OBS: Tools > WebSocket Server Settings > Show Connect Info). */
const obsPassword = value("obs-password") ?? process.env.OBS_PASSWORD ?? undefined;
const effectsFile = value("effects");

const say = (text = "") => console.log(text);
const stamp = () => new Date().toISOString().slice(11, 19);
const ckb = (shannons: bigint | string) => {
  const v = BigInt(shannons);
  const frac = (v % CKB).toString().padStart(8, "0").replace(/0+$/, "");
  return `${(v / CKB).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
};
function stop(message: string): never {
  console.error(`\n${message}\n`);
  process.exit(2);
}

if (!existsSync(join(DEVNET, "deployment.json"))) stop(flag("testnet") ? "There are no testnet nodes on this machine yet. Make them first:  pnpm testnet:init" : "There is no local chain yet. Make it first:  pnpm devnet:b:init");
const testnet = onTestnet();
if (flag("testnet") && !testnet) stop("--testnet needs the testnet nodes. Run it as:  pnpm demo:testnet");
// The pay page keeps its wallet and its pinned streamer per origin, so each chain gets its own ports.
// Slime Garden, the demo's game: its page, and the Game Link port the overlay signs in on (7400 is the SDK's default).
const PORTS = testnet ? { relay: 8887, agent: 8888, vts: 8889, obs: 8890, garden: 8891, game: 7500 } : { relay: 8787, agent: 8788, vts: 8789, obs: 8790, garden: 8791, game: 7400 };
const FAUCET = "https://faucet.nervos.org";
/** On testnet, what the hub puts into its channel to the streamer's node, and what each node needs on chain to open it. */
const HUB_FUNDING = 500n * CKB;
const NEEDS = { hub: HUB_FUNDING + 101n * CKB, streamer: 101n * CKB };

for (const page of ["apps/pay/dist/index.html", "apps/overlay/dist/index.html"]) {
  if (!existsSync(join(ROOT, page))) stop(`${page} is missing. Build the pages first:  pnpm -r build`);
}
const dataDir = join(DEVNET, "demo");
mkdirSync(dataDir, { recursive: true });

// ---- Effects ------------------------------------------------------------------------------------
interface DemoEffect {
  id: string;
  name: string;
  emoji?: string;
  price: string;
  [key: string]: unknown;
}
const CHEER = EFFECTS.find((e) => e.id === "cheer")! as DemoEffect;
const SHOUT = EFFECTS.find((e) => e.id === "shout")! as DemoEffect;
const SONG = EFFECTS.find((e) => e.id === "song")! as DemoEffect;
const GAME = EFFECTS.filter((e) => e.id === "slimes" || e.id === "rain") as DemoEffect[];
const targetKind = (e: DemoEffect) => (e.target as { kind?: string } | undefined)?.kind;
const EMOJI = ["✨", "💫", "🎭", "🌟", "🎈", "💥", "🌈", "🔥", "🎀", "⚡", "🎵"];
const PRICES = [10n, 15n, 20n, 25n]; // hundredths of a CKB

interface ModelInfo {
  modelName: string | undefined;
  hotkeys: Array<{ id: string; name: string }>;
  expressions: string[];
  items: string[];
  presets: string[];
}

/**
 * Asks VTube Studio which hotkeys and expressions the loaded model has, which items are in its Items
 * folder, and which post-processing presets are saved. The first time, VTube Studio shows an "Allow" popup.
 */
async function modelHotkeys(url: string): Promise<ModelInfo> {
  const tokenFile = join(dataDir, "vts-setup-token");
  let said = "";
  const once = (text: string) => {
    if (text !== said) say(`  ${text}`);
    said = text;
  };
  return new Promise((done) => {
    const started = Date.now();
    const vts: VtsClient = new VtsClient({
      url,
      pluginName: "Crowdcue demo setup",
      pluginDeveloper: "Crowdcue",
      tokens: {
        get: () => (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() || null : null),
        set: (t) => (t === null ? rmSync(tokenFile, { force: true }) : writeFileSync(tokenFile, t, { mode: 0o600 })),
      },
      socket,
      onStatus: () => undefined,
    });
    vts.need({ expressions: true, items: true, presets: true });
    vts.start();
    let readyAt = 0;
    const timer = setInterval(() => {
      const st = vts.status();
      if (st.state === "ready" && !readyAt) readyAt = Date.now();
      // The lists come after the hotkeys; an older VTube Studio may not answer for presets, so it waits 3 s at most.
      const lists = st.expressions !== undefined && st.items !== undefined && st.presets !== undefined;
      if (st.state === "ready" && (st.modelLoaded === false || (st.hotkeys && (lists || Date.now() - readyAt > 3000)))) {
        clearInterval(timer);
        vts.stop();
        const loaded = st.modelLoaded !== false;
        done({ modelName: st.modelName, hotkeys: loaded ? (st.hotkeys ?? []) : [], expressions: loaded ? (st.expressions ?? []) : [], items: st.items ?? [], presets: st.presets ?? [] });
      } else if (st.state === "unauthenticated") {
        if (vts.hint === "api_off") once("In VTube Studio, turn on “Start API (allow plugins)” in Settings.");
        else if (vts.hint === "denied") once("VTube Studio access was denied. Allow “Crowdcue demo setup” in VTube Studio's plugin settings, or run this again.");
        else once("Click “Allow” on the “Crowdcue demo setup” popup in VTube Studio…");
      } else if (Date.now() - started > 3000) once(`Looking for VTube Studio on ${url} … (is it running, with “Start API (allow plugins)” turned on?)`);
      if (Date.now() - started > 180_000) {
        clearInterval(timer);
        vts.stop();
        stop(`VTube Studio didn't answer on ${url} within 3 minutes.\nOpen VTube Studio, then Settings > General > “Start API (allow plugins)” (port 8001), and run this again.`);
      }
    }, 200);
  });
}

/** How many of the model's hotkeys become effects; fewer when there are expressions, items or presets to show too. */
const MAX_HOTKEYS = 11;

function effectsFor(m: ModelInfo): DemoEffect[] {
  const used = new Set<string>(["cheer"]);
  const idFor = (name: string, fallback: string) => {
    let id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 26) || fallback;
    if (used.has(id)) id = `${id}-${used.size}`;
    used.add(id);
    return id;
  };
  const price = (i: number) => ((CKB * PRICES[i % PRICES.length]!) / 100n).toString();
  const expressions = m.expressions.slice(0, 3);
  const item = m.items.find((f) => /\.(png|jpe?g|gif)$/i.test(f));
  const extras = expressions.length + (item ? 1 : 0) + (m.presets.length ? 1 : 0);
  const out: DemoEffect[] = m.hotkeys.slice(0, MAX_HOTKEYS - Math.min(extras, 4)).map((h, i) => {
    const name = (h.name.trim() || `Hotkey ${i + 1}`).slice(0, 40);
    return { id: idFor(name, `hotkey-${i + 1}`), name, emoji: EMOJI[i % EMOJI.length]!, description: `Runs the “${name}” hotkey`, price: price(i), cooldownMs: 0, target: { kind: "vts.hotkey", hotkeyId: h.id } };
  });
  for (const [i, file] of expressions.entries()) {
    const name = file.replace(/\.exp3\.json$/i, "").slice(0, 34);
    out.push({ id: idFor(`face-${name}`, `face-${i + 1}`), name: `${name} face`, emoji: "🎭", description: `The “${name}” expression for 6 seconds`, price: price(i + 1), cooldownMs: 0, target: { kind: "vts.expression", expressionFile: file, durationMs: 6000 } });
  }
  if (item) {
    const name = item.replace(/\.[a-z]+$/i, "").slice(0, 30);
    out.push({ id: idFor(`throw-${name}`, "throw"), name: `Throw ${name}`, emoji: "🍅", description: `Throws “${item}” at the avatar`, price: price(0), cooldownMs: 0, target: { kind: "vts.item", fileName: item } });
  }
  if (m.presets.length) {
    out.push({ id: idFor("boss-mode", "boss"), name: "Boss mode", emoji: "👹", description: `A red tint and the “${m.presets[0]}” preset for 8 seconds`, price: ((CKB * 50n) / 100n).toString(), cooldownMs: 10_000, target: { kind: "combo", steps: [{ kind: "vts.tint", color: "#ff2a2a", durationMs: 8000 }, { kind: "vts.postprocessing", preset: m.presets[0]!, durationMs: 8000 }] } });
  }
  return [...out, SHOUT, SONG, ...GAME, CHEER];
}

let effects = EFFECTS as DemoEffect[];
if (effectsFile) {
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), effectsFile);
  if (!existsSync(path)) stop(`No effects file at ${path}`);
  try {
    effects = JSON.parse(readFileSync(path, "utf8")) as DemoEffect[];
  } catch (e) {
    stop(`${path} isn't valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  if (!Array.isArray(effects) || !effects.length) stop(`${path} must hold a JSON list of effects, like the "effects" in the agent's config.`);
} else if (realVts) {
  say(`Asking VTube Studio on ${realVts} for your model's hotkeys…`);
  const model = await modelHotkeys(realVts);
  const { modelName, hotkeys } = model;
  effects = effectsFor(model);
  if (hotkeys.length) say(`  ${modelName ?? "Your model"} has ${hotkeys.length} hotkey${hotkeys.length === 1 ? "" : "s"}: ${hotkeys.map((h) => h.name || "(unnamed)").join(", ")}`);
  else if (!model.expressions.length) say("  No model with hotkeys is loaded, so the only effect is the on-screen Cheer. Load a model and run this again to get one effect per hotkey.");
  if (model.expressions.length) say(`  Expressions: ${model.expressions.join(", ")}${model.expressions.length > 3 ? " (the first 3 become effects)" : ""}`);
  if (model.items.length) say(`  Items folder: ${model.items.length} file${model.items.length === 1 ? "" : "s"}; an image among them becomes a throw`);
  if (model.presets.length) say(`  Post-processing presets: ${model.presets.join(", ")}; “${model.presets[0]}” is used by Boss mode`);
  if (effects.filter((e) => targetKind(e) === "vts.hotkey").length < hotkeys.length) say("  (Not every hotkey became an effect. Pass --effects to choose your own.)");
}
if (realObs && !effectsFile) {
  say(`Asking OBS on ${realObs} what its live scene has…`);
  const setup = await readObsSetup(realObs, obsPassword).catch((e: unknown) => stop(e instanceof Error ? e.message : String(e)));
  // The stand-in OBS's effects give way to ones made from this OBS: its filters that are off, hidden sources, and shown media.
  const isObs = (t: { kind?: string }) => typeof t.kind === "string" && t.kind.startsWith("obs.");
  effects = effects.flatMap((e) => {
    const t = e.target as { kind?: string; steps?: Array<{ kind?: string }> };
    if (isObs(t)) return [];
    if (t.kind === "combo" && t.steps?.some(isObs)) return [{ ...e, target: { ...t, steps: t.steps.filter((x) => !isObs(x)) } }];
    return [e];
  });
  const used = new Set(effects.map((e) => e.id));
  const id = (name: string) => {
    let base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 26) || "obs";
    if (used.has(base)) base = `${base}-${used.size}`;
    used.add(base);
    return base;
  };
  const made: DemoEffect[] = [
    ...setup.filters.slice(0, 3).map((f, i) => ({ id: id(f.filterName), name: f.filterName.slice(0, 40), emoji: "🎛️", description: `Turns on the “${f.filterName}” filter on ${f.sourceName} for 5 seconds`, price: ((CKB * PRICES[i % PRICES.length]!) / 100n).toString(), cooldownMs: 0, target: { kind: "obs.filter", sourceName: f.sourceName, filterName: f.filterName, durationMs: 5000 } })),
    ...setup.hidden.slice(0, 2).map((name, i) => ({ id: id(`show-${name}`), name: `Show ${name}`.slice(0, 40), emoji: "🪄", description: `Shows “${name}” for 5 seconds`, price: ((CKB * PRICES[(i + 1) % PRICES.length]!) / 100n).toString(), cooldownMs: 0, target: { kind: "obs.source", sourceName: name, durationMs: 5000 } })),
    ...setup.media.slice(0, 2).map((name) => ({ id: id(`play-${name}`), name: `Play ${name}`.slice(0, 40), emoji: "🔊", description: `Plays “${name}” from the start`, price: ((CKB * 5n) / 100n).toString(), cooldownMs: 0, target: { kind: "obs.media", inputName: name } })),
  ];
  effects = [...effects.filter((e) => e.id !== "cheer"), ...made, ...effects.filter((e) => e.id === "cheer")];
  say(`  OBS ${setup.version}, live scene “${setup.scene}”: ${made.length ? made.map((e) => e.name).join(", ") : "nothing to make effects from (no filters that are off, hidden sources or media sources in it)"}`);
}
const byId = new Map(effects.map((e) => [e.id, e]));
const gameEffects = effects.filter((e) => targetKind(e) === "game.action");

// ---- Goals and votes: what the `goal`, `allpay` and `vote` commands start --------------------------
const DEFAULT_TARGET = CKB;
const DEFAULT_GOAL_S = 120;
/** What a goal fires when it's reached: the hat if there is one, else the first effect that moves the model. */
const rewardEffect = byId.get("hat") ?? effects.find((e) => targetKind(e) !== "overlay.alert") ?? effects[0]!;
/** A vote's options: up to three effects that move the model (the on-screen Cheer if there are fewer than two). */
const voteEffects = (() => {
  const moving = effects.filter((e) => targetKind(e) !== "overlay.alert" && e.id !== "backflip").slice(0, 3);
  return moving.length >= 2 ? moving : effects.slice(0, 3);
})();

// ---- Start --------------------------------------------------------------------------------------
const run = { fired: 0, notCharged: 0, earned: 0n };
/** Viewers' messages waiting for the streamer's approval, oldest first, as the agent last said. */
let reviewing: ReviewItem[] = [];
/** A waiting item in a few words: the message in quotes, or the song. */
const what = (m: ReviewItem) => (m.track ? `♪ ${m.track.title}${m.track.artist ? ` — ${m.track.artist}` : ""}` : `“${m.message ?? ""}”`);
const announced = new Set<string>();
// New viewers get free taps, and a funded channel where this setup has a treasury key with CKB in it
// (the local chain's has plenty; on testnet it needs a faucet claim). An empty treasury would keep them queued.
const treasuryKey = devKeys().treasury;
const treasury = !!treasuryKey && ((await onChainCkb(treasuryKey.args).catch(() => 0n)) >= 800n * CKB);
let s: Stack;
try {
  s = await startStack({
    verbose,
    pay: true,
    sponsor: true,
    treasury,
    overlay: false,
    realLimits: true,
    relayPort: PORTS.relay,
    agentPort: PORTS.agent,
    vtsPort: PORTS.vts,
    obsPort: PORTS.obs,
    gardenPort: PORTS.garden,
    gamePort: PORTS.game,
    dataDir: join(dataDir, "agent"),
    // Free taps, funded channels and each passkey's keys are counted per viewer for good, so they outlive a restart.
    relayDataDir: join(dataDir, "relay"),
    effects,
    hubFunding: HUB_FUNDING,
    ...(realVts ? { vtsUrl: realVts } : {}),
    ...(realObs ? { obsUrl: realObs, ...(obsPassword ? { obsPassword } : {}) } : {}),
    onTap: (t) => {
      const e = byId.get(t.effectId);
      const song = t.trackId ? (e?.request as { tracks?: Array<{ id: string; title: string }> } | undefined)?.tracks?.find((x) => x.id === t.trackId) : undefined;
      const label = `${e?.emoji ?? "✨"} ${e?.name ?? t.effectId}${song ? ` ♪ ${song.title}` : ""}`;
      if (t.state === "received" && verbose) say(`${stamp()}  held         ${label}`);
      else if (t.state === "settled") {
        run.fired++;
        run.earned += BigInt(e?.price ?? "0");
        say(`${stamp()}  FIRED        ${label}   +${ckb(e?.price ?? "0")} CKB to the streamer's node`);
      } else if (t.state === "released") {
        run.notCharged++;
        say(`${stamp()}  not charged  ${label}   ${t.reason ? RELEASE_COPY[t.reason] : "released"}${t.reason ? ` (${t.reason})` : ""}`);
      }
    },
    onReview: (list) => {
      reviewing = list;
      list.forEach((m, i) => {
        if (announced.has(m.hash)) return;
        announced.add(m.hash);
        const e = byId.get(m.effectId);
        say(`${stamp()}  to approve   ${e?.emoji ?? "💬"} ${m.effectName} from ${m.viewerName ?? "a viewer"}: ${what(m)}\n               approve ${i + 1}  or  skip ${i + 1}  (released ${m.track ? "unplayed" : "unread"} in ${Math.round((m.until - Date.now()) / 1000)} s otherwise)`);
      });
      for (const h of announced) if (!list.some((m) => m.hash === h)) announced.delete(h);
    },
  });
} catch (e) {
  const text = e instanceof Error ? e.message : String(e);
  if (/EADDRINUSE/.test(text)) stop(`A port this demo uses (${Object.values(PORTS).join(", ")}) is taken. Is another demo already running?`);
  // A config the agent or relay refused: say which field, not the whole report.
  const issues = (e as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues;
  if (Array.isArray(issues)) {
    const lines = issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    stop(`The effects aren't valid:\n${lines.join("\n")}\nAn id is lowercase letters, digits, "-" and "_" (at most 32); a price is a whole number of shannons, as a string.`);
  }
  stop(text);
}

const viewerKey = testnet ? devKeys().viewer : devKeys().browser2;
if (!viewerKey) stop("This setup has no test viewer key yet. Run  pnpm testnet:init  again: it adds one and keeps the nodes' keys.");
const key = viewerKey.privateKey;
const viewerHolds = testnet ? await onChainCkb(viewerKey.args).catch(() => null) : null;
const viewerFunds = !testnet
  ? "The link carries a test key that holds about 100,000 test CKB."
  : viewerHolds === null
    ? "The link carries this machine's test viewer key."
    : `The link carries this machine's test viewer key, which holds ${ckb(viewerHolds - (viewerHolds % CKB))} test CKB on chain.${viewerHolds < 400n * CKB ? `\n               That is little for a new wallet: the page shows its address, and ${FAUCET} gives 10,000 test CKB.` : ""}`;
const newViewerNext = treasury
  ? `Meanwhile Crowdcue funds the\n               wallet's channel (${testnet ? "a few minutes on testnet" : "about 15 seconds"}); then choose a spending limit and tap more.`
  : "This setup has no treasury key,\n               so after the free taps the wallet asks for CKB of its own.";
say(`
Crowdcue is running on ${testnet ? "the public CKB testnet, with this machine's own hub and streamer nodes (test CKB has no value)" : "the local test chain (the CKB here has no value)"}.

  1. Overlay   ${s.overlayUrl()}
               Add it to OBS as a Browser source (1920 x 1080), or just open it in a browser tab.
               In OBS, leave “Shutdown source when not visible” off, and tick “Control audio via OBS” to hear song requests.
               In a browser tab, click the page once: until then the browser won't let it speak or play songs.${realVts ? "\n               VTube Studio asks once to allow the plugin “Crowdcue”: click Allow." : ""}

  2. A new viewer   ${s.publicPayUrl()}
               The link the overlay's QR code shows. Open it in Chrome or Safari on this Mac and tap an effect:
               the tap makes a passkey (Touch ID or your password manager) and fires free. ${newViewerNext}
               A phone can't reach this Mac's localhost, so the QR code is for show until the relay is hosted.

  3. A viewer who brings CKB   ${s.payUrl()}#ckbKey=${key}
               ${viewerFunds}
               The wallet is kept in the browser (no passkey). Choose how much to bring, press “Open my wallet”,
               and wait for the channel (${testnet ? "about two minutes on testnet" : "about 15 seconds"}).

  4. The streamer's game   ${s.garden.url}
               Slime Garden, a small game made for this demo. Open it in a browser tab (arrow keys or WASD walk,
               P pauses) or add it to OBS as a Browser source. The overlay signs in to it with the key in the
               overlay URL${gameEffects.length ? `, and ${gameEffects.map((e) => e.name).join(" and ")} play in it` : "; none of these effects uses it"}. A game of your own can do the same
               with @crowdcue/game-link (packages/game-link).

  5. Your studio   ${s.agent.url.replace("127.0.0.1", "localhost")}/studio/
               Approve messages and song requests, start goals and votes, and watch each tap land. The first time,
               enter the setup code ${s.overlayToken} and make a passkey; after that the passkey alone signs in.
               Its OBS dock link (under “Devices and links”) goes in OBS: Docks › Custom Browser Docks.

  Tap an effect on a viewer page.${realVts ? " Your model moves; the viewer is charged only if it did." : ` The stand-in VTube Studio (${s.vtsUrl}) logs each hotkey, thrown item, tint and preset here.`}

  Effects: ${effects.map((e) => `${e.emoji ?? "✨"} ${e.name} ${ckb(e.price)}`).join("  ·  ")}

Type a command and press Enter:
${realVts ? "" : `  fail [id]     VTube Studio refuses the next hotkey (200 queue full, 203 cooldown): the viewer isn't charged
  freeze, thaw  VTube Studio stops, or resumes, answering: held taps are released after the wait
  model off|on  unload or load the model: its effects become unavailable
  menu open|closed  a VTube Studio menu is open: a thrown item is refused as busy (not charged), boss mode fires without its preset
  drop          VTube Studio quits and comes back
`}  game pause|play   pause the game, or play on: while paused it offers nothing, so its effects grey out
  game off|on   the game quits, or comes back: the overlay finds it again by itself
${realObs ? "" : `  obs off|on    OBS quits, or comes back: its effects grey out, and a filter left on is turned off when it is back
  obs scene <name>  the streamer switches scenes (Main has the horn and confetti; Jumpscare has neither)
`}  goal [CKB] [seconds] [title]     a crowd goal (default ${ckb(DEFAULT_TARGET)} CKB in ${DEFAULT_GOAL_S} s). If it's reached in time,
                                   ${rewardEffect.name} fires and the pledges are charged; if not, every pledge is released
  allpay [CKB] [seconds] [title]   the same, but the pledges are charged when time's up, reached or not
  vote [seconds] [title]           a vote between ${voteEffects.map((e) => e.name).join(", ")}: only the picked option's pledges are charged
  close, cancel                    end the open goal now, or call it off (every pledge is released)
  review        what waits for your approval: viewers' messages (Shout-out), and song requests if you set them to be reviewed
  approve [n], skip [n]            let item n go ahead (default: the oldest), or release it (not charged)
  status        what is connected, and what this run has fired
  quit          release anything held and stop (Ctrl+C does the same)
`);

if (!realVts) {
  s.vts.onTrigger = (t) => say(`${stamp()}  VTube Studio ran the hotkey “${t.name}”`);
  s.vts.onAction = (a) => {
    if (a.type === "item.load") say(`${stamp()}  VTube Studio threw “${a.fileName}” at the avatar`);
    else if (a.type === "item.unload") say(`${stamp()}  VTube Studio cleared “${a.fileName}” away`);
    else if (a.type === "expression") say(`${stamp()}  VTube Studio turned the “${a.file}” expression ${a.active ? "on" : "off"}`);
    else if (a.type === "tint") say(`${stamp()}  VTube Studio tinted the avatar rgba(${a.rgba.join(", ")})`);
    else if (a.type === "postprocessing") say(`${stamp()}  VTube Studio post-processing ${a.on ? `on: “${a.preset ?? "custom"}”` : "off"}`);
  };
}
if (!realObs) {
  s.obs.onAction = (a) => {
    if (a.type === "filter") say(`${stamp()}  OBS turned the “${a.filter}” filter on ${a.source} ${a.enabled ? "on" : "off"}`);
    else if (a.type === "item") say(`${stamp()}  OBS ${a.enabled ? "showed" : "hid"} “${a.source}” in ${a.scene}`);
    else if (a.type === "scene") say(`${stamp()}  OBS cut to the “${a.scene}” scene`);
    else say(`${stamp()}  OBS played “${a.input}” from the start`);
  };
}

// ---- Testnet: the hub's channel to the streamer's node ------------------------------------------
/** Every tap travels over this channel. On the local chain it opens in seconds; on testnet it needs funded nodes and a few blocks. */
const OPENING: Record<string, string> = {
  NegotiatingFunding: "the two nodes are agreeing on the channel",
  CollaboratingFundingTx: "the two nodes are building the funding transaction",
  SigningCommitment: "the two nodes are signing",
  AwaitingTxSignatures: "the funding transaction is signed and sent; waiting for the chain to confirm it",
  AwaitingChannelReady: "the chain confirmed it; the two nodes are finishing",
};
const routeReady = async () => (await s.H.rpc.listChannels({ pubkey: s.S.pubkey })).some((c) => c.state.state_name === "ChannelReady");
async function openRoute(): Promise<void> {
  if (await routeReady()) return say(`${stamp()}  The hub's channel to the streamer's node is ready.`);
  const keys = devKeys();
  let asked = false;
  await until(
    "the hub's and the streamer's test CKB",
    async () => {
      if (await routeReady()) return true;
      const short: string[] = [];
      for (const role of ["hub", "streamer"] as const) {
        const have = await onChainCkb(keys[role]!.args).catch(() => null);
        if (have !== null && have < NEEDS[role]) short.push(`  the ${role}'s node holds ${ckb(have)} CKB and needs ${ckb(NEEDS[role])}:\n    ${keys[role]!.address ?? `lock args ${keys[role]!.args}`}`);
      }
      if (short.length && !asked) say(`${stamp()}  Before taps can work, the nodes need test CKB. Paste each address into ${FAUCET} and claim 10,000:\n${short.join("\n")}\n          Waiting for it to arrive…`);
      asked ||= short.length > 0;
      return !short.length;
    },
    24 * 3_600_000,
    10_000,
  );
  const started = Date.now();
  say(`${stamp()}  The hub is opening its channel to the streamer's node. On testnet that takes a minute or two, once;\n          until then the viewer page says the stream is getting ready. The overlay and VTube Studio can be set up meanwhile.`);
  let last = "";
  await until(
    "the hub's channel to the streamer's node",
    async () => {
      if (await routeReady()) return true;
      const pending = (await s.H.rpc.listChannels({ pubkey: s.S.pubkey, only_pending: true })).filter((c) => c.state.state_name !== "Closed");
      const now = pending.map((c) => OPENING[c.state.state_name] ?? c.state.state_name).join(", ") || "waiting for the streamer's node to connect to the hub";
      if (now !== last) say(`${stamp()}  … ${now}`);
      last = now;
      return false;
    },
    20 * 60_000,
    2_000,
  );
  say(`${stamp()}  The hub's channel to the streamer's node is ready (${Math.round((Date.now() - started) / 1000)} s). Taps work now.`);
}
if (testnet) void openRoute().catch((e) => say(`${stamp()}  ${e instanceof Error ? e.message : e}. See  pnpm testnet:status  and the nodes' logs in ${join(DEVNET, "logs")}.`));

// ---- Commands -----------------------------------------------------------------------------------
async function status(): Promise<void> {
  const o = s.agent.overlay();
  const stream = s.agent.engine.status();
  const engine = s.agent.engine.stats();
  say(`  overlay       ${o.connected ? `connected, ${o.onAir === true ? "on air" : o.onAir === false ? "off air" : "not in OBS (counts as on air)"}` : "not connected: open the overlay URL"}`);
  say(`  VTube Studio  ${o.vts ? `${o.vts.state}${o.vts.modelName ? ` · ${o.vts.modelName}` : ""}${o.vts.modelLoaded === false ? " · no model loaded" : ""}` : "unknown until the overlay connects"}`);
  if (o.obs) say(`  OBS           ${o.obs.state}${o.obs.version ? ` · ${o.obs.version}` : ""}${o.obs.scene ? ` · live scene “${o.obs.scene}”` : ""}${o.obs.missing?.length ? ` · ${o.obs.missing.length} effect step(s) name things OBS doesn't have` : ""}`);
  const g = o.game;
  say(`  game          ${!g ? "unknown until the overlay connects" : g.state === "ready" ? `ready · ${g.game ?? "the game"} · ${g.actions?.length ?? 0} action${g.actions?.length === 1 ? "" : "s"} on offer${s.garden.state().paused ? " (paused)" : ""}` : g.state === "unauthenticated" ? "refused the overlay's key" : g.state}`);
  say(`  stream        ${stream.paused ? `paused: ${PAUSE_COPY[stream.paused]}` : "taking effects"}${stream.unavailable.length ? ` · unavailable: ${stream.unavailable.join(", ")}` : ""}`);
  say(`  this run      ${run.fired} fired (${ckb(run.earned)} CKB to the streamer), ${run.notCharged} not charged, ${engine.firing + engine.queued} in flight`);
  const channels = (await s.S.rpc.listChannels({ pubkey: s.H.pubkey })).filter((c) => c.state.state_name === "ChannelReady");
  say(`  streamer node ${ckb(channels.reduce((a, c) => a + fromHex(c.local_balance), 0n))} CKB received over its channel from the hub, in all`);
}

/** "1.5" -> shannons. */
const shannons = (text: string): bigint => {
  const [whole = "0", frac = ""] = text.split(".");
  return BigInt(whole) * CKB + BigInt(frac.padEnd(8, "0").slice(0, 8));
};
const PLEDGES = { minPledge: (CKB / 20n).toString(), maxPledge: (2n * CKB).toString(), suggested: [CKB / 10n, CKB / 4n, CKB / 2n, CKB].map(String) };
/** Goals this run started, with the last line said about each. */
const followed = new Map<string, string>();

function startGoal(kind: "goal" | "allpay" | "vote", words: string[]): void {
  const numbers: string[] = [];
  while (words.length && /^\d+(\.\d{1,8})?$/.test(words[0]!) && numbers.length < (kind === "vote" ? 1 : 2)) numbers.push(words.shift()!);
  const title = words.join(" ").slice(0, 80);
  const [targetText, secondsText] = kind === "vote" ? [undefined, numbers[0]] : numbers;
  const durationMs = Math.round(Number(secondsText ?? DEFAULT_GOAL_S) * 1000);
  if (!(durationMs >= 10_000 && durationMs <= MAX_GOAL_MS)) return say(`  a goal runs 10 to ${MAX_GOAL_MS / 1000} seconds (30 minutes)`);
  const raw =
    kind === "vote"
      ? { kind: "vote", title: title || "Which one next?", options: voteEffects.map((e) => ({ id: e.id, label: e.name.slice(0, 40), ...(e.emoji ? { emoji: e.emoji } : {}), effectId: e.id })), durationMs, ...PLEDGES }
      : { kind: "goal", mode: kind === "allpay" ? "all_pay" : "refundable", title: title || rewardEffect.name, target: (targetText ? shannons(targetText) : DEFAULT_TARGET).toString(), options: [{ id: "go", label: (title || rewardEffect.name).slice(0, 40) }], rewardEffectId: rewardEffect.id, durationMs, ...PLEDGES };
  const spec = GoalSpec.safeParse(raw);
  if (!spec.success) return say(`  ${spec.error.issues.map((i) => i.message).join("; ")}`);
  try {
    const g = s.agent.goals.start(spec.data);
    followed.set(g.id, "");
    const what = kind === "vote" ? `vote “${spec.data.title}” between ${voteEffects.map((e) => e.name).join(", ")}` : `${kind === "allpay" ? "all-pay goal" : "goal"} “${spec.data.title}”: ${ckb(spec.data.target!)} CKB`;
    say(`  ok: ${what}, for ${Math.round(durationMs / 1000)} s. It shows on the overlay and the viewer pages; pledge from a viewer page.`);
  } catch (e) {
    say(`  ${e instanceof Error ? e.message : e}`);
  }
}

function endGoal(how: "close" | "cancel", id?: string): void {
  const open = s.agent.goals.views().filter((g) => g.phase === "open" && (!id || g.id === id));
  const g = open.sort((a, b) => b.startedAt - a.startedAt)[0];
  if (!g) return say("  no goal is open");
  void (how === "close" ? s.agent.goals.closeNow(g.id) : s.agent.goals.cancelGoal(g.id));
  say(`  ok: ${how === "close" ? "closing" : "cancelling"} “${g.title}”`);
}

/** One line per change in a goal this run started: pledges coming in, then how it ended. */
function goalLine(g: GoalView): string {
  const sum = g.options.reduce((a, o) => a + BigInt(o.total), 0n);
  const n = g.options.reduce((a, o) => a + o.pledges, 0);
  const pledges = `${n} pledge${n === 1 ? "" : "s"}`;
  const charged = ckb(g.charged ?? "0");
  if (g.phase === "open") return g.kind === "goal" ? `${g.title}: ${ckb(sum)} of ${ckb(g.target ?? "0")} CKB, ${pledges}` : `${g.title}: ${g.options.map((o) => `${o.label} ${ckb(o.total)}`).join(" · ")} (${pledges})`;
  if (g.phase === "closing") return `${g.title}: time's up, deciding on ${pledges}…`;
  if (g.result === "cancelled") return `${g.title}: cancelled, every pledge released`;
  if (g.kind === "vote") {
    const picked = g.options.find((o) => o.id === g.winner);
    return g.result === "hit" && picked ? `${g.title}: ${picked.label} picked, ${charged} CKB charged; the other pledges released` : `${g.title}: no option reached the minimum, every pledge released`;
  }
  if (g.result === "hit") return BigInt(g.charged ?? "0") > 0n || n === 0 ? `${g.title}: REACHED, ${g.reward?.name ?? "the reward"} fired, ${charged} CKB charged` : `${g.title}: reached, but ${g.reward?.name ?? "the reward"} couldn't fire, so every pledge was released`;
  return g.mode === "all_pay" ? `${g.title}: missed, ${charged} CKB charged anyway (all-pay)` : `${g.title}: missed, every pledge released`;
}
setInterval(() => {
  for (const g of s.agent.goals.views()) {
    const last = followed.get(g.id);
    if (last === undefined) continue;
    const line = goalLine(g);
    if (line === last) continue;
    say(`${stamp()}  goal         ${line}`);
    if (g.phase === "ended") followed.delete(g.id);
    else followed.set(g.id, line);
  }
}, 500).unref();

let stopping = false;
async function quit(): Promise<void> {
  if (stopping) return;
  stopping = true;
  say("\nStopping: releasing anything still held…");
  await s.stop().catch((e) => console.error(e instanceof Error ? e.message : e));
  say(`Done. This run: ${run.fired} fired, ${run.notCharged} not charged.`);
  process.exit(0);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const words = line.trim().split(/\s+/).filter(Boolean);
  const cmd = words.shift()?.toLowerCase();
  const arg = words[0]?.toLowerCase();
  if (!cmd) return;
  if (cmd === "quit" || cmd === "exit") return void quit();
  if (cmd === "status") return void status().catch((e) => say(`  ${e instanceof Error ? e.message : e}`));
  if (cmd === "goal" || cmd === "allpay" || cmd === "vote") return startGoal(cmd, words);
  if (cmd === "close" || cmd === "cancel") return endGoal(cmd, arg);
  if (cmd === "review") {
    if (!reviewing.length) return say("  nothing is waiting for you");
    return reviewing.forEach((m, i) => say(`  ${i + 1}. ${m.effectName} from ${m.viewerName ?? "a viewer"}: ${what(m)}  (released in ${Math.max(0, Math.round((m.until - Date.now()) / 1000))} s)`));
  }
  if (cmd === "approve" || cmd === "skip") {
    const n = arg === undefined ? 1 : Number(arg);
    const m = Number.isInteger(n) && n >= 1 ? reviewing[n - 1] : undefined;
    if (!m) return say(reviewing.length ? `  there is no item ${arg}; type review to see the ${reviewing.length} waiting` : "  nothing is waiting for you");
    return void s.review[cmd](m.hash).then(
      (status) => say(status === 200 ? (cmd === "approve" ? `  ok: ${what(m)} will ${m.track ? "play" : "be read"} when its turn comes` : `  ok: skipped ${what(m)}, the viewer isn't charged`) : "  that one was already decided"),
      (e: unknown) => say(`  ${e instanceof Error ? e.message : e}`),
    );
  }
  if (cmd === "game") {
    if (arg === "pause" || arg === "play") {
      s.garden.pause(arg === "pause");
      return say(arg === "pause" ? "  ok: the game is paused: it offers nothing, so its effects grey out" : "  ok: the game plays on and offers its actions again");
    }
    if (arg === "off") return void s.garden.closeLink().then(() => say("  ok: the game quit: its effects grey out until it is back"));
    if (arg === "on") return void s.garden.openLink().then(() => say("  ok: the game is back; the overlay finds it within a few seconds"));
    return say("  game pause, game play, game off, game on");
  }
  if (cmd === "obs" && !realObs) {
    if (arg === "off" || arg === "on") {
      s.obs.down = arg === "off";
      if (arg === "off") s.obs.dropClients();
      return say(arg === "off" ? "  ok: OBS quit: its effects grey out until it is back" : "  ok: OBS is back; the overlay reconnects within a few seconds");
    }
    if (arg === "scene" && words.length > 1) {
      const name = words.slice(1).join(" ");
      const scene = s.obs.scenes.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!scene) return say(`  no scene “${name}”; the stand-in OBS has ${s.obs.scenes.map((x) => x.name).join(", ")}`);
      s.obs.setScene(scene.name);
      return say(`  ok: the live scene is “${scene.name}”`);
    }
    return say("  obs off, obs on, obs scene <name>");
  }
  if (realVts) return say(`  commands: goal, allpay, vote, close, cancel, review, approve [n], skip [n], status, quit, game pause|play, game off|on${realObs ? "" : ", obs off|on, obs scene <name>"}`);
  if (cmd === "fail") {
    s.vts.failNext.push(Number(arg ?? 200) || 200);
    say(`  ok: the next hotkey is refused with error ${Number(arg ?? 200) || 200}`);
  } else if (cmd === "freeze" || cmd === "thaw") {
    s.vts.silent = cmd === "freeze";
    say(cmd === "freeze" ? "  ok: VTube Studio stopped answering" : "  ok: VTube Studio answers again");
  } else if (cmd === "model" && (arg === "on" || arg === "off")) {
    s.vts.modelLoaded = arg === "on";
    say(`  ok: the model is ${arg === "on" ? "loaded" : "unloaded"} (the overlay notices within a few seconds)`);
  } else if (cmd === "menu" && (arg === "open" || arg === "closed" || arg === "close")) {
    s.vts.menuOpen = arg === "open";
    say(arg === "open" ? "  ok: a VTube Studio menu is open: a thrown item is refused as busy and not charged; boss mode fires without its preset" : "  ok: the VTube Studio menu is closed");
  } else if (cmd === "drop") {
    s.vts.dropClients();
    say("  ok: VTube Studio dropped its connections; the overlay reconnects by itself");
  } else say(`  commands: fail [id], freeze, thaw, model off, model on, menu open, menu closed, drop, game pause|play, game off|on,${realObs ? "" : " obs off|on, obs scene <name>,"} goal, allpay, vote, close, cancel, review, approve [n], skip [n], status, quit`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void quit());
