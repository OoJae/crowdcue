/**
 * M5, the streamer's one-click node, end to end on the local devnet: the image a streamer deploys
 * (infra/streamer), run the way they run it.
 *
 *   pnpm e2e:image          (devnet B running: pnpm devnet:b:start; Docker running)
 *
 * Builds the image (cached after the first time) and runs it with nothing but environment
 * variables and a volume, against a relay on this machine with the treasury's start-up grant on.
 * The container's node starts with an empty wallet. Checks that:
 *   - it starts by itself, makes its own key (encrypted on the volume), serves the studio and the
 *     overlay page, and keeps each process's secrets away from the other;
 *   - the relay's grant tops the empty wallet up, the hub waits to open its channel until the node
 *     can pay its side, and the node accepts it;
 *   - a viewer's tap fires on an overlay connected to the container, and is charged;
 *   - `docker restart` stops it cleanly and brings back the same node, channel, studio sign-in
 *     and tap journal;
 *   - End stream and cash-out close the channel, and the takings land in the node's wallet.
 * Writes docs/m5/image-e2e.json; the container's and the relay's logs go to the devnet's logs/.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromHex } from "@crowdcue/fiber-rpc";
import { MockVts } from "@crowdcue/mock-vts";
import type { StreamerInfo } from "@crowdcue/protocol";
import { RelayConfig, startRelay } from "@crowdcue/relay";
import { RelayClient, Viewer, memoryStore, openHubChannel, verifyReceipt } from "@crowdcue/viewer";
import YAML from "yaml";
import { CKB, DEVNET, ROOT, deployment, headlessOverlay, node, recordingLogger, saveLog, settledBalance, treasuryConfig, until } from "./stack.ts";

const verbose = process.argv.includes("--verbose");
/** Leave the container and its volume behind, to look at afterwards. */
const keep = process.argv.includes("--keep");
const IMAGE = process.env.IMAGE ?? "crowdcue-streamer:e2e";
const SLUG = "nova";
/** What the treasury tops a streamer's node up to: two CKB channels and a change cell (spike 2), with margin. */
const GRANT = 270n * CKB;
const OUT = join(ROOT, "docs/m5");

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
  checks.push({ name, ok, ...(detail !== undefined ? { detail: typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) } : {}) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n         ${checks.at(-1)!.detail}` : ""}`);
  return ok;
}
const step = (title: string) => console.log(`\n${title}`);
const ckb = (shannons: bigint) => `${Number(shannons) / 1e8} CKB`;
const hex = (bytes: number) => randomBytes(bytes).toString("hex");

function docker(args: string[], opts: { input?: string; quiet?: boolean } = {}): string {
  const r = spawnSync("docker", args, { cwd: ROOT, encoding: "utf8", ...(opts.input !== undefined ? { input: opts.input } : {}), maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    if (opts.quiet) return "";
    throw new Error(`docker ${args[0]} failed (${r.status}): ${(r.stderr || r.stdout).trim().slice(-2000)}`);
  }
  return r.stdout.trim();
}

const t0 = Date.now();
const result: Record<string, unknown> = { startedAt: new Date(t0).toISOString(), image: IMAGE };
const dep = deployment();
const [H, V] = await Promise.all([node("hub"), node("viewer")]);
if (!docker(["version", "--format", "{{.Server.Version}}"], { quiet: true })) throw new Error("Docker isn't answering: start Docker first");

// ---- The image ------------------------------------------------------------------------------------
step("0. Build the image");
{
  const start = Date.now();
  const r = spawnSync("docker", ["build", "-f", "infra/streamer/Dockerfile", "-t", IMAGE, "."], { cwd: ROOT, stdio: verbose ? "inherit" : "pipe", encoding: "utf8" });
  if (r.status !== 0) throw new Error(`docker build failed:\n${(r.stderr ?? "").slice(-3000)}`);
  result.buildMs = Date.now() - start;
  result.imageBytes = Number(docker(["image", "inspect", "-f", "{{.Size}}", IMAGE]));
  check(`built ${IMAGE} (${Math.round(Number(result.imageBytes) / 1e6)} MB) in ${Math.round(Number(result.buildMs) / 1000)} s`, true);
}

// fnn's config for this devnet, written as the image's testnet one is: no announcement, no
// bootnodes, nothing accepted by itself, RPC on loopback, the CKB RPC filled in by the entrypoint.
const devDir = mkdtempSync(join(tmpdir(), "crowdcue-image-devnet-"));
const envDir = mkdtempSync(join(tmpdir(), "crowdcue-image-env-"));
{
  const cfg = YAML.parse(readFileSync(join(DEVNET, "nodes/streamer/config.yml"), "utf8")) as Record<string, Record<string, unknown>>;
  const f = cfg.fiber!;
  copyFileSync(String(f.chain), join(devDir, "dev.toml"));
  f.chain = "/devnet/dev.toml";
  f.listening_addr = "/ip4/0.0.0.0/tcp/8228";
  f.announced_addrs = [];
  f.announce_listening_addr = false;
  f.auto_announce_node = false;
  delete f.announced_node_name;
  f.bootnode_addrs = [];
  f.store_sync_writes = true;
  f.auto_accept_channel_ckb_funding_amount = 0;
  cfg.rpc!.listening_addr = "127.0.0.1:8227";
  cfg.ckb!.rpc_url = "__CKB_RPC_URL__";
  writeFileSync(join(devDir, "fnn.yml"), YAML.stringify(cfg));
}

// ---- A relay on this machine, with the treasury's start-up grant on --------------------------------
const toHost = (url: string) => url.replace("127.0.0.1", "host.docker.internal");
const relayToken = hex(24);
const overlayToken = hex(24);
const setupCode = hex(24);
const relayLog = recordingLogger("relay", verbose);
const relay = await startRelay(
  RelayConfig.parse({
    host: "127.0.0.1",
    port: 0,
    hub: {
      rpcUrl: H.rpcUrl,
      ckbRpcUrl: dep.ckbRpcUrl,
      // What the operator sets for an unannounced hub: the address streamers' nodes dial. Here, the hub as a container sees it.
      p2pAddress: H.address.replace(/^\/ip4\/127\.0\.0\.1\//, "/dns4/host.docker.internal/"),
      streamerChannel: { open: true, fundingAmount: (200n * CKB).toString() },
    },
    streamers: [{ slug: SLUG, token: relayToken }],
    accept: { enabled: true, pollMs: 300 },
    treasury: { ...treasuryConfig({ slots: 1 }), streamerGrant: GRANT.toString() },
  }),
  { log: relayLog },
);
const relayPort = Number(new URL(relay.url).port);

const name = `crowdcue-e2e-${hex(3)}`;
const volume = `${name}-data`;
const env: Record<string, string> = {
  FIBER_SECRET_KEY_PASSWORD: hex(16),
  CROWDCUE_SLUG: SLUG,
  CROWDCUE_NAME: "Nova",
  CROWDCUE_NETWORK: "dev",
  CROWDCUE_SEED: hex(32),
  CROWDCUE_RELAY_URL: `ws://host.docker.internal:${relayPort}/agent`,
  CROWDCUE_RELAY_TOKEN: relayToken,
  CROWDCUE_OVERLAY_TOKEN: overlayToken,
  CROWDCUE_CONTROL_TOKEN: setupCode,
  CROWDCUE_HUB_PUBKEY: H.pubkey,
  // The operator's chat apps: the studio then offers the chat bot on both.
  CROWDCUE_TWITCH_CLIENT_ID: "e2e-twitch-app",
  CROWDCUE_YOUTUBE_CLIENT_ID: "e2e.apps.googleusercontent.com",
  CROWDCUE_YOUTUBE_CLIENT_SECRET: hex(12),
  CKB_RPC_URL: toHost(dep.ckbRpcUrl),
  FIBER_CONFIG_TEMPLATE: "/devnet/fnn.yml",
};
writeFileSync(join(envDir, "env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"), { mode: 0o600 });

const vts = new MockVts({ port: 0 });
let overlay: ReturnType<typeof headlessOverlay> | null = null;
let agentUrl = "";
const origin = () => agentUrl;
const studio = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
  const res = await fetch(`${agentUrl}/studio/api/${path}`, {
    method: init.method ?? "GET",
    headers: { origin: origin(), "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as any };
};
const health = async () => {
  const r = await fetch(`${agentUrl}/health`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
  return r?.ok ? ((await r.json()) as { nodePubkey: string; relay: { connected: boolean }; taps: Record<string, number>; stream: string; chat?: Record<string, unknown> }) : null;
};
/** The container's log, stdout and stderr together (the entrypoint and fnn write to stderr), from `since` if given. */
const logs = (since?: string): string => {
  const r = spawnSync("sh", ["-c", `docker logs ${since ? `--since ${since} ` : ""}${name} 2>&1`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.stdout ?? "";
};
/** How many of `names` the process whose command line starts with `prefix` has in its environment (-1: no such process). */
const secretsSeenBy = (prefix: string, names: string[]) =>
  Number(
    docker([
      "exec",
      name,
      "sh",
      "-c",
      `for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); case "$c" in "${prefix}"*) tr '\\0' '\\n' < $p/environ | grep -c -E '^(${names.join("|")})=' || true; break;; esac; done`,
    ]) || "-1",
  );

/** One call to the chain's CKB RPC. */
const ckbCall = async (method: string, params: unknown[]): Promise<unknown> => {
  const res = await fetch(deployment().ckbRpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
};

/** A free port on loopback. The container is published on a fixed port, as Compose does: an ephemeral one changes on `docker restart`. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });

try {
  docker(["volume", "create", volume]);
  const hostPort = await freePort();
  docker(["run", "-d", "--name", name, ...(process.platform === "linux" ? ["--add-host", "host.docker.internal:host-gateway"] : []), "-p", `127.0.0.1:${hostPort}:8788`, "-v", `${volume}:/data`, "-v", `${devDir}:/devnet:ro`, "--env-file", join(envDir, "env"), IMAGE]);
  agentUrl = `http://127.0.0.1:${hostPort}`;
  result.container = { name, volume, agentUrl };

  // ---- 1. It starts by itself -------------------------------------------------------------------
  step("1. The container starts by itself: its own key, the studio, the overlay page");
  const startedAt = Date.now();
  const h0 = await until("the container's agent to answer", health, 120_000, 500);
  result.startMs = Date.now() - startedAt;
  const S = h0.nodePubkey;
  result.streamerNode = S;
  check(`fnn and the agent are up ${(Number(result.startMs) / 1000).toFixed(1)} s after docker run`, /^0[23][0-9a-f]{64}$/.test(S), h0);
  check("it made its node's CKB key on first boot", logs().includes("first boot: made this node's CKB key"));
  check("fnn encrypted that key on the volume", docker(["exec", name, "sh", "-c", "grep -Eqx '[0-9a-f]{64}' /data/fiber/ckb/key && echo plain || echo encrypted"]) === "encrypted");
  check("the agent can't see fnn's key password", secretsSeenBy("node /app/agent/main.mjs", ["FIBER_SECRET_KEY_PASSWORD", "CKB_SECRET_KEY"]) === 0);
  check("fnn can't see the agent's seed, tokens or the YouTube client secret", secretsSeenBy("fnn -d", ["CROWDCUE_SEED", "CROWDCUE_RELAY_TOKEN", "CROWDCUE_OVERLAY_TOKEN", "CROWDCUE_CONTROL_TOKEN", "CROWDCUE_YOUTUBE_CLIENT_SECRET"]) === 0);
  check("the agent offers the chat bot on Twitch and YouTube from the variables, not connected yet (Kick is the relay's, and this one has no Kick app)", JSON.stringify(h0.chat) === JSON.stringify({ listening: false, twitch: "off", youtube: "off", kick: "unavailable" }) && secretsSeenBy("node /app/agent/main.mjs", ["CROWDCUE_YOUTUBE_CLIENT_SECRET"]) === 1, h0.chat);
  const studioPage = await fetch(`${agentUrl}/studio/`).then((r) => r.text());
  const overlayPage = await fetch(`${agentUrl}/overlay/`).then((r) => r.text());
  check("it serves the studio and the overlay page", studioPage.includes("<script type=\"module\"") && overlayPage.includes("overlay.js"));
  await until("the agent to reach the relay", () => relay.sessions.get(SLUG)?.online, 30_000);
  check("its agent reached the relay at host.docker.internal", true);
  const signIn = await studio("session", { method: "POST", body: { setupCode } });
  const owner = signIn.body.token as string;
  check("the studio signs in with the setup code", signIn.status === 200 && !!owner, signIn);
  const withOverlayToken = await studio("session", { method: "POST", body: { setupCode: overlayToken } });
  check("the overlay's token isn't a setup code once CROWDCUE_CONTROL_TOKEN is set", withOverlayToken.status !== 200 && JSON.stringify(withOverlayToken.body).includes("bad_code"), withOverlayToken);
  const starter = ((await studio("live", { token: owner })).body.effects as Array<{ id: string; kind: string }>).map((e) => `${e.id}:${e.kind}`);
  check("with no effects set up, it offers the starter alerts", starter.join(",") === "cheer:overlay.alert,gg:overlay.alert,hype:overlay.alert", starter);

  // ---- 2. The grant, then the hub's channel -------------------------------------------------------
  step("2. The treasury's start-up grant, then the hub's channel");
  const grantAt = Date.now();
  const landed = await until(
    "the start-up grant to be on chain",
    async () => {
      const w = (await studio("live", { token: owner })).body.wallet as { address: string; spendable: string | null; grant: { amount: string; state: string; txHash: string } | null };
      return w.grant?.state === "done" ? w : null;
    },
    90_000,
    500,
  );
  result.grantMs = Date.now() - grantAt;
  result.grantFromStartMs = Date.now() - startedAt;
  result.grant = landed.grant;
  check(`the empty wallet got the whole grant, ${ckb(BigInt(landed.grant!.amount))}, and the studio says so`, BigInt(landed.grant!.amount) === GRANT, landed);
  check("the studio shows the node's address", landed.address.startsWith("ckt1"), landed.address);
  const ready = await until(
    "the hub's channel to the container's node",
    async () => (await H.rpc.listChannels({ pubkey: S })).find((c) => c.state.state_name === "ChannelReady" && !c.is_acceptor),
    180_000,
    500,
  );
  result.channelReadyMs = Date.now() - grantAt;
  result.channelFromStartMs = Date.now() - startedAt;
  // Which comes first, the grant on chain or the node reaching the hub, is a race: either way the hub
  // may open only once the wallet can pay, and the node must never have been asked to accept without it.
  const waited = relayLog.lines.some((l) => l.msg.startsWith("not opening the hub's channel to this streamer yet"));
  const firstOpen = relayLog.lines.find((l) => l.msg === "hub channel to streamer" && l.fields?.route === "opening");
  const grantTx = (await ckbCall("get_transaction", [landed.grant!.txHash])) as { tx_status: { block_hash: string } };
  const grantBlockAt = Number(BigInt(((await ckbCall("get_header", [grantTx.tx_status.block_hash])) as { timestamp: string }).timestamp));
  check(
    `the hub opened only once the node's wallet could pay its side (${waited ? "it waited for the grant" : "the grant was on chain before the node reached the hub"})`,
    (waited || (!!firstOpen && firstOpen.t >= grantBlockAt)) && !logs().includes("accept_channel failed"),
    { waited, firstOpenAt: firstOpen?.t, grantBlockAt },
  );
  check("the node dialled the hub at the address the relay named (/dns4/host.docker.internal)", (await H.rpc.listPeers()).some((p) => p.pubkey === S));
  check("the hub's channel is private, one-way and charges 5%", !ready.is_public && ready.is_one_way && fromHex(ready.tlc_fee_proportional_millionths) === 50_000n);
  await until("the relay to take taps for the streamer", () => relay.sessions.get(SLUG)?.routeReady, 30_000);

  // ---- 3. A tap -----------------------------------------------------------------------------------
  step("3. A viewer's tap fires on an overlay connected to the container, and is charged");
  await vts.start();
  overlay = headlessOverlay(agentUrl, overlayToken, vts.url);
  const relayClient = new RelayClient(relay.url);
  const viewer = new Viewer({ rpc: V.rpc, relay: relayClient, store: memoryStore() });
  if (!(await V.rpc.listPeers()).some((p) => p.pubkey === H.pubkey)) await V.rpc.connectPeer({ address: H.address });
  await openHubChannel(V.rpc, relayClient, (await relayClient.registerViewer(V.pubkey)).hub, { fundingAmount: 1000n * CKB });
  let info!: StreamerInfo;
  await until("the streamer to take taps", async () => (info = (await viewer.streamer(SLUG)).info).paused === null, 60_000, 300);
  check("the pay page pins the container's node and shows the starter effects", info.nodePubkey === S && info.effects.map((e) => e.id).join(",") === "cheer,gg,hype");
  const price = BigInt(info.effects.find((e) => e.id === "cheer")!.price);
  const fee = (price * 5n + 99n) / 100n;
  const v0 = await settledBalance(V.rpc, H.pubkey);
  const first = await viewer.tap(info, "cheer");
  check("the tap fired", first.phase === "fired", first);
  check("the overlay connected to the container showed it", overlay.alerts.some((a) => a.id === first.hash));
  check("the receipt is the invoice's preimage", !!first.preimage && (await verifyReceipt(first.hash!, first.preimage)));
  const v1 = await settledBalance(V.rpc, H.pubkey);
  check("the viewer paid the price plus the hub's 5%, to the shannon", v0 - v1 === price + fee, { paid: ckb(v0 - v1), expected: ckb(price + fee) });
  const live1 = (await studio("live", { token: owner })).body as { channels: Array<{ received: string }>; taps: Array<{ hash: string; state: string }> };
  check("the container's node received exactly the price", live1.channels.reduce((a, c) => a + BigInt(c.received), 0n) === price, live1.channels);
  result.firstTapMs = first.endedAt! - first.startedAt;

  // ---- 4. Restart ---------------------------------------------------------------------------------
  step("4. docker restart: the same node, channel, sign-in and journal");
  const restartAt = Date.now();
  const since = new Date(restartAt - 1000).toISOString();
  docker(["restart", "-t", "40", name]);
  result.stopAndStartMs = Date.now() - restartAt;
  const after = logs(since);
  check("it stopped cleanly: the agent drained, then fnn stopped", after.includes("stopping: the agent finishes the taps in flight") && after.includes("crowdcue-streamer: stopped"), after.slice(0, 600));
  const h1 = await until("the agent to answer again", health, 120_000, 500);
  result.restartToHealthMs = Date.now() - restartAt;
  check("the same node came back", h1.nodePubkey === S, { before: S, after: h1.nodePubkey });
  check("no new key was made", (logs().match(/first boot: made this node's CKB key/g) ?? []).length === 1);
  check("the hub's channel is the same one, still ready", (await H.rpc.listChannels({ pubkey: S })).some((c) => c.channel_id === ready.channel_id && c.state.state_name === "ChannelReady"));
  const again = await studio("live", { token: owner });
  check("the studio is still signed in", again.status === 200);
  check("the tap journal survived", (again.body.taps as Array<{ hash: string; state: string }>).some((t) => t.hash === first.hash && t.state === "settled"));
  await until("the streamer to take taps again", async () => (info = (await viewer.streamer(SLUG)).info).paused === null, 60_000, 300);
  result.restartToLiveMs = Date.now() - restartAt;
  const second = await viewer.tap(info, "cheer");
  check(`a tap fires again, ${(Number(result.restartToLiveMs) / 1000).toFixed(1)} s after the restart began`, second.phase === "fired", second);
  const csv = (await studio("fired.csv", { token: owner })).body as string;
  check("the fired log has both taps", csv.includes(first.hash!) && csv.includes(second.hash!));

  // ---- 5. Cash-out --------------------------------------------------------------------------------
  step("5. End stream, then cash out to the node's own wallet");
  const ended = await studio("stream/end", { method: "POST", token: owner });
  check("the stream ended", ended.status === 200 && ended.body.phase === "ended", ended.body);
  const takings = 2n * price;
  const out = await studio("cashout", { method: "POST", token: owner, body: {} });
  check("cash-out started", out.status === 202, out.body);
  const closed = await until(
    "the channel to close on chain",
    async () => {
      const v = (await studio("cashout", { token: owner })).body as { last: { channels: Array<{ state: string; tx: string | null }> } | null };
      return v.last?.channels.every((c) => c.state === "closed") ? v.last : null;
    },
    120_000,
    1000,
  );
  check("the studio shows the close, with its transaction", closed.channels.length === 1 && !!closed.channels[0]!.tx, closed);
  // The node's wallet: what was left after it paid its side, plus its side back and the takings.
  const wallet = await until(
    "the takings to show in the node's wallet",
    async () => {
      const w = (await studio("live", { token: owner })).body.wallet as { spendable: string | null };
      return w.spendable !== null && BigInt(w.spendable) >= GRANT + takings - CKB / 100n ? BigInt(w.spendable) : null;
    },
    90_000,
    2000,
  );
  check(`the node's wallet holds the grant and the takings, less fees: ${ckb(wallet)}`, wallet <= GRANT + takings && wallet >= GRANT + takings - CKB / 100n, { wallet, grantPlusTakings: GRANT + takings });
  result.wallet = { afterCashout: wallet.toString(), takings: takings.toString() };
} catch (e) {
  check("the run finished", false, e instanceof Error ? e.message : String(e));
  console.log(`\nlast container log lines:\n${logs().split("\n").filter((l) => l.startsWith("{") || l.startsWith("crowdcue")).slice(-25).join("\n")}`);
} finally {
  overlay?.stop();
  await vts.stop().catch(() => undefined);
  mkdirSync(join(DEVNET, "logs"), { recursive: true });
  writeFileSync(join(DEVNET, "logs", "e2e-image-container.log"), logs());
  saveLog(join(DEVNET, "logs", "e2e-image-relay.log"), relayLog);
  await relay.close();
  if (!keep) {
    docker(["rm", "-f", name], { quiet: true });
    docker(["volume", "rm", volume], { quiet: true });
  } else console.log(`\nkept: container ${name}, volume ${volume}, studio at ${agentUrl}/studio/ (setup code in ${join(envDir, "env")})`);
  rmSync(devDir, { recursive: true, force: true });
  if (!keep) rmSync(envDir, { recursive: true, force: true });
}

const failed = checks.filter((c) => !c.ok);
result.tookMs = Date.now() - t0;
result.checks = checks;
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "image-e2e.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed in ${(Number(result.tookMs) / 1000).toFixed(1)} s. Wrote docs/m5/image-e2e.json`);
process.exit(failed.length ? 1 : 0);
