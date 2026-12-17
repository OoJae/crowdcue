/**
 * A load run on the local devnet: many viewers paying several streamers through one hub.
 *
 *   pnpm load                  (devnet B running, `pnpm -r build` done)
 *   pnpm load --ramp           the hub's ceiling: per-streamer limits raised, the rate stepped up
 *
 * Options: --viewers 50 --streamers 5 --steady-s 120 --step-s 20 --quick --verbose
 *
 * Profile "real" keeps every limit a deployment has (per viewer, per streamer, the agent's fire
 * rate). Only the per-address limits are raised, because every simulated viewer shares this
 * machine's address. It runs:
 *   warmup   each viewer taps once
 *   steady   Poisson taps for `steady-s` seconds, at 75% of what each streamer takes (4 a second)
 *   burst-1  every viewer taps at once
 *   burst-3  every viewer taps three times at once: more than a streamer's burst of 16
 *
 * Profile "ramp" finds the hub's ceiling. It raises the per-streamer limits (the relay 25 taps a
 * second; the agent 12 fires a second, which is VTube Studio's own pace of one hotkey every 5 frames
 * at 60 fps) and gives each streamer eight hotkeys, then offers 10, 20, 40, 60, 80, then 100 taps a
 * second across the hub, each for `step-s` seconds. Each step reports two things: the payments that
 * reached the streamer's node and were held (what the hub and channels carried), and the effects
 * that fired (also bounded by VTube Studio, about 12 a second per streamer). It stops once fewer
 * than 90% of a step's taps are held, or their p95 press → held passes 2 s.
 *
 * Writes docs/m6/load-devnet.json (load-devnet-ramp.json) with every tap's timings, and the
 * summaries the charts and docs/benchmarks.md are made from.
 */
import { cpus, totalmem } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CKB, DEVNET, ROOT, saveLog, settledBalance } from "../../e2e/src/stack.ts";
import { Driver, sampleHub, startCrowd } from "./crowd.ts";
import { stopFleet } from "./fleet.ts";
import { LOAD_EFFECTS, type LoadStack, RAMP_EFFECTS, fundFromDeployer, startLoadStack, template } from "./stack.ts";
import { CAP_REFUSALS, type Summary, type TapSample, arrivals, perSecond, rng, summarize, tally } from "./stats.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const num = (name: string, dflt: number) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? Number(argv[i + 1]) : dflt;
};
const ramp = flag("ramp");
const quick = flag("quick");
const verbose = flag("verbose");
const VIEWERS = num("viewers", quick ? 10 : 50);
const STREAMERS = num("streamers", quick ? 2 : 5);
const STEADY_MS = num("steady-s", quick ? 20 : 120) * 1000;
const STEP_MS = num("step-s", quick ? 8 : 20) * 1000;
const RAMP_STEPS = quick ? [10, 20] : [10, 20, 40, 60, 80, 100];
/** What each streamer takes in the real profile: the relay's default per-streamer rate. */
const STREAMER_RATE = 4;
const CHANNEL = 1000n * CKB;
const OUT = join(ROOT, "docs/m6");
const name = `load-devnet${ramp ? "-ramp" : ""}${quick ? "-quick" : ""}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const print = (line: string) => console.log(line);
const ms = (x: number | null) => (x === null ? "—" : `${x} ms`);

const checks: Array<{ name: string; ok: boolean; detail?: unknown }> = [];
const check = (n: string, ok: boolean, detail?: unknown) => {
  checks.push({ name: n, ok, ...(detail !== undefined ? { detail } : {}) });
  print(`${ok ? "  ok  " : "  FAIL"} ${n}${!ok && detail !== undefined ? `\n         ${JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 600)}` : ""}`);
  return ok;
};
const line = (label: string, s: Summary) =>
  print(`  ${label}: ${s.taps} taps, ${s.fired} fired, ${s.capped} refused by a limit, ${s.unfinished} unfinished; press → fired p50 ${ms(s.tapToFired.p50)}, p95 ${ms(s.tapToFired.p95)}, p99 ${ms(s.tapToFired.p99)}; ${s.firedPerSecond ?? "—"} fired/s`);

const fnnVersion = () => spawnSync(join(ROOT, ".bin/fnn"), ["--version"], { encoding: "utf8" }).stdout.trim();
const EFFECTS = ramp ? RAMP_EFFECTS : LOAD_EFFECTS;
const pick = (r: () => number) => EFFECTS[Math.floor(r() * EFFECTS.length)]!.id;

let stack: LoadStack | null = null;
let crowdNodes: Awaited<ReturnType<typeof startCrowd>>["nodes"] = [];
const result: Record<string, unknown> = {
  run: "load",
  profile: ramp ? "ramp" : "real",
  chain: "devnet",
  startedAt: new Date().toISOString(),
  host: { cpus: cpus().length, cpuModel: cpus()[0]?.model, ramGb: Math.round(totalmem() / 2 ** 30), platform: process.platform, note: "every node, the relay and the agents on this one machine: loopback latencies, no WAN" },
};

try {
  const relayLimits: Record<string, number> = ramp ? { tapsPerSecond: 6, tapBurst: 12, streamerTapsPerSecond: 25, streamerTapBurst: 50 } : {};
  const agentLimits: Record<string, number> = ramp ? { firesPerSecond: 12, maxInFlight: 100 } : {};
  print(`Starting ${STREAMERS} streamers (fnn, agent, overlay, stand-in VTube Studio each) and the relay`);
  stack = await startLoadStack({ streamers: STREAMERS, relayLimits, agentLimits, effects: EFFECTS, verbose });
  const s = stack;
  const slugs = s.streamers.map((x) => x.slug);

  print(`Starting ${VIEWERS} viewer nodes`);
  const crowd = await startCrowd({
    fleet: { fnn: join(ROOT, ".bin/fnn"), dir: join(DEVNET, "load/nodes"), logDir: join(DEVNET, "logs/load"), template: template("viewer"), p2pBase: 9100, rpcBase: 23100, parallel: 10 },
    count: VIEWERS,
    relayUrl: s.relay.url,
    hub: { pubkey: s.H.pubkey, address: s.H.address },
    slugs,
    channel: CHANNEL,
    minSpend: 100n * CKB,
    fundWallets: fundFromDeployer,
    log: print,
  });
  crowdNodes = crowd.nodes;
  const viewers = crowd.viewers;
  result.setup = {
    viewers: VIEWERS,
    streamers: STREAMERS,
    viewersPerStreamer: VIEWERS / STREAMERS,
    channel: CHANNEL.toString(),
    opened: crowd.opened,
    effects: EFFECTS.map((e) => ({ id: e.id, price: e.price, target: e.target.kind })),
    relayLimits: { ...relayLimits, perAddress: "raised: every simulated viewer shares this machine's address" },
    agentLimits,
    fnn: fnnVersion(),
  };

  const before = await Promise.all(viewers.map((v) => settledBalance(v.node.rpc, s.H.pubkey)));
  const vtsBefore = s.streamers.map((x) => x.vts.triggered.length);
  const hubChannelsBefore = (await s.H.rpc.listChannels({})).filter((c) => !c.is_acceptor && c.state.state_name === "ChannelReady").map((c) => c.channel_id).sort();

  const driver = new Driver(Date.now());
  const hub = sampleHub(s.H.rpc, s.hubPid, driver);
  const phases: Record<string, Summary> = {};
  /** Relay calls that got no answer at all the first time and were made again (RelayClient), per phase. */
  const relayRetries: Record<string, number> = {};
  const counting = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const before = crowd.relay.retries;
    try {
      return await work();
    } finally {
      const n = crowd.relay.retries - before;
      relayRetries[key] = (relayRetries[key] ?? 0) + n;
      if (n > 0) print(`  ${key}: ${n} relay calls got no answer the first time and were made again`);
    }
  };
  const random = rng(20261215);

  /** Every viewer taps `n` times at once. */
  const burst = async (label: string, n: number) => {
    await driver.refresh(viewers);
    await counting(label, () => Promise.all(viewers.flatMap((v) => Array.from({ length: n }, () => driver.tap(v, pick(random), label)))));
    phases[label] = summarize(driver.samples.filter((x) => x.phase === label));
    line(label, phases[label]!);
  };
  /** Each viewer taps at `perViewer` a second (Poisson) for `durationMs`. */
  const poisson = async (label: string, perViewer: number, durationMs: number, step?: number) => {
    await driver.refresh(viewers);
    const t0 = Date.now();
    const all: Array<Promise<TapSample>> = [];
    await counting(step === undefined ? label : `${label}@${step}`, async () => {
      await Promise.all(
        viewers.map(async (v) => {
          for (const at of arrivals(perViewer, durationMs, random)) {
            const wait = t0 + at - Date.now();
            if (wait > 0) await sleep(wait);
            all.push(driver.tap(v, pick(random), label, step));
          }
        }),
      );
      await Promise.all(all);
    });
    return summarize(driver.samples.filter((x) => x.phase === label && (step === undefined || x.step === step)));
  };

  print("\nwarmup: each viewer taps once");
  await burst("warmup", 1);
  await sleep(3000);

  if (!ramp) {
    const perViewer = (0.75 * STREAMER_RATE) / (VIEWERS / STREAMERS);
    print(`\nsteady: ${(perViewer * VIEWERS).toFixed(1)} taps a second across the hub (${(perViewer * (VIEWERS / STREAMERS)).toFixed(1)} per streamer) for ${STEADY_MS / 1000} s`);
    phases.steady = await poisson("steady", perViewer, STEADY_MS);
    line("steady", phases.steady);
    await sleep(5000);
    print("\nburst-1: every viewer taps at once");
    await burst("burst-1", 1);
    await sleep(5000);
    print("\nburst-3: every viewer taps three times at once");
    await burst("burst-3", 3);
  } else {
    const steps: Array<{ rate: number; summary: Summary }> = [];
    for (const rate of RAMP_STEPS) {
      print(`\nramp: ${rate} taps a second across the hub for ${STEP_MS / 1000} s`);
      await poisson("ramp", rate / VIEWERS, STEP_MS, rate);
      // The streamer's side of each tap (when its node held the money), before judging the step.
      driver.join(s.streamerTimes);
      const sum = summarize(driver.samples.filter((x) => x.phase === "ramp" && x.step === rate));
      steps.push({ rate, summary: sum });
      line(`${rate}/s`, sum);
      print(`  ${rate}/s: ${sum.held} held at the streamer's node (${Math.round((sum.heldRate ?? 0) * 100)}%); press → held p50 ${ms(sum.tapToHeld.p50)}, p95 ${ms(sum.tapToHeld.p95)}; ${sum.heldPerSecond ?? "—"} held/s`);
      if ((sum.heldRate ?? 0) < 0.9 || (sum.tapToHeld.p95 ?? Infinity) > 2000) {
        print(`  fewer than 90% held, or p95 press → held over 2 s: stopping the ramp at ${rate} taps a second`);
        break;
      }
      await sleep(4000);
    }
    result.steps = steps;
  }
  await hub.stop();
  // The streamer's side of each tap, then every summary again with it.
  driver.join(s.streamerTimes);
  for (const k of Object.keys(phases)) phases[k] = summarize(driver.samples.filter((x) => x.phase === k));
  if (result.steps) result.steps = (result.steps as Array<{ rate: number }>).map((st) => ({ rate: st.rate, summary: summarize(driver.samples.filter((x) => x.phase === "ramp" && x.step === st.rate)) }));

  print("\nChecks");
  const all = driver.samples;
  const unfinished = all.filter((x) => x.outcome.startsWith("unfinished") || x.outcome.startsWith("error"));
  check(`every one of the ${all.length} taps ended fired or not charged`, unfinished.length === 0, tally(unfinished.map((x) => x.outcome)));
  const cappedWithInvoice = all.filter((x) => CAP_REFUSALS.has(x.outcome) && x.hash);
  check("no tap refused by a limit had an invoice to pay", cappedWithInvoice.length === 0, cappedWithInvoice.length);
  if (!ramp) {
    const st = phases.steady!;
    check(`steady: ${st.fired} of the ${st.letThrough} taps the limits let through fired (at least 99%)`, (st.successRate ?? 0) >= 0.99, st.outcomes);
    check(`steady: press → fired p95 ${ms(st.tapToFired.p95)} (target 2000 ms)`, (st.tapToFired.p95 ?? Infinity) <= 2000, st.tapToFired);
    const b1 = phases["burst-1"]!;
    check(`burst-1: ${b1.fired} of ${b1.taps} fired (each streamer got ${VIEWERS / STREAMERS}, inside its burst of 16)`, b1.fired === b1.taps, b1.outcomes);
    const b3 = phases["burst-3"]!;
    check(`burst-3: ${b3.capped} of ${b3.taps} refused by the per-streamer limit before any money moved, and every tap let through fired`, b3.fired + b3.capped === b3.taps, b3.outcomes);
  }

  await sleep(2000);
  const after = await Promise.all(viewers.map((v) => settledBalance(v.node.rpc, s.H.pubkey)));
  const owed = viewers.map((v) => all.filter((x) => x.viewer === v.i && x.outcome === "fired").reduce((a, x) => a + BigInt(x.amount ?? "0") + BigInt(x.fee ?? "0"), 0n));
  const wrong = viewers.filter((v, i) => before[i]! - after[i]! !== owed[i]).map((v) => ({ viewer: v.i, charged: (before[v.i]! - after[v.i]!).toString(), fired: owed[v.i]!.toString() }));
  check(`each of the ${VIEWERS} viewers was charged exactly for its fired taps, and nothing is held`, wrong.length === 0, wrong);
  const hotkeys = new Set(EFFECTS.filter((e) => e.target.kind === "vts.hotkey").map((e) => e.id));
  const vtsWrong = s.streamers
    .map((x, i) => ({ slug: x.slug, ran: x.vts.triggered.length - vtsBefore[i]!, fired: all.filter((t) => t.streamer === x.slug && t.outcome === "fired" && hotkeys.has(t.effectId)).length }))
    .filter((x) => x.ran !== x.fired);
  check("VTube Studio ran exactly one hotkey per fired hotkey tap, on every streamer", vtsWrong.length === 0, vtsWrong);
  const anomalies = s.agentLogs.flatMap((l) => l.lines.filter((x) => x.level === "anomaly"));
  check("no agent logged an anomaly", anomalies.length === 0, anomalies.slice(0, 5));
  const hubChannelsAfter = (await s.H.rpc.listChannels({})).filter((c) => !c.is_acceptor && c.state.state_name === "ChannelReady").map((c) => c.channel_id).sort();
  const lost = hubChannelsBefore.filter((c) => !hubChannelsAfter.includes(c));
  check("every channel the hub opened was still open at the end", lost.length === 0, lost);

  result.phases = phases;
  result.relayRetries = relayRetries;
  result.overall = summarize(all.filter((x) => x.phase !== "warmup"));
  result.hub = hub.series;
  result.perSecond = perSecond(all);
  result.samples = all;
} catch (e) {
  check("the run went to the end", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
}

// The relay's and the agents' logs, for reading a failed run afterwards.
if (stack) {
  saveLog(join(DEVNET, "logs/load/relay.log"), stack.relayLog);
  stack.agentLogs.forEach((l, i) => saveLog(join(DEVNET, `logs/load/agent-${i + 1}.log`), l));
}
await stopFleet(crowdNodes).catch(() => undefined);
await stack?.stop().catch(() => undefined);
const pass = checks.length > 0 && checks.every((c) => c.ok);
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, `${name}.json`), `${JSON.stringify({ ...result, pass, finishedAt: new Date().toISOString(), checks }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1)}\n`);
print(`\n${pass ? "PASS" : "FAIL"}: ${checks.filter((c) => c.ok).length}/${checks.length} checks. Wrote docs/m6/${name}.json`);
process.exit(pass ? 0 : 1);
