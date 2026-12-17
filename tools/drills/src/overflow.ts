/**
 * Drill: more taps than one stream can take.
 *
 *   pnpm drill:overflow             (devnet B running, `pnpm -r build` done)
 *   pnpm drill:overflow --control   (no per-streamer cap at the relay, and S's fnn admission ten
 *                                    times tighter than its default, so the overflow reaches fnn)
 *
 * Four native viewer nodes (the devnet's viewer and crowd1-3, each with a channel to H that carries
 * 20 payments at once) stand in for a crowd. Their own per-viewer limits are raised, so four nodes
 * send what forty viewers would. The relay's per-streamer cap and the agent's fire rate are as
 * deployed.
 *
 *   A. 80 taps at once, 20 from each viewer: all their channels carry.
 *   B. 16 taps a second for 10 s, four times what one stream fires.
 *   C. The next single tap fires.
 * Throughout, S's link to H and H's channels to S are sampled every 100 ms. Every tap must end
 * fired (charged once) or not charged, VTube Studio must run exactly one effect per fired tap, each
 * viewer must be charged exactly for its fired taps, and nothing may stay held.
 *
 * Control: S runs with peer_message_policy 20 messages a second, burst 40 (fnn's default is 200,
 * burst 400) and the relay lets every tap through. Bursts of 4, 8, 16, 32 and 64 taps go out, one
 * after another, until S drops H. It records the burst that tripped fnn's limit, how long H was
 * gone, what became of H's channels to S and of every tap. S is put back on its own config after.
 *
 * Writes docs/m4/drill-overflow.json (drill-overflow-control.json with --control).
 */
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { liveTlcs } from "@crowdcue/fiber-rpc";
import { RelayClient, type TapRecord, Viewer, hubChannel, memoryStore, openHubChannel } from "@crowdcue/viewer";
import { CKB, DEVNET, ROOT, type Node, type Stack, relayLimitDefaults, settledBalance, startStack, until } from "../../e2e/src/stack.ts";
import { type ExtraViewer, startViewerNode } from "../../e2e/src/viewers.ts";
import { Report, devnetNode } from "./lib.ts";

const control = process.argv.includes("--control");
const verbose = process.argv.includes("--verbose");
const r = new Report(control ? "overflow-control" : "overflow");

const EXTRA = [
  { name: "crowd1", key: "browser2" },
  { name: "crowd2", key: "browser3" },
  { name: "crowd3", key: "browser4" },
];
/** Spread over three effects with no cooldown, so VTube Studio's same-hotkey gap isn't what limits them. */
const EFFECTS = ["wave", "blush", "spin"];
/** The agent's default (AgentConfig.limits.firesPerSecond). Its bucket holds as many fires. */
const FIRES_PER_SECOND = 4;
const SUSTAIN_S = 10;
const PER_VIEWER_PER_S = 4;
/** S's admission in the control run: fnn's limits divided by ten. */
const TIGHT = { peer_message_interval_ms: 50, peer_message_burst: 40, ban_duration_ms: 20_000 };
const RAMP = [4, 8, 16, 32, 64];
const limits = relayLimitDefaults();
const streamer = devnetNode("streamer");
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const tally = (keys: string[]) => keys.reduce<Record<string, number>>((acc, k) => ((acc[k] = (acc[k] ?? 0) + 1), acc), {});

/** One word for how a tap ended. */
const outcome = (t: TapRecord): string => {
  if (t.phase === "fired") return "fired";
  if (t.phase !== "not_charged") return `unfinished:${t.phase}`;
  if (t.why?.kind === "refused") return `refused:${t.why.error}`;
  if (t.why?.kind === "released") return `released:${t.why.reason ?? "unknown"}`;
  return t.why?.kind ?? "unknown";
};

// ---- Control: S on a tight admission policy -----------------------------------------------------

const streamerDir = join(DEVNET, "nodes/streamer");
const overflowLog = join(DEVNET, "logs/streamer-overflow.log");
/** Stops S and starts it again from a copy of its config with `policy` added, logging fnn's admission decisions. */
async function startStreamerWith(policy: Record<string, number>): Promise<void> {
  await streamer.stop();
  const original = readFileSync(join(streamerDir, "config.yml"), "utf8");
  if (!original.startsWith("fiber:\n")) throw new Error("S's config.yml doesn't start with its fiber section");
  const block = Object.entries(policy).map(([k, v]) => `    ${k}: ${v}`).join("\n");
  const path = join(DEVNET, "drill-overflow/streamer.yml");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, original.replace("fiber:\n", `fiber:\n  peer_message_policy:\n${block}\n`));
  const out = openSync(overflowLog, "w");
  const child = spawn(join(ROOT, ".bin/fnn"), ["-c", path, "-d", streamerDir], {
    env: { ...process.env, FIBER_SECRET_KEY_PASSWORD: readFileSync(join(streamerDir, "password"), "utf8").replace(/\n+$/, ""), RUST_LOG: "info,fnn::fiber::network=debug" },
    stdio: ["ignore", out, out],
    detached: true,
  });
  child.unref();
  writeFileSync(join(DEVNET, "streamer.pid"), String(child.pid));
  const rpc = `http://${/listening_addr: (127\.0\.0\.1:\d+)/.exec(original.slice(original.indexOf("\nrpc:")))![1]}`;
  await until("S to answer on its tight policy", async () => {
    if (!streamer.alive()) throw new Error(`S exited at start; see ${overflowLog}`);
    const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] }) }).catch(() => null);
    return res?.ok ? true : null;
  }, 30_000, 200);
}
/** What fnn on S logged about dropping H, from the drill's own log of S. */
const admissionLog = () => {
  const text = readFileSync(overflowLog, "utf8");
  return { overflowDisconnects: text.split("after ingress admission overflow").length - 1, bans: text.split("repeated Fiber message rate-limit violations").length - 1 };
};

// ---- The run ------------------------------------------------------------------------------------

if (control) await startStreamerWith(TIGHT);
const s: Stack = await startStack({
  verbose,
  // Raised per-viewer limits (four nodes stand in for many viewers); per streamer, the deployed cap, or none in the control.
  ...(control ? {} : { relayLimits: { streamerTapsPerSecond: limits.streamerTapsPerSecond, streamerTapBurst: limits.streamerTapBurst } }),
});
const { H, S } = s;
const relay = new RelayClient(s.relay.url);
const extras: ExtraViewer[] = [];
const crowd: Array<{ name: string; node: Node; viewer: Viewer; taps: TapRecord[] }> = [];
let info!: Awaited<ReturnType<Viewer["streamer"]>>["info"];
const refresh = async () => (info = (await crowd[0]!.viewer.streamer(s.slug)).info);

/** H's channels to S already closed when the drill began (a studio cash-out, say): history, left out below. */
const closedBefore = new Set((await H.rpc.listChannels({ pubkey: S.pubkey as never, include_closed: true })).filter((c) => c.state.state_name === "Closed").map((c) => c.channel_id));
/** S's link to H and H's channels to S, every 100 ms. */
const samples: Array<{ at: number; link: boolean; states: string[]; tlcs: number }> = [];
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    const at = Date.now();
    const [peers, chans] = await Promise.all([S.rpc.listPeers().catch(() => null), H.rpc.listChannels({ pubkey: S.pubkey as never, include_closed: true }).catch(() => null)]);
    const mine = (chans ?? []).filter((c) => !c.is_acceptor && !closedBefore.has(c.channel_id));
    samples.push({ at, link: !!peers?.some((p) => p.pubkey === H.pubkey), states: mine.map((c) => c.state.state_name), tlcs: mine.reduce((a, c) => a + liveTlcs(c).length, 0) });
    await sleep(100);
  }
})();
/** Times S had no link to H, from the samples between `from` and `to`. */
const gaps = (from = 0, to = Number.POSITIVE_INFINITY) => {
  const out: Array<{ fromMs: number; ms: number }> = [];
  let start: number | null = null;
  for (const x of samples.filter((y) => y.at >= from && y.at <= to)) {
    if (!x.link && start === null) start = x.at;
    if (x.link && start !== null) {
      out.push({ fromMs: start - from, ms: x.at - start });
      start = null;
    }
  }
  if (start !== null) out.push({ fromMs: start - from, ms: -1 });
  return out;
};
const toStreamer = async () => {
  const cs = (await H.rpc.listChannels({ pubkey: S.pubkey as never, include_closed: true })).filter((c) => !c.is_acceptor && !closedBefore.has(c.channel_id));
  return { ready: cs.filter((c) => c.state.state_name === "ChannelReady").map((c) => c.channel_id).sort(), states: cs.map((c) => c.state.state_name), live: cs.reduce((a, c) => a + liveTlcs(c).length, 0) };
};

/** Each viewer sends `perViewer` taps at once. Resolves when all have ended (or waited out). */
async function burst(perViewer: number) {
  await refresh();
  const t0 = Date.now();
  const all = await Promise.all(crowd.flatMap((c, v) => Array.from({ length: perViewer }, (_, i) => c.viewer.tap(info, EFFECTS[(v + i) % EFFECTS.length]!).then((t) => (c.taps.push(t), t)))));
  return { taps: all, t0, ms: Date.now() - t0 };
}
/** Each viewer taps `perSecond` times a second for `seconds`. */
async function sustain(perSecond: number, seconds: number) {
  await refresh();
  const t0 = Date.now();
  const pending: Array<Promise<TapRecord>> = [];
  for (let k = 0; k < perSecond * seconds; k++) {
    for (const [v, c] of crowd.entries()) pending.push(c.viewer.tap(info, EFFECTS[(v + k) % EFFECTS.length]!).then((t) => (c.taps.push(t), t)));
    await sleep(1000 / perSecond);
  }
  const all = await Promise.all(pending);
  return { taps: all, t0, ms: Date.now() - t0 };
}
const summary = (taps: TapRecord[]) => tally(taps.map(outcome));
/** No tap still in flight, and a refused tap never got as far as an invoice. */
function checkEnded(label: string, taps: TapRecord[]) {
  const t = summary(taps);
  r.check(`${label}: all ${taps.length} taps ended fired or not charged`, Object.keys(t).every((k) => !k.startsWith("unfinished")), t);
  const paidRefused = taps.filter((x) => x.why?.kind === "refused" && x.hash && x.why.error !== "internal");
  r.check(`${label}: no refused tap had an invoice to pay`, paidRefused.length === 0, paidRefused.map((x) => x.hash));
  return t;
}
/** The most VTube Studio ran in any one second between `from` and `to`. */
const peakPerSecond = (from: number, to: number) => {
  const at = s.vts.triggered.filter((x) => x.at >= from && x.at <= to).map((x) => x.at).sort((a, b) => a - b);
  let peak = 0;
  for (let i = 0, j = 0; i < at.length; i++) {
    while (at[i]! - at[j]! >= 1000) j++;
    peak = Math.max(peak, i - j + 1);
  }
  return peak;
};

let error: unknown;
try {
  r.step("0. Four viewers with channels to H, and the hub's channel to S");
  await until("S to dial H", async () => (await H.rpc.listPeers()).some((p) => p.pubkey === S.pubkey), 30_000);
  await until("H's channel to S", async () => (await H.rpc.listChannels({ pubkey: S.pubkey as never })).some((c) => c.state.state_name === "ChannelReady"), 180_000, 500);
  for (const [i, e] of EXTRA.entries()) extras.push(await startViewerNode(e.name, e.key, i));
  const nodes = [{ name: "viewer", node: s.V as Node }, ...extras.map((e) => ({ name: e.name, node: e as Node }))];
  for (const { name, node } of nodes) {
    if (!(await node.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) await node.rpc.connectPeer({ address: H.address });
    if ((await hubChannel(node.rpc, H.pubkey)).state !== "ready") await openHubChannel(node.rpc, relay, (await relay.registerViewer(node.pubkey)).hub, { fundingAmount: 300n * CKB });
    crowd.push({ name, node, viewer: new Viewer({ rpc: node.rpc, relay, store: memoryStore() }), taps: [] });
  }
  const spendable = await Promise.all(crowd.map((c) => c.viewer.spendable(H.pubkey)));
  r.check("each viewer has a ready channel to H with at least 30 CKB", spendable.every((b) => b >= 30n * CKB), spendable.map((b) => `${Number(b) / 1e8} CKB`));
  await until("the stream to take taps", async () => (await refresh()).paused === null, 60_000);
  const before = await toStreamer();
  r.check("H's channels to S are open with nothing in flight", before.ready.length >= 1 && before.live === 0, before);
  const balances = await Promise.all(crowd.map((c) => settledBalance(c.node.rpc, H.pubkey)));
  const vtsBefore = s.vts.triggered.length;
  r.result.setup = { viewers: crowd.map((c) => ({ name: c.name, node: c.node.pubkey })), relayStreamerCap: control ? null : { perSecond: limits.streamerTapsPerSecond, burst: limits.streamerTapBurst }, firesPerSecond: FIRES_PER_SECOND, ...(control ? { streamerPolicy: TIGHT } : {}) };

  if (!control) {
    r.step(`A. 80 taps at once, 20 from each of ${crowd.length} viewers`);
    const a = await burst(20);
    const ta = checkEnded("A", a.taps);
    const busyA = ta["refused:busy"] ?? 0;
    r.check(`A: the relay let ${a.taps.length - busyA} through and refused ${busyA} as busy, before any money moved (cap: ${limits.streamerTapBurst} at once, ${limits.streamerTapsPerSecond}/s)`, a.taps.length - busyA <= limits.streamerTapBurst + 2 && busyA >= a.taps.length - limits.streamerTapBurst - 2, ta);
    const peakA = peakPerSecond(a.t0, a.t0 + a.ms + 1000);
    r.check(`A: VTube Studio ran at most ${peakA} effects in any second (the agent's limit: ${2 * FIRES_PER_SECOND})`, peakA <= 2 * FIRES_PER_SECOND, peakA);
    r.result.A = { taps: a.taps.length, ms: a.ms, outcomes: ta, peakFiresPerSecond: peakA, maxInFlightToStreamer: Math.max(...samples.filter((x) => x.at >= a.t0).map((x) => x.tlcs)) };

    r.step(`B. ${PER_VIEWER_PER_S * crowd.length} taps a second for ${SUSTAIN_S} s`);
    await sleep(2000);
    const b = await sustain(PER_VIEWER_PER_S, SUSTAIN_S);
    const tb = checkEnded("B", b.taps);
    const through = b.taps.length - (tb["refused:busy"] ?? 0);
    const allowed = limits.streamerTapBurst + limits.streamerTapsPerSecond * (b.ms / 1000);
    r.check(`B: the relay let ${through} of ${b.taps.length} through, inside its cap (at most ${Math.round(allowed)} in ${(b.ms / 1000).toFixed(1)} s)`, through <= allowed + 2, tb);
    const firedB = tb.fired ?? 0;
    r.check(`B: ${firedB} of the ${through} taps let through fired${firedB < through ? `; ${through - firedB} were released, not charged` : ""}`, firedB >= Math.floor(through * 0.8), tb);
    const peakB = peakPerSecond(b.t0, b.t0 + b.ms + 1000);
    r.check(`B: VTube Studio ran at most ${peakB} effects in any second`, peakB <= 2 * FIRES_PER_SECOND, peakB);
    r.result.B = { taps: b.taps.length, ms: b.ms, outcomes: tb, peakFiresPerSecond: peakB, maxInFlightToStreamer: Math.max(...samples.filter((x) => x.at >= b.t0).map((x) => x.tlcs)) };
  } else {
    r.step(`Control: bursts of ${RAMP.join(", ")} taps at once against S on ${TIGHT.peer_message_burst} messages at once, ${1000 / TIGHT.peer_message_interval_ms}/s`);
    const ramp: Array<Record<string, unknown>> = [];
    let tripped: number | null = null;
    for (const n of RAMP) {
      const x = await burst(n / crowd.length);
      // Let the link come back, if it went, before reading what happened.
      await until("S's link to H", async () => (samples.at(-1)?.link ? true : null), 120_000, 100);
      const g = gaps(x.t0, Date.now());
      const t = checkEnded(`burst of ${n}`, x.taps);
      ramp.push({ taps: n, ms: x.ms, outcomes: t, linkGaps: g, maxInFlightToStreamer: Math.max(...samples.filter((y) => y.at >= x.t0).map((y) => y.tlcs)), log: admissionLog() });
      console.log(`         burst of ${n}: ${JSON.stringify(t)}; S without H: ${g.length ? g.map((y) => `${y.ms} ms`).join(", ") : "never"}`);
      if (g.length) {
        tripped = n;
        break;
      }
      await sleep(3000);
    }
    r.result.ramp = ramp;
    r.result.tripped = tripped;
    r.check(tripped ? `fnn's admission overflowed: S dropped H at a burst of ${tripped} taps` : "fnn's admission overflowed", tripped !== null, ramp);
    const log = admissionLog();
    r.result.admissionLog = log;
    r.check(`S's fnn logged why: ${log.overflowDisconnects} disconnects for admission overflow, ${log.bans} for repeated violations`, log.overflowDisconnects + log.bans > 0, log);
  }

  r.step("C. The next single tap fires");
  await sleep(1500);
  await refresh();
  const c0 = Date.now();
  const one = await crowd[0]!.viewer.tap(info, "wave").then((t) => (crowd[0]!.taps.push(t), t));
  r.check(`the next tap fires (${Date.now() - c0} ms)`, one.phase === "fired", { outcome: outcome(one) });
  r.result.C = { ms: Date.now() - c0, outcome: outcome(one) };

  r.step("Money and effects");
  await until("nothing in flight on H's channels to S", async () => ((await toStreamer()).live === 0 ? true : null), 120_000, 200);
  const after = await toStreamer();
  const states = new Set(samples.flatMap((x) => x.states));
  const allGaps = gaps();
  r.result.channels = { before, after, statesSeen: [...states], linkGaps: allGaps };
  if (!control) r.check("S's link to H never dropped", allGaps.length === 0, allGaps);
  r.check("H's channels to S are the same and open, with nothing in flight", JSON.stringify(after.ready) === JSON.stringify(before.ready) && after.live === 0, after);
  r.check("H's channels to S were ChannelReady in every sample", [...states].every((x) => x === "ChannelReady"), [...states]);
  const owed = crowd.map((c) => c.taps.filter((t) => t.phase === "fired").reduce((a, t) => a + BigInt(t.amount ?? "0") + BigInt(t.fee ?? "0"), 0n));
  const paid = await Promise.all(crowd.map(async (c, i) => balances[i]! - (await settledBalance(c.node.rpc, H.pubkey))));
  r.check("each viewer was charged exactly for its fired taps, and nothing is held on their channels", paid.every((p, i) => p === owed[i]), crowd.map((c, i) => ({ viewer: c.name, charged: paid[i], fired: owed[i] })));
  const fired = crowd.reduce((a, c) => a + c.taps.filter((t) => t.phase === "fired").length, 0);
  r.check(`VTube Studio ran exactly one effect per fired tap (${fired})`, s.vts.triggered.length - vtsBefore === fired, { triggered: s.vts.triggered.length - vtsBefore, fired });
  const anomalies = s.agentLog.lines.filter((l) => l.level === "anomaly");
  r.check("the agent logged no anomaly", anomalies.length === 0, anomalies);
  const health = (await (await fetch(`${s.relay.url}/api/health`)).json()) as { admission: { streamerTapsRefused: number } };
  r.result.relayAdmission = health.admission;
  r.result.totals = { taps: crowd.reduce((a, c) => a + c.taps.length, 0), outcomes: summary(crowd.flatMap((c) => c.taps)) };
} catch (e) {
  error = e;
}
sampling = false;
await sampler.catch(() => undefined);
for (const e of extras) await e.stop().catch(() => undefined);
await s.stop();
if (control) {
  // Put S back on its own config.
  try {
    await streamer.stop();
    await streamer.start();
  } catch (e) {
    error ??= e;
  }
}
process.exit(r.finish(error) ? 0 : 1);
