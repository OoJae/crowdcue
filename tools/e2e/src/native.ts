/**
 * M1, the effects loop, end to end on the local devnet with a native viewer node.
 *
 *   pnpm e2e:native            (devnet B must be running: pnpm devnet:b:start)
 *
 * Starts from whatever the devnet has (a fresh one has no peers and no channels) and checks, with
 * real Fiber payments, that a viewer is charged exactly when an effect fired, and never otherwise.
 * Writes docs/m1/native-e2e.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fromHex, heldTlcs, liveTlcs } from "@crowdcue/fiber-rpc";
import type { StreamerInfo } from "@crowdcue/protocol";
import { RelayClient, RelayError, type TapRecord, Viewer, hubChannel, memoryStore, messageText, openHubChannel, verifyReceipt, whyText } from "@crowdcue/viewer";
import { CKB, EFFECTS, ROOT, type Stack, settledBalance, startStack, stats, until } from "./stack.ts";
import { DEMO_TRACKS } from "./tracks.ts";

const verbose = process.argv.includes("--verbose");
/** Taps sent at once in the burst. Fewer than the 20 payments a viewer's channel carries at a time. */
const BURST = Number(process.env.BURST ?? 16);
/** Taps sent at once in the overload: more than one viewer's channel carries, and more than the stream fires in time. */
const OVERLOAD = Number(process.env.OVERLOAD ?? 30);

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  checks.push({ name, ok, ...(detail !== undefined ? { detail: typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n         ${checks.at(-1)!.detail}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);
const ckb = (shannons: bigint) => `${Number(shannons) / 1e8} CKB`;

const t0 = Date.now();
/** Messages read aloud: Shout-out with an 8 s review window here, so a run sees one time out; Ask is read without review. */
const REVIEW_MS = 8000;
const effects = [
  ...EFFECTS.map((e) => (e.id === "shout" ? { ...e, message: { maxChars: 150, review: true, reviewMs: REVIEW_MS } } : e)),
  { id: "ask", name: "Ask", emoji: "💬", description: "A question, read out without review", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "overlay.tts" }, message: { maxChars: 100, review: false } },
  // Song requests the streamer approves first (Song request itself plays without review).
  { id: "dj", name: "DJ pick", emoji: "🎧", description: "A song the streamer approves first", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "overlay.track" }, request: { review: true, reviewMs: REVIEW_MS, tracks: DEMO_TRACKS } },
];
const s: Stack = await startStack({ verbose, effects, agentMessages: { blocked: ["badword"] } });
const { V, H, S } = s;
const relay = new RelayClient(s.relay.url);
const store = memoryStore();
const viewer = new Viewer({ rpc: V.rpc, relay, store });
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), nodes: { viewer: V.pubkey, hub: H.pubkey, streamer: S.pubkey } };

let info!: StreamerInfo;
const refresh = async () => (info = (await viewer.streamer(s.slug)).info);
const effect = (id: string) => info.effects.find((e) => e.id === id)!;
const price = (id: string) => BigInt(effect(id).price);
const fee = (amount: bigint) => (amount * 5n + 99n) / 100n;
const tap = (id: string) => viewer.tap(info, id);
/** A tap with a message, keeping each update the viewer's page would show. */
const say = (id: string, message: string, seen: TapRecord[] = []) => viewer.tap(info, id, (t) => void seen.push({ ...t }), { message });
/** A song request, the same way. */
const request = (id: string, trackId: string, seen: TapRecord[] = []) => viewer.tap(info, id, (t) => void seen.push({ ...t }), { trackId });
const vBal = () => settledBalance(V.rpc, H.pubkey);
const sBal = () => settledBalance(S.rpc, H.pubkey);
/** Why a tap ended the way it did, as one word for counting. */
const outcome = (t: TapRecord): string => {
  if (!t.why) return t.phase;
  if (t.why.kind === "released") return `released:${t.why.reason ?? "unknown"}`;
  if (t.why.kind === "refused") return `refused:${t.why.paused ?? t.why.error}`;
  return t.why.kind;
};
const tally = (keys: Array<string | number>) => keys.reduce<Record<string, number>>((acc, k) => ((acc[k] = (acc[k] ?? 0) + 1), acc), {});
const pausedIs = (want: string | null) => until(`streamer paused=${want}`, async () => (await refresh()).paused === want, 30_000);

try {
  // ---- 1. From nothing to a streamer that takes taps -------------------------------------------
  step("1. Setup: hub opens its channel to the streamer, the viewer opens one to the hub");
  const setupStart = Date.now();
  await until("the streamer's node to dial the hub", async () => (await H.rpc.listPeers()).some((p) => p.pubkey === S.pubkey), 30_000);
  check("the streamer's node dialled the hub by itself", true);
  await until("the hub's channel to the streamer", async () => (await H.rpc.listChannels({ pubkey: S.pubkey })).some((c) => c.state.state_name === "ChannelReady"), 180_000, 500);
  const hs = (await H.rpc.listChannels({ pubkey: S.pubkey })).find((c) => c.state.state_name === "ChannelReady")!;
  check("the hub's channel to the streamer is private, one-way and charges 5%", !hs.is_public && hs.is_one_way && fromHex(hs.tlc_fee_proportional_millionths) === 50_000n, { is_public: hs.is_public, is_one_way: hs.is_one_way, fee: hs.tlc_fee_proportional_millionths });
  result.hubToStreamerReadyMs = Date.now() - setupStart;

  // The viewer's node must reach the hub. A browser node has the hub as its bootnode; this native one dials it.
  if (!(await V.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) await V.rpc.connectPeer({ address: H.address });
  const before = await hubChannel(V.rpc, H.pubkey);
  const openStart = Date.now();
  const steps: string[] = [];
  await openHubChannel(V.rpc, relay, (await relay.registerViewer(V.pubkey)).hub, { fundingAmount: 1000n * CKB, onStep: (st) => void steps.push(st) });
  check(before.state === "ready" ? "the viewer already had a channel to the hub" : "the relay accepted the viewer's channel after it registered", true, steps);
  result.viewerChannelReadyMs = Date.now() - openStart;

  await until("the streamer to take taps", async () => (await refresh()).paused === null, 60_000);
  check("the streamer page shows live, with the hub's fee", info.paused === null && info.hubFeeMillionths === 50_000 && info.nodePubkey === S.pubkey);
  check("an effect whose hotkey the model lacks is shown as unavailable", effect("backflip").available === false && effect("wave").available === true, info.effects.map((e) => [e.id, e.available]));
  result.setupMs = Date.now() - setupStart;

  // ---- 2. A tap fires and is charged -----------------------------------------------------------
  step("2. A tap moves the avatar and is charged");
  {
    const [v0, s0] = [await vBal(), await sBal()];
    const fired0 = s.vts.triggered.length;
    const done = await tap("wave");
    check("the tap ended fired", done.phase === "fired", done);
    await until("VTube Studio to run the hotkey", () => s.vts.triggered.length === fired0 + 1, 5000);
    check("VTube Studio ran the Wave hotkey once", s.vts.triggered.length === fired0 + 1 && s.vts.triggered.at(-1)!.name === "Wave");
    check("the overlay showed the alert", s.overlay!.alerts.at(-1)?.id === done.hash);
    check("the receipt is the invoice's preimage", !!done.preimage && (await verifyReceipt(done.hash!, done.preimage)));
    const [v1, s1] = [await vBal(), await sBal()];
    check("the viewer paid the price plus the 5% fee, to the shannon", v0 - v1 === price("wave") + fee(price("wave")), { paid: ckb(v0 - v1), expected: ckb(price("wave") + fee(price("wave"))) });
    check("the streamer received exactly the price", s1 - s0 === price("wave"), { received: ckb(s1 - s0) });
    check("the relay reports the tap as fired", (await relay.tapStatus(done.hash!)).state === "fired");
    result.firstTapMs = done.endedAt! - done.startedAt;
  }

  // ---- 3. VTube Studio refuses: not charged ----------------------------------------------------
  step("3. A forced VTube Studio failure gives \"not charged\"");
  for (const [errorID, reason] of [
    [200, "vts_queue_full"],
    [203, "vts_cooldown"],
    [206, "vts_error"],
  ] as const) {
    const v0 = await vBal();
    const fired0 = s.vts.triggered.length;
    s.vts.failNext.push(errorID);
    const done = await tap("wave");
    check(`error ${errorID}: the tap ended not charged, reason ${reason}`, done.phase === "not_charged" && done.why?.kind === "released" && done.why.reason === reason, done.why);
    check(`error ${errorID}: the viewer's balance is unchanged`, (await vBal()) === v0);
    check(`error ${errorID}: nothing fired and there is no receipt`, s.vts.triggered.length === fired0 && !done.preimage);
  }
  {
    // VTube Studio frozen: the overlay gives up before the agent's own timer and says so.
    const v0 = await vBal();
    s.vts.silent = true;
    const done = await tap("wave");
    s.vts.silent = false;
    check("VTube Studio frozen: not charged", done.phase === "not_charged" && done.why?.kind === "released", done.why);
    check("VTube Studio frozen: the viewer's balance is unchanged", (await vBal()) === v0);
    result.frozenVtsReleaseMs = done.endedAt! - done.startedAt;
    // The overlay drops a VTube Studio that stops answering and reconnects.
    await pausedIs(null);
  }

  // ---- 4. Other effect kinds and the relay's refusals ------------------------------------------
  step("4. Alert-only effect, cooldown, unavailable effect");
  {
    const fired0 = s.vts.triggered.length;
    const done = await tap("cheer");
    check("an alert-only effect fires without VTube Studio", done.phase === "fired" && s.vts.triggered.length === fired0 && s.overlay!.alerts.at(-1)?.alert !== false);
    const v0 = await vBal();
    const hat = await tap("hat");
    const again = await tap("hat");
    check("an effect with a cooldown fires once…", hat.phase === "fired", hat);
    check("…and a second tap inside the cooldown is refused before any money moves", again.phase === "not_charged" && again.why?.kind === "refused" && again.why.error === "cooldown" && !again.hash, again.why);
    const unavailable = await tap("backflip");
    check("an unavailable effect is refused", unavailable.phase === "not_charged" && unavailable.why?.kind === "refused" && unavailable.why.error === "unavailable", unavailable.why);
    check("only the fired hat was charged", v0 - (await vBal()) === price("hat") + fee(price("hat")));
    await new Promise((r) => setTimeout(r, 3100));
    const later = await tap("hat");
    check("after the cooldown the effect fires again", later.phase === "fired", later.why);
  }

  // ---- 4b. Items and combos ---------------------------------------------------------------------
  step("4b. A thrown item, a headbang, and boss mode");
  {
    const v0 = await vBal();
    const a0 = s.vts.actions.length;
    const since = () => s.vts.actions.slice(a0);
    const tomato = await tap("tomato");
    check("a tomato fires: VTube Studio loaded the item and sent it at the avatar", tomato.phase === "fired" && since().some((a) => a.type === "item.load" && a.fileName === "tomato.png") && since().some((a) => a.type === "item.move"), { phase: tomato.phase, why: tomato.why, actions: since().map((a) => a.type) });
    await until("the tomato to be cleaned up", () => s.vts.items.size === 0, 6000, 50);
    check("it knocked the avatar's head, fell away and was unloaded", since().some((a) => a.type === "inject" && a.mode === "add") && since().some((a) => a.type === "item.unload"), since().map((a) => a.type));
    const boss = await tap("boss");
    const angry = () => s.vts.expressions.find((e) => e.file === "Angry.exp3.json")!.active;
    const lastTint = () => since().filter((a) => a.type === "tint").at(-1) as { rgba: number[] } | undefined;
    const red = () => s.obs.filter("Webcam", "Red")!.enabled;
    check("boss mode fires: a red tint, the Boss preset, the angry face and OBS's red webcam filter at once", boss.phase === "fired" && s.vts.postProcessing.preset === "Boss" && s.vts.postProcessing.on && angry() && lastTint()?.rgba.join() === "255,42,42,255" && red(), { phase: boss.phase, pp: s.vts.postProcessing, angry: angry(), tint: lastTint(), red: red() });
    await until("boss mode to wear off", () => !s.vts.postProcessing.on && !angry() && lastTint()?.rgba.join() === "255,255,255,255" && !red(), 8000, 50);
    check("…and wears off by itself: tint back to white, post-processing off, the expression and the filter off", true);
    type Inject = Extract<(typeof s.vts.actions)[number], { type: "inject" }>;
    const nods = () => since().filter((a): a is Inject => a.type === "inject" && a.values.some((v) => v.id === "FaceAngleY")).map((a) => ({ mode: a.mode, y: a.values.find((v) => v.id === "FaceAngleY")!.value }));
    const bang = await tap("headbang");
    check("a headbang fires: VTube Studio took the move of the avatar's FaceAngleY, added on top of face tracking", bang.phase === "fired" && nods().length > 0 && nods().every((n) => n.mode === "add"), { phase: bang.phase, why: bang.why, nods: nods().length });
    await until("the headbang to end", () => nods().length > 5 && nods().at(-1)!.y === 0, 6000, 50);
    const ys = nods().map((n) => n.y);
    check("…it swung both ways, never past how far the streamer set, and ended back at nothing", Math.max(...ys) > 10 && Math.min(...ys) < -10 && Math.max(...ys.map(Math.abs)) <= 18, { frames: ys.length, max: Math.max(...ys), min: Math.min(...ys) });
    s.vts.menuOpen = true;
    const busy = await tap("tomato");
    s.vts.menuOpen = false;
    check("with a VTube Studio menu open the tomato isn't thrown, and isn't charged", busy.phase === "not_charged" && busy.why?.kind === "released" && busy.why.reason === "vts_busy", busy.why);
    check("only the tomato, the headbang and boss mode that fired were charged", v0 - (await vBal()) === price("tomato") + fee(price("tomato")) + price("headbang") + fee(price("headbang")) + price("boss") + fee(price("boss")));
  }

  // ---- 4c. OBS ---------------------------------------------------------------------------------
  step("4c. OBS: a filter, a source, a sound and a scene");
  {
    const v0 = await vBal();
    const o0 = s.obs.actions.length;
    const since = () => s.obs.actions.slice(o0);
    const OBS_EFFECTS = ["shake", "confetti", "horn", "jumpscare"];
    await until("the OBS effects to be available", async () => {
      await refresh();
      return OBS_EFFECTS.every((id) => effect(id).available);
    }, 15_000);
    check("the overlay signed in to OBS with its password, and every OBS effect is available", s.obs.signIns.ok >= 1 && s.obs.signIns.failed === 0, s.obs.signIns);

    const shaking = () => s.obs.filter("Webcam", "Shake")!.enabled;
    const shake = await tap("shake");
    check("Shake fires: OBS turned the webcam's Shake filter on", shake.phase === "fired" && shaking(), { phase: shake.phase, why: shake.why });
    await until("the shake to stop", () => !shaking(), 5000, 50);
    const confettiOn = () => s.obs.scene("Main")!.items.find((i) => i.sourceName === "Confetti")!.enabled;
    const confetti = await tap("confetti");
    check("Confetti fires: OBS showed the hidden Confetti source in the live scene", confetti.phase === "fired" && confettiOn(), { phase: confetti.phase, why: confetti.why });
    await until("the confetti to be hidden again", () => !confettiOn(), 5000, 50);
    const horn = await tap("horn");
    check("Horn fires once OBS reports the sound playing from the start", horn.phase === "fired" && since().some((a) => a.type === "media" && a.input === "Horn" && a.action.endsWith("RESTART")), { phase: horn.phase, why: horn.why });
    const jump = await tap("jumpscare");
    check("Jumpscare fires: OBS cut to the Jumpscare scene", jump.phase === "fired" && s.obs.program === "Jumpscare", { phase: jump.phase, program: s.obs.program });
    await until("the scene to cut back", () => s.obs.program === "Main", 5000, 50);
    check("…and cut back to the streamer's scene, with every filter and source as it was", !shaking() && !confettiOn() && !s.obs.filter("Webcam", "Red")!.enabled);

    // The streamer has Shake on themselves: the effect would show nothing, and turning it off after would undo their choice.
    s.obs.setFilter("Webcam", "Shake", true);
    const theirs = await tap("shake");
    s.obs.setFilter("Webcam", "Shake", false);
    check("with the streamer's own Shake on, the tap isn't charged, and their filter is left alone", theirs.phase === "not_charged" && theirs.why?.kind === "released" && theirs.why.reason === "obs_busy", theirs.why);

    // The streamer deletes the filter: the effect greys out within a second, and comes back with it.
    s.obs.removeFilter("Webcam", "Shake");
    await until("Shake to grey out", async () => {
      await refresh();
      return !effect("shake").available;
    }, 5000);
    const gone = await tap("shake");
    check("a deleted filter's effect greys out and is refused", gone.phase === "not_charged" && gone.why?.kind === "refused" && gone.why.error === "unavailable", gone.why);
    s.obs.addFilter("Webcam", { name: "Shake", kind: "move_value_filter", enabled: false });
    await until("Shake to come back", async () => {
      await refresh();
      return effect("shake").available;
    }, 5000);

    // OBS quits while the filter is on. OBS saves the filter on: the overlay must turn it off when OBS is back.
    const before = await tap("shake");
    s.obs.down = true;
    s.obs.dropClients();
    await new Promise((r) => setTimeout(r, 1700));
    const leftOn = shaking();
    s.obs.down = false;
    await until("the overlay to turn the filter off once OBS is back", () => !shaking(), 15_000, 50);
    check("a filter that was on when OBS dropped is turned off once OBS is back", before.phase === "fired" && leftOn, { phase: before.phase, leftOn });
    await until("the OBS effects to be available again", async () => {
      await refresh();
      return OBS_EFFECTS.every((id) => effect(id).available);
    }, 15_000);
    const charged = price("shake") * 2n + price("confetti") + price("horn") + price("jumpscare");
    const fees = fee(price("shake")) * 2n + fee(price("confetti")) + fee(price("horn")) + fee(price("jumpscare"));
    check("exactly the OBS effects that fired were charged", v0 - (await vBal()) === charged + fees, { paid: ckb(v0 - (await vBal())), expected: ckb(charged + fees) });
  }

  // ---- 4d. Messages read aloud ---------------------------------------------------------------------
  step("4d. Messages read aloud: approved, skipped, not approved in time, blocked, refused, one at a time");
  {
    const v0 = await vBal();
    const s0 = await sBal();
    const speech = () => s.overlay!.speech;
    const waitingFor = (text: string) => until(`"${text}" to wait for review`, async () => (await s.review.list()).messages.find((m) => m.message === text), 20_000, 100);
    await until("the message effects to be available", async () => {
      await refresh();
      return effect("shout").available && effect("ask").available;
    }, 15_000);
    check("the overlay reported its voices, and both message effects are available", effect("shout").message?.review === true && effect("ask").message?.review === false);

    // Approved: waits for the streamer, then is read and charged.
    const seenA: TapRecord[] = [];
    const said0 = speech().said.length;
    const pending = say("shout", "  Hello   from the native viewer!  ", seenA);
    const item = await waitingFor("Hello from the native viewer!");
    check("the message waits for the streamer's approval, cleaned, with when it is released", item.effectId === "shout" && item.until > Date.now() && item.until - item.receivedAt === REVIEW_MS, item);
    await until("the viewer's page to show it waiting", () => seenA.some((t) => t.waiting?.stage === "review"), 10_000, 50);
    const shown = seenA.findLast((t) => t.waiting?.stage === "review")!;
    check("the viewer's page says it waits for approval, with the time left", /^Waiting for the streamer to approve · \d:\d\d left$/.test(messageText(shown)), messageText(shown));
    check("nothing is read while it waits, and the payment is held", speech().said.length === said0 && (await relay.tapStatus(item.hash)).state === "waiting");
    const approveStatus = await s.review.approve(item.hash);
    const approved = await pending;
    check("approved: read aloud, then fired and charged", approveStatus === 200 && approved.phase === "fired" && speech().said.at(-1)?.text === "Hello from the native viewer!", { status: approveStatus, phase: approved.phase, why: approved.why });
    check("the overlay showed it as a caption, and the receipt is valid", s.overlay!.captions.some((c) => c.id === approved.hash && c.text === "Hello from the native viewer!") && (await verifyReceipt(approved.hash!, approved.preimage ?? "")));
    check("the viewer's page then says it was read on stream", messageText(approved) === "Read on stream");
    await until("the reading to end", () => speech().said.at(-1)?.endedAt !== undefined, 10_000, 50);

    // Skipped by the streamer.
    const skipping = say("shout", "Please skip this one");
    const toSkip = await waitingFor("Please skip this one");
    const skipStatus = await s.review.skip(toSkip.hash);
    const skipped = await skipping;
    check("skipped: not read, not charged, and the viewer is told why", skipStatus === 200 && skipped.phase === "not_charged" && skipped.why?.kind === "released" && skipped.why.reason === "skipped" && whyText(skipped.why) === "The streamer skipped it", skipped.why);
    check("a message already decided can't be approved again", (await s.review.approve(toSkip.hash)) === 404);

    // Nobody approves it in time.
    const lateStart = Date.now();
    const late = await say("shout", "Nobody approves this");
    check(`not approved within ${REVIEW_MS / 1000} s: released, not charged`, late.phase === "not_charged" && late.why?.kind === "released" && late.why.reason === "review_timeout" && Date.now() - lateStart >= REVIEW_MS, { why: late.why, ms: Date.now() - lateStart });

    // A word the streamer blocked: released at once, never shown for review.
    const listed: string[] = [];
    const blocking = say("shout", "this has a BadWord in it");
    const watchList = setInterval(() => void s.review.list().then((r) => listed.push(...r.messages.map((m) => m.message ?? ""))).catch(() => undefined), 100);
    const blocked = await blocking;
    clearInterval(watchList);
    check("a blocked word: released at once, never in the review list, not charged", blocked.phase === "not_charged" && blocked.why?.kind === "released" && blocked.why.reason === "blocked" && !listed.some((m) => m.includes("BadWord")), blocked.why);

    // Links: refused before any invoice, by the page and by the relay.
    const link = await say("ask", "visit spam.com now");
    check("a link is refused on the page before the relay is asked", link.phase === "not_charged" && link.why?.kind === "refused" && link.why.error === "bad_message" && !link.hash, link.why);
    const byRelay = await relay.tap(s.slug, { effectId: "ask", viewer: V.pubkey, message: "visit spam.com now" }).then(
      () => null,
      (e: unknown) => e,
    );
    check("…and by the relay, without an invoice", byRelay instanceof RelayError && byRelay.status === 400 && byRelay.api.error === "bad_message", byRelay instanceof Error ? byRelay.message : byRelay);

    // Two at once: read one at a time, the second told its place.
    speech().readMs = 3500;
    const seenSecond: TapRecord[] = [];
    const first = say("ask", "First in line");
    await until("the first to be read", () => speech().said.at(-1)?.text === "First in line", 15_000, 20);
    const second = say("ask", "Second in line", seenSecond);
    const [one, two] = await Promise.all([first, second]);
    speech().readMs = 1200;
    const r1 = speech().said.find((x) => x.text === "First in line")!;
    const r2 = speech().said.find((x) => x.text === "Second in line")!;
    check("two messages at once: both read and charged, the second only after the first ended", one.phase === "fired" && two.phase === "fired" && r1.endedAt !== undefined && r2.at >= r1.endedAt, { one: one.phase, two: two.phase, firstEnded: r1.endedAt, secondStarted: r2.at });
    check("the second's page showed it next in line while the first was read", seenSecond.some((t) => t.waiting?.stage === "queue" && t.waiting.ahead === 1 && messageText(t) === "In line to be read · 1 ahead"), seenSecond.map((t) => t.waiting));
    await until("the reading to end", () => r2.endedAt !== undefined, 10_000, 50);

    // A voice that errors, and an overlay with no voices.
    speech().failNext = true;
    const broken = await say("ask", "this voice fails");
    check("a voice that errors: not charged", broken.phase === "not_charged" && broken.why?.kind === "released" && broken.why.reason === "tts_failed", broken.why);
    speech().setAvailable(false);
    await until("the message effects to grey out", async () => {
      await refresh();
      return !effect("shout").available && !effect("ask").available;
    }, 5000);
    const mute = await say("ask", "hello?");
    check("an overlay with no voices greys message effects out, and taps are refused", mute.phase === "not_charged" && mute.why?.kind === "refused" && mute.why.error === "unavailable" && effect("cheer").available, mute.why);
    speech().setAvailable(true);
    await until("the message effects to come back", async () => {
      await refresh();
      return effect("shout").available && effect("ask").available;
    }, 5000);

    const charged = price("shout") + price("ask") * 2n;
    const fees = fee(price("shout")) + fee(price("ask")) * 2n;
    const [v1, s1] = [await vBal(), await sBal()];
    check("exactly the three messages read were charged, to the shannon", v0 - v1 === charged + fees, { paid: ckb(v0 - v1), expected: ckb(charged + fees) });
    check("the streamer received their prices", s1 - s0 === charged, { received: ckb(s1 - s0), expected: ckb(charged) });
    result.messages = { approvedTapToFiredMs: approved.endedAt! - approved.startedAt, reviewTimeoutMs: late.endedAt! - late.startedAt, blockedMs: blocked.endedAt! - blocked.startedAt, secondWaitedMs: r2.at - (two.startedAt ?? r2.at) };
  }

  // ---- 4e. Song requests -----------------------------------------------------------------------------
  step("4e. Song requests: played, one at a time, not on the list, the file guarded, won't play, wants a click, reviewed");
  {
    const v0 = await vBal();
    const s0 = await sBal();
    const player = () => s.overlay!.player;
    const track = (id: string) => DEMO_TRACKS.find((t) => t.id === id)!;
    /** A WAV written by tracks.ts: a 44-byte header, then 16 kHz 16-bit mono. */
    const wavBytes = (id: string) => 44 + track(id).durationMs * 32;
    await until("the song effects to be available", async () => {
      await refresh();
      return effect("song").available && effect("dj").available;
    }, 15_000);
    check("the overlay reported its player; viewers see the song list, never the files", effect("song").request?.tracks.length === DEMO_TRACKS.length && effect("song").request?.tracks[0]?.title === "Sunrise" && !JSON.stringify(info).includes(".wav"), effect("song").request);

    // Played: the overlay fetched the song from the agent, started it, then the viewer was charged.
    const played0 = player().played.length;
    const one = await request("song", "sunrise");
    const p1 = player().played.at(-1);
    check("requested: the song plays, then the tap fired and was charged", one.phase === "fired" && player().played.length === played0 + 1 && !!p1?.url.includes("/overlay/music/song/sunrise?token="), { phase: one.phase, why: one.why, url: p1?.url.replace(/token=[^&]+/, "token=…") });
    check("the overlay got the whole file from the agent, and showed it as now playing", p1?.bytes === wavBytes("sunrise") && s.overlay!.playing.some((x) => x.id === one.hash && x.title === "Sunrise"), { bytes: p1?.bytes, expected: wavBytes("sunrise") });
    check("the viewer's page says it played on stream, with the song, and the receipt is valid", messageText(one) === "Played on stream" && one.track?.title === "Sunrise" && (await verifyReceipt(one.hash!, one.preimage ?? "")));
    await until("the song to end", () => p1?.endedAt !== undefined, 10_000, 50);

    // Two at once: one at a time, the second told its place.
    const seenSecond: TapRecord[] = [];
    const first = request("song", "night-drive");
    await until("the first song to start", () => player().played.at(-1)?.url.includes("/night-drive?") === true, 15_000, 20);
    const second = request("song", "tiny-loop", seenSecond);
    const [a, b] = await Promise.all([first, second]);
    const pa = player().played.find((x) => x.url.includes("/night-drive?"))!;
    const pb = player().played.find((x) => x.url.includes("/tiny-loop?"))!;
    check("two requests at once: both played and charged, the second only after the first ended", a.phase === "fired" && b.phase === "fired" && pa.endedAt !== undefined && pb.at >= pa.endedAt, { a: a.phase, b: b.phase, firstEnded: pa.endedAt, secondStarted: pb.at });
    check("the second's page showed it next in line while the first played", seenSecond.some((t) => t.waiting?.stage === "queue" && t.waiting.ahead === 1 && messageText(t) === "In line to be played · 1 ahead"), seenSecond.map((t) => t.waiting));
    await until("the second song to end", () => pb.endedAt !== undefined, 10_000, 50);

    // Not on the list: refused on the page, and by the relay, before any invoice.
    const snow = await request("song", "snow");
    check("a song not on the list is refused on the page before the relay is asked", snow.phase === "not_charged" && snow.why?.kind === "refused" && snow.why.error === "bad_track" && !snow.hash && whyText(snow.why) === "That song isn't on the streamer's list", snow.why);
    const asRelay = (trackId?: string) =>
      relay.tap(s.slug, { effectId: "song", viewer: V.pubkey, ...(trackId ? { trackId } : {}) }).then(
        () => null,
        (e: unknown) => e,
      );
    const [noSong, notListed] = [await asRelay(), await asRelay("snow")];
    check("…and by the relay, with or without a song, without an invoice", noSong instanceof RelayError && noSong.status === 400 && noSong.api.error === "bad_track" && noSong.api.message === "Pick a song first" && notListed instanceof RelayError && notListed.api.error === "bad_track", [noSong, notListed].map((e) => (e instanceof RelayError ? e.api : e)));

    // The agent serves only the streamer's songs, only to the overlay.
    const musicAt = (trackId: string, token: string | null) => `${s.agent.url}/overlay/music/song/${trackId}${token === null ? "" : `?token=${token}`}`;
    const statuses = [(await fetch(musicAt("sunrise", null))).status, (await fetch(musicAt("sunrise", "wrong"))).status, (await fetch(musicAt("snow", s.overlayToken))).status, (await fetch(`${s.agent.url}/overlay/music/song/..%2F..%2Fseed?token=${s.overlayToken}`)).status];
    check("a song's file needs the overlay's token, and only the list's songs are served", statuses[0] === 401 && statuses[1] === 401 && statuses[2] === 404 && statuses[3] === 404, statuses);
    const part = await fetch(musicAt("sunrise", s.overlayToken), { headers: { range: "bytes=0-43" } });
    const head = Buffer.from(await part.arrayBuffer());
    check("the file is served in parts, as an audio element asks for it", part.status === 206 && part.headers.get("content-range") === `bytes 0-43/${wavBytes("sunrise")}` && head.length === 44 && head.subarray(0, 4).toString() === "RIFF" && part.headers.get("content-type") === "audio/wav", { status: part.status, range: part.headers.get("content-range"), type: part.headers.get("content-type") });

    // A file that won't play, and a tab nobody clicked.
    player().failNext = true;
    const broken = await request("song", "sunrise");
    check("a song that won't play: not charged, and the viewer is told why", broken.phase === "not_charged" && broken.why?.kind === "released" && broken.why.reason === "track_failed" && whyText(broken.why) === "The song couldn't be played" && messageText(broken) === "Not played, not charged", broken.why);
    player().setAvailable(false);
    await until("the song effects to grey out", async () => {
      await refresh();
      return !effect("song").available && !effect("dj").available;
    }, 5000);
    const silent = await request("song", "sunrise");
    check("an overlay that can't play greys song requests out, and taps are refused", silent.phase === "not_charged" && silent.why?.kind === "refused" && silent.why.error === "unavailable" && effect("cheer").available && effect("ask").available, silent.why);
    player().setAvailable(true);
    await until("the song effects to come back", async () => {
      await refresh();
      return effect("song").available && effect("dj").available;
    }, 5000);

    // Reviewed: skipped, then approved.
    const waitingSong = (title: string) => until(`"${title}" to wait for review`, async () => (await s.review.list()).messages.find((m) => m.track?.title === title), 20_000, 100);
    const skipping = request("dj", "tiny-loop");
    const toSkip = await waitingSong("Tiny loop");
    check("a request to review waits in the streamer's list, as a song", toSkip.line === "music" && toSkip.effectId === "dj" && toSkip.message === undefined && toSkip.until - toSkip.receivedAt === REVIEW_MS, toSkip);
    const skipStatus = await s.review.skip(toSkip.hash);
    const skippedSong = await skipping;
    check("skipped: not played, not charged", skipStatus === 200 && skippedSong.phase === "not_charged" && skippedSong.why?.kind === "released" && skippedSong.why.reason === "skipped" && whyText(skippedSong.why) === "The streamer skipped it", skippedSong.why);
    const plays0 = player().played.length;
    const approving = request("dj", "tiny-loop");
    const toPlay = await waitingSong("Tiny loop");
    check("nothing plays while it waits for review", player().played.length === plays0);
    const approveStatus = await s.review.approve(toPlay.hash);
    const approvedSong = await approving;
    check("approved: played, then charged", approveStatus === 200 && approvedSong.phase === "fired" && player().played.length === plays0 + 1, { status: approveStatus, phase: approvedSong.phase, why: approvedSong.why });
    await until("the approved song to end", () => player().played.at(-1)?.endedAt !== undefined, 10_000, 50);

    const charged = price("song") * 3n + price("dj");
    const fees = fee(price("song")) * 3n + fee(price("dj"));
    const [v1, s1] = [await vBal(), await sBal()];
    check("exactly the four songs played were charged, to the shannon", v0 - v1 === charged + fees, { paid: ckb(v0 - v1), expected: ckb(charged + fees) });
    check("the streamer received their prices", s1 - s0 === charged, { received: ckb(s1 - s0), expected: ckb(charged) });
    result.songs = { tapToFiredMs: one.endedAt! - one.startedAt, secondWaitedMs: pb.at - (b.startedAt ?? pb.at) };
  }

  // ---- 4f. The streamer's game ------------------------------------------------------------------------
  step("4f. The streamer's game: an action it does, one it's too busy for, paused, and a game that quits");
  {
    const v0 = await vBal();
    const s0 = await sBal();
    const garden = s.garden;
    const gameReady = (want: boolean) =>
      until(`the game effects to be ${want ? "available" : "greyed out"}`, async () => {
        await refresh();
        return effect("slimes").available === want && effect("rain").available === want;
      }, 15_000);
    await gameReady(true);
    const status = s.overlay!.game!.status();
    check("the overlay signed in to the game with its key; the game effects are available", status.state === "ready" && status.game === "Slime Garden" && garden.link.connected === 1, status);

    const sent0 = garden.state().sent.slimes;
    const slime = await tap("slimes");
    check("Slime drop: the game dropped three slimes, then the tap fired and was charged", slime.phase === "fired" && garden.state().sent.slimes === sent0 + 3, { phase: slime.phase, why: slime.why, sent: garden.state().sent });
    check("the game was told the action, its params, the effect and the tap's id", JSON.stringify(garden.link.runs.at(-1)) === JSON.stringify({ id: slime.hash, action: "spawn-slime", params: { count: 3 }, effect: "Slime drop", ok: true }), garden.link.runs.at(-1));

    const rain = await tap("rain");
    const again = await tap("rain");
    check("Garden rain fired; a second one while it rains: the game is busy, not charged", rain.phase === "fired" && again.phase === "not_charged" && again.why?.kind === "released" && again.why.reason === "game_busy" && whyText(again.why) === "The streamer's game is busy right now", { first: rain.phase, second: again.why });

    garden.pause(true);
    await gameReady(false);
    const paused = await tap("slimes");
    check("a paused game offers nothing: its effects grey out and taps are refused, other effects still fire", paused.phase === "not_charged" && paused.why?.kind === "refused" && paused.why.error === "unavailable" && effect("cheer").available, paused.why);
    garden.pause(false);
    await gameReady(true);

    await garden.closeLink();
    await gameReady(false);
    check("a game that quits: its effects grey out", s.overlay!.game!.status().state !== "ready");
    await garden.openLink();
    await gameReady(true);
    const back = await tap("slimes");
    check("the overlay finds the game again by itself, and its effects fire", back.phase === "fired" && garden.state().sent.slimes === sent0 + 6, { phase: back.phase, why: back.why });

    const charged = price("slimes") * 2n + price("rain");
    const fees = fee(price("slimes")) * 2n + fee(price("rain"));
    const [v1, s1] = [await vBal(), await sBal()];
    check("exactly the three actions the game did were charged, to the shannon", v0 - v1 === charged + fees, { paid: ckb(v0 - v1), expected: ckb(charged + fees) });
    check("the streamer received their prices", s1 - s0 === charged, { received: ckb(s1 - s0), expected: ckb(charged) });
    result.game = { tapToFiredMs: slime.endedAt! - slime.startedAt, busyMs: again.endedAt! - again.startedAt };
  }

  // ---- 5. Off air, overlay gone -----------------------------------------------------------------
  step("5. The stream pauses when the overlay is off air or gone");
  {
    const v0 = await vBal();
    s.overlay!.core.setOnAir(false);
    await pausedIs("off_air");
    const off = await tap("wave");
    check("off air: taps are refused with the reason", off.phase === "not_charged" && off.why?.kind === "refused" && off.why.paused === "off_air", off.why);
    s.overlay!.core.setOnAir(true);
    await pausedIs(null);

    s.stopOverlay();
    await pausedIs("no_overlay");
    const gone = await tap("wave");
    check("overlay closed: taps are refused with the reason", gone.phase === "not_charged" && gone.why?.kind === "refused" && gone.why.paused === "no_overlay", gone.why);
    s.startOverlay();
    await pausedIs(null);
    check("the stream takes taps again once the overlay is back", (await tap("wave")).phase === "fired");
    check("the refusals cost nothing", v0 - (await vBal()) === price("wave") + fee(price("wave")));
  }

  // ---- 6. The overlay dies while a tap is held --------------------------------------------------
  step("6. The overlay disappears while money is held");
  {
    const v0 = await vBal();
    s.vts.silent = true; // the effect is "firing" and VTube Studio hasn't answered
    const pending = tap("wave");
    await until("the streamer's node to hold the payment", async () => (await S.rpc.listChannels({ pubkey: H.pubkey })).some((c) => heldTlcs(c).length > 0), 10_000, 20);
    s.stopOverlay();
    const done = await pending;
    s.vts.silent = false;
    check("the held tap is released, not charged", done.phase === "not_charged" && done.why?.kind === "released", done.why);
    check("the viewer's balance is unchanged", (await vBal()) === v0);
    s.startOverlay();
    await pausedIs(null);
  }

  // ---- 7. The agent crashes while a tap is held -------------------------------------------------
  step("7. The cue agent crashes while money is held, then restarts");
  {
    const v0 = await vBal();
    s.vts.silent = true;
    const pending = tap("wave");
    await until("the streamer's node to hold the payment", async () => (await S.rpc.listChannels({ pubkey: H.pubkey })).some((c) => heldTlcs(c).length > 0), 10_000, 20);
    // The worst moment: the effect has been sent to the overlay and no answer has come back.
    await until("the effect to be sent to the overlay", () => s.agent.engine.stats().firing === 1, 10_000, 10);
    await s.crashAgent();
    const held = (await S.rpc.listChannels({ pubkey: H.pubkey })).reduce((a, c) => a + heldTlcs(c).length, 0);
    check("with the agent down, the payment is still held on the streamer's node", held === 1, { held });
    await pausedIs("agent_offline");
    const down = await tap("wave");
    check("with the agent down, new taps are refused", down.phase === "not_charged" && down.why?.kind === "refused" && down.why.paused === "agent_offline", down.why);
    s.vts.silent = false;
    const restartAt = Date.now();
    await s.startAgentAgain();
    const done = await pending;
    check("on restart the agent releases the held tap: not charged, reason \"restart\"", done.phase === "not_charged" && done.why?.kind === "released" && done.why.reason === "restart", done.why);
    result.restartReleaseMs = Date.now() - restartAt;
    check("the viewer's balance is unchanged", (await vBal()) === v0);
    await pausedIs(null);
    check("after the restart a tap fires again", (await tap("wave")).phase === "fired");
  }

  // ---- 8. A burst --------------------------------------------------------------------------------
  step(`8. A burst of ${BURST} taps at once across four effects, one hotkey in five refused by VTube Studio`);
  {
    const [v0, s0] = [await vBal(), await sBal()];
    const fired0 = s.vts.triggered.length;
    const alerts0 = s.overlay!.alerts.length;
    const ids = Array.from({ length: BURST }, (_, i) => ["wave", "blush", "spin", "cheer"][i % 4]!);
    // Every fifth hotkey VTube Studio is asked for fails, whichever tap it happens to be. Alerts don't go to VTube Studio.
    const fails = Math.floor(ids.filter((id) => id !== "cheer").length / 5);
    const original = s.vts.failNext;
    let n = 0;
    s.vts.failNext = new Proxy(original, { get: (t, k) => (k === "shift" ? () => (++n % 5 === 0 ? 200 : undefined) : Reflect.get(t, k)) }) as number[];
    const burstStart = Date.now();
    const done: TapRecord[] = await Promise.all(ids.map((id) => tap(id)));
    s.vts.failNext = original;
    const fired = done.filter((d) => d.phase === "fired");
    const released = done.filter((d) => d.phase === "not_charged");
    check(`every tap ended: ${fired.length} fired, ${released.length} not charged`, fired.length + released.length === BURST && fired.length === BURST - fails, tally(done.map(outcome)));
    check("every tap that wasn't charged says VTube Studio's queue was full", released.every((d) => d.why?.kind === "released" && d.why.reason === "vts_queue_full"), released.map((d) => d.why));
    const hotkeysFired = fired.filter((d) => d.effectId !== "cheer").length;
    await until("VTube Studio to run every accepted hotkey", () => s.vts.triggered.length === fired0 + hotkeysFired, 15_000);
    check("VTube Studio ran one hotkey per fired hotkey tap", s.vts.triggered.length === fired0 + hotkeysFired, { ran: s.vts.triggered.length - fired0, fired: hotkeysFired });
    const shown = s.overlay!.alerts.slice(alerts0).map((a) => a.id);
    check("the overlay showed each fired tap once", shown.length === new Set(shown).size && fired.every((d) => shown.includes(d.hash!)), { shown: shown.length, fired: fired.length });
    const [v1, s1] = [await vBal(), await sBal()];
    const prices = fired.reduce((a, d) => a + price(d.effectId), 0n);
    const fees = fired.reduce((a, d) => a + fee(price(d.effectId)), 0n);
    check("the viewer paid for the fired taps only, to the shannon", v0 - v1 === prices + fees, { paid: ckb(v0 - v1), expected: ckb(prices + fees) });
    check("the streamer received the fired taps' prices", s1 - s0 === prices, { received: ckb(s1 - s0), expected: ckb(prices) });
    const receipts = await Promise.all(fired.map((d) => verifyReceipt(d.hash!, d.preimage ?? "")));
    check("every fired tap has a valid receipt, every other tap has none", receipts.every(Boolean) && released.every((d) => !d.preimage));
    result.burst = { taps: BURST, fired: fired.length, notCharged: released.length, outcomes: tally(done.map(outcome)), wallMs: Date.now() - burstStart, tapToFiredMs: stats(fired.map((d) => d.endedAt! - d.startedAt)) };
  }

  // ---- 9. Overload -------------------------------------------------------------------------------
  // One viewer sends more taps at once than its channel carries (20 payments in flight) and more of
  // one hotkey than the stream sends in time (one every 250 ms, waiting 5 s at most). The relay's
  // normal limit of 6 open taps per viewer is raised for this run. Not every tap can fire; the
  // check is that each one still ends, fired and charged or not fired and not charged.
  step(`9. Overload: ${OVERLOAD} taps of one effect at once from one viewer`);
  {
    const [v0, s0] = [await vBal(), await sBal()];
    const fired0 = s.vts.triggered.length;
    const overloadStart = Date.now();
    const done: TapRecord[] = await Promise.all(Array.from({ length: OVERLOAD }, () => tap("wave")));
    const fired = done.filter((d) => d.phase === "fired");
    const released = done.filter((d) => d.phase === "not_charged");
    const outcomes = tally(done.map(outcome));
    check(`every tap ended: ${fired.length} fired, ${released.length} not charged`, fired.length + released.length === OVERLOAD && fired.length > 0, outcomes);
    const expected = new Set(["fired", "released:busy", "unroutable", "refused:busy"]);
    check("taps that didn't fire were turned away for load, never by VTube Studio", Object.keys(outcomes).every((k) => expected.has(k)), outcomes);
    await until("VTube Studio to run every accepted hotkey", () => s.vts.triggered.length === fired0 + fired.length, 15_000);
    check("VTube Studio ran one hotkey per fired tap", s.vts.triggered.length === fired0 + fired.length, { ran: s.vts.triggered.length - fired0, fired: fired.length });
    const [v1, s1] = [await vBal(), await sBal()];
    const each = price("wave") + fee(price("wave"));
    check("the viewer paid for the fired taps only, to the shannon", v0 - v1 === BigInt(fired.length) * each, { paid: ckb(v0 - v1), expected: ckb(BigInt(fired.length) * each) });
    check("the streamer received the fired taps' prices", s1 - s0 === BigInt(fired.length) * price("wave"));
    result.overload = {
      taps: OVERLOAD,
      fired: fired.length,
      outcomes,
      // How many times each tap's payment was sent: more than once means the first try found no route.
      sendsPerFiredTap: tally(fired.map((d) => d.attempts ?? 0)),
      sendsPerUnroutableTap: tally(released.filter((d) => d.why?.kind === "unroutable").map((d) => d.attempts ?? 0)),
      unroutableDetails: [...new Set(released.flatMap((d) => (d.why?.kind === "unroutable" ? [d.why.detail] : [])))],
      wallMs: Date.now() - overloadStart,
      tapToFiredMs: stats(fired.map((d) => d.endedAt! - d.startedAt)),
    };

    // A payment that failed on the viewer's channel leaves fnn refusing every larger amount on it
    // for 20 minutes or more. The viewer's side clears that by reconnecting to the hub.
    const hat = await tap("hat");
    check("afterwards a pricier effect still fires", hat.phase === "fired", hat.why);
    (result.overload as Record<string, unknown>).pricierTapAfter = { fired: hat.phase === "fired", sends: hat.attempts, reconnectedToHub: hat.refreshed ?? false, ms: (hat.endedAt ?? Date.now()) - hat.startedAt };
  }

  // ---- 10. Nothing left behind --------------------------------------------------------------------
  step("10. Afterwards");
  {
    await new Promise((r) => setTimeout(r, 500));
    const live = async (rpc: typeof V.rpc, peer: string) => (await rpc.listChannels({ pubkey: peer })).reduce((a, c) => a + liveTlcs(c).length, 0);
    const stuck = { viewer: await live(V.rpc, H.pubkey), hubToStreamer: await live(H.rpc, S.pubkey), streamer: await live(S.rpc, H.pubkey) };
    check("no payment is left in flight on any channel", stuck.viewer + stuck.hubToStreamer + stuck.streamer === 0, stuck);
    const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
    check("the agent logged no charged-without-fire and no fire-without-charge", anomalies.length === 0, anomalies);
    const all = viewer.receipts.all();
    const fired = all.filter((t) => t.phase === "fired");
    check("the viewer's page has no tap left pending", viewer.receipts.pending().length === 0);
    const health = s.agent.health() as { taps: Record<string, number>; engine: Record<string, number> };
    const open = Object.entries(health.taps).filter(([state]) => ["received", "firing", "acked"].includes(state));
    check("the agent's journal has no tap between received and settled", open.every(([, n]) => n === 0), health.taps);
    result.totals = { taps: all.length + checks.filter((c) => c.name.includes("refused")).length, fired: fired.length, agent: health.taps, engine: health.engine, reasons: all.filter((t) => t.why).reduce<Record<string, number>>((acc, t) => ((acc[whyText(t.why!)] = (acc[whyText(t.why!)] ?? 0) + 1), acc), {}) };
    result.tapToFiredMs = stats(fired.map((t) => t.endedAt! - t.startedAt));
  }
} catch (e) {
  check("the run completed", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  await s.stop().catch(() => undefined);
}

const failed = checks.filter((c) => !c.ok);
result.checks = checks;
result.pass = failed.length === 0;
result.durationMs = Date.now() - t0;
mkdirSync(join(ROOT, "docs/m1"), { recursive: true });
const out = join(ROOT, "docs/m1/native-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
