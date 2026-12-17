/**
 * Drill: the link between H and the streamer's node S goes for 20 s, twice.
 *
 *   pnpm drill:cut               (devnet B running, `pnpm -r build` done)
 *
 *   A. A clean cut: S drops H for 20 s. A tap tried meanwhile finds no way to S and ends "not
 *      charged". S dials H again and the next tap fires.
 *   B. S freezes for 20 s (SIGSTOP: its sockets stay open and nothing answers, as on a cut cable or
 *      a frozen machine) just as a viewer taps. H's update to S goes unanswered for 20 s, inside
 *      fnn's 30 s limit (fnn #1791 would force-close past it). S thaws, the tap ends, and H's
 *      channels to S are still open.
 * Every tap ends fired or not charged, none fires twice, and nothing stays held.
 * Writes docs/m4/drill-cut-streamer.json.
 */
import { join } from "node:path";
import { chromium } from "playwright";
import { DEVNET, devKeys, startStack, until } from "../../e2e/src/stack.ts";
import { Report, card, devnetNode, tap, view, viewerWithChannel } from "./lib.ts";

const headed = process.argv.includes("--headed");
const verbose = process.argv.includes("--verbose");
const r = new Report("cut-streamer");
const viewer = devKeys().browser4;
if (!viewer) {
  console.error(`${DEVNET}/keys.json has no browser4 key: this drill runs on a local devnet (pnpm devnet:b:init).`);
  process.exit(2);
}
const CUT_MS = 20_000;
const streamer = devnetNode("streamer");
const s = await startStack({ verbose, pay: true, dataDir: join(DEVNET, "drill-agent") });
const peersOfH = async () => new Set((await s.H.rpc.listPeers()).map((p) => p.pubkey as string));
/**
 * H's channels to S, by state; and the payments pending on them. Channels closed before the drill (a
 * studio cash-out, say) are history, and fnn keeps their last TLCs listed: only open channels count,
 * and those in `watch` (open when the drill began) whatever their state, so a close during it shows.
 */
const toStreamer = async (watch: string[] = []) => {
  const cs = (await s.H.rpc.listChannels({ pubkey: s.S.pubkey as never, include_closed: true })).filter((c) => !c.is_acceptor && (c.state.state_name !== "Closed" || watch.includes(c.channel_id)));
  return { ids: cs.filter((c) => c.state.state_name === "ChannelReady").map((c) => c.channel_id).sort(), states: cs.map((c) => c.state.state_name), pending: cs.reduce((a, c) => a + c.pending_tlcs.length, 0) };
};
/** Clicks Wave and waits for the tap to end. */
async function tapAndWait(pay: Parameters<typeof view>[0], ms: number) {
  const n = (await view(pay)).taps.filter((t) => !t.goalId).length;
  const at = Date.now();
  await card(pay, "wave").click();
  const t = await until("the tap to end", async () => {
    const x = (await view(pay)).taps.filter((y) => !y.goalId);
    return x.length > n && ["fired", "not_charged"].includes(x[0]!.phase) ? x[0]! : null;
  }, ms, 50);
  return { ...t, ms: Date.now() - at };
}
let error: unknown;
try {
  r.step("1. A viewer has a channel and taps work");
  const ctx = await chromium.launchPersistentContext(join(DEVNET, "drill-cut-profile"), { headless: !headed });
  const pay = await viewerWithChannel(s, ctx, viewer.privateKey);
  // Counted from before this tap: VTube Studio runs a hotkey up to five frames after accepting it,
  // so this tap's effect can land after the viewer already sees it fired.
  const firedBefore = s.vts.triggered.length;
  let firedTaps = 0;
  const first = await tap(pay, "wave");
  if (first === "fired") firedTaps++;
  r.check("a tap fires", first === "fired");
  // The viewer learns a payment went through before H and S finish signing its removal from their
  // channel: give that exchange its time before counting what's pending.
  await until("nothing pending on H's channels to S", async () => ((await toStreamer()).pending === 0 ? true : null), 30_000, 200).catch(() => null);
  const before = await toStreamer();
  r.check("H has its channels to S, nothing pending", before.ids.length >= 1 && before.pending === 0, before);

  r.step(`A. S drops H for ${CUT_MS / 1000} s`);
  const hubAddress = (await s.H.rpc.nodeInfo()).addresses[0]!;
  const cutAt = Date.now();
  await s.S.rpc.disconnectPeer(s.H.pubkey as never);
  await until("H to lose S", async () => ((await peersOfH()).has(s.S.pubkey) ? null : true), 10_000, 100);
  if (await card(pay, "wave").isEnabled()) {
    const during = await tapAndWait(pay, CUT_MS);
    r.check(`a tap tried during the cut ends not charged, in ${during.ms} ms`, during.phase === "not_charged", during);
    r.result.A = { tapDuringCut: during };
  } else r.check("during the cut the page doesn't offer paid taps", true, await view(pay));
  await until("the cut", () => Date.now() - cutAt >= CUT_MS, CUT_MS + 5000, 200);
  await s.S.rpc.connectPeer({ address: hubAddress });
  await until("S to be H's peer again", async () => ((await peersOfH()).has(s.S.pubkey) ? true : null), 30_000, 100);
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000, 100);
  const afterA = await tapAndWait(pay, 30_000);
  if (afterA.phase === "fired") firedTaps++;
  r.check(`back, the next tap fires (${afterA.ms} ms)`, afterA.phase === "fired", afterA);
  await until("nothing pending on H's channels to S", async () => ((await toStreamer(before.ids)).pending === 0 ? true : null), 30_000, 200).catch(() => null);
  const a = await toStreamer(before.ids);
  r.check("H's channels to S are the same and open, nothing pending", JSON.stringify(a.ids) === JSON.stringify(before.ids) && a.pending === 0, a);

  r.step(`B. S freezes for ${CUT_MS / 1000} s as a viewer taps`);
  const n = (await view(pay)).taps.filter((t) => !t.goalId).length;
  const tappedAt = Date.now();
  await card(pay, "wave").click();
  await until("the tap to be on its way", async () => (await view(pay)).taps.filter((t) => !t.goalId).length > n, 5000, 10);
  streamer.freeze();
  const frozenAt = Date.now();
  const states = new Set<string>();
  while (Date.now() - frozenAt < CUT_MS) {
    for (const st of (await toStreamer(before.ids)).states) states.add(st);
    await new Promise((res) => setTimeout(res, 500));
  }
  streamer.thaw();
  const thawedAt = Date.now();
  r.check(`S was frozen ${((thawedAt - frozenAt) / 1000).toFixed(1)} s, and H's channels to S stayed open meanwhile`, [...states].every((x) => x === "ChannelReady"), [...states]);
  const t = await until("the tap to end", async () => {
    const x = (await view(pay)).taps.filter((y) => !y.goalId);
    return ["fired", "not_charged"].includes(x[0]!.phase) ? x[0]! : null;
  }, 60_000, 50);
  if (t.phase === "fired") firedTaps++;
  r.result.B = { frozenMs: thawedAt - frozenAt, tapEnded: t.phase, tapMs: Date.now() - tappedAt, endedAfterThawMs: Date.now() - thawedAt };
  r.check(`the tap made as S froze ended ${t.phase === "fired" ? "fired" : "not charged"}, ${((Date.now() - thawedAt) / 1000).toFixed(1)} s after S thawed`, t.phase === "fired" || t.phase === "not_charged", t);
  await until("the cards to be tappable", async () => card(pay, "wave").isEnabled(), 30_000, 100);
  const afterB = await tapAndWait(pay, 30_000);
  if (afterB.phase === "fired") firedTaps++;
  r.check(`the next tap fires (${afterB.ms} ms)`, afterB.phase === "fired", afterB);
  await until("nothing pending on H's channels to S", async () => ((await toStreamer(before.ids)).pending === 0 ? true : null), 30_000, 200);
  const b = await toStreamer(before.ids);
  r.check("H's channels to S are the same, open, with nothing pending", JSON.stringify(b.ids) === JSON.stringify(before.ids) && b.pending === 0, b);
  r.check("VTube Studio ran exactly one effect per fired tap", s.vts.triggered.length - firedBefore === firedTaps, { triggered: s.vts.triggered.length - firedBefore, firedTaps });
  r.check("the agent logged no anomaly", !s.agentLog.lines.some((l) => l.level === "anomaly"), s.agentLog.lines.filter((l) => l.level === "anomaly"));
  await ctx.close();
} catch (e) {
  error = e;
}
// Never leave S frozen.
try {
  streamer.thaw();
} catch {}
await s.stop();
process.exit(r.finish(error) ? 0 : 1);
