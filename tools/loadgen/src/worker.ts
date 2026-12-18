/**
 * A worker for the WAN load run: viewer nodes (native fnn) in one region, each paying through the
 * hosted hub with the pay page's own paying logic, and optionally the streamers' overlays (the
 * headless overlay against a stand-in VTube Studio), as on a streamer's PC far from its node.
 * The coordinator (wan.ts) drives it over HTTP; every route but /health needs WORKER_TOKEN.
 *
 *   GET  /health                 region and node count (no token)
 *   GET  /time                   this machine's clock, for the coordinator's offset
 *   POST /setup                  start the viewer nodes: {count, relayUrl, hub: {pubkey, address}, slugs, epoch}
 *   POST /open                   give each a ready channel to the hub: {channelCkb, minSpendCkb, parallel?}
 *   POST /overlays               the streamers' overlays here: {streamers: [{slug, agentUrl, overlayToken}], hotkeys: [names]}
 *   GET  /overlays               what each stand-in VTube Studio ran
 *   POST /phase                  a tap schedule: {label, kind: "burst"|"poisson", n?, perViewer?, durationMs?, step?, effects, seed, startAt}
 *   GET  /balances               each viewer's settled balance with the hub (shannons)
 *   POST /clock                  each agent's clock minus this one's, from its /health: {urls}
 *   POST /close                  close every channel to the hub, cooperatively
 *   POST /sweep                  send each viewer wallet's CKB to {toArgs}
 *   POST /crowd                  test bots on the stage: the first {bots} viewers pledge to {slug}'s open goals, to {fillTo} of the target
 *   GET  /crowd                  what the bots have done; DELETE /crowd stops them
 *   GET  /jobs/:id               a long call's state and result
 *
 * With CROWD_RELAY_URL and CROWD_SLUG set, the worker starts the bots by itself when it boots (the
 * nodes' keys and channels are kept on the volume): CROWD_BOTS (default 3), CROWD_FILL (0.6),
 * CROWD_EVERY_S (40). Their wallets are funded and their channels opened once, by stage-bots.ts.
 *
 * Long calls answer {job} at once; the coordinator polls /jobs/:id. Keys made for the nodes are kept
 * in $DATA_DIR/keys.json, so their wallets can be swept back after the run.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { type Hex, ccc } from "@crowdcue/ckb";
import { fromHex } from "@crowdcue/fiber-rpc";
import { MockVts } from "@crowdcue/mock-vts";
import { RelayClient, Viewer, hubChannel, memoryStore, openHubChannel } from "@crowdcue/viewer";
import YAML from "yaml";
import { type HeadlessOverlay, headlessOverlay, settledBalance } from "../../e2e/src/stack.ts";
import { type CrowdViewer, Driver } from "./crowd.ts";
import { type FleetNode, startFleet } from "./fleet.ts";
import { type Chain, balanceOf, clientFor } from "./fund.ts";
import { type CrowdLoop, runStageCrowd } from "./stage-crowd.ts";
import { arrivals, rng } from "./stats.ts";

const env = process.env;
const TOKEN = env.WORKER_TOKEN ?? "";
if (TOKEN.length < 32) throw new Error("WORKER_TOKEN must be set (32 characters or more)");
const REGION = env.REGION ?? env.RAILWAY_REPLICA_REGION ?? "local";
const DATA = env.DATA_DIR ?? "/data";
const FNN = env.FNN ?? "fnn";
const TEMPLATE = env.VIEWER_TEMPLATE ?? "/usr/local/share/crowdcue/fnn-viewer-testnet.yml";
const CKB_RPC = env.CKB_RPC_URL ?? "https://testnet.ckbapp.dev/";
const PORT = Number(env.PORT ?? 8790);
const CKB = 100_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const keysFile = join(DATA, "keys.json");
const keys: Record<string, Hex> = existsSync(keysFile) ? JSON.parse(readFileSync(keysFile, "utf8")) : {};
const keepKey = (name: string, key: Hex) => {
  keys[name] = key;
  mkdirSync(DATA, { recursive: true });
  writeFileSync(keysFile, JSON.stringify(keys, null, 1), { mode: 0o600 });
};

let nodes: FleetNode[] = [];
let viewers: CrowdViewer[] = [];
let hub: { pubkey: string; address: string } | null = null;
let relay: RelayClient | null = null;
const chain: Chain = { kind: "testnet", ckbRpcUrl: CKB_RPC };
const client = clientFor(chain);
let driver = new Driver(Date.now(), REGION);
const overlays = new Map<string, { vts: MockVts; overlay: HeadlessOverlay }>();

// ---- Long calls -----------------------------------------------------------------------------------
const jobs = new Map<string, { state: "running" | "done" | "failed"; result?: unknown; error?: string; startedAt: number }>();
const job = (work: () => Promise<unknown>): string => {
  const id = randomBytes(6).toString("hex");
  jobs.set(id, { state: "running", startedAt: Date.now() });
  work().then(
    (result) => jobs.set(id, { state: "done", result, startedAt: jobs.get(id)!.startedAt }),
    (e: unknown) => jobs.set(id, { state: "failed", error: e instanceof Error ? (e.stack ?? e.message) : String(e), startedAt: jobs.get(id)!.startedAt }),
  );
  return id;
};

// ---- What each call does --------------------------------------------------------------------------
async function nodeView(v: CrowdViewer) {
  const [balance, ch] = await Promise.all([
    balanceOf(chain, v.node.args),
    hub ? hubChannel(v.node.rpc, hub.pubkey) : Promise.resolve({ state: "none" as const, channels: [] }),
  ]);
  const ready = ch.state === "ready";
  const spend = ready ? ch.channels.reduce((a, c) => (fromHex(c.local_balance) > a ? fromHex(c.local_balance) : a), 0n) : 0n;
  return { i: v.i, name: v.node.name, pubkey: v.node.pubkey, args: v.node.args, walletCkb: Number(balance / CKB), ready, spendCkb: Number(spend / CKB) };
}

async function setup(o: { count: number; relayUrl: string; hub: { pubkey: string; address: string }; slugs: string[]; epoch: number; p2pBase?: number; rpcBase?: number }) {
  hub = o.hub;
  driver = new Driver(o.epoch, REGION);
  if (nodes.length !== o.count) {
    for (const n of nodes) await n.stop().catch(() => undefined);
    const template = YAML.parse(readFileSync(TEMPLATE, "utf8").replaceAll("__CKB_RPC_URL__", CKB_RPC));
    nodes = await startFleet({ fnn: FNN, dir: join(DATA, "nodes"), logDir: join(DATA, "logs"), template, prefix: `wan-${REGION}`, count: o.count, p2pBase: o.p2pBase ?? 9100, rpcBase: o.rpcBase ?? 23100, parallel: 8, announce: false, onKey: keepKey, rustLog: "warn" });
  }
  const r = new RelayClient(o.relayUrl, { timeoutMs: 20_000 });
  relay = r;
  viewers = nodes.map((node, i) => ({ i, node, slug: o.slugs[i % o.slugs.length]!, viewer: new Viewer({ rpc: node.rpc, relay: r, store: memoryStore(), waitMs: 90_000 }) }));
  return { region: REGION, nodes: await Promise.all(viewers.map(nodeView)) };
}

async function open(o: { channelCkb: number; minSpendCkb: number; parallel?: number }) {
  if (!hub || !relay) throw new Error("call /setup first");
  const h = hub;
  const r = relay;
  const need: CrowdViewer[] = [];
  for (const v of viewers) {
    const view = await nodeView(v);
    if (!view.ready || view.spendCkb < o.minSpendCkb) need.push(v);
  }
  const failed: Array<{ i: number; error: string }> = [];
  const parallel = o.parallel ?? 6;
  for (let k = 0; k < need.length; k += parallel)
    await Promise.all(
      need.slice(k, k + parallel).map((v) =>
        openHubChannel(v.node.rpc, r, h, { fundingAmount: BigInt(o.channelCkb) * CKB, timeoutMs: 600_000 }).catch((e: unknown) =>
          failed.push({ i: v.i, error: e instanceof Error ? e.message : String(e) }),
        ),
      ),
    );
  return { opened: need.length - failed.length, failed, nodes: await Promise.all(viewers.map(nodeView)) };
}

async function startOverlays(o: { streamers: Array<{ slug: string; agentUrl: string; overlayToken: string }>; hotkeys: string[] }) {
  for (const s of o.streamers) {
    overlays.get(s.slug)?.overlay.stop();
    await overlays.get(s.slug)?.vts.stop();
    const vts = await new MockVts({ port: 0, hotkeys: o.hotkeys.map((name, k) => ({ hotkeyID: `${(k + 1).toString(16).padStart(2, "0")}${"5e".repeat(15)}`, name, type: "TriggerAnimation" })) }).start();
    overlays.set(s.slug, { vts, overlay: headlessOverlay(s.agentUrl.replace(/\/+$/, ""), s.overlayToken, vts.url) });
  }
  return overlayView();
}

const overlayView = () => Object.fromEntries([...overlays].map(([slug, o]) => [slug, { triggered: o.vts.triggered.length }]));

async function phase(o: { label: string; kind: "burst" | "poisson"; n?: number; perViewer?: number; durationMs?: number; step?: number; effects: string[]; seed: number; startAt: number }) {
  if (!viewers.length) throw new Error("call /setup first");
  const random = rng(o.seed);
  const pick = () => o.effects[Math.floor(random() * o.effects.length)]!;
  await driver.refresh(viewers);
  const retriesBefore = relay?.retries ?? 0;
  // Every worker starts at the same moment on the coordinator's clock (startAt is on this one's).
  const wait = o.startAt - Date.now();
  if (wait > 0) await sleep(wait);
  if (o.kind === "burst") {
    await Promise.all(viewers.flatMap((v) => Array.from({ length: o.n ?? 1 }, () => driver.tap(v, pick(), o.label, o.step))));
  } else {
    const t0 = Date.now();
    const all: Array<Promise<unknown>> = [];
    await Promise.all(
      viewers.map(async (v) => {
        for (const at of arrivals(o.perViewer!, o.durationMs!, random)) {
          const w = t0 + at - Date.now();
          if (w > 0) await sleep(w);
          all.push(driver.tap(v, pick(), o.label, o.step));
        }
      }),
    );
    await Promise.all(all);
  }
  // Relay calls that got no answer the first time and were made again (RelayClient).
  const relayRetries = (relay?.retries ?? 0) - retriesBefore;
  return { region: REGION, relayRetries, samples: driver.samples.filter((x) => x.phase === o.label && (o.step === undefined || x.step === o.step)) };
}

/** Each agent's clock minus this machine's, from the quickest of a few round trips to its /health. */
async function clock(o: { urls: string[] }) {
  return Promise.all(
    o.urls.map(async (url) => {
      let best = { offset: 0, rtt: Number.POSITIVE_INFINITY };
      for (let k = 0; k < 9; k++) {
        const t0 = Date.now();
        const h = (await (await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(10_000) })).json()) as { now?: number };
        const t1 = Date.now();
        if (typeof h.now !== "number") throw new Error(`${url} says nothing of its clock (an agent older than this worker)`);
        if (t1 - t0 < best.rtt) best = { offset: h.now - (t0 + t1) / 2, rtt: t1 - t0 };
      }
      return { url, offset: Math.round(best.offset), rtt: best.rtt };
    }),
  );
}

async function balances() {
  if (!hub) throw new Error("call /setup first");
  const h = hub;
  return Object.fromEntries(await Promise.all(viewers.map(async (v) => [v.i, (await settledBalance(v.node.rpc, h.pubkey)).toString()] as const)));
}

async function close() {
  if (!hub) throw new Error("call /setup first");
  const h = hub;
  let asked = 0;
  for (const v of viewers) {
    const chans = (await v.node.rpc.listChannels({ pubkey: h.pubkey as never })).filter((c) => c.state.state_name === "ChannelReady");
    for (const c of chans) {
      await v.node.rpc.shutdownChannel({ channel_id: c.channel_id, fee_rate: "0x3FC" as never });
      asked++;
    }
  }
  // Closed once the closing transaction is on chain: no channel with the hub is left open or closing.
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    let open = 0;
    for (const v of viewers) open += (await v.node.rpc.listChannels({ pubkey: h.pubkey as never })).filter((c) => c.state.state_name !== "Closed").length;
    if (!open) break;
    if (Date.now() > deadline) throw new Error(`${open} channels still closing after 15 minutes`);
    await sleep(5000);
  }
  return { asked };
}

async function sweep(o: { toArgs: Hex }) {
  const to = await ccc.Script.fromKnownScript(client, ccc.KnownScript.Secp256k1Blake160, o.toArgs);
  const sent: Array<{ name: string; ckb: number; tx: string }> = [];
  const skipped: Array<{ name: string; why: string }> = [];
  for (const [name, key] of Object.entries(keys)) {
    const signer = new ccc.SignerCkbPrivateKey(client, key);
    const balance = await balanceOf(chain, (await signer.getAddressObjSecp256k1()).script.args as Hex);
    if (balance < 62n * CKB) {
      skipped.push({ name, why: `${Number(balance) / 1e8} CKB` });
      continue;
    }
    const tx = ccc.Transaction.from({ outputs: [{ lock: to }] });
    await tx.completeInputsAll(signer);
    await tx.completeFeeChangeToOutput(signer, 0, 1000);
    sent.push({ name, ckb: Number(balance / CKB), tx: await signer.sendTransaction(tx) });
  }
  return { sent, skipped };
}

// ---- HTTP -----------------------------------------------------------------------------------------
const reply = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};
const body = (req: IncomingMessage) =>
  new Promise<any>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });

// ---- Test bots on the stage -----------------------------------------------------------------------
let crowd: CrowdLoop | null = null;
const logLine = (msg: string, fields?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...fields }));

function startCrowd(o: { slug: string; bots?: number; fillTo?: number; everyMs?: number }) {
  if (!relay || !viewers.length) throw new Error("call /setup first");
  const r = relay;
  const bots = Math.min(viewers.length, Math.max(1, o.bots ?? 3));
  const fillTo = Math.min(0.9, Math.max(0.1, o.fillTo ?? 0.6));
  crowd?.stop();
  crowd = runStageCrowd({
    slug: o.slug,
    rules: { bots, fillTo, minLeftMs: 45_000 },
    everyMs: Math.max(10_000, o.everyMs ?? 40_000),
    goals: async () => (await r.goals(o.slug)).goals,
    // Done once the pledge is held: Viewer.pledge itself follows it until the goal ends, minutes later.
    pledge: async (bot, goal, amount) => {
      const v = viewers[bot]!.viewer;
      const { info } = await v.streamer(o.slug);
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const finish = (err?: Error) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        const ended = (p: { phase: string; why?: unknown }) => new Error(`pledge ${p.phase}${p.why ? `: ${JSON.stringify(p.why)}` : ""}`);
        const timer = setTimeout(() => finish(new Error("not held within 60 s")), 60_000);
        void v
          .pledge(info, goal, goal.options[0]!.id, amount, (p) => {
            if (p.phase === "held" || p.phase === "fired") finish();
            else if (p.phase === "not_charged") finish(ended(p));
          })
          .then(
            (p) => finish(p.phase === "not_charged" ? ended(p) : undefined),
            (e: unknown) => finish(e instanceof Error ? e : new Error(String(e))),
          );
      });
    },
    log: logLine,
  });
  logLine("bots started", { slug: o.slug, bots, fillTo });
  return crowd.status();
}

/** Starts the bots by itself on boot, from CROWD_* (their channels are already open on the volume). */
async function autoCrowd() {
  const relayUrl = env.CROWD_RELAY_URL;
  const slug = env.CROWD_SLUG;
  if (!relayUrl || !slug) return;
  const bots = Number(env.CROWD_BOTS ?? 3);
  for (let attempt = 0; ; attempt++) {
    try {
      const info = await new RelayClient(relayUrl, { timeoutMs: 20_000 }).streamer(slug);
      await setup({ count: bots, relayUrl, hub: info.hub, slugs: [slug], epoch: Date.now() });
      startCrowd({ slug, bots, fillTo: Number(env.CROWD_FILL ?? 0.6), everyMs: Number(env.CROWD_EVERY_S ?? 40) * 1000 });
      return;
    } catch (e) {
      logLine("bots not started yet", { attempt, error: e instanceof Error ? e.message : String(e) });
      await sleep(Math.min(300_000, 15_000 * (attempt + 1)));
    }
  }
}

const server = createServer(async (req, res) => {
  const path = (req.url ?? "/").split("?")[0]!;
  try {
    if (req.method === "GET" && path === "/health") return reply(res, 200, { ok: true, region: REGION, nodes: nodes.length, overlays: overlays.size });
    if (String(req.headers.authorization ?? "") !== `Bearer ${TOKEN}`) return reply(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && path === "/time") return reply(res, 200, { now: Date.now(), region: REGION });
    if (req.method === "GET" && path.startsWith("/jobs/")) {
      const j = jobs.get(path.slice(6));
      return j ? reply(res, 200, j) : reply(res, 404, { error: "not_found" });
    }
    if (req.method === "GET" && path === "/overlays") return reply(res, 200, overlayView());
    if (req.method === "GET" && path === "/balances") return reply(res, 202, { job: job(balances) });
    if (req.method === "GET" && path === "/crowd") return reply(res, 200, crowd ? crowd.status() : { running: false });
    if (req.method === "DELETE" && path === "/crowd") {
      crowd?.stop();
      return reply(res, 200, crowd ? crowd.status() : { running: false });
    }
    if (req.method !== "POST") return reply(res, 404, { error: "not_found" });
    const b = await body(req);
    if (path === "/setup") return reply(res, 202, { job: job(() => setup(b)) });
    if (path === "/open") return reply(res, 202, { job: job(() => open(b)) });
    if (path === "/overlays") return reply(res, 200, await startOverlays(b));
    if (path === "/clock") return reply(res, 200, await clock(b));
    if (path === "/phase") return reply(res, 202, { job: job(() => phase(b)) });
    if (path === "/close") return reply(res, 202, { job: job(close) });
    if (path === "/sweep") return reply(res, 202, { job: job(() => sweep(b)) });
    if (path === "/crowd") return reply(res, 200, startCrowd(b));
    return reply(res, 404, { error: "not_found" });
  } catch (e) {
    return reply(res, 500, { error: "internal", message: e instanceof Error ? e.message : String(e) });
  }
});
server.listen(PORT, "0.0.0.0", () => console.log(`loadgen worker (${REGION}) listening on ${PORT}`));
void autoCrowd();

for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    server.close();
    crowd?.stop();
    for (const o of overlays.values()) o.overlay.stop();
    void Promise.all(nodes.map((n) => n.stop().catch(() => undefined))).then(() => process.exit(0));
  });
