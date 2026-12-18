import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { FiberRpc, type Script, heldTlcs } from "@crowdcue/fiber-rpc";
import { labelledKey, signStatement, watchToken } from "@crowdcue/keys";
import { type ApiError, ElsewhereCloseRequest, FundingRequest, FundingSignRequest, GoalId, Hash, type HubCount, PledgeRequest, Slug, SponsoredTapRequest, TapRequest, type ViewerAccount, type ViewerNodeConfig, ViewerPresence, ViewerRegistration, ViewerSessionRequest, canonicalJson, parseMessage } from "@crowdcue/protocol";
import { ActivityRecord } from "./activity.js";
import { AgentGate } from "./agents.js";
import { SpendCaps } from "./caps.js";
import { ChatLinks } from "./chat-links.js";
import { GoalDesk } from "./goal-desk.js";
import { type Viewer, ViewerAuth } from "./auth.js";
import type { RelayConfig } from "./config.js";
import { Hub, type HubPort, type StreamerAsset, type StreamerRoute } from "./hub.js";
import { InviteRequest, newRelayToken, tokenHash } from "./invites.js";
import { RateLimiter } from "./limiter.js";
import { type Logger, consoleLogger } from "./log.js";
import { IdleChannels } from "./idle.js";
import { Devices } from "./devices.js";
import { KICK_PAGE_HEADERS, KICK_UNAVAILABLE, KickApp, MAX_WEBHOOK_BYTES, kickPageHtml } from "./kick.js";
import { Presence } from "./presence.js";
import { StreamerSession } from "./session.js";
import { ckbCapacity, ckbCellCounter } from "./hub-cells.js";
import { alertingLogger } from "./alerts.js";
import { Sponsor } from "./sponsor.js";
import { serveStatic } from "./static.js";
import { RelayStore, type StreamerGrantRecord } from "./store.js";
import { StatusBoard } from "./status.js";
import { Tally } from "./tally.js";
import { cccTreasuryChain } from "./treasury-chain.js";
import { Treasury, type TreasuryChain } from "./treasury.js";

export { RelayConfig, loadConfig } from "./config.js";
export { Hub, type HubPort } from "./hub.js";
export { RateLimiter } from "./limiter.js";
export { StreamerSession, hubFee } from "./session.js";
export { GoalDesk } from "./goal-desk.js";
export { consoleLogger, memoryLogger, type Logger } from "./log.js";
export { ViewerAuth, type Viewer } from "./auth.js";
export { RelayStore } from "./store.js";
export { Sponsor } from "./sponsor.js";
export { ckbCellCounter } from "./hub-cells.js";
export { alertingLogger, ALERT_WARNINGS } from "./alerts.js";
export { Treasury, type TreasuryChain } from "./treasury.js";
export { KickApp, KICK_SCOPES } from "./kick.js";
export { cccTreasuryChain, deriveSlotKey } from "./treasury-chain.js";

export interface Relay {
  /** The relay's own address, for the agent and for tools on this machine. */
  url: string;
  /** Where viewers reach the pay page: `publicUrl` from the config, or http://localhost:<port>. */
  publicUrl: string;
  port: number;
  hub: Hub;
  sessions: Map<string, StreamerSession>;
  sponsor: Sponsor;
  /** Null when this relay funds no channels. */
  treasury: Treasury | null;
  /** Null when this relay has no Kick app. */
  kick: KickApp | null;
  store: RelayStore;
  /** A streamer's pay page. */
  payUrl(slug: string): string;
  health(): Record<string, unknown>;
  close(): Promise<void>;
}

const MAX_BODY = 16 * 1024;
/** fiber-js needs SharedArrayBuffer, which browsers allow only on a cross-origin-isolated page. */
const ISOLATION = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
/**
 * The pay page runs a wallet, so it loads nothing from anywhere else. fiber-js starts its workers
 * from blob: URLs and compiles WebAssembly in them. The node dials the hub and the CKB endpoint,
 * whose addresses come from this deployment's config, hence connect-src.
 */
const PAY_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob:",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");
const PAY_PAGE_HEADERS = { ...ISOLATION, "content-security-policy": PAY_PAGE_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };

/** The secret that signs viewer sessions: from the config, or made once and kept beside the relay's state. */
function relaySecret(config: RelayConfig): Buffer {
  if (config.secret) return Buffer.from(config.secret, "utf8");
  if (!config.dataDir) return randomBytes(32);
  const file = join(config.dataDir, "secret");
  if (existsSync(file)) return Buffer.from(readFileSync(file, "utf8").trim(), "hex");
  mkdirSync(config.dataDir, { recursive: true });
  const secret = randomBytes(32);
  writeFileSync(file, `${secret.toString("hex")}\n`, { mode: 0o600 });
  return secret;
}

function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"));
      } catch {
        reject(new Error("not JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Starts the relay beside H.
 *
 *   GET  /api/health
 *   GET  /api/status                  the public status page's data: hub, watchtower, channels, totals, goals
 *   GET  /api/s/:slug                 what the pay page shows: effects, prices, paused or not
 *   POST /api/s/:slug/taps            one hold invoice for one viewer
 *   GET  /api/taps/:hash              why a tap ended
 *   POST /api/taps/:hash/abandon      the viewer gave up before paying
 *   POST /api/viewers                 a viewer is about to open a channel to H
 *   POST /api/viewers/challenge       a nonce for a viewer to sign
 *   POST /api/viewers/session         the signed nonce -> a session token, and what this viewer may have
 *   GET  /api/viewers/me              the same, later (Bearer token)
 *   POST /api/viewers/presence        the page is on screen, or isn't (Bearer token; presence.ts)
 *   GET  /api/viewers/elsewhere       this wallet's channels on its other devices (Bearer token; devices.ts)
 *   POST /api/viewers/elsewhere/close the hub closes one, so its money comes back to the wallet's address
 *   POST /api/s/:slug/sponsored       a free tap: the hub pays the invoice (Bearer token)
 *   POST /api/viewers/funding         reserve a treasury slot for this viewer's channel (Bearer token)
 *   POST /api/viewers/funding/:id/sign   the treasury signs its part of the funding transaction (Bearer token)
 *   POST /api/s/:slug/goals/:id/pledges  one pledge invoice for one viewer
 *   GET  /api/s/:slug/goals              open goals, and the log of ended ones
 *   GET  /api/s/:slug/goals/:id/log      one goal's public record: S's signed outcome and H's signed count
 *                                        (checked for anyone, no wallet, by the page at /s/:slug/goal/:id)
 *   GET  /api/pledges/:hash              where a pledge stands
 *   POST /api/pledges/:hash/abandon      the viewer gave up before paying
 *   WS   /agent                       cue agents
 *   GET  /api/node                    the config a viewer's browser node starts with, if `viewerNode` is set
 *   GET  /kick/callback               where Kick sends a streamer back after its sign-in, if `kick` is set
 *   POST /kick/webhook                Kick's signed chat deliveries, if `kick` is set
 *   GET  /, /s/:slug, /assets/…       the pay page, if `payDir` is set; /privacy and /status are its other pages
 */
export async function startRelay(config: RelayConfig, opts: { hub?: HubPort; log?: Logger; viewerNode?: ViewerNodeConfig; treasuryChain?: TreasuryChain } = {}): Promise<Relay> {
  const alerting = config.alerts ? alertingLogger(opts.log ?? consoleLogger("relay"), config.alerts) : null;
  const log = alerting ?? opts.log ?? consoleLogger("relay");
  // The hub drops opens it hasn't signed for after `staleOpenMs`; until `grantTtlMs` the treasury may still sign one.
  if (config.treasury && config.accept.staleOpenMs <= config.treasury.grantTtlMs) throw new Error(`accept.staleOpenMs (${config.accept.staleOpenMs}) must be longer than treasury.grantTtlMs (${config.treasury.grantTtlMs})`);
  const rpc: HubPort = opts.hub ?? new FiberRpc(config.hub.rpcUrl);
  const store = new RelayStore(config.dataDir ?? null, log);
  /** Real-money caps (config realMoney): every tap and pledge is held against them until it ends. */
  const caps = config.realMoney ? SpendCaps.from(config.realMoney, store) : null;

  const sessions = new Map<string, StreamerSession>();
  /** Slug -> SHA-256 of its relay token. The agent gate reads this map, so an invite takes effect at once. */
  const tokens = new Map<string, string>();
  const limits = { ...config.limits, feeMillionths: config.hub.feeMillionths };
  const configured = new Set(config.streamers.map((s) => s.slug));
  const addStreamer = (slug: string, hash: string): StreamerSession => {
    const session = new StreamerSession(slug, limits);
    session.caps = caps;
    session.goals = new GoalDesk({ slug, limits: config.goals, feeMillionths: config.hub.feeMillionths, send: () => session.agentSend, log, dir: config.dataDir ?? null, caps: () => session.caps });
    sessions.set(slug, session);
    tokens.set(slug, hash);
    return session;
  };
  for (const s of config.streamers) addStreamer(s.slug, tokenHash(s.token));
  // Streamers the operator invited while an earlier run of the relay was up. The config takes precedence in a clash.
  for (const [slug, invite] of store.invites()) {
    if (invite.revokedAt) continue;
    if (configured.has(slug)) log.warn("a streamer is both in the config and invited; using the config's token", { slug });
    else addStreamer(slug, invite.tokenHash);
  }

  const hub = new Hub({
    rpc,
    config,
    log,
    ...(config.hub.ckbRpcUrl ? { countCells: ckbCellCounter(config.hub.ckbRpcUrl), walletOf: ckbCapacity(config.hub.ckbRpcUrl) } : {}),
    onAccepted: (peer, asset) => activity.channel(peer, asset),
    udtAllowed: (script) =>
      [...sessions.values()].some((s) => {
        const a = s.hello?.asset;
        return a?.kind === "udt" && a.script.code_hash === script.code_hash && a.script.hash_type === script.hash_type && a.script.args === script.args;
      }),
  });
  await hub.init();

  const secret = relaySecret(config);
  const auth = new ViewerAuth({ secret, hubPubkey: () => hub.info().pubkey });
  /** What the pilot report counts (activity.ts). Kept only with a data directory. */
  const activity = new ActivityRecord({ dir: config.dataDir ?? null, tag: (kind, value) => auth.tag(kind, value), ownerOf: (node) => store.ownerOf(node), streams: () => sessions.values(), log });
  for (const s of sessions.values()) s.onOutcome = (o) => activity.tap(s.slug, o);
  /** Signs H's goal counts. Derived from the relay's secret, so it stays the same across restarts when that does. */
  const countKey = labelledKey(secret, "crowdcue/hub-count-key/v1");
  const sponsor = new Sponsor({ config: config.sponsor, store, rpc, log });
  const links = new ChatLinks({ store });
  // A cell smaller than the accept loop counts would never count, and the treasury would keep sending them.
  if (config.treasury?.hubFloat.cells && config.treasury.hubFloat.cellCkb < config.hub.minCellCkb)
    throw new Error(`treasury.hubFloat.cellCkb (${config.treasury.hubFloat.cellCkb}) must be at least hub.minCellCkb (${config.hub.minCellCkb})`);
  if (config.treasury?.hubFloat.cells && !config.hub.ckbRpcUrl) log.warn("treasury.hubFloat is set but hub.ckbRpcUrl isn't: the hub's cells can't be counted, so it is off");
  const treasury = config.treasury
    ? new Treasury({
        config: config.treasury,
        chain: opts.treasuryChain ?? cccTreasuryChain(config.treasury),
        store,
        hubKnows: (node, channelId) => hub.hasPendingChannel(node, channelId),
        register: (node) => hub.register(node),
        dropOpens: (node) => hub.dropUnsignedOpens(node),
        onStreamerGrant: (slug, grant) => tellGrant(slug, grant),
        hubCells: () => hub.freeCells(),
        log,
      })
    : null;
  /** Tells a streamer's agent about its node's start-up grant, once it has gone out. */
  const tellGrant = (slug: string, grant: StreamerGrantRecord | null): void => {
    if (!grant || grant.state === "pending" || !grant.amount || !grant.txHash) return;
    sessions.get(slug)?.agentSend?.({ type: "grant", amount: grant.amount, txHash: grant.txHash, state: grant.state === "done" ? "done" : "sent" });
  };
  let publicUrl = config.publicUrl?.replace(/\/+$/, "") ?? "";
  const payUrl = (slug: string) => `${publicUrl}/s/${slug}`;
  const kick = config.kick
    ? new KickApp({
        config: config.kick,
        redirectUri: () => `${publicUrl}/kick/callback`,
        store,
        log,
        tell: (slug, view) => sessions.get(slug)?.agentSend?.({ type: "kick", ...view }),
        deliver: (slug, m) => sessions.get(slug)?.agentSend?.({ type: "chat_message", platform: "kick", ...m }),
      })
    : null;

  // Read once at start: a missing or unreadable file should stop the relay, not surprise a viewer later.
  const fromFiles: ViewerNodeConfig | null = config.viewerNode
    ? {
        chain: config.viewerNode.chain,
        config: readFileSync(config.viewerNode.configFile, "utf8"),
        ...(config.viewerNode.specFile ? { spec: readFileSync(config.viewerNode.specFile, "utf8") } : {}),
        ckbRpcUrl: config.viewerNode.ckbRpcUrl,
      }
    : null;
  const given = opts.viewerNode ?? fromFiles;
  const viewerNode: ViewerNodeConfig | null = given ? { ...given, config: given.config.replaceAll("${HUB_ADDRESS}", hub.info().address) } : null;

  /** After a dry run to a streamer found no route, ask again this much sooner than the 30 s round. */
  const ROUTE_RECHECK_MS = 5000;
  /** slug -> where the hub stands with that streamer's node. Checked when the agent connects, then kept fresh. */
  const routes = new Map<string, StreamerRoute | "unknown">();
  const checkRoute = async (slug: string): Promise<void> => {
    const session = sessions.get(slug);
    const hello = session?.hello;
    // An ended stream takes no taps: no channel is opened or topped up for it (its cash-out may be closing them).
    if (!session || !hello || !session.online || session.ended) return;
    try {
      const asset: StreamerAsset = hello.asset.kind === "udt" ? { kind: "udt", script: hello.asset.script as Script } : { kind: "ckb" };
      const route = await hub.ensureStreamerChannel(hello.nodePubkey, asset, hello.wallet as Script | undefined);
      if (routes.get(slug) !== route) log[route === "ready" ? "info" : "warn"]("hub channel to streamer", { slug, nodePubkey: hello.nodePubkey, route });
      routes.set(slug, route);
      session.routeReady = route === "ready";
      // Ready isn't routable if fnn's history has written H's own channel off (hub.ts, checkRoute).
      const probe = route === "ready" ? session.probeInvoice() : null;
      if (probe && (await hub.checkRoute(hello.nodePubkey, probe, asset)) === "failing") setTimeout(() => void checkRoute(slug), ROUTE_RECHECK_MS).unref?.();
    } catch (e) {
      // The hub's RPC didn't answer: keep the last verdict rather than flap.
      if (!routes.has(slug)) routes.set(slug, "unknown");
      log.warn("couldn't check the hub's channel to a streamer", { slug, error: e });
    }
  };
  const gate = new AgentGate({
    tokens,
    sessions,
    hubPubkey: () => hub.info().pubkey,
    hubP2pAddress: () => hub.nativeAddress(),
    payUrl,
    log,
    onAttach: (slug) => {
      // Unknown until checked: don't take taps for a streamer the hub may not be able to pay.
      const session = sessions.get(slug)!;
      session.routeReady = false;
      void checkRoute(slug);
      // The node's start-up grant: asked for on its first connect, and told again on every one after.
      const wallet = session.hello?.wallet;
      if (wallet && treasury) tellGrant(slug, treasury.askStreamerGrant(slug, wallet));
      session.agentSend?.({ type: "kick", ...(kick ? kick.view(slug) : KICK_UNAVAILABLE) });
      const key = session.hello?.outcomeKey;
      if (key && store.pinOutcomeKey(slug, key) !== key) log.warn("a streamer's agent announced a different outcome key than the first one; its goal outcomes won't be published", { slug });
    },
    countKey: countKey.publicKey,
    ...(config.ckbPrice ? { ckbPrice: config.ckbPrice } : {}),
    onGoalClose: (slug, goalId) => void countGoal(slug, goalId),
    onClaim: (slug, claim) => links.redeem(slug, claim.code, claim.platform, claim.chatter, claim.name),
    onKick: (slug, msg, reply) => {
      if (msg.type === "chat_reply") {
        if (!kick) return reply({ type: "chat_sent", id: msg.id, sent: false });
        void kick.send(slug, msg.text, msg.replyTo).then(
          (sent) => reply({ type: "chat_sent", id: msg.id, sent }),
          () => reply({ type: "chat_sent", id: msg.id, sent: false }),
        );
      } else if (!kick) reply({ type: "kick", ...KICK_UNAVAILABLE });
      else if (msg.type === "kick_connect") kick.connect(slug);
      else void kick.disconnect(slug);
    },
    onGoalOutcome: (slug, record, signature) => {
      const desk = sessions.get(slug)?.goals;
      const log_ = desk?.onOutcome(record, signature, store.outcomeKey(slug), countKey.publicKey);
      if (!desk || !log_) return;
      log.info("goal outcome published", { slug, goalId: record.goal.id, result: record.result, pledges: record.pledges.length, hubCount: log_.count?.count ?? null });
      activity.goal(log_, desk.paidPledges(record.goal.id));
    },
  });

  const presence = new Presence({ rpc, log, staleMs: config.presence.staleMs });
  const presenceTimer = setInterval(() => void presence.dropAway().catch((e) => log.warn("couldn't drop quiet viewers' nodes", { error: e instanceof Error ? e.message : String(e) })), config.presence.checkMs);
  const idle = new IdleChannels({ rpc, store, config: config.idle, watchtower: !!config.watchtower, log });
  // A viewer's wallet on another device: H closes that device's channel when they ask (devices.ts).
  const devices = new Devices({
    rpc,
    store,
    watchtower: !!config.watchtower,
    log,
    closing: (channelId, node, how) => {
      const known = store.idleChannel(channelId) ?? { node, fingerprint: "", usedAt: Date.now() };
      store.setIdleChannel(channelId, { ...known, closing: { how, at: Date.now() } });
    },
  });
  const idleTimer = setInterval(() => void idle.tick().catch((e) => log.warn("couldn't check for idle viewer channels", { error: e instanceof Error ? e.message : String(e) })), config.idle.checkMs);

  /**
   * H's own count of a goal's pledges: the held TLCs on its channels to S whose hashes this relay
   * handed out for that goal. Taken when the agent says the goal closed, before S settles anything.
   * First the hub drops the nodes of pledgers whose pages went quiet: the outcome then waits for them
   * instead of reaching a frozen page that can't answer it (fnn #1791).
   */
  async function countGoal(slug: string, goalId: string): Promise<void> {
    const session = sessions.get(slug);
    const hello = session?.hello;
    if (!session?.goals || !hello) return;
    const handed = session.goals.handedFor(goalId);
    const dropped = await presence.dropAway(session.goals.pledgersFor(goalId)).catch(() => []);
    if (dropped.length) log.info("before the count, the hub left pledgers whose pages went quiet", { slug, goalId, dropped: dropped.length });
    let channels;
    try {
      channels = await rpc.listChannels({ pubkey: hello.nodePubkey });
    } catch (e) {
      log.warn("couldn't count a goal's pledges: the hub's node didn't answer", { slug, goalId, error: e });
      return;
    }
    const held = new Map<string, string>();
    for (const c of channels) for (const t of heldTlcs(c)) if ("Outbound" in t.status && handed.has(t.payment_hash)) held.set(t.payment_hash, BigInt(t.amount).toString());
    const list = [...held].map(([hash, amount]) => ({ hash, amount })).sort((a, b) => (a.hash < b.hash ? -1 : 1));
    const count: HubCount = {
      v: 1,
      slug,
      goalId,
      hub: hub.info().pubkey,
      streamerNode: hello.nodePubkey,
      at: Date.now(),
      held: list,
      count: list.length,
      total: list.reduce((s, x) => s + BigInt(x.amount), 0n).toString(),
    };
    const signature = signStatement(countKey.secretKey, "hub count", canonicalJson(count));
    session.goals.onCount(count, signature);
    session.agentSend?.({ type: "goal_count", count, signature });
    log.info("goal counted on the hub", { slug, goalId, count: count.count, total: count.total });
  }
  let routeTick = 0;
  const routeTimer = setInterval(() => {
    routeTick++;
    for (const [slug, s] of sessions) {
      // Every 2 s while a channel is on its way or being topped up, every 30 s once it is ready (it can also close or run low).
      const busy = !!s.hello && hub.isRefilling(s.hello.nodePubkey);
      if (s.online && (!s.routeReady || busy || routeTick % 15 === 0)) void checkRoute(slug);
    }
  }, 2000);

  const perViewer = new RateLimiter(config.limits.tapsPerSecond, config.limits.tapBurst);
  const perIp = new RateLimiter(config.limits.ipTapsPerSecond, config.limits.ipTapBurst);
  // What one streamer's node can take from the hub's, whoever the viewers are (see config.limits).
  const perStreamerTaps = new RateLimiter(config.limits.streamerTapsPerSecond, config.limits.streamerTapBurst);
  const perStreamerPledges = new RateLimiter(config.limits.streamerPledgesPerSecond, config.limits.streamerPledgeBurst);
  const admission = { streamerTapsRefused: 0, streamerPledgesRefused: 0 };
  /** 0 if this streamer can take one more payment now, or how long until it can. */
  const streamerWait = (limiter: RateLimiter, slug: string, kind: "streamerTapsRefused" | "streamerPledgesRefused"): number => {
    const wait = limiter.take(slug);
    if (wait) admission[kind]++;
    return wait;
  };
  const registrations = new RateLimiter(config.limits.registrationsPerMinute / 60, config.limits.registrationsPerMinute);
  const signIns = new RateLimiter(config.limits.sessionsPerMinute / 60, config.limits.sessionsPerMinute);

  const startedAt = Date.now();
  const health = () => ({
    ok: true,
    uptimeS: Math.round((Date.now() - startedAt) / 1000),
    hub: hub.stats(),
    viewers: store.stats(),
    sponsor: sponsor.stats(),
    treasury: treasury?.stats() ?? null,
    realMoney: caps?.stats() ?? null,
    kick: kick?.stats() ?? null,
    presence: presence.counters,
    alerts: alerting?.alertStats() ?? null,
    idle: { ...config.idle, ...idle.counters },
    devices: devices.counters,
    admission,
    streamers: Object.fromEntries([...sessions].map(([slug, s]) => [slug, { ...s.stats(), hubChannel: routes.get(slug) ?? null, goals: s.goals?.stats() ?? null }])),
  });

  // Running totals for the status page, kept across restarts (tally.ts).
  const tally = new Tally(config.dataDir ? join(config.dataDir, "totals.json") : null, Date.now, log);
  const sampleTotals = () => {
    let fired = 0;
    let notFired = 0;
    for (const s of sessions.values()) {
      fired += s.counters.fired;
      notFired += s.counters.released;
    }
    const sp = sponsor.stats();
    tally.sample({ tapsFired: fired, tapsNotFired: notFired, freeTapsFired: sp.fired, freeTapsNotFired: sp.notFired, viewerChannelsAccepted: hub.stats().accepted, chatMessagesKick: kick?.stats().messages ?? 0 });
  };
  const tallyTimer = setInterval(sampleTotals, 30_000);
  tallyTimer.unref?.();
  const status = new StatusBoard({
    rpc,
    chain: config.viewerNode?.chain ?? config.treasury?.chain ?? "testnet",
    startedAt,
    feeMillionths: config.hub.feeMillionths,
    streamers: () => [...sessions].map(([slug, s]) => ({ slug, name: s.hello?.name ?? null, online: s.online, paused: s.stats().paused ?? null })),
    goals: () => [...sessions].flatMap(([slug, s]) => (s.goals?.history() ?? []).map((g) => ({ ...g, slug }))),
    tally: () => {
      sampleTotals();
      return tally.view();
    },
    watchtowerUrl: config.watchtower?.url ?? null,
    stage: config.stage ?? null,
    realMoney: () => caps?.stats() ?? null,
    log,
  });

  const ipOf = (req: IncomingMessage): string => {
    if (config.clientIpHeader) {
      const own = String(req.headers[config.clientIpHeader] ?? "").trim();
      if (own) return own;
    }
    if (config.trustProxy) {
      const fwd = String(req.headers["x-forwarded-for"] ?? "")
        .split(",")[0]
        ?.trim();
      if (fwd) return fwd;
    }
    return req.socket.remoteAddress ?? "unknown";
  };

  const cors = (req: IncomingMessage): Record<string, string> => {
    const origin = req.headers.origin;
    if (!origin) return {};
    const allowed = config.corsOrigins.includes("*") ? "*" : config.corsOrigins.includes(origin) ? origin : null;
    if (!allowed) return {};
    return { "access-control-allow-origin": allowed, vary: "origin", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "600" };
  };

  const json = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "cross-origin-resource-policy": "cross-origin", ...cors(req), ...extra });
    res.end(JSON.stringify(body));
  };
  const fail = (req: IncomingMessage, res: ServerResponse, status: number, error: ApiError) =>
    json(req, res, status, error, error.retryAfterMs ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) } : {});

  const findByHash = (hash: string): StreamerSession | null => {
    for (const s of sessions.values()) if (s.status(hash)) return s;
    return null;
  };

  /** What this relay will do for a signed-in viewer right now. */
  const accountOf = (viewer: Viewer, ip: string): ViewerAccount => {
    const terms = sponsor.terms();
    return {
      lockArgs: viewer.args,
      sponsored: terms ? { left: sponsor.left(viewer.args), ...terms } : null,
      funding: treasury ? treasury.account(viewer.args, ip) : null,
      fundingToken: treasury?.tokenAccount(viewer.args, ip) ?? null,
      watchtower: watchtowerOf(viewer),
    };
  };
  /**
   * The viewer's own URL at the watch proxy, and where its page checks the link. The URL names the
   * node it signed in with and its own lock, the one the watchtower's sweep returns a force-closed
   * channel's money to; the token is this relay's word for both.
   */
  const watchtowerOf = (viewer: Viewer): ViewerAccount["watchtower"] => {
    if (!config.watchtower) return null;
    const base = config.watchtower.url.replace(/\/+$/, "");
    const path = `${viewer.node}/${viewer.args.slice(2)}/${watchToken(config.watchtower.secret, viewer.node, viewer.args)}`;
    return { url: `${base}/w/${path}`, health: `${base.replace(/^ws/, "http")}/health/${path}` };
  };
  const NOT_SIGNED_IN: ApiError = { error: "unauthorized", message: "sign in again" };
  /** The Authorization header carries `token` as a bearer token. Compared in constant time. */
  const bearerIs = (header: string | undefined, token: string): boolean => {
    const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
    if (!m) return false;
    return timingSafeEqual(createHash("sha256").update(m[1]!).digest(), createHash("sha256").update(token).digest());
  };

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const parts = path.split("/").filter(Boolean); // ["api", ...]
    const method = req.method ?? "GET";

    if (method === "OPTIONS") {
      res.writeHead(204, cors(req));
      res.end();
      return;
    }
    if (method === "GET" && path === "/api/health") return json(req, res, 200, health());
    if (method === "GET" && path === "/api/status") return json(req, res, 200, await status.get());
    // The activity record, for the pilot report (tools/pilot). Only with the operator's token.
    if (method === "GET" && path === "/api/pilot/activity") {
      if (!config.pilot) return fail(req, res, 404, { error: "not_found" });
      if (!bearerIs(req.headers.authorization, config.pilot.token)) return fail(req, res, 401, { error: "unauthorized" });
      const stream = activity.read();
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      if (!stream) return void res.end();
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return;
    }
    // The operator's invites: streamers added and revoked while the relay runs. Only with the invite token.
    if (parts[1] === "invites" && (parts.length === 2 || parts.length === 3)) {
      if (!config.invites) return fail(req, res, 404, { error: "not_found" });
      if (!bearerIs(req.headers.authorization, config.invites.token)) return fail(req, res, 401, { error: "unauthorized" });
      if (method === "GET" && parts.length === 2) {
        const invited = store.invites().map(([slug, r]) => ({ slug, name: r.name ?? null, createdAt: r.createdAt, revokedAt: r.revokedAt ?? null, online: !r.revokedAt && !!sessions.get(slug)?.online }));
        return json(req, res, 200, { persisted: store.persisted, configured: [...configured], invited });
      }
      if (method === "POST" && parts.length === 2) {
        const body = parseMessage(InviteRequest, await readJson(req).catch(() => null));
        if (!body) return fail(req, res, 400, { error: "bad_request", message: "slug: 3 to 32 of a-z, 0-9 and -; name: up to 60 characters" });
        if (sessions.has(body.slug) || store.invite(body.slug)) return fail(req, res, 409, { error: "bad_request", message: store.invite(body.slug)?.revokedAt ? "that slug was used before; pick another" : "that slug is taken" });
        const token = newRelayToken();
        store.addInvite(body.slug, { tokenHash: tokenHash(token), ...(body.name ? { name: body.name } : {}), createdAt: Date.now() });
        const session = addStreamer(body.slug, tokenHash(token));
        session.onOutcome = (o) => activity.tap(session.slug, o);
        log.info("operator invited a streamer", { slug: body.slug, persisted: store.persisted });
        return json(req, res, 201, {
          slug: body.slug,
          name: body.name ?? null,
          token,
          agentUrl: `${publicUrl.replace(/^http/, "ws")}/agent`,
          hubPubkey: hub.info().pubkey,
          payUrl: payUrl(body.slug),
          persisted: store.persisted,
        });
      }
      if (method === "DELETE" && parts.length === 3) {
        const slug = parts[2]!;
        if (configured.has(slug)) return fail(req, res, 409, { error: "bad_request", message: "that streamer is in the config (CROWDCUE_STREAMERS); remove it there" });
        if (!store.revokeInvite(slug)) return fail(req, res, 404, { error: "not_found", message: "no invite with that slug, or it was already revoked" });
        // Its agent can't connect again. The session stays until the relay restarts, so taps in flight still end.
        tokens.delete(slug);
        gate.drop(slug);
        log.info("operator revoked a streamer's invite", { slug });
        return json(req, res, 200, { slug, revoked: true });
      }
      return fail(req, res, 405, { error: "not_found" });
    }
    if (method === "GET" && path === "/api/node") return viewerNode ? json(req, res, 200, viewerNode) : fail(req, res, 404, { error: "not_found", message: "this relay doesn't serve a browser node config" });

    // /api/s/:slug and /api/s/:slug/taps
    if (parts[1] === "s" && parts[2]) {
      const session = Slug.safeParse(parts[2]).success ? sessions.get(parts[2]) : undefined;
      if (!session) return fail(req, res, 404, { error: "not_found" });

      if (method === "GET" && parts.length === 3) {
        const info = session.info(hub.info(), sponsor.terms());
        // Configured, but its agent has never connected since the relay started: nothing to show yet.
        if (!info) return fail(req, res, 503, { error: "paused", paused: "agent_offline" });
        activity.visit(session.slug, auth.ipTag(ipOf(req)));
        return json(req, res, 200, info);
      }

      if (method === "POST" && parts[3] === "taps" && parts.length === 4) {
        const body = parseMessage(TapRequest, await readJson(req).catch(() => null));
        if (!body) return fail(req, res, 400, { error: "bad_request" });
        const waitIp = perIp.take(ipOf(req));
        if (waitIp) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: waitIp });
        const wait = perViewer.take(body.viewer);
        if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
        if (config.limits.requireChannel) {
          const ready = await hub.hasReadyChannel(body.viewer).catch(() => null);
          if (ready === null) return fail(req, res, 503, { error: "internal", message: "the hub's node isn't answering" });
          if (!ready) return fail(req, res, 403, { error: "no_channel" });
        }
        const busy = streamerWait(perStreamerTaps, session.slug, "streamerTapsRefused");
        if (busy) return fail(req, res, 429, { error: "busy", retryAfterMs: busy });
        // The viewer's linked chat name goes with the tap only if the tap proves it is theirs: their session, for this node.
        const who = auth.read(req.headers.authorization);
        const link = who && who.node === body.viewer ? links.linkOf(session.slug, who.args) : null;
        const r = await session.take(body.effectId, body.viewer, body.message, body.trackId, body.price, link?.name, link?.platform);
        return r.ok ? json(req, res, 200, r.grant) : fail(req, res, r.status, r.error);
      }

      // The viewer's chat name for this streamer: a claim code to type in chat, what is linked, unlinking.
      if (parts[3] === "link" && (parts.length === 4 || (parts.length === 5 && parts[4] === "forget"))) {
        const viewer = auth.read(req.headers.authorization);
        if (!viewer) return fail(req, res, 401, NOT_SIGNED_IN);
        if (method === "GET" && parts.length === 4) return json(req, res, 200, links.status(session.slug, viewer.args));
        if (method === "POST" && parts.length === 5) return json(req, res, 200, links.forget(session.slug, viewer.args));
        if (method === "POST" && parts.length === 4) {
          if (!session.chatListening) return fail(req, res, 409, { error: "unavailable", message: "This streamer's chat isn't connected right now" });
          const code = links.code(session.slug, viewer.args);
          return code ? json(req, res, 200, code) : fail(req, res, 429, { error: "rate_limited", message: "Too many codes lately: try again in an hour" });
        }
      }

      // A free tap: the same invoice, held and released the same way, paid by the hub's own node.
      if (method === "POST" && parts[3] === "sponsored" && parts.length === 4) {
        const viewer = auth.read(req.headers.authorization);
        if (!viewer) return fail(req, res, 401, NOT_SIGNED_IN);
        const body = parseMessage(SponsoredTapRequest, await readJson(req).catch(() => null));
        if (!body) return fail(req, res, 400, { error: "bad_request" });
        const waitIp = perIp.take(ipOf(req));
        if (waitIp) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: waitIp });
        const wait = perViewer.take(viewer.args);
        if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
        const price = session.price(body.effectId);
        if (price === null) return fail(req, res, 404, { error: "unknown_effect" });
        // A message read out on stream is paid for by the viewer who wrote it, never by the hub.
        if (session.effect(body.effectId)?.message) return fail(req, res, 409, { error: "unavailable", message: "a free tap can't carry a message" });
        if (session.effect(body.effectId)?.request) return fail(req, res, 409, { error: "unavailable", message: "a free tap can't request a song" });
        const ip = auth.ipTag(ipOf(req));
        const no = sponsor.refusal(viewer, ip, price);
        if (no) return fail(req, res, no.status, no.error);
        const busy = streamerWait(perStreamerTaps, session.slug, "streamerTapsRefused");
        if (busy) return fail(req, res, 429, { error: "busy", retryAfterMs: busy });

        sponsor.reserve(viewer.args);
        let started = false;
        try {
          const link = links.linkOf(session.slug, viewer.args);
          const r = await session.take(body.effectId, viewer.node, undefined, undefined, undefined, link?.name, link?.platform);
          if (!r.ok) return fail(req, res, r.status, r.error);
          activity.markSponsored(r.grant.hash);
          try {
            await sponsor.pay(viewer, ip, r.grant, session);
            started = true;
          } catch (e) {
            // Nothing was sent: cancel the invoice and say so. The viewer keeps the free tap.
            session.abandon(r.grant.hash);
            session.onReleased(r.grant.hash, "sponsor_unpaid");
            log.warn("the hub couldn't pay for a free tap", { slug: session.slug, effectId: body.effectId, error: e });
            return fail(req, res, 503, { error: "internal", message: "the hub couldn't send the payment" });
          }
          return json(req, res, 200, { hash: r.grant.hash, effectId: r.grant.effectId, amount: r.grant.amount });
        } finally {
          if (!started) sponsor.release(viewer.args);
        }
      }
    }

    // /api/s/:slug/goals...
    if (parts[1] === "s" && parts[2] && parts[3] === "goals") {
      const session = Slug.safeParse(parts[2]).success ? sessions.get(parts[2]) : undefined;
      if (!session?.goals) return fail(req, res, 404, { error: "not_found" });
      if (method === "GET" && parts.length === 4) return json(req, res, 200, { goals: session.goals.list(), history: session.goals.history() });
      const goalId = parts[4];
      if (!goalId || !GoalId.safeParse(goalId).success) return fail(req, res, 404, { error: "unknown_goal" });
      if (method === "GET" && parts[5] === "log" && parts.length === 6) {
        const entry = session.goals.log(goalId);
        return entry ? json(req, res, 200, entry) : fail(req, res, 404, { error: "not_found", message: "no record for that goal yet" });
      }
      if (method === "POST" && parts[5] === "pledges" && parts.length === 6) {
        const body = parseMessage(PledgeRequest, await readJson(req).catch(() => null));
        if (!body) return fail(req, res, 400, { error: "bad_request" });
        const waitIp = perIp.take(ipOf(req));
        if (waitIp) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: waitIp });
        const wait = perViewer.take(body.viewer);
        if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
        if (config.limits.requireChannel) {
          const ready = await hub.hasReadyChannel(body.viewer).catch(() => null);
          if (ready === null) return fail(req, res, 503, { error: "internal", message: "the hub's node isn't answering" });
          if (!ready) return fail(req, res, 403, { error: "no_channel" });
        }
        const busy = streamerWait(perStreamerPledges, session.slug, "streamerPledgesRefused");
        if (busy) return fail(req, res, 429, { error: "busy", retryAfterMs: busy });
        const r = await session.goals.pledge(goalId, body.optionId, body.amount, body.viewer);
        return r.ok ? json(req, res, 200, r.grant) : fail(req, res, r.status, r.error);
      }
    }

    // /api/pledges/:hash and /api/pledges/:hash/abandon
    if (parts[1] === "pledges" && parts[2]) {
      const hash = parts[2];
      if (!Hash.safeParse(hash).success) return fail(req, res, 400, { error: "bad_request" });
      const owner = [...sessions.values()].find((s) => s.goals?.status(hash));
      if (method === "GET" && parts.length === 3) return json(req, res, 200, owner?.goals?.status(hash) ?? { state: "unknown" });
      if (method === "POST" && parts[3] === "abandon" && parts.length === 4) {
        owner?.goals?.abandon(hash);
        return json(req, res, 200, { ok: true });
      }
    }

    // /api/taps/:hash and /api/taps/:hash/abandon
    if (parts[1] === "taps" && parts[2]) {
      const hash = parts[2];
      if (!Hash.safeParse(hash).success) return fail(req, res, 400, { error: "bad_request" });
      if (method === "GET" && parts.length === 3) return json(req, res, 200, findByHash(hash)?.status(hash) ?? { state: "unknown" });
      if (method === "POST" && parts[3] === "abandon" && parts.length === 4) {
        findByHash(hash)?.abandon(hash);
        return json(req, res, 200, { ok: true });
      }
    }

    // ---- Viewer sessions, and what a signed-in viewer may have ------------------------------------
    if (method === "POST" && path === "/api/viewers/challenge") {
      const wait = signIns.take(ipOf(req));
      if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
      return json(req, res, 200, auth.challenge());
    }

    if (method === "POST" && path === "/api/viewers/session") {
      const body = parseMessage(ViewerSessionRequest, await readJson(req).catch(() => null));
      if (!body) return fail(req, res, 400, { error: "bad_request" });
      const wait = signIns.take(ipOf(req));
      if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
      const viewer = auth.verify(body);
      if (!viewer) return fail(req, res, 401, { error: "unauthorized", message: "the signature doesn't match, or signing took too long" });
      // The same passkey must keep giving the same keys (spike 6). If it doesn't, the page stops
      // before it starts a wallet at an address the viewer has never seen.
      if (body.credential && store.bindCredential(body.credential, viewer.args) !== viewer.args) {
        log.warn("a passkey derived different keys than the first time", { credential: body.credential });
        return fail(req, res, 409, { error: "keys_changed" });
      }
      store.touch(viewer.args);
      // A node that signed for this viewer too is one of their devices: its channel can be closed from another.
      if (auth.nodeProven(body)) store.addDevice(viewer.args, viewer.node);
      idle.seen(viewer.node);
      activity.signin(viewer);
      return json(req, res, 200, { ...auth.token(viewer), account: accountOf(viewer, auth.ipTag(ipOf(req))), hub: hub.info() });
    }

    if (parts[1] === "viewers" && (parts[2] === "me" || parts[2] === "funding" || parts[2] === "presence" || parts[2] === "elsewhere")) {
      const viewer = auth.read(req.headers.authorization);
      if (!viewer) return fail(req, res, 401, NOT_SIGNED_IN);
      const ip = auth.ipTag(ipOf(req));

      if (method === "GET" && parts[2] === "me" && parts.length === 3) return json(req, res, 200, accountOf(viewer, ip));

      if (method === "POST" && parts[2] === "presence" && parts.length === 3) {
        const body = parseMessage(ViewerPresence, await readJson(req).catch(() => null));
        if (!body) return fail(req, res, 400, { error: "bad_request" });
        presence.beat(viewer.node, body.visible);
        if (body.visible) idle.seen(viewer.node);
        return json(req, res, 200, { ok: true });
      }

      if (parts[2] === "elsewhere") {
        if (method === "GET" && parts.length === 3) return json(req, res, 200, await devices.list(viewer));
        if (method === "POST" && parts[3] === "close" && parts.length === 4) {
          const body = parseMessage(ElsewhereCloseRequest, await readJson(req).catch(() => null));
          if (!body) return fail(req, res, 400, { error: "bad_request" });
          const wait = registrations.take(ipOf(req));
          if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
          const r = await devices.close(viewer, body.channelId);
          return r.ok ? json(req, res, 200, r.closed) : fail(req, res, r.status, r.error);
        }
      }

      if (parts[2] === "funding") {
        if (!treasury) return fail(req, res, 404, { error: "not_found", message: "this relay doesn't fund channels" });
        if (method === "POST" && parts.length === 3) {
          const wait = registrations.take(ipOf(req));
          if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
          // An empty body (as pages before token channels sent) asks for CKB.
          const body = parseMessage(FundingRequest, (await readJson(req).catch(() => null)) ?? {});
          if (!body) return fail(req, res, 400, { error: "bad_request" });
          const r = await treasury.grant(viewer, ip, body.asset);
          return r.ok ? json(req, res, 200, r.grant) : fail(req, res, r.status, r.error);
        }
        if (method === "POST" && parts[3] && parts[4] === "sign" && parts.length === 5) {
          const body = parseMessage(FundingSignRequest, await readJson(req).catch(() => null));
          if (!body) return fail(req, res, 400, { error: "bad_request" });
          const r = await treasury.sign(viewer, parts[3], body.channelId, body.tx);
          return r.ok ? json(req, res, 200, { tx: r.tx }) : fail(req, res, r.status, r.error);
        }
      }
      return fail(req, res, 404, { error: "not_found" });
    }

    if (method === "POST" && path === "/api/viewers") {
      const body = parseMessage(ViewerRegistration, await readJson(req).catch(() => null));
      if (!body) return fail(req, res, 400, { error: "bad_request" });
      const wait = registrations.take(ipOf(req));
      if (wait) return fail(req, res, 429, { error: "rate_limited", retryAfterMs: wait });
      hub.register(body.pubkey);
      return json(req, res, 200, { ok: true, hub: hub.info() });
    }

    return fail(req, res, 404, { error: "not_found" });
  }

  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === "/api" || path.startsWith("/api/")) {
      api(req, res, path).catch((e) => {
        log.error("api handler failed", { path, error: e });
        if (!res.headersSent) fail(req, res, 500, { error: "internal" });
        else res.end();
      });
      return;
    }
    if (kick && path === "/kick/callback" && req.method === "GET") {
      const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      void kick.callback(query).then(
        (page) => {
          res.writeHead(page.status, KICK_PAGE_HEADERS);
          res.end(kickPageHtml(page));
        },
        (e) => {
          log.error("Kick's callback failed", { error: e });
          res.writeHead(500, KICK_PAGE_HEADERS);
          res.end(kickPageHtml({ status: 500, title: "Something went wrong", text: "Press Connect for Kick in your studio to try again." }));
        },
      );
      return;
    }
    if (kick && path === "/kick/webhook" && req.method === "POST") {
      readRaw(req, MAX_WEBHOOK_BYTES)
        .then((raw) => kick.webhook(req.headers, raw))
        .then(
          (status) => {
            res.writeHead(status, { "content-type": "text/plain" });
            res.end();
          },
          () => {
            if (!res.headersSent) res.writeHead(413, { "content-type": "text/plain" });
            res.end();
          },
        );
      return;
    }
    if (req.method === "GET" && config.payDir) {
      // The site's pages: home at /, and /how, /streamers, /brand. The pay page is one page; /s/<slug>
      // is a route inside it. /privacy, /status and each goal's proof page (/s/<slug>/goal/<id>) are
      // pages of their own. A build without the site serves the pay page's own landing at /.
      if (path === "/" && serveStatic(config.payDir, "/home.html", res, PAY_PAGE_HEADERS, req.headers["accept-encoding"])) return;
      const file =
        path === "/" || /^\/s\/[a-z0-9-]+\/?$/.test(path)
          ? "/index.html"
          : /^\/s\/[a-z0-9-]+\/goal\/[a-z0-9][a-z0-9_-]{0,31}\/?$/.test(path)
            ? "/proof.html"
            : /^\/(privacy|status|how|streamers|brand)\/?$/.test(path)
              ? `${path.replace(/\/$/, "")}.html`
              : path;
      if (serveStatic(config.payDir, file, res, PAY_PAGE_HEADERS, req.headers["accept-encoding"])) return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  // Browser wallets' connections to H, through this server's domain (hub.wsForward).
  const forwarded = new Map<string, number>();
  const forwardToHub = (req: IncomingMessage, socket: Duplex, head: Buffer, target: string) => {
    const ip = ipOf(req);
    const open = forwarded.get(ip) ?? 0;
    if (open >= config.hub.wsForwardPerIp) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    forwarded.set(ip, open + 1);
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      const left = (forwarded.get(ip) ?? 1) - 1;
      if (left > 0) forwarded.set(ip, left);
      else forwarded.delete(ip);
    };
    const sep = target.lastIndexOf(":");
    const upstream = connect(Number(target.slice(sep + 1)), target.slice(0, sep));
    const drop = () => {
      release();
      socket.destroy();
      upstream.destroy();
    };
    upstream.once("connect", () => {
      // The upgrade request as the browser sent it, then whatever came after it, then both ways.
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", drop);
    upstream.on("close", drop);
    socket.on("error", drop);
    socket.on("close", drop);
  };
  server.on("upgrade", (req, socket, head) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/agent") gate.handleUpgrade(req, socket, head);
    else if (config.hub.wsForward) forwardToHub(req, socket, head, config.hub.wsForward);
    else socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  // A passkey is tied to a domain name, and `localhost` counts as one where an IP address doesn't.
  publicUrl ||= `http://localhost:${port}`;

  hub.start();
  treasury?.start();
  kick?.start();
  activity.start();
  activity.tick();
  const activityTimer = setInterval(() => activity.tick(), 5000);
  const housekeeping = setInterval(() => {
    for (const s of sessions.values()) s.prune();
    perViewer.sweep();
    perIp.sweep();
    perStreamerTaps.sweep();
    perStreamerPledges.sweep();
    registrations.sweep();
    signIns.sweep();
  }, 30_000);
  log.info("relay started", { port, publicUrl, hub: hub.info(), streamers: [...sessions.keys()], payPage: !!config.payDir, freeTaps: config.sponsor.enabled, realMoney: config.realMoney ?? null, treasury: !!treasury, kick: !!kick });

  let closed = false;
  return {
    url: `http://127.0.0.1:${port}`,
    publicUrl,
    port,
    hub,
    sessions,
    sponsor,
    treasury,
    kick,
    store,
    payUrl,
    health,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(housekeeping);
      clearInterval(routeTimer);
      clearInterval(presenceTimer);
      clearInterval(idleTimer);
      clearInterval(tallyTimer);
      clearInterval(activityTimer);
      activity.stop();
      sampleTotals();
      tally.flush();
      hub.stop();
      treasury?.stop();
      kick?.stop();
      store.flush();
      gate.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      log.info("relay stopped");
    },
  };
}
