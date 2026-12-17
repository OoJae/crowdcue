/**
 * The WAN load run: viewer nodes in three regions paying five streamers' nodes through the hosted
 * hub, over the public internet. Each region is a Railway service running the worker
 * (tools/loadgen/src/worker.ts, image infra/loadgen); the streamers are the streamer image
 * (infra/streamer) beside the hub, and their overlays run on one worker, as on a streamer's PC far
 * from its node. This machine only coordinates: it never carries a payment.
 *
 *   pnpm wan                  the run (hub, streamers and workers deployed; .testnet/wan.json written)
 *   pnpm wan --teardown       close every viewer channel, sweep the viewer wallets back here, cash out the streamers
 *
 * Options: --workers wan-us,wan-eu,wan-asia  --per-worker wan-us=17,wan-eu=16,wan-asia=17
 *          --streamers load-1,…,load-5  --overlays wan-eu  --steady-s 120  --steady-rate 15  --channel-ckb 160
 *          --wallet-ckb 235  --min-spend-ckb 30  --name load-wan  --verbose
 *          --funders <file>  a keys file like .testnet/keys.json; its wallets fund the viewers, in order,
 *                            and the teardown sweeps back to the first. Use one when the local testnet
 *                            nodes are busy, so the run never spends a cell their own transactions need.
 *
 * The profile is the local run's "real" one (tools/loadgen/src/local.ts): every limit a deployment
 * has, only the per-address ones raised, because each worker's viewers share its address.
 *   warmup   each viewer taps once
 *   steady   Poisson taps for `steady-s` seconds, at 75% of what each streamer takes (4 a second), or
 *            `steady-rate` taps a second across the hub
 *   burst-1  every viewer taps at once
 *   burst-3  every viewer taps three times at once: more than a streamer's burst of 16
 * Every phase starts at the same moment in every region (each worker's clock offset is measured).
 *
 * .testnet/wan.json (written when the services were made, never committed) holds each streamer's
 * agent URL with its control and overlay tokens, and each worker's URL and token. Viewer wallets are
 * funded from the local testnet wallets (.testnet/keys.json); --teardown sends what is left back.
 *
 * Writes docs/m6/<name>.json: every tap's timings, the viewer's (pressed, paying, in flight, ended)
 * and the streamer's (received, sent to the overlay, acked, settled; from each agent's
 * /studio/api/timings, moved onto the viewer's clock by a measured offset), the summaries per phase
 * and per region, the hub's counters over the run, and its CPU and memory as Railway measured them.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { type Hex, ccc } from "@crowdcue/ckb";
import { ROOT } from "../../e2e/src/stack.ts";
import { type Chain, balanceOf, clientFor, fund } from "./fund.ts";
import { LOAD_EFFECTS } from "./stack.ts";
import { PROJECT, runSeries } from "./railway-metrics.ts";
import { CAP_REFUSALS, type StreamerTimes, type Summary, type TapSample, perSecond, summarize, tally } from "./stats.ts";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string, dflt: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1]! : dflt;
};
const num = (n: string, dflt: number) => Number(opt(n, String(dflt)));

const HUB_URL = opt("hub", "https://hub-production-eded20a3.up.railway.app");
const WORKERS = opt("workers", "wan-us,wan-eu,wan-asia").split(",");
const PER_WORKER = Object.fromEntries(opt("per-worker", "wan-us=17,wan-eu=16,wan-asia=17").split(",").map((kv) => [kv.split("=")[0]!, Number(kv.split("=")[1])]));
const STREAMERS = opt("streamers", "load-1,load-2,load-3,load-4,load-5").split(",");
const OVERLAYS_ON = opt("overlays", "wan-eu");
const STEADY_MS = num("steady-s", 120) * 1000;
const CHANNEL_CKB = num("channel-ckb", 160);
const WALLET_CKB = num("wallet-ckb", 235);
const MIN_SPEND_CKB = num("min-spend-ckb", 30);
const NAME = opt("name", "load-wan");
const verbose = flag("verbose");
/** What each streamer takes: the relay's default per-streamer rate. */
const STREAMER_RATE = 4;
/** Steady taps a second across the hub. */
const STEADY_RATE = num("steady-rate", 0.75 * STREAMER_RATE * STREAMERS.length);
const CKB = 100_000_000n;
const EFFECTS = LOAD_EFFECTS;
const HOTKEYS = EFFECTS.filter((e) => e.target.kind === "vts.hotkey").map((e) => e.target.hotkeyName!);
const chain: Chain = { kind: "testnet", ckbRpcUrl: "https://testnet.ckbapp.dev/" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const print = (s: string) => console.log(s);
const ms = (x: number | null) => (x === null ? "—" : `${x} ms`);
const json = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

// ---- The services ---------------------------------------------------------------------------------
interface WanFile {
  streamers: Record<string, { serviceId: string; url: string; overlayToken: string; controlToken: string }>;
  workers: Record<string, { region: string; url: string; token: string }>;
}
const wan = JSON.parse(readFileSync(join(ROOT, ".testnet/wan.json"), "utf8")) as WanFile;
const localKeys = JSON.parse(readFileSync(join(ROOT, ".testnet/keys.json"), "utf8")) as Record<string, { args: Hex; privateKey: Hex }>;
const FUNDERS_FILE = opt("funders", "");
const funderKeys = FUNDERS_FILE ? (JSON.parse(readFileSync(FUNDERS_FILE, "utf8")) as Record<string, { args: Hex; privateKey: Hex }>) : localKeys;
const funderOrder = FUNDERS_FILE ? Object.keys(funderKeys) : ["hub", "viewer", "streamer", "treasury"];

class Worker {
  offset = 0;
  constructor(
    readonly name: string,
    readonly region: string,
    private readonly url: string,
    private readonly token: string,
  ) {}

  private async raw(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<{ status: number; body: any }> {
    const r = await fetch(`${this.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: json(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  }

  /** Calls a route; a long one answers {job}, which is polled until it is done. */
  async call<T>(method: string, path: string, body?: unknown, jobTimeoutMs = 30 * 60_000): Promise<T> {
    const r = await this.raw(method, path, body);
    if (r.status === 202 && r.body?.job) {
      const deadline = Date.now() + jobTimeoutMs;
      for (;;) {
        await sleep(2000);
        const j = await this.raw("GET", `/jobs/${r.body.job}`).catch(() => null);
        if (j?.body?.state === "done") return j.body.result as T;
        if (j?.body?.state === "failed") throw new Error(`${this.name} ${path}: ${String(j.body.error).split("\n").slice(0, 3).join(" | ")}`);
        if (Date.now() > deadline) throw new Error(`${this.name} ${path}: still running after ${jobTimeoutMs / 60_000} min`);
      }
    }
    if (r.status >= 400) throw new Error(`${this.name} ${path}: ${r.status} ${json(r.body)}`);
    return r.body as T;
  }

  /** This worker's clock minus ours, from the quickest of a few round trips. */
  async measureOffset(): Promise<{ offset: number; rtt: number }> {
    let best = { offset: 0, rtt: Infinity };
    for (let k = 0; k < 7; k++) {
      const t0 = Date.now();
      const r = await this.raw("GET", "/time");
      const t1 = Date.now();
      if (t1 - t0 < best.rtt) best = { offset: (r.body.now as number) - (t0 + t1) / 2, rtt: t1 - t0 };
    }
    this.offset = Math.round(best.offset);
    return { offset: this.offset, rtt: best.rtt };
  }
}

class Agent {
  private session: string | null = null;
  constructor(
    readonly slug: string,
    readonly url: string,
    private readonly controlToken: string,
    readonly overlayToken: string,
  ) {}

  async health(): Promise<any> {
    return (await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(15_000) })).json();
  }

  /** When each recent tap reached each state, on the agent's clock. */
  async timings(since: number): Promise<Map<string, StreamerTimes>> {
    const r = await this.studio<{ taps: Array<{ hash: string } & StreamerTimes> }>("GET", `timings?since=${since}`);
    return new Map(r.taps.map(({ hash, ...t }) => [hash, t]));
  }

  /** The studio's API: signs in with the control token as the setup code. */
  async studio<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.session) {
      const r = await fetch(`${this.url}/studio/api/session`, { method: "POST", headers: { origin: this.url, "content-type": "application/json" }, body: json({ setupCode: this.controlToken }), signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`${this.slug}: studio sign-in ${r.status}`);
      this.session = ((await r.json()) as { token: string }).token;
    }
    const r = await fetch(`${this.url}/studio/api/${path}`, { method, headers: { authorization: `Bearer ${this.session}`, "content-type": "application/json" }, ...(body !== undefined ? { body: json(body) } : {}), signal: AbortSignal.timeout(30_000) });
    const out = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${this.slug}: ${method} ${path} ${r.status} ${json(out)}`);
    return out as T;
  }
}

const workers = WORKERS.map((n) => {
  const w = wan.workers[n];
  if (!w) throw new Error(`no worker ${n} in .testnet/wan.json`);
  return new Worker(n, w.region, w.url, w.token);
});
const agents = STREAMERS.map((slug) => {
  const s = wan.streamers[slug];
  if (!s) throw new Error(`no streamer ${slug} in .testnet/wan.json`);
  return new Agent(slug, s.url, s.controlToken, s.overlayToken);
});
const hubHealth = async (): Promise<any> => (await fetch(`${HUB_URL}/api/health`, { signal: AbortSignal.timeout(15_000) })).json();

// ---- Teardown -------------------------------------------------------------------------------------
if (flag("teardown")) {
  const viewerWallet = FUNDERS_FILE ? funderKeys[funderOrder[0]!]!.args : localKeys.viewer!.args;
  const streamerWallet = localKeys.streamer!.args;
  const streamerAddress = (await ccc.Address.fromScript(await ccc.Script.fromKnownScript(clientFor(chain), ccc.KnownScript.Secp256k1Blake160, streamerWallet), clientFor(chain))).toString();
  await Promise.all(
    workers.map(async (w) => {
      print(`${w.name}: closing every viewer channel to the hub`);
      const c = await w.call<{ asked: number }>("POST", "/close", {});
      print(`${w.name}: ${c.asked} channels closed; sweeping the viewer wallets to the ${FUNDERS_FILE ? "first funder's" : "local viewer"} wallet`);
      const s = await w.call<{ sent: Array<{ ckb: number; tx: string }>; skipped: unknown[] }>("POST", "/sweep", { toArgs: viewerWallet });
      print(`${w.name}: swept ${s.sent.reduce((a, x) => a + x.ckb, 0)} CKB in ${s.sent.length} transactions (${s.skipped.length} wallets too small to sweep)`);
    }),
  );
  for (const a of agents) {
    await a.studio("POST", "stream/end").catch((e: unknown) => print(`${a.slug}: ${String(e)}`));
    const r = await a.studio<any>("POST", "cashout", { to: streamerAddress }).catch((e: unknown) => ({ error: String(e) }));
    print(`${a.slug}: cash-out ${json(r).slice(0, 200)}`);
  }
  print(`${FUNDERS_FILE ? "the first funder's" : "viewer"} wallet now holds ${(await balanceOf(chain, viewerWallet)) / CKB} CKB`);
  process.exit(0);
}

// ---- The run --------------------------------------------------------------------------------------
const checks: Array<{ name: string; ok: boolean; detail?: unknown }> = [];
const check = (n: string, ok: boolean, detail?: unknown) => {
  checks.push({ name: n, ok, ...(detail !== undefined ? { detail } : {}) });
  print(`${ok ? "  ok  " : "  FAIL"} ${n}${!ok && detail !== undefined ? `\n         ${json(detail).slice(0, 600)}` : ""}`);
  return ok;
};
const notes: string[] = [];
const line = (label: string, s: Summary) =>
  print(`  ${label}: ${s.taps} taps, ${s.fired} fired, ${s.capped} refused by a limit, ${s.unfinished} unfinished; press → "Fired" on the page p50 ${ms(s.tapToFired.p50)}, p95 ${ms(s.tapToFired.p95)}, p99 ${ms(s.tapToFired.p99)}`);
/** With the streamer's times joined: press → on screen (the overlay's ack) and → held at the streamer's node. */
const screenLine = (label: string, s: Summary) =>
  print(`  ${label}: press → on screen p50 ${ms(s.tapToScreen.p50)}, p95 ${ms(s.tapToScreen.p95)}; press → held at the streamer p50 ${ms(s.tapToHeld.p50)}, p95 ${ms(s.tapToHeld.p95)}; "Fired" on the page p50 ${ms(s.tapToFired.p50)}, p95 ${ms(s.tapToFired.p95)}`);

const startedAt = new Date();
const EPOCH = Date.now();
const result: Record<string, unknown> = {
  run: "load",
  profile: "real",
  chain: "testnet",
  network: "wan",
  startedAt: startedAt.toISOString(),
};
const all: TapSample[] = [];
const totalViewers = workers.reduce((a, w) => a + (PER_WORKER[w.name] ?? 17), 0);

try {
  // The hub and the streamers, as deployed.
  const h = await hubHealth();
  const hub = { pubkey: h.hub.pubkey as string, address: h.hub.nativeAddress as string };
  if (!hub.address) throw new Error("the hub has no TCP address for native nodes (nativeAddress)");
  const notReady = STREAMERS.filter((s) => h.streamers?.[s]?.hubChannel !== "ready" || !h.streamers?.[s]?.online);
  if (notReady.length) throw new Error(`streamers not online with a ready hub channel: ${notReady.join(", ")}`);
  print(`Hub ${hub.pubkey.slice(0, 10)}… at ${HUB_URL}; ${STREAMERS.length} streamers online with a ready channel from it`);

  print("Clocks");
  const clocks: Record<string, { offset: number; rtt: number }> = {};
  for (const w of workers) {
    clocks[w.name] = await w.measureOffset();
    print(`  ${w.name} (${w.region}): offset ${clocks[w.name]!.offset} ms, round trip ${clocks[w.name]!.rtt} ms`);
  }

  print("Effects: the load run's three hotkeys and an alert on every streamer");
  for (const a of agents) await a.studio("PUT", "effects", { effects: EFFECTS });

  const ow = workers.find((w) => w.name === OVERLAYS_ON) ?? workers[0]!;
  print(`Overlays: one per streamer on ${ow.name} (${ow.region}), each with a stand-in VTube Studio`);
  await ow.call("POST", "/overlays", { streamers: agents.map((a) => ({ slug: a.slug, agentUrl: a.url, overlayToken: a.overlayToken })), hotkeys: HOTKEYS });
  for (let k = 0; ; k++) {
    const hs = await Promise.all(agents.map((a) => a.health()));
    const waiting = hs.filter((x) => !x.overlay?.connected || x.status?.paused).map((x) => `${x.slug}:${x.status?.paused ?? "no overlay"}`);
    if (!waiting.length) break;
    if (k > 30) throw new Error(`overlays not ready: ${waiting.join(", ")}`);
    await sleep(2000);
  }

  print(`Viewers: ${workers.map((w) => `${PER_WORKER[w.name] ?? 17} in ${w.region}`).join(", ")}`);
  let base = 0;
  const setups = await Promise.all(
    workers.map((w) => {
      const count = PER_WORKER[w.name] ?? 17;
      // Viewer g (counted across all workers) taps streamer g mod 5, so each gets the same number.
      const slugs = STREAMERS.map((_, k) => STREAMERS[(base + k) % STREAMERS.length]!);
      base += count;
      return w.call<{ nodes: Array<{ i: number; args: Hex; walletCkb: number; ready: boolean; spendCkb: number }> }>("POST", "/setup", { count, relayUrl: HUB_URL, hub, slugs, epoch: EPOCH + w.offset }, 15 * 60_000);
    }),
  );

  // Wallets: what each viewer needs to open its channel, from the local testnet wallets in turn.
  const short = setups.flatMap((s) => s.nodes.filter((n) => (!n.ready || n.spendCkb < MIN_SPEND_CKB) && n.walletCkb < WALLET_CKB - 5).map((n) => ({ args: n.args, amount: BigInt(WALLET_CKB - n.walletCkb) * CKB })));
  if (short.length) {
    print(`Funding ${short.length} viewer wallets (${short.reduce((a, x) => a + x.amount, 0n) / CKB} CKB) from ${FUNDERS_FILE ? FUNDERS_FILE.split("/").pop() : "the local testnet wallets"}`);
    let rest = short;
    for (const from of funderOrder) {
      if (!rest.length) break;
      const k = funderKeys[from];
      if (!k) continue;
      let left = (await balanceOf(chain, k.args)) - 100n * CKB;
      const take: typeof rest = [];
      while (rest.length && left >= rest[0]!.amount) {
        left -= rest[0]!.amount;
        take.push(rest.shift()!);
      }
      if (!take.length) continue;
      const hashes = await fund(chain, k.privateKey, take);
      print(`  ${take.length} from the ${from} wallet: ${hashes.join(", ")}`);
    }
    if (rest.length) throw new Error(`the funding wallets are ${rest.reduce((a, x) => a + x.amount, 0n) / CKB} CKB short for ${rest.length} viewers`);
  }

  print(`Channels: each viewer opens ${CHANNEL_CKB} CKB to the hub (at least ${MIN_SPEND_CKB} CKB to spend)`);
  const t0 = Date.now();
  const opens = await Promise.all(workers.map((w) => w.call<{ opened: number; failed: Array<{ i: number; error: string }>; nodes: Array<{ ready: boolean }> }>("POST", "/open", { channelCkb: CHANNEL_CKB, minSpendCkb: MIN_SPEND_CKB, parallel: 6 }, 40 * 60_000)));
  opens.forEach((o, k) => print(`  ${workers[k]!.name}: ${o.opened} opened, ${o.failed.length} failed${o.failed.length ? ` (${json(tally(o.failed.map((f) => f.error.slice(0, 240))))})` : ""}`));
  const unready = opens.reduce((a, o) => a + o.nodes.filter((n) => !n.ready).length, 0);
  if (unready) throw new Error(`${unready} viewers have no ready channel to the hub`);
  const openSeconds = Math.round((Date.now() - t0) / 1000);
  print(`  every viewer has a ready channel (${openSeconds} s)`);

  result.setup = {
    viewers: totalViewers,
    streamers: STREAMERS.length,
    viewersPerStreamer: totalViewers / STREAMERS.length,
    workers: workers.map((w) => ({ name: w.name, region: w.region, viewers: PER_WORKER[w.name] ?? 17, clock: clocks[w.name] })),
    overlays: { on: ow.name, region: ow.region, note: "the headless overlay (the OBS page's own code) and a stand-in VTube Studio per streamer" },
    hub: { url: HUB_URL, region: "us-east4", pubkey: hub.pubkey, host: "Railway" },
    streamersAt: "us-east4 (Railway), beside the hub",
    channel: (BigInt(CHANNEL_CKB) * CKB).toString(),
    steadyRate: STEADY_RATE,
    opened: opens.reduce((a, o) => a + o.opened, 0),
    openSeconds,
    effects: EFFECTS.map((e) => ({ id: e.id, price: e.price, target: e.target.kind })),
    relayLimits: { perAddress: "raised: each worker's viewers share its address", rest: "the deployed defaults" },
    agentLimits: "the deployed defaults",
    fnn: "0.10.1 (nervos/fiber:0.10.1 image) on every node",
  };

  // Each agent's clock as each worker sees it, to put the streamer's times on the viewer's clock.
  type AgentClock = { url: string; offset: number; rtt: number };
  const agentClocks = async () => Object.fromEntries(await Promise.all(workers.map(async (w) => [w.name, Object.fromEntries((await w.call<AgentClock[]>("POST", "/clock", { urls: agents.map((a) => a.url) })).map((c, k) => [agents[k]!.slug, { offset: c.offset, rtt: c.rtt }]))] as const)));
  const clocksBefore = await agentClocks();
  for (const w of workers) print(`  ${w.name} ↔ streamers: ${STREAMERS.map((sl) => `${sl} ${clocksBefore[w.name]![sl]!.offset} ms (round trip ${clocksBefore[w.name]![sl]!.rtt} ms)`).join(", ")}`);
  (result.setup as Record<string, unknown>).agentClocks = clocksBefore;

  const balancesOf = async () => Object.fromEntries((await Promise.all(workers.map(async (w) => Object.entries(await w.call<Record<string, string>>("GET", "/balances")).map(([i, b]) => [`${w.region}/${i}`, BigInt(b)] as const)))).flat());
  const before = await balancesOf();
  const vtsBefore = await ow.call<Record<string, { triggered: number }>>("GET", "/overlays");

  // The hub's counters every 2 s through the run.
  const hubSeries: Array<{ t: number; streamers: Record<string, { handed: number; fired: number; released: number }>; viewers: number }> = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const x = await hubHealth().catch(() => null);
      if (x) hubSeries.push({ t: Date.now() - EPOCH, viewers: x.viewers?.viewers ?? 0, streamers: Object.fromEntries(STREAMERS.map((s) => [s, { handed: x.streamers?.[s]?.handed ?? 0, fired: x.streamers?.[s]?.fired ?? 0, released: x.streamers?.[s]?.released ?? 0 }])) });
      await sleep(2000);
    }
  })();

  const phases: Record<string, Summary> = {};
  const relayRetries: Record<string, number> = {};
  let seed = 20261215;
  const runPhase = async (label: string, spec: { kind: "burst"; n: number } | { kind: "poisson"; perViewer: number; durationMs: number }) => {
    const startAt = Date.now() + 8000;
    const out = await Promise.all(
      workers.map((w, k) => w.call<{ region: string; relayRetries: number; samples: TapSample[] }>("POST", "/phase", { label, ...spec, effects: EFFECTS.map((e) => e.id), seed: seed + k * 7919, startAt: startAt + w.offset }, 20 * 60_000)),
    );
    seed += 104729;
    const got = out.flatMap((o) => o.samples);
    all.push(...got);
    relayRetries[label] = out.reduce((a, o) => a + (o.relayRetries ?? 0), 0);
    if (relayRetries[label]) print(`  ${label}: ${relayRetries[label]} relay calls got no answer the first time and were made again`);
    phases[label] = summarize(got);
    line(label, phases[label]!);
  };

  print("\nwarmup: each viewer taps once");
  await runPhase("warmup", { kind: "burst", n: 1 });
  await sleep(3000);
  const perViewer = STEADY_RATE / totalViewers;
  print(`\nsteady: ${(perViewer * totalViewers).toFixed(1)} taps a second across the hub (${(perViewer * (totalViewers / STREAMERS.length)).toFixed(1)} per streamer) for ${STEADY_MS / 1000} s`);
  await runPhase("steady", { kind: "poisson", perViewer, durationMs: STEADY_MS });
  await sleep(5000);
  print("\nburst-1: every viewer taps at once");
  await runPhase("burst-1", { kind: "burst", n: 1 });
  await sleep(5000);
  print("\nburst-3: every viewer taps three times at once");
  await runPhase("burst-3", { kind: "burst", n: 3 });
  sampling = false;
  await sampler;

  // The streamer's side of each tap, from each agent, on the worker's clock: offset = agent − worker
  // (the mean of the measurements before and after the phases).
  const clocksAfter = await agentClocks();
  (result as Record<string, unknown>).agentClocksAfter = clocksAfter;
  const streamerTimes = new Map(await Promise.all(agents.map(async (a) => [a.slug, await a.timings(EPOCH - 10 * 60_000)] as const)));
  let joined = 0;
  for (const x of all) {
    const t = x.hash ? streamerTimes.get(x.streamer)?.get(x.hash) : undefined;
    const w = workers.find((v) => v.region === x.region);
    if (!t || !w) continue;
    const offset = (clocksBefore[w.name]![x.streamer]!.offset + clocksAfter[w.name]![x.streamer]!.offset) / 2;
    const epochW = EPOCH + w.offset;
    x.s = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round((v as number) - offset - epochW)])) as StreamerTimes;
    joined++;
  }
  print(`\nThe streamers' side joined for ${joined} of ${all.filter((x) => x.hash).length} taps that had an invoice`);
  for (const k of Object.keys(phases)) {
    phases[k] = summarize(all.filter((x) => x.phase === k));
    screenLine(k, phases[k]!);
  }

  print("\nChecks");
  const unfinished = all.filter((x) => x.outcome.startsWith("unfinished") || x.outcome.startsWith("error"));
  check(`every one of the ${all.length} taps ended fired or not charged`, unfinished.length === 0, tally(unfinished.map((x) => x.outcome)));
  const cappedWithInvoice = all.filter((x) => CAP_REFUSALS.has(x.outcome) && x.hash);
  check("no tap refused by a limit had an invoice to pay", cappedWithInvoice.length === 0, cappedWithInvoice.length);
  const st = phases.steady!;
  check(`steady: ${st.fired} of the ${st.letThrough} taps the limits let through fired (at least 99%)`, (st.successRate ?? 0) >= 0.99, st.outcomes);
  check(`steady: press → on screen p50 ${ms(st.tapToScreen.p50)} (target 800 ms)`, (st.tapToScreen.p50 ?? Infinity) <= 800, st.tapToScreen);
  check(`steady: press → on screen p95 ${ms(st.tapToScreen.p95)} (target 2000 ms)`, (st.tapToScreen.p95 ?? Infinity) <= 2000, st.tapToScreen);
  check(`steady: press → "Fired" on the viewer's page p95 ${ms(st.tapToFired.p95)} (target 2000 ms)`, (st.tapToFired.p95 ?? Infinity) <= 2000, st.tapToFired);
  const b1 = phases["burst-1"]!;
  check(`burst-1: ${b1.fired} of ${b1.taps} fired (each streamer got ${totalViewers / STREAMERS.length}, inside its burst of 16)`, b1.fired === b1.taps, b1.outcomes);
  const b3 = phases["burst-3"]!;
  check(`burst-3: ${b3.capped} of ${b3.taps} refused by the per-streamer limit before any money moved, and every tap let through fired`, b3.fired + b3.capped === b3.taps, b3.outcomes);

  await sleep(3000);
  const after = await balancesOf();
  const wrong: unknown[] = [];
  for (const w of workers)
    for (let i = 0; i < (PER_WORKER[w.name] ?? 17); i++) {
      const key = `${w.region}/${i}`;
      const owed = all.filter((x) => x.region === w.region && x.viewer === i && x.outcome === "fired").reduce((a, x) => a + BigInt(x.amount ?? "0") + BigInt(x.fee ?? "0"), 0n);
      const charged = before[key]! - after[key]!;
      if (charged !== owed) wrong.push({ viewer: key, charged: charged.toString(), fired: owed.toString() });
    }
  check(`each of the ${totalViewers} viewers was charged exactly for its fired taps, and nothing is held`, wrong.length === 0, wrong);
  const vtsAfter = await ow.call<Record<string, { triggered: number }>>("GET", "/overlays");
  const hotkeys = new Set(EFFECTS.filter((e) => e.target.kind === "vts.hotkey").map((e) => e.id));
  const vtsWrong = STREAMERS.map((slug) => ({ slug, ran: vtsAfter[slug]!.triggered - vtsBefore[slug]!.triggered, fired: all.filter((t) => t.streamer === slug && t.outcome === "fired" && hotkeys.has(t.effectId)).length })).filter((x) => x.ran !== x.fired);
  check("VTube Studio ran exactly one hotkey per fired hotkey tap, on every streamer", vtsWrong.length === 0, vtsWrong);
  const hEnd = await hubHealth();
  const lost = STREAMERS.filter((s) => hEnd.streamers?.[s]?.hubChannel !== "ready");
  check("every streamer's channel from the hub was still ready at the end", lost.length === 0, lost);

  // The agents' anomalies, from their logs on Railway (stderr, one JSON object a line).
  const anomalies: string[] = [];
  let logsRead = 0;
  for (const slug of STREAMERS) {
    const r = spawnSync("railway", ["logs", "-p", PROJECT, "-e", "production", "-s", slug, "--since", startedAt.toISOString(), "-n", "5000", "--json"], { encoding: "utf8", maxBuffer: 64 * 2 ** 20 });
    if (r.status !== 0) continue;
    logsRead++;
    for (const l of r.stdout.split("\n")) if (l.includes('\\"level\\":\\"anomaly\\"') || l.includes('"level":"anomaly"')) anomalies.push(`${slug}: ${l.slice(0, 300)}`);
  }
  if (logsRead === STREAMERS.length) check("no agent logged an anomaly", anomalies.length === 0, anomalies.slice(0, 5));
  else notes.push(`the agents' logs could be read for ${logsRead} of ${STREAMERS.length} streamers, so anomalies were not checked`);

  // H's CPU and memory, as Railway measured them over the run: a summary, and every service's 30 s samples.
  const m = spawnSync("railway", ["metrics", "-p", PROJECT, "-e", "production", "-s", "hub", "--since", startedAt.toISOString(), "--json"], { encoding: "utf8", maxBuffer: 16 * 2 ** 20 });
  if (m.status === 0) {
    try {
      result.hubMetrics = JSON.parse(m.stdout);
    } catch {
      notes.push("Railway's metrics for the hub were not JSON");
    }
  } else notes.push(`Railway's metrics for the hub could not be read: ${m.stderr.slice(0, 200)}`);
  // Railway's samples lag a little: the last half-minute of the run may be missing (pnpm railway-metrics fills it in later).
  result.railway = runSeries(["hub", ...STREAMERS, ...workers.map((w) => w.name)], startedAt, new Date());

  result.phases = phases;
  result.regions = Object.fromEntries(workers.map((w) => [w.region, summarize(all.filter((x) => x.region === w.region && x.phase === "steady"))]));
  result.relayRetries = relayRetries;
  result.overall = summarize(all.filter((x) => x.phase !== "warmup"));
  result.hubSeries = hubSeries;
  result.perSecond = perSecond(all);
  notes.push("Streamer-side times (received, firing, acked, settled, released) are on the agent's clock, moved to each worker's by an offset measured from the worker to the agent's /health before and after the phases (agentClocks); its error is at most half that round trip, and in practice much less.");
  notes.push("A sample's `held` is the viewer's own node reporting the payment in flight (the first hop); held at the streamer's node is `s.received`.");
  for (const [region, s] of Object.entries(result.regions as Record<string, Summary>)) screenLine(`steady from ${region}`, s);
  print(`  steady, where the time goes (p50): ${Object.entries(phases.steady!.parts).map(([k, v]) => `${k} ${ms(v.p50)}`).join(", ")}`);
} catch (e) {
  check("the run went to the end", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
}

result.samples = all;
result.notes = notes;
const pass = checks.length > 0 && checks.every((c) => c.ok);
mkdirSync(join(ROOT, "docs/m6"), { recursive: true });
writeFileSync(join(ROOT, "docs/m6", `${NAME}.json`), `${JSON.stringify({ ...result, pass, finishedAt: new Date().toISOString(), checks }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1)}\n`);
print(`\n${pass ? "PASS" : "FAIL"}: ${checks.filter((c) => c.ok).length}/${checks.length} checks. Wrote docs/m6/${NAME}.json`);
if (verbose) print(json(notes));
process.exit(pass ? 0 : 1);
