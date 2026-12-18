import { createHmac } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type Channel, FiberRpc, type Hex, type Script, type ShutdownChannelParams, fromHex, liveTlcs } from "@crowdcue/fiber-rpc";
import { type AnyScript, addressOf, lockFromAddress, sameLock } from "@crowdcue/keys";
import { type AgentToRelay, type Effect, GoalSpec, GoalId, PROTOCOL_VERSION, checkEffectList, publicEffect } from "@crowdcue/protocol";
import type { AgentConfig } from "./config.js";
import { Chat } from "./chat/index.js";
import { Engine, type ReviewItem } from "./engine.js";
import { GoalBook } from "./goals.js";
import { sameSecret } from "./overlay-hub.js";
import { HubLink, type HubLinkPort } from "./hub-link.js";
import { type Logger, consoleLogger } from "./log.js";
import { OverlayHub } from "./overlay-hub.js";
import { InvoicePool } from "./pool.js";
import type { FnnPort, OverlayState } from "./ports.js";
import { parseSeed } from "./preimage.js";
import { RelayLink } from "./relay-link.js";
import { fileInside, serveMedia, serveStatic } from "./static.js";
import { FiredLog, StudioAuth } from "./studio.js";
import { StreamState, explorerLink } from "./stream.js";
import { WalletWatch, defaultCkbRpc, neededToAccept } from "./wallet.js";
import { type Tap, TapStore } from "./taps.js";
import { Watcher } from "./watcher.js";

/** Taps whose state times the agent keeps in memory for GET /studio/api/timings. */
const TIMED_TAPS = 20_000;

export { AgentConfig, loadConfig } from "./config.js";
export { Engine, type ReviewItem } from "./engine.js";
export { GoalBook, type Goal, type Pledge, rewardFireId } from "./goals.js";
export { InvoicePool } from "./pool.js";
export { TapStore, type Tap } from "./taps.js";
export { Watcher } from "./watcher.js";
export { consoleLogger, memoryLogger, type Logger } from "./log.js";
export { HubLink, type HubLinkPort } from "./hub-link.js";
export { FIRED_LOG_HEADER, FiredLog, StudioAuth, type StudioOwner } from "./studio.js";
export { StreamState, type StreamRecord, type CashoutRecord } from "./stream.js";
export type { FnnPort, OverlayPort, OverlayState } from "./ports.js";

export interface Agent {
  /** The overlay's WebSocket and the health endpoint. */
  url: string;
  port: number;
  nodePubkey: string;
  engine: Engine;
  goals: GoalBook;
  watcher: Watcher;
  health(): Record<string, unknown>;
  /** Is an overlay connected, is it on air, and what does it say about VTube Studio? */
  overlay(): OverlayState;
  /** The chat bots. */
  chat: Chat;
  /** Stops taking taps, waits for the ones in flight (up to `drainMs`), then closes everything. */
  close(drainMs?: number): Promise<void>;
  /** Stops at once, as a crash would: nothing is released, cancelled or flushed. For tests and drills. */
  abort(): Promise<void>;
}

/**
 * Starts the cue agent beside S's fnn node.
 *
 * Order matters: reconcile (settle or release whatever a previous run left holding money), cancel
 * the old pool, and only then watch for payments and hand the relay fresh invoices.
 */
export async function startAgent(
  config: AgentConfig,
  opts: {
    /** S's node. Cash-out also needs its own address (node_info) and shutdown_channel; FiberRpc has both. */
    fnn?: FnnPort & { nodeInfo(): Promise<{ pubkey: string; default_funding_lock_script?: Script }>; shutdownChannel?(p: ShutdownChannelParams): Promise<unknown> };
    hubRpc?: HubLinkPort;
    log?: Logger;
    overlayDir?: string;
    /** The built studio page (apps/studio/dist), served at /studio/. */
    studioDir?: string;
    /** Told of each tap's state changes as they happen (a live feed for a dashboard or a demo). */
    onTap?: (tap: Readonly<Tap>) => void;
    /** Told whenever the messages waiting for the streamer's approval change, with the list (oldest first). */
    onReview?: (messages: ReviewItem[]) => void;
    /** The chat bots' fetch, and their timings: for tests against fake platforms. */
    chatFetch?: typeof fetch;
    chatTiming?: ConstructorParameters<typeof Chat>[0]["timing"];
  } = {},
): Promise<Agent> {
  const log = opts.log ?? consoleLogger("agent");
  // The studio's effect editor keeps the streamer's effects in the data folder, in place of the config file's.
  const configEffects = config.effects;
  const effectsPath = join(config.dataDir, "effects.json");
  let effectsSource: "config" | "studio" = "config";
  const saved = readSavedEffects(effectsPath, config, log);
  if (saved) {
    config = { ...config, effects: saved };
    effectsSource = "studio";
  }
  config = withPlayableSongs(config, log);
  const rpc = opts.fnn ? null : new FiberRpc(config.fnn.rpcUrl);
  const fnn = opts.fnn ?? rpc!;
  const hubRpc = opts.hubRpc ?? rpc;
  const hubLink = config.hub.accept && hubRpc ? new HubLink({ rpc: hubRpc, asset: config.asset, max: config.hub.maxChannels, log }) : null;
  const seed = parseSeed(config.seed);
  const taps = new TapStore(join(config.dataDir, "taps.jsonl"));
  // Every charged tap goes into the fired log for good, with its time: the studio's VOD log.
  const fired = new FiredLog(join(config.dataDir, "fired.csv"));
  // Live, or ended by the streamer: an agent that restarts after "End stream" stays ended.
  const stream = new StreamState(join(config.dataDir, "stream.json"));
  const unit = { symbol: config.asset.symbol, decimals: config.asset.decimals };
  // When each recent tap reached each state on this host's clock, for load runs and the studio
  // (GET /studio/api/timings). The journal has them too; this keeps the last TIMED_TAPS in memory.
  const timings = new Map<Hex, Partial<Record<"received" | "firing" | "acked" | "settled" | "released", number>>>();
  taps.onMove = (tap) => {
    if (tap.state === "received" || tap.state === "firing" || tap.state === "acked" || tap.state === "settled" || tap.state === "released") {
      const t = timings.get(tap.hash) ?? {};
      t[tap.state] ??= tap.at;
      if (!timings.has(tap.hash)) {
        timings.set(tap.hash, t);
        if (timings.size > TIMED_TAPS) timings.delete(timings.keys().next().value!);
      }
    }
    if (tap.state === "settled") {
      const e = config.effects.find((x) => x.id === tap.effectId);
      try {
        fired.add({ at: tap.at, effectId: tap.effectId, effect: e?.name ?? tap.effectId, price: amountText(BigInt(tap.price ?? e?.price ?? "0"), unit.decimals), unit: unit.symbol, hash: tap.hash, ...(tap.viewerName ? { viewer: tap.viewerName } : {}) });
      } catch (err) {
        log.warn("couldn't add a charged tap to the fired log", { hash: tap.hash, error: err });
      }
    }
    opts.onTap?.(tap);
  };

  // fnn may still be starting (same container). Wait for it rather than crash-loop.
  let nodePubkey = "";
  /** The node's own lock (node_info's default funding lock): its wallet, and where a close sends S's side unless told otherwise. */
  let ownLockSeen: AnyScript | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      const info = await fnn.nodeInfo();
      nodePubkey = info.pubkey;
      ownLockSeen = (info.default_funding_lock_script as AnyScript | undefined) ?? null;
      break;
    } catch (e) {
      if (attempt >= 60) throw new Error(`fnn at ${config.fnn.rpcUrl} did not answer: ${e instanceof Error ? e.message : e}`);
      if (attempt % 10 === 0) log.info("waiting for fnn", { rpcUrl: config.fnn.rpcUrl });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  // The node's wallet, for the studio: it needs CKB of its own to accept the hub's channel.
  const wallet = new WalletWatch({ rpcUrl: config.ckbRpcUrl ?? defaultCkbRpc(config.network), lock: () => ownLock() });
  /** The operator's start-up grant to the wallet, as the relay last told it. */
  let grant: { amount: string; txHash: string; state: "sent" | "done" } | null = null;

  let lastStatus = "";
  const pushStatus = (force = false) => {
    const s = engine.status();
    const key = JSON.stringify(s);
    if (!force && key === lastStatus) return;
    lastStatus = key;
    relay.send({ type: "status", ...s });
  };

  const hub: OverlayHub = new OverlayHub({
    token: config.overlay.token,
    streamer: { slug: config.slug, name: config.name },
    effects: config.effects,
    units: { symbol: config.asset.symbol, decimals: config.asset.decimals },
    payUrl: config.payUrl ?? null,
    log,
    onAck: (id) => goals.ack(id) || engine.ack(id),
    onNack: (id, reason, detail) => goals.nack(id, reason) || engine.nack(id, reason, detail),
    onEnded: (id) => engine.ended(id),
    onChange: () => {
      engine.overlayChanged();
      pushStatus();
    },
    goals: () => goals.views(),
  });

  const relay: RelayLink = new RelayLink({
    url: config.relay.url,
    log,
    hello: () => ({
      type: "hello",
      v: PROTOCOL_VERSION,
      slug: config.slug,
      token: config.relay.token,
      name: config.name,
      nodePubkey,
      asset: config.asset,
      effects: config.effects.map(publicEffect),
      outcomeKey: goals.outcomeKey,
      ...(stream.get().live ? {} : { ended: true }),
      ...(ownLockSeen ? { wallet: ownLockSeen as Script } : {}),
    }),
    onUp: (relayRestarted) => {
      const hubPubkey = relay.hubPubkey!;
      if (config.hub.pubkey && config.hub.pubkey !== hubPubkey) {
        // Not the hub this streamer signed up with: don't dial it, don't accept its channels, don't offer invoices.
        log.error("the relay named a different hub than the one in the config; staying idle", { expected: config.hub.pubkey, got: hubPubkey });
        return;
      }
      hubLink?.setHub(hubPubkey, config.hub.address ?? relay.hubP2pAddress ?? undefined);
      hub.setPayUrl(config.payUrl ?? relay.payUrl);
      goals.countKey = relay.countKey;
      pushStatus(true);
      chat.tellRelay();
      chat.relayChanged();
      void pool.relayConnected(relayRestarted);
      goals.relayConnected();
    },
    onGrant: (g) => {
      if (grant?.txHash === g.txHash && grant.state === g.state) return;
      grant = g;
      log.info(g.state === "done" ? "the operator's start-up grant is in this node's wallet" : "the operator is sending this node a start-up grant", { amount: g.amount, txHash: g.txHash });
      void wallet.refresh();
    },
    onNeed: (effectId, count) => void pool.need(effectId, count),
    onHanded: (hash, viewer, viewerName, message, trackId, namePlatform) => pool.handed(hash, viewer, viewerName, message, trackId, namePlatform),
    onAbandoned: (hash) => void (goals.has(hash) ? goals.abandoned(hash) : pool.abandoned(hash)),
    onPledgeRequest: (m) => void goals.request(m),
    onGoalCount: (count, signature) => goals.onCount(count, signature),
    onKick: (state) => chat.onKick(state),
    onChatMessage: (m) => chat.onKickMessage(m),
    onDown: () => chat.relayChanged(),
  });

  // The chat bots: `!cue` gets the pay page's link, `!cue CODE` links a viewer's chat name to their taps.
  const chat = new Chat({
    config: config.chat,
    dataDir: config.dataDir,
    log,
    payUrl: () => config.payUrl ?? relay.payUrl,
    claim: (c) => relay.claim(c),
    relay,
    onListening: (listening) => void relay.send({ type: "chat", listening }),
    onAir: () => {
      const o = hub.state();
      return stream.get().live && o.connected && o.onAir !== false;
    },
    ...(opts.chatFetch ? { fetch: opts.chatFetch } : {}),
    ...(opts.chatTiming ? { timing: opts.chatTiming } : {}),
  });

  const send = (m: AgentToRelay) => void relay.send(m);
  const goals: GoalBook = new GoalBook({ fnn, seed, config, overlay: hub, send, log, nodePubkey, path: join(config.dataDir, "goals.jsonl") });
  const engine: Engine = new Engine({ fnn, taps, seed, config, overlay: hub, log, report: send, isForeign: (hash) => goals.has(hash), nameOnStream: (platform) => chat.nameOnStream(platform), ...(opts.onReview ? { onReview: () => opts.onReview!(engine.reviewList()) } : {}) });
  const pool = new InvoicePool({ fnn, taps, seed, config, log, send });

  const reconciled = await engine.reconcile();
  await pool.flushPooled();
  const resumed = await goals.resume();
  log.info("reconciled", { ...reconciled, goals: resumed });
  // Reconciled, so nothing holds money: an ended stream is ended at once.
  if (!stream.get().live) void engine.end();

  const wsUrl = config.fnn.wsUrl === false ? false : (config.fnn.wsUrl ?? config.fnn.rpcUrl.replace(/^http/, "ws"));
  // A pledge the goal book can't take is logged, never left to crash the agent with every hold on S.
  const pledgeArrived = (hash: Hex) => void goals.received(hash).catch((e) => log.anomaly("goal_pledge_arrival_failed", { hash, error: e instanceof Error ? e.message : String(e) }));
  const watcher = new Watcher({ fnn, wsUrl, onReceived: (hash: Hex) => (goals.has(hash) ? pledgeArrived(hash) : engine.received(hash)), log });

  const startedAt = Date.now();
  const health = () => {
    const counts: Record<string, number> = {};
    for (const t of taps.all()) counts[t.state] = (counts[t.state] ?? 0) + 1;
    return {
      ok: true,
      slug: config.slug,
      nodePubkey,
      // This host's clock, so a load run can put the streamer's times on the viewer's clock.
      now: Date.now(),
      uptimeS: Math.round((Date.now() - startedAt) / 1000),
      relay: { connected: relay.connected },
      hub: hubLink ? { pubkey: relay.hubPubkey, ...hubLink.state } : null,
      overlay: hub.state(),
      status: engine.status(),
      stream: engine.phase(),
      engine: engine.stats(),
      watcher: { push: watcher.pushConnected, ...watcher.stats },
      taps: counts,
      goals: { open: goals.views().filter((g) => g.phase !== "ended").length, ...goals.counters },
      // Each platform's state only: no account names here.
      chat: { listening: chat.listening, ...Object.fromEntries(chat.adapters.map((a) => [a.platform, a.view().state])) },
    };
  };

  const controlToken = config.goals.controlToken ?? config.overlay.token;
  // The studio's sign-ins: the control token is its setup code (see studio.ts).
  const studio = new StudioAuth({
    path: join(config.dataDir, "studio.json"),
    secret: createHmac("sha256", Buffer.from(seed)).update("crowdcue/studio-sessions/v1").digest(),
    setupCode: controlToken,
    slug: config.slug,
    node: nodePubkey,
  });
  /** The control token, or a studio session or dock key. */
  const authed = (req: IncomingMessage) => sameSecret(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""), controlToken) || studio.read(req.headers.authorization) !== null;
  const reply = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage, maxBytes = 32 * 1024): Promise<unknown> =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (c: Buffer) => {
        raw += c;
        if (raw.length > maxBytes) req.destroy();
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(raw || "null"));
        } catch {
          resolve(null);
        }
      });
      req.on("error", () => resolve(null));
      // Cut off for being too big: no "end" comes.
      req.on("close", () => resolve(null));
    });
  /**
   * The streamer's goal controls (the studio calls these; so can a script, with the control token):
   *   GET  /goals               open goals and ones that just ended
   *   POST /goals               start one: a GoalSpec, plus an optional "id"
   *   POST /goals/:id/close     decide it now, on what is held
   *   POST /goals/:id/cancel    call it off: every pledge is released
   */
  const goalApi = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const parts = path.split("/").filter(Boolean);
    if (req.method === "GET" && parts.length === 1) return reply(res, 200, goals.views());
    if (!authed(req)) return reply(res, 401, { error: "unauthorized" });
    if (req.method === "POST" && parts.length === 1) {
      if (!stream.get().live) return reply(res, 409, { error: "refused", message: "The stream has ended: go live first." });
      const body = (await readBody(req)) as Record<string, unknown> | null;
      const spec = GoalSpec.safeParse(body);
      if (!spec.success) return reply(res, 400, { error: "bad_request", issues: spec.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) });
      const id = body && typeof body.id === "string" ? GoalId.safeParse(body.id) : null;
      if (id && !id.success) return reply(res, 400, { error: "bad_request", issues: ["id: 1-32 chars of a-z, 0-9, _ and -"] });
      try {
        const g = goals.start(spec.data, id?.data);
        return reply(res, 201, goals.view(g));
      } catch (e) {
        return reply(res, 409, { error: "refused", message: e instanceof Error ? e.message : String(e) });
      }
    }
    const goal = parts[1] ? goals.get(parts[1]) : undefined;
    if (req.method === "POST" && parts.length === 3 && (parts[2] === "close" || parts[2] === "cancel")) {
      if (!goal) return reply(res, 404, { error: "not_found" });
      void (parts[2] === "close" ? goals.closeNow(goal.id) : goals.cancelGoal(goal.id));
      return reply(res, 202, goals.view(goal));
    }
    return reply(res, 404, { error: "not_found" });
  };

  /**
   * The streamer's message review (the studio and its OBS dock call these):
   *   GET  /review                 messages waiting for approve or skip, oldest first
   *   POST /review/:hash/approve   read it when its turn comes (charged once it is read)
   *   POST /review/:hash/skip      release it unread (not charged)
   * All need the control token: the list holds viewers' messages nobody has approved yet.
   */
  const reviewApi = (req: IncomingMessage, res: ServerResponse, path: string): void => {
    if (!authed(req)) return reply(res, 401, { error: "unauthorized" });
    const parts = path.split("/").filter(Boolean);
    if (req.method === "GET" && parts.length === 1) return reply(res, 200, { messages: engine.reviewList(), stats: engine.stats() });
    const hash = parts[1];
    if (req.method === "POST" && parts.length === 3 && hash && /^0x[0-9a-f]{64}$/.test(hash) && (parts[2] === "approve" || parts[2] === "skip")) {
      const done = parts[2] === "approve" ? engine.approve(hash as Hex) : engine.skip(hash as Hex);
      return done ? reply(res, 200, { ok: true }) : reply(res, 404, { error: "not_found", message: "that message isn't waiting for review" });
    }
    return reply(res, 404, { error: "not_found" });
  };

  // ---- The studio ---------------------------------------------------------------------------------
  /** What the hub's channels to S carry, as S sees them. Asked of fnn at most every 3 s. */
  let channelsSeen: { at: number; value: Array<{ state: string; received: string; inFlight: number }> } | null = null;
  const hubChannels = async () => {
    if (channelsSeen && Date.now() - channelsSeen.at < 3000) return channelsSeen.value;
    const hubKey = relay.hubPubkey ?? config.hub.pubkey ?? null;
    const all = await fnn.listChannels().catch(() => []);
    const value = all
      .filter((c) => (!hubKey || c.pubkey === hubKey) && c.is_acceptor && c.state.state_name !== "Closed")
      .map((c) => ({ state: c.state.state_name, received: fromHex(c.local_balance).toString(), inFlight: liveTlcs(c).length }));
    channelsSeen = { at: Date.now(), value };
    return value;
  };
  const DAY_MS = 24 * 3600_000;
  /** This stream: live, ending or ended, and what it took since it went live. */
  const streamView = () => {
    const r = stream.get();
    const until = r.endedAt ?? Number.POSITIVE_INFINITY;
    const mine = [...taps.all()].filter((t) => t.at >= r.startedAt && t.at <= until);
    const settled = mine.filter((t) => t.state === "settled");
    const byId = new Map(config.effects.map((e) => [e.id, e]));
    return {
      phase: engine.phase(),
      startedAt: r.startedAt,
      ...(r.endedAt ? { endedAt: r.endedAt } : {}),
      fired: settled.length,
      notCharged: mine.filter((t) => t.state === "released").length,
      earned: settled.reduce((a, t) => a + BigInt(t.price ?? byId.get(t.effectId)?.price ?? "0"), 0n).toString(),
      viewers: new Set(settled.map((t) => t.viewer).filter(Boolean)).size,
    };
  };
  /** Everything the studio's live view shows, in one answer. No secrets: no tokens, no seed, no preimages. */
  const live = async () => {
    const now = Date.now();
    const st = engine.status();
    const byId = new Map(config.effects.map((e) => [e.id, e]));
    const recent = [...taps.all()]
      .filter((t) => t.state !== "pooled" && t.state !== "handed" && t.state !== "dropped" && now - t.at < DAY_MS)
      .sort((a, b) => b.at - a.at);
    const settled = recent.filter((t) => t.state === "settled");
    const track = (t: Tap) => (t.trackId ? byId.get(t.effectId)?.request?.tracks.find((x) => x.id === t.trackId) : undefined);
    return {
      at: now,
      streamer: { slug: config.slug, name: config.name },
      unit,
      /** The hub's price of 1 CKB in dollars, when it gives one: the studio's "≈" figures. */
      ckbPrice: relay.ckbPrice,
      overlay: hub.state(),
      relay: { connected: relay.connected },
      hub: hubLink ? hubLink.state : null,
      channels: await hubChannels(),
      status: st,
      stats: engine.stats(),
      stream: streamView(),
      wallet: await walletView(),
      effects: config.effects.map((e) => ({ id: e.id, name: e.name, ...(e.emoji ? { emoji: e.emoji } : {}), price: e.price, kind: e.target.kind, cooldownMs: e.cooldownMs, available: !st.unavailable.includes(e.id) })),
      day: {
        fired: settled.length,
        notCharged: recent.filter((t) => t.state === "released").length,
        earned: settled.reduce((a, t) => a + BigInt(t.price ?? byId.get(t.effectId)?.price ?? "0"), 0n).toString(),
      },
      taps: recent.slice(0, 50).map((t) => {
        const song = track(t);
        return {
          hash: t.hash,
          effectId: t.effectId,
          effect: byId.get(t.effectId)?.name ?? t.effectId,
          state: t.state,
          at: t.at,
          ...(t.reason ? { reason: t.reason } : {}),
          ...(t.viewerName ? { viewer: t.viewerName } : {}),
          ...(t.message !== undefined ? { message: t.message } : {}),
          ...(song ? { track: { title: song.title, ...(song.artist ? { artist: song.artist } : {}) } } : {}),
        };
      }),
      review: engine.reviewList(),
      goals: goals.views(),
    };
  };

  /**
   * The studio's own endpoints, under /studio/api:
   *   GET    hello           who this is, and whether a studio key is registered (no sign-in)
   *   GET    challenge       a nonce for a passkey to sign
   *   POST   owners          register a studio key: setup code (or signed in) + the key's signature
   *   POST   session         sign in: a registered key's signature, or the setup code
   *   GET    owners          the registered keys                                      (signed in)
   *   DELETE owners/:key     remove one; its sessions end                             (signed in)
   *   GET    dock            the OBS dock's key; POST dock makes a new one            (signed in)
   *   GET    live            the live view                                            (signed in, or the dock)
   *   GET    fired.csv       every charged tap, with its time; ?since=&until= for one stream  (signed in)
   *   GET    timings         when each recent tap was received, sent to the overlay, acked, settled or released; ?since=  (signed in)
   *   GET    effects         the effects in full, and where they come from            (signed in)
   *   PUT    effects         replace them, live: {effects: [...]}                     (signed in)
   *   DELETE effects         go back to the config file's effects                     (signed in)
   *   POST   effects/:id/test  fire one on the overlay, with no payment               (signed in, or the dock)
   *   POST   stream/end      End stream: no more taps; queued ones released (409 while a goal is open)  (signed in, or the dock)
   *   POST   stream/live     Go live again                                            (signed in, or the dock)
   *   GET    cashout         the channels, the node's own address, the last cash-out  (signed in)
   *   POST   cashout         close the channels to {to?: address}; the stream must have ended  (signed in)
   *   GET    chat            the chat bots: each platform's state and account          (signed in)
   *   POST   chat/:platform/connect|disconnect  sign the bot in (device flow) or out    (signed in)
   * The review and goal endpoints also take a studio session or the dock key.
   */
  /**
   * A list of effects from the studio, checked as the config file's are, plus: each song's file is
   * in the music folder, and no effect a goal still has to fire is taken away.
   */
  const checkEffects = (raw: unknown): { ok: true; effects: Effect[] } | { ok: false; status: number; body: { error: string; issues?: string[]; message?: string } } => {
    const checked = checkEffectList(raw);
    if (!checked.ok) return { ok: false, status: 400, body: { error: "bad_request", issues: checked.issues } };
    const effects = checked.effects;
    const issues = songProblems(effects, config.music.dir);
    if (issues.length) return { ok: false, status: 400, body: { error: "bad_request", issues: issues.slice(0, 20) } };
    for (const [id, title] of goals.effectsInUse()) {
      if (effects.some((e) => e.id === id)) continue;
      const name = config.effects.find((e) => e.id === id)?.name ?? id;
      return { ok: false, status: 409, body: { error: "in_use", message: `“${name}” fires when “${title}” ends, so it can't be removed yet. End or call off that goal first.` } };
    }
    return { ok: true, effects };
  };

  /** Puts a checked list in place everywhere at once: the engine, the pool, goals, the overlay and the relay. */
  const applyEffects = (effects: Effect[], source: "config" | "studio") => {
    if (source === "studio") {
      const tmp = `${effectsPath}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ v: 1, effects }, null, 2)}\n`);
      renameSync(tmp, effectsPath);
    } else rmSync(effectsPath, { force: true });
    config.effects = effects;
    effectsSource = source;
    engine.setEffects(effects);
    goals.setEffects(effects);
    hub.setEffects(effects);
    // The relay learns the new list before the pool sends invoices at new prices.
    relay.send({ type: "effects", effects: effects.map(publicEffect) });
    void pool.setEffects(effects);
    pushStatus(true);
    log.info("effects changed", { source, effects: effects.length });
  };

  // ---- Cash-out: the streamer's channels closed cooperatively, their takings sent to an address ----
  const ownLock = async (): Promise<AnyScript | null> => {
    if (!ownLockSeen) ownLockSeen = ((await fnn.nodeInfo().catch(() => null))?.default_funding_lock_script as AnyScript | undefined) ?? null;
    return ownLockSeen;
  };
  const walletView = async () => {
    const own = await ownLock();
    return {
      address: own ? addressOf(own, config.network) : null,
      spendable: wallet.read()?.toString() ?? null,
      needed: neededToAccept(config.asset).toString(),
      grant: grant ? { ...grant, link: explorerLink(config.network, grant.txHash) } : null,
    };
  };
  /** S's channels from the hub (S never opens one), closed ones too if asked. */
  const hubChannelsFull = async (includeClosed: boolean): Promise<Channel[]> => {
    const hubKey = relay.hubPubkey ?? config.hub.pubkey ?? null;
    return (await fnn.listChannels(includeClosed ? { include_closed: true } : undefined)).filter((c) => c.is_acceptor && (!hubKey || c.pubkey === hubKey));
  };
  const cashoutView = async () => {
    const own = await ownLock();
    const channels = await hubChannelsFull(true).catch(() => [] as Channel[]);
    const open = channels.filter((c) => c.state.state_name === "ChannelReady");
    const last = stream.get().cashout;
    return {
      network: config.network,
      unit,
      ownAddress: own ? addressOf(own, config.network) : null,
      open: { channels: open.length, amount: open.reduce((a, c) => a + fromHex(c.local_balance), 0n).toString(), inFlight: open.reduce((a, c) => a + liveTlcs(c).length, 0) },
      last: last
        ? {
            at: last.at,
            to: last.to,
            own: last.own,
            channels: last.channels.map((x) => {
              const c = channels.find((y) => y.channel_id === x.id);
              const tx = c?.shutdown_transaction_hash ?? null;
              const state = x.error ? "failed" : c?.state.state_name === "Closed" ? "closed" : "closing";
              return { id: x.id, amount: x.amount, state, ...(x.error ? { error: x.error } : {}), tx, link: tx ? explorerLink(config.network, tx) : null };
            }),
          }
        : null,
    };
  };
  /** Closes every channel the hub has to S, sending S's side (takings plus the CKB S put in to accept it) to `to`, or to S's own address. */
  const cashOut = async (to: unknown): Promise<{ status: number; body: unknown }> => {
    const shutdown = fnn.shutdownChannel?.bind(fnn);
    if (!shutdown) return { status: 501, body: { error: "unsupported", message: "This node can't close channels from here." } };
    const phase = engine.phase();
    if (phase === "live") return { status: 409, body: { error: "live", message: "End the stream first: cashing out closes the channels viewers pay you through." } };
    if (phase === "ending") return { status: 409, body: { error: "ending", message: "The stream is still ending: a tap is finishing. Try again in a moment." } };
    const own = await ownLock();
    let lock = own;
    let address = own ? addressOf(own, config.network) : null;
    if (typeof to === "string" && to.trim()) {
      let parsed: ReturnType<typeof lockFromAddress>;
      try {
        parsed = lockFromAddress(to);
      } catch (e) {
        return { status: 400, body: { error: "bad_address", message: e instanceof Error ? e.message : String(e) } };
      }
      const mainnet = config.network === "mainnet";
      if (mainnet !== (parsed.network === "mainnet")) return { status: 400, body: { error: "bad_address", message: mainnet ? "That's a testnet address, and this node holds real CKB." : "That's a mainnet address, and this node is on a test network." } };
      lock = parsed.lock;
      address = to.trim();
    }
    if (!lock || !address) return { status: 502, body: { error: "no_address", message: "Your node didn't say its own address. Enter an address to cash out to." } };
    const ready = (await hubChannelsFull(false)).filter((c) => c.state.state_name === "ChannelReady");
    if (!ready.length) return { status: 409, body: { error: "nothing", message: "No open channel holds anything to cash out." } };
    if (ready.some((c) => liveTlcs(c).length > 0)) return { status: 409, body: { error: "in_flight", message: "A payment is still in flight on one of your channels. Try again in a moment." } };
    const results: Array<{ id: string; amount: string; error?: string }> = [];
    for (const c of ready) {
      const amount = fromHex(c.local_balance).toString();
      try {
        await shutdown({ channel_id: c.channel_id, close_script: lock as Script, fee_rate: "0x3fc" as ShutdownChannelParams["fee_rate"] });
        results.push({ id: c.channel_id, amount });
      } catch (e) {
        results.push({ id: c.channel_id, amount, error: e instanceof Error ? e.message : String(e) });
      }
    }
    const isOwn = !!own && sameLock(lock, own);
    stream.cashedOut({ at: Date.now(), to: address, own: isOwn, channels: results });
    channelsSeen = null;
    log.info("cashed out", { to: address, own: isOwn, channels: results.length, failed: results.filter((r) => r.error).length });
    return { status: 202, body: await cashoutView() };
  };

  const studioApi = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const parts = path.slice("/studio/api/".length).split("/").filter(Boolean);
    const [what, arg] = parts;
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
    const refused = (r: { refused: string }) => reply(res, r.refused === "too_many" ? 429 : r.refused === "bad_request" ? 400 : 401, { error: r.refused });
    if (req.method === "GET" && what === "hello") return reply(res, 200, { ...studio.hello(), name: config.name, unit });
    if (req.method === "GET" && what === "challenge") return reply(res, 200, studio.challenge());
    if (req.method === "POST" && (what === "owners" || what === "session") && !arg) {
      if (!origin) return reply(res, 400, { error: "bad_request", message: "no Origin header" });
      const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
      const r = what === "owners" ? studio.addOwner(body, origin, studio.read(req.headers.authorization) === "owner") : studio.signIn(body, origin);
      if ("refused" in r) return refused(r);
      if (what === "owners") log.info("a studio key was registered", { owners: studio.owners().length });
      return reply(res, what === "owners" ? 201 : 200, r);
    }
    const role = studio.read(req.headers.authorization);
    if (!role) return reply(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && what === "live") return reply(res, 200, await live());
    if (req.method === "POST" && what === "effects" && arg && parts[2] === "test" && parts.length === 3) {
      const r = await engine.testFire(decodeURIComponent(arg));
      log.info("studio fire test", { effectId: arg, ...r });
      return reply(res, 200, r);
    }
    if (req.method === "POST" && what === "stream" && (arg === "end" || arg === "live") && parts.length === 2) {
      if (arg === "end") {
        const open = goals.views().find((g) => g.phase !== "ended");
        if (open) return reply(res, 409, { error: "goal_open", message: `“${open.title}” is still open. Close it or call it off first, so its pledges are charged or released.` });
        if (stream.end()) {
          log.info("the streamer ended the stream", engine.stats());
          void engine.end().then(() => pushStatus());
          pushStatus();
        }
      } else if (stream.goLive()) {
        engine.goLive();
        pushStatus();
        log.info("the streamer went live");
      }
      return reply(res, 200, streamView());
    }
    if (role !== "owner") return reply(res, 403, { error: "owner_only" });
    if (req.method === "GET" && what === "timings" && !arg) {
      const since = Number(new URL(req.url ?? "/", "http://agent").searchParams.get("since") ?? 0) || 0;
      const out = [...timings].filter(([, t]) => Object.values(t).some((at) => at >= since)).map(([hash, t]) => ({ hash, ...t }));
      return reply(res, 200, { now: Date.now(), taps: out });
    }
    if (what === "cashout" && !arg) {
      if (req.method === "GET") return reply(res, 200, await cashoutView());
      if (req.method === "POST") {
        const r = await cashOut(((await readBody(req)) as { to?: unknown } | null)?.to);
        return reply(res, r.status, r.body);
      }
    }
    if (what === "effects" && !arg) {
      if (req.method === "GET") return reply(res, 200, { effects: config.effects, source: effectsSource, musicDir: !!config.music.dir });
      if (req.method === "PUT" || req.method === "DELETE") {
        // Back to the config file's: its songs whose files are missing are left out, as at start.
        const raw = req.method === "PUT" ? ((await readBody(req, 512 * 1024)) as { effects?: unknown } | null)?.effects : withPlayableSongs({ ...config, effects: configEffects }, log).effects;
        const checked = checkEffects(raw);
        if (!checked.ok) return reply(res, checked.status, checked.body);
        applyEffects(checked.effects, req.method === "PUT" ? "studio" : "config");
        return reply(res, 200, { effects: config.effects, source: effectsSource, musicDir: !!config.music.dir });
      }
    }
    if (what === "chat") {
      if (req.method === "GET" && !arg) return reply(res, 200, chat.view());
      if (req.method === "PUT" && arg === "simulcast" && parts.length === 2) {
        const body = (await readBody(req, 1024)) as { on?: unknown } | null;
        if (typeof body?.on !== "boolean") return reply(res, 400, { error: "bad_request", message: "on: true or false" });
        chat.setSimulcast(body.on);
        log.info(body.on ? "simulcast on: only Twitch names show on stream" : "simulcast off: every linked name shows on stream");
        return reply(res, 200, chat.view());
      }
      const how = parts[2];
      if (req.method === "POST" && arg && (how === "connect" || how === "disconnect") && parts.length === 3) {
        const v = how === "connect" ? await chat.connect(decodeURIComponent(arg)) : await chat.disconnect(decodeURIComponent(arg));
        return v ? reply(res, 200, chat.view()) : reply(res, 404, { error: "not_found" });
      }
    }
    if (req.method === "GET" && what === "owners") return reply(res, 200, studio.owners());
    if (req.method === "DELETE" && what === "owners" && arg) return studio.removeOwner(decodeURIComponent(arg)) ? reply(res, 200, { ok: true }) : reply(res, 404, { error: "not_found" });
    if (what === "dock" && !arg && (req.method === "GET" || req.method === "POST")) return reply(res, 200, { key: req.method === "POST" ? studio.newDockKey() : studio.dockKey() });
    // The overlay's token, for the link the streamer pastes into OBS (the owner only: whoever holds
    // it can connect as the overlay, which is what confirms that effects fired).
    if (req.method === "GET" && what === "overlay" && !arg) return reply(res, 200, { token: config.overlay.token, served: !!opts.overlayDir });
    if (req.method === "GET" && what === "fired.csv") {
      // ?since=&until= (ms): one stream's taps, named for the day it started.
      const q = new URL(req.url ?? "/", "http://agent").searchParams;
      const since = Number(q.get("since") ?? Number.NaN);
      const until = q.get("until") ? Number(q.get("until")) : Number.POSITIVE_INFINITY;
      const one = Number.isFinite(since) && !Number.isNaN(until);
      const name = one ? `crowdcue-${config.slug}-${new Date(since).toISOString().slice(0, 16).replace(":", "")}.csv` : `crowdcue-${config.slug}-fired.csv`;
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" });
      res.end(one ? fired.readBetween(since, until) : fired.read());
      return;
    }
    return reply(res, 404, { error: "not_found" });
  };

  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path.startsWith("/studio/api/")) {
      studioApi(req, res, path).catch((e) => {
        log.error("studio endpoint failed", { path, error: e });
        if (!res.headersSent) reply(res, 500, { error: "internal" });
      });
      return;
    }
    if (req.method === "GET" && opts.studioDir && (path === "/studio" || path.startsWith("/studio/"))) {
      if (path === "/studio") {
        res.writeHead(302, { location: "/studio/" });
        res.end();
        return;
      }
      // The studio holds a session token: no framing by other sites, no referrer leaking its URL.
      if (serveStatic(opts.studioDir, path.slice("/studio".length), res, { "x-frame-options": "DENY", "referrer-policy": "no-referrer" })) return;
    }
    if (path === "/review" || path.startsWith("/review/")) return reviewApi(req, res, path);
    if (path === "/goals" || path.startsWith("/goals/")) {
      goalApi(req, res, path).catch((e) => {
        log.error("goal endpoint failed", { path, error: e });
        if (!res.headersSent) reply(res, 500, { error: "internal" });
      });
      return;
    }
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(health()));
      return;
    }
    // A song's file, for the overlay to play: /overlay/music/<effect>/<song>?token=… (an audio element can't send headers).
    if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/overlay/music/")) {
      const [effectId, trackId] = path.slice("/overlay/music/".length).split("/");
      const token = new URL(req.url ?? "/", "http://agent").searchParams.get("token") ?? "";
      if (!sameSecret(token, config.overlay.token)) return reply(res, 401, { error: "unauthorized" });
      const track = config.effects.find((e) => e.id === effectId)?.request?.tracks.find((t) => t.id === trackId);
      const file = track && config.music.dir ? fileInside(config.music.dir, track.file) : null;
      if (!file) return reply(res, 404, { error: "not_found" });
      return serveMedia(file, req, res);
    }
    // The overlay page itself, so OBS needs one URL: https://<agent>/overlay/?token=…
    if (req.method === "GET" && opts.overlayDir && (path === "/overlay" || path.startsWith("/overlay/"))) {
      if (path === "/overlay") {
        res.writeHead(302, { location: `/overlay/${(req.url ?? "").includes("?") ? `?${(req.url ?? "").split("?")[1]}` : ""}` });
        res.end();
        return;
      }
      if (serveStatic(opts.overlayDir, path.slice("/overlay".length), res)) return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  server.on("upgrade", (req, socket, head) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/overlay/ws") hub.handleUpgrade(req, socket, head);
    else socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.overlay.port, config.overlay.host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.overlay.port;

  watcher.start();
  relay.start();
  chat.start();
  hubLink?.start();
  const rotate = setInterval(() => void pool.rotate(), 30_000);
  log.info("agent started", { slug: config.slug, nodePubkey, port, effects: config.effects.length });

  let closed = false;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    nodePubkey,
    engine,
    goals,
    watcher,
    health,
    overlay: () => hub.state(),
    chat,
    async close(drainMs = 25_000) {
      if (closed) return;
      closed = true;
      clearInterval(rotate);
      pushStatus(); // (drain flips the status below)
      const drained = engine.drain();
      pushStatus();
      await Promise.race([drained, new Promise((r) => setTimeout(r, drainMs))]);
      await pool.flushPooled().catch(() => undefined);
      await Promise.race([goals.idle(), new Promise((r) => setTimeout(r, 5000))]);
      hubLink?.stop();
      watcher.stop();
      engine.stop();
      goals.shutdown();
      chat.stop();
      relay.stop();
      hub.close();
      await new Promise<void>((r) => server.close(() => r()));
      taps.close();
      log.info("agent stopped", engine.stats());
    },
    async abort() {
      if (closed) return;
      closed = true;
      clearInterval(rotate);
      hubLink?.stop();
      watcher.stop();
      engine.stop();
      goals.shutdown();
      chat.stop();
      relay.stop();
      hub.close();
      await new Promise<void>((r) => server.close(() => r()));
      taps.close();
      log.warn("agent aborted", engine.stats());
    },
  };
}

/** The effects the studio saved, if there are any and they still check out; otherwise the config file's are used. */
function readSavedEffects(path: string, config: AgentConfig, log: Logger): Effect[] | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { effects?: unknown };
    const checked = checkEffectList(raw.effects);
    const issues = checked.ok ? (checked.effects.some((e) => e.request) && !config.music.dir ? ["songs need music.dir"] : []) : checked.issues;
    if (!checked.ok || issues.length) {
      log.error("the effects saved by the studio don't check out; using the config file's", { path, issues: issues.slice(0, 5) });
      return null;
    }
    return checked.effects;
  } catch (e) {
    log.error("couldn't read the effects saved by the studio; using the config file's", { path, error: e });
    return null;
  }
}

/** Each song an effect offers must have its file in the music folder. */
function songProblems(effects: Effect[], dir: string | undefined): string[] {
  const out: string[] = [];
  for (const e of effects) {
    if (!e.request) continue;
    if (!dir) {
      out.push(`effect ${e.id}: songs need music.dir in the agent's config, the folder their files are in`);
      continue;
    }
    for (const t of e.request.tracks) if (fileInside(dir, t.file) === null) out.push(`effect ${e.id}: song ${t.id}'s file ${t.file} isn't in the music folder`);
  }
  return out;
}

/** 15000000 shannons with 8 decimals -> "0.15". */
function amountText(v: bigint, decimals: number): string {
  if (decimals === 0) return v.toString();
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${v / base}${frac ? `.${frac}` : ""}`;
}

/**
 * Songs whose file isn't in the music folder are left out of the list viewers see, with a warning,
 * rather than stopping the agent: a missing file shouldn't take every other effect off air. An
 * effect left with no songs is left out.
 */
function withPlayableSongs(config: AgentConfig, log: Logger): AgentConfig {
  if (!config.effects.some((e) => e.request)) return config;
  const dir = config.music.dir!;
  const effects = config.effects.flatMap((e) => {
    if (!e.request) return [e];
    const tracks = e.request.tracks.filter((t) => {
      const ok = fileInside(dir, t.file) !== null;
      if (!ok) log.warn("a song's file isn't in the music folder; it is left out", { effect: e.id, song: t.id, file: t.file, dir });
      return ok;
    });
    if (!tracks.length) {
      log.error("no song of this effect has its file in the music folder; the effect is left out", { effect: e.id, dir });
      return [];
    }
    return [{ ...e, request: { ...e.request, tracks } }];
  });
  return { ...config, effects };
}
