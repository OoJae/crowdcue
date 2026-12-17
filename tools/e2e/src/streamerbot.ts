/**
 * The Streamer.bot bridge, end to end on the local devnet with a native viewer node.
 *
 *   pnpm e2e:streamerbot       (devnet B must be running: pnpm devnet:b:start)
 *
 * An effect can run a Streamer.bot action, and through it whatever Streamer.bot drives (VNyan,
 * Warudo, sounds, scenes). The overlay signs in to Streamer.bot's WebSocket server with its password
 * and asks it to run the action. Here a stand-in Streamer.bot, built from docs.streamer.bot, plays its
 * part. Checks, with real Fiber payments, that a tap is charged only when Streamer.bot took the request,
 * and that an action it doesn't have, has turned off, or a Streamer.bot that is closed or hung costs
 * the viewer nothing. Writes docs/m5/streamerbot-e2e.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { liveTlcs } from "@crowdcue/fiber-rpc";
import type { StreamerInfo } from "@crowdcue/protocol";
import { RelayClient, Viewer, hubChannel, memoryStore, openHubChannel, verifyReceipt } from "@crowdcue/viewer";
import { CKB, EFFECTS, ROOT, type Stack, settledBalance, startStack, until } from "./stack.ts";

const verbose = process.argv.includes("--verbose");
const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  checks.push({ name, ok, ...(detail !== undefined ? { detail: typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n         ${checks.at(-1)!.detail}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);
const ckb = (shannons: bigint) => `${Number(shannons) / 1e8} CKB`;

const t0 = Date.now();
const CAKE = "VNyan: throw a cake";
const CONFETTI = "Confetti cannon";
const effects = [
  ...EFFECTS,
  { id: "cake", name: "Cake", emoji: "🎂", description: "A cake at the avatar, thrown by VNyan through Streamer.bot", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "streamerbot.action", action: CAKE, args: { size: 2, flavour: "lemon" } } },
  { id: "cannon", name: "Cannon", emoji: "🎉", description: "Streamer.bot fires the confetti cannon", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "streamerbot.action", action: CONFETTI } },
  { id: "ghost", name: "Ghost", emoji: "👻", description: "An action Streamer.bot doesn't have", price: (CKB / 10n).toString(), cooldownMs: 0, target: { kind: "streamerbot.action", action: "Ghost (not made yet)" } },
];
const s: Stack = await startStack({ verbose, effects, streamerbotActions: [{ name: CAKE, group: "VNyan" }, { name: CONFETTI }, { name: "Raid alert", group: "Alerts" }] });
const { V, H, S } = s;
const sb = s.streamerbot;
const relay = new RelayClient(s.relay.url);
const viewer = new Viewer({ rpc: V.rpc, relay, store: memoryStore() });
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), nodes: { viewer: V.pubkey, hub: H.pubkey, streamer: S.pubkey }, streamerbot: { stand_in: true, version: "0.2.6", password: true } };

let info!: StreamerInfo;
const refresh = async () => (info = (await viewer.streamer(s.slug)).info);
const effect = (id: string) => info.effects.find((e) => e.id === id)!;
const price = (id: string) => BigInt(effect(id).price);
const fee = (amount: bigint) => (amount * 5n + 99n) / 100n;
const tap = (id: string) => viewer.tap(info, id);
const vBal = () => settledBalance(V.rpc, H.pubkey);
const sBal = () => settledBalance(S.rpc, H.pubkey);
const sbState = () => s.agent.overlay().streamerbot ?? null;
const available = (id: string, want: boolean, ms = 45_000) => until(`${id} available=${want}`, async () => (await refresh()).paused === null && effect(id).available === want, ms, 250);

try {
  // ---- 1. Setup ---------------------------------------------------------------------------------
  step("1. Setup: channels, and the overlay signs in to Streamer.bot");
  await until("the hub's channel to the streamer", async () => (await H.rpc.listChannels({ pubkey: S.pubkey })).some((c) => c.state.state_name === "ChannelReady"), 180_000, 500);
  if (!(await V.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) await V.rpc.connectPeer({ address: H.address });
  const before = await hubChannel(V.rpc, H.pubkey);
  await openHubChannel(V.rpc, relay, (await relay.registerViewer(V.pubkey)).hub, { fundingAmount: 1000n * CKB });
  check(before.state === "ready" ? "the viewer already had a channel to the hub" : "the viewer opened a channel to the hub", true);
  await until("Streamer.bot ready on the overlay", () => sbState()?.state === "ready", 30_000, 100);
  const st = sbState()!;
  check("the overlay signed in to Streamer.bot with its password", sb.counters.authOk >= 1 && sb.counters.authFailed === 0, sb.counters);
  check("the agent sees Streamer.bot's version and its actions", st.version === "0.2.6" && (st.actions ?? []).map((a) => a.name).sort().join("|") === [CAKE, CONFETTI, "Raid alert"].sort().join("|"), st);
  await available("cake", true, 30_000);
  check("an effect whose Streamer.bot action exists is available", effect("cake").available && effect("cannon").available);
  check("an effect whose action Streamer.bot doesn't have is shown as unavailable", effect("ghost").available === false, info.effects.map((e) => [e.id, e.available]));

  // ---- 2. A paid tap runs the action ------------------------------------------------------------
  step("2. A tap runs the Streamer.bot action and is charged");
  {
    const [v0, s0] = [await vBal(), await sBal()];
    const runs0 = sb.runs.length;
    const done = await tap("cake");
    check("the tap ended fired", done.phase === "fired", done.why);
    const run = sb.runs.at(-1);
    check("Streamer.bot ran the action once, by its id", sb.runs.length === runs0 + 1 && run?.name === CAKE, sb.runs.slice(runs0));
    check("with the effect's args, and the effect's name for the action to use", run?.args.size === 2 && run?.args.flavour === "lemon" && run?.args.crowdcueEffect === "Cake", run?.args);
    check("the overlay showed the alert", s.overlay!.alerts.at(-1)?.id === done.hash);
    check("the receipt is the invoice's preimage", !!done.preimage && (await verifyReceipt(done.hash!, done.preimage)));
    const [v1, s1] = [await vBal(), await sBal()];
    check("the viewer paid the price plus the 5% fee, to the shannon", v0 - v1 === price("cake") + fee(price("cake")), { paid: ckb(v0 - v1) });
    check("the streamer received exactly the price", s1 - s0 === price("cake"), { received: ckb(s1 - s0) });
    result.firstTapMs = done.endedAt! - done.startedAt;
    // A burst of five, one after another.
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = await tap("cake");
      if (t.phase === "fired") times.push(t.endedAt! - t.startedAt);
    }
    check("five more taps fired, each running the action", times.length === 5 && sb.runs.length === runs0 + 6, { fired: times.length, runs: sb.runs.length - runs0 });
    result.tapToFiredMs = times;
  }

  // ---- 3. Actions that can't run ----------------------------------------------------------------
  step("3. An action Streamer.bot doesn't have, or has turned off");
  {
    const v0 = await vBal();
    const ghost = await tap("ghost");
    check("a tap on the missing action is refused before any money moves", ghost.phase === "not_charged" && ghost.why?.kind === "refused" && ghost.why.error === "unavailable" && !ghost.hash, ghost.why);
    // The streamer turns Confetti off in Streamer.bot. The overlay reads the list every 30 s, so a
    // tap may arrive first: Streamer.bot then refuses the request, and the tap is released.
    const runs0 = sb.runs.length;
    sb.setEnabled(CONFETTI, false);
    const off = await tap("cannon");
    const how = off.why?.kind === "released" ? `released:${off.why.reason}` : off.why?.kind === "refused" ? `refused:${off.why.error}` : off.phase;
    check("a tap on the action just turned off is not charged", off.phase === "not_charged" && (how === "released:sb_error" || how === "refused:unavailable") && sb.runs.length === runs0, { how, why: off.why });
    result.turnedOffTap = how;
    check("the viewer's balance is unchanged", (await vBal()) === v0);
    const offAt = Date.now();
    await available("cannon", false);
    result.turnedOffShownMs = Date.now() - offAt;
    check("within 30 s the pay page shows it as unavailable", true, { ms: result.turnedOffShownMs });
    const again = await tap("cannon");
    check("and a tap on it is then refused before any money moves", again.phase === "not_charged" && again.why?.kind === "refused" && again.why.error === "unavailable", again.why);
    sb.setEnabled(CONFETTI, true);
    await available("cannon", true);
    const on = await tap("cannon");
    check("turned back on, it fires and is charged", on.phase === "fired" && sb.runs.at(-1)?.name === CONFETTI, on.why);
    check("other effects kept firing throughout", (await tap("wave")).phase === "fired");
  }

  // ---- 4. Streamer.bot hung or closed ----------------------------------------------------------
  step("4. Streamer.bot hangs, then closes, then comes back");
  {
    const v0 = await vBal();
    const runs0 = sb.runs.length;
    const asked0 = sb.counters.doAction;
    sb.answerAfterMs = null;
    const hung = await tap("cake");
    sb.answerAfterMs = 0;
    check("Streamer.bot took the request but never answered: released, not charged", hung.phase === "not_charged" && hung.why?.kind === "released" && hung.why.reason === "sb_error" && sb.counters.doAction === asked0 + 1 && sb.runs.length === runs0, hung.why);
    check("the viewer's balance is unchanged", (await vBal()) === v0);
    result.hungReleaseMs = hung.endedAt! - hung.startedAt;

    await sb.stop();
    await until("the overlay to see Streamer.bot gone", () => sbState()?.state !== "ready", 10_000, 50);
    await available("cake", false, 10_000);
    check("Streamer.bot closed: its effects show as unavailable", effect("cake").available === false && effect("cannon").available === false);
    const closed = await tap("cake");
    check("a tap then is refused before any money moves", closed.phase === "not_charged" && closed.why?.kind === "refused" && closed.why.error === "unavailable", closed.why);
    check("the rest of the stream still takes taps", info.paused === null && (await tap("wave")).phase === "fired");
    check("the viewer paid only for the wave", v0 - (await vBal()) === price("wave") + fee(price("wave")));

    const backAt = Date.now();
    await sb.start();
    await until("the overlay to sign in again", () => sbState()?.state === "ready", 15_000, 100);
    await available("cake", true, 15_000);
    result.reconnectMs = Date.now() - backAt;
    const back = await tap("cake");
    check("Streamer.bot back on the same port: the overlay signed in again and the action fires", back.phase === "fired" && sb.runs.at(-1)?.name === CAKE, { why: back.why, ms: result.reconnectMs });
  }

  // ---- 5. Nothing left behind -------------------------------------------------------------------
  step("5. Afterwards");
  {
    await new Promise((r) => setTimeout(r, 500));
    const live = async (rpc: typeof V.rpc, peer: string) => (await rpc.listChannels({ pubkey: peer })).reduce((a, c) => a + liveTlcs(c).length, 0);
    const stuck = { viewer: await live(V.rpc, H.pubkey), hubToStreamer: await live(H.rpc, S.pubkey), streamer: await live(S.rpc, H.pubkey) };
    check("no payment is left in flight on any channel", stuck.viewer + stuck.hubToStreamer + stuck.streamer === 0, stuck);
    const anomalies = [...s.agentLog.lines, ...s.relayLog.lines].filter((l) => l.level === "anomaly");
    check("the agent logged no charged-without-fire and no fire-without-charge", anomalies.length === 0, anomalies);
    const all = viewer.receipts.all();
    const fired = all.filter((t) => t.phase === "fired" && effects.find((e) => e.id === t.effectId)?.target.kind === "streamerbot.action");
    check("every charged Streamer.bot tap matches one run in Streamer.bot", fired.length === sb.runs.length, { charged: fired.length, runs: sb.runs.length });
    result.totals = { taps: all.length, fired: all.filter((t) => t.phase === "fired").length, streamerbotRuns: sb.runs.length, streamerbotRequests: sb.counters.doAction, signIns: sb.counters.authOk };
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
mkdirSync(join(ROOT, "docs/m5"), { recursive: true });
const out = join(ROOT, "docs/m5/streamerbot-e2e.json");
writeFileSync(out, `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - t0) / 100) / 10}s. Wrote ${out}`);
process.exit(failed.length === 0 ? 0 : 1);
