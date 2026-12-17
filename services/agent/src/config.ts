import { readFileSync } from "node:fs";
import { z } from "zod";
import { Asset, EffectList, NodePubkey, Slug, effectListProblems } from "@crowdcue/protocol";

const Url = (schemes: string[]) => z.string().refine((u) => schemes.some((s) => u.startsWith(`${s}://`)), `must start with ${schemes.map((s) => `${s}://`).join(" or ")}`);

export const AgentConfig = z
  .object({
    slug: Slug,
    /** The streamer's display name. */
    name: z.string().min(1).max(40),
    /** Which chain S is on; sets the invoice currency prefix. */
    network: z.enum(["dev", "testnet", "mainnet"]),
    asset: Asset.default({ kind: "ckb" }),
    fnn: z.object({
      /** S's own node. Loopback only: the agent runs in the same container. */
      rpcUrl: Url(["http", "https"]).default("http://127.0.0.1:8227"),
      /** WebSocket for `subscribe_store_changes`. Defaults to the RPC url with ws://. `false` turns push off (sweep only). */
      wsUrl: z.union([Url(["ws", "wss"]), z.literal(false)]).optional(),
    }),
    /** 32 bytes or more of hex. Every effect preimage derives from it. */
    seed: z.string().regex(/^(0x)?[0-9a-fA-F]{64,}$/),
    relay: z.object({
      /** The relay's agent endpoint, e.g. wss://relay.example/agent */
      url: Url(["ws", "wss"]),
      token: z.string().min(16),
    }),
    /**
     * A CKB node's RPC with the indexer, to read the node's wallet for the studio. Left out, the
     * network's public one (testnet, mainnet); on a devnet, no wallet balance is shown.
     */
    ckbRpcUrl: Url(["http", "https"]).optional(),
    /** The pay page the overlay's QR code points at. Leave it out to use the one the relay names. */
    payUrl: Url(["http", "https"]).optional(),
    overlay: z.object({
      host: z.string().default("0.0.0.0"),
      port: z.number().int().min(0).max(65535).default(8788),
      /** The secret in the OBS browser-source URL. */
      token: z.string().min(16),
    }),
    /** The hub's channels to this node, which carry every tap. */
    hub: z
      .object({
        /** Dial the hub the relay names and accept the channels it opens. Each accept reserves 100 CKB of the streamer's (181 for a token channel). */
        accept: z.boolean().default(true),
        /** One for effects, one for goals. */
        maxChannels: z.number().int().min(1).max(4).default(2),
        /** If set, the relay must name exactly this hub; anything else is refused. */
        pubkey: NodePubkey.optional(),
        /**
         * The hub's address for this node to dial, in place of the one the relay names, e.g.
         * /dns4/hub.example/tcp/8228/p2p/Qm… Only needed when this node can't reach that one.
         */
        address: z.string().regex(/^\/(ip4|ip6|dns4|dns6)\/[^/]+\/tcp\/\d+\/p2p\/\w+$/, "a multiaddr like /dns4/hub.example/tcp/8228/p2p/Qm…").optional(),
      })
      .default({}),
    /** Where the tap journal lives. On Railway, a path on the volume. */
    dataDir: z.string().default("./data"),
    effects: EffectList,
    pool: z
      .object({
        /** Unused invoices kept at the relay for each effect. */
        perEffect: z.number().int().min(1).max(50).default(8),
        /** Pooled invoices older than this are replaced. They expire at 600 s. */
        refreshAfterMs: z.number().int().min(60_000).max(540_000).default(420_000),
      })
      .default({}),
    limits: z
      .object({
        /** The overlay must answer a fire within this long, or the tap is released. */
        ackTimeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
        /** Effects sent to the overlay per second. VTube Studio runs one hotkey per 5 frames (6/s at 30 fps). */
        firesPerSecond: z.number().min(0.5).max(20).default(4),
        /**
         * The same VTube Studio hotkey is never sent twice within this long. VTube Studio refuses a
         * hotkey that was triggered less than 5 frames ago (83 ms at 60 fps, 167 ms at 30 fps).
         */
        sameHotkeyGapMs: z.number().int().min(0).max(60_000).default(250),
        /** Taps held or firing at once. Above this, new ones are released as "busy". */
        maxInFlight: z.number().int().min(1).max(100).default(60),
        /** If the overlay reports it is off air, release taps instead of firing. */
        requireOnAir: z.boolean().default(true),
      })
      .default({}),
    /** Messages viewers pay to have read out (overlay.tts effects). */
    messages: z
      .object({
        /**
         * A message containing one of these (a whole word or phrase, any case) is released unread,
         * before it reaches the review list. Kept on the streamer's node; viewers never see the list.
         */
        blocked: z.array(z.string().trim().min(1).max(60)).max(500).default([]),
        /** Paid messages waiting at once, for review or to be read. Above this, new ones are released as "busy". */
        maxWaiting: z.number().int().min(1).max(60).default(20),
      })
      .default({}),
    /** Songs viewers pay to request (overlay.track effects). Only music the streamer may play on stream. */
    music: z
      .object({
        /** The folder the songs' files are in. Each effect lists its songs by path inside it. */
        dir: z.string().min(1).optional(),
        /** Paid requests waiting at once, for review or to be played. Above this, new ones are released as "busy". */
        maxWaiting: z.number().int().min(1).max(60).default(10),
      })
      .default({}),
    goals: z
      .object({
        /** Pledges one goal or vote may hold at once. Each is a TLC on the hub's channel to S (spike 11 held 60). */
        maxPledges: z.number().int().min(1).max(120).default(60),
        /** Goals and votes open at once. */
        maxOpen: z.number().int().min(1).max(5).default(2),
        /** When a goal closes, how long to wait for H's count before deciding without it. */
        countWaitMs: z.number().int().min(0).max(30_000).default(5000),
        /** How long a goal's reward effect may take to fire (the overlay can be reconnecting) before the goal gives up on it. */
        rewardWindowMs: z.number().int().min(1000).max(120_000).default(30_000),
        /** A pledge's TLC may lock the viewer's money until at most this long from now (design §3: 18 h). */
        maxLockMs: z.number().int().min(3_600_000).default(18 * 3_600_000),
        /** ...and must leave at least this long after the goal ends to settle it. */
        minLockAfterEndMs: z.number().int().min(60_000).default(3_600_000),
        /** Bearer token for the agent's goal endpoints. Defaults to the overlay token. */
        controlToken: z.string().min(16).optional(),
      })
      .default({}),
    /**
     * Chat bots, signed in as the streamer from the studio: `!cue` is answered with the pay page,
     * `!cue CODE` links a viewer's chat name to their taps. A platform is offered only if its app is
     * set up here: the operator's Twitch app (public, no secret) and Google project.
     */
    chat: z
      .object({
        twitch: z.object({ clientId: z.string().min(1) }).optional(),
        youtube: z
          .object({
            clientId: z.string().min(1),
            /** A "TVs and Limited Input" client's secret: Google requires it, and doesn't treat it as confidential. */
            clientSecret: z.string().min(1),
            /** Of the Google project's 10,000 units a day, what this node may use. Reading chat costs 5 a call. */
            dailyUnits: z.number().int().min(100).max(1_000_000).default(4000),
            /** The fastest chat is read. */
            minPollMs: z.number().int().min(2000).max(120_000).default(10_000),
          })
          .optional(),
        /** The platforms' addresses; for tests. */
        urls: z
          .object({
            twitchAuth: Url(["http", "https"]),
            twitchApi: Url(["http", "https"]),
            twitchEventSub: Url(["ws", "wss"]),
            googleAuth: Url(["http", "https"]),
            youtubeApi: Url(["http", "https"]),
          })
          .partial()
          .default({}),
      })
      .default({}),
  })
  .superRefine((c, ctx) => {
    for (const message of effectListProblems(c.effects)) ctx.addIssue({ code: "custom", message, path: ["effects"] });
    for (const e of c.effects) if (e.request && !c.music.dir) ctx.addIssue({ code: "custom", message: `effect ${e.id}: songs need music.dir, the folder their files are in`, path: ["music", "dir"] });
  });
export type AgentConfig = z.infer<typeof AgentConfig>;

export const currencyFor = (network: AgentConfig["network"]) => (network === "mainnet" ? "Fibb" : network === "testnet" ? "Fibt" : "Fibd") as "Fibb" | "Fibt" | "Fibd";

const CKB = 100_000_000;
/**
 * What a node shows viewers when its config names no effects: on-screen alerts, which need no app
 * beside OBS. The streamer replaces them in the studio's effect editor. CKB prices (shannons).
 */
export const STARTER_EFFECTS = [
  { id: "cheer", name: "Cheer", emoji: "🎉", description: "A cheer on screen", price: String(CKB), cooldownMs: 0, target: { kind: "overlay.alert" }, alert: { text: "Cheers!" } },
  { id: "gg", name: "GG", emoji: "🏆", description: "Good game, on screen", price: String(2 * CKB), cooldownMs: 5_000, target: { kind: "overlay.alert" }, alert: { text: "GG!" } },
  { id: "hype", name: "Hype", emoji: "🔥", description: "A big moment on screen", price: String(5 * CKB), cooldownMs: 10_000, target: { kind: "overlay.alert" }, alert: { text: "HYPE!", durationMs: 6000 } },
] as const;

/**
 * Reads the JSON config file, then lets environment variables fill it in or override it, so the
 * file can be committed or baked into an image (secrets never need to be in it):
 *   CROWDCUE_SEED, CROWDCUE_RELAY_TOKEN, CROWDCUE_OVERLAY_TOKEN, CROWDCUE_CONTROL_TOKEN (the studio's
 *   setup code; the overlay token when unset), CROWDCUE_RELAY_URL, CROWDCUE_PAY_URL,
 *   CROWDCUE_FNN_RPC, CROWDCUE_CKB_RPC, CROWDCUE_DATA_DIR, PORT, and
 *   CROWDCUE_SLUG, CROWDCUE_NAME, CROWDCUE_NETWORK, CROWDCUE_HUB_PUBKEY, CROWDCUE_HUB_P2P_ADDRESS,
 *   CROWDCUE_TWITCH_CLIENT_ID, CROWDCUE_YOUTUBE_CLIENT_ID, CROWDCUE_YOUTUBE_CLIENT_SECRET.
 * With no file (`path` null) the environment is the whole config: the one-click node's way. A
 * config with no effects starts with STARTER_EFFECTS (CKB only).
 */
export function loadConfig(path: string | null, env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const raw = (path ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, any>;
  raw.relay ??= {};
  raw.overlay ??= {};
  raw.fnn ??= {};
  raw.hub ??= {};
  raw.goals ??= {};
  if (env.CROWDCUE_SLUG) raw.slug = env.CROWDCUE_SLUG;
  if (env.CROWDCUE_NAME) raw.name = env.CROWDCUE_NAME;
  if (env.CROWDCUE_NETWORK) raw.network = env.CROWDCUE_NETWORK;
  if (env.CROWDCUE_HUB_PUBKEY) raw.hub.pubkey = env.CROWDCUE_HUB_PUBKEY;
  if (env.CROWDCUE_HUB_P2P_ADDRESS) raw.hub.address = env.CROWDCUE_HUB_P2P_ADDRESS;
  if (raw.effects === undefined && (raw.asset?.kind ?? "ckb") === "ckb") raw.effects = STARTER_EFFECTS;
  if (env.CROWDCUE_SEED) raw.seed = env.CROWDCUE_SEED;
  if (env.CROWDCUE_RELAY_TOKEN) raw.relay.token = env.CROWDCUE_RELAY_TOKEN;
  if (env.CROWDCUE_RELAY_URL) raw.relay.url = env.CROWDCUE_RELAY_URL;
  if (env.CROWDCUE_OVERLAY_TOKEN) raw.overlay.token = env.CROWDCUE_OVERLAY_TOKEN;
  if (env.CROWDCUE_CONTROL_TOKEN) raw.goals.controlToken = env.CROWDCUE_CONTROL_TOKEN;
  if (env.CROWDCUE_PAY_URL) raw.payUrl = env.CROWDCUE_PAY_URL;
  if (env.CROWDCUE_FNN_RPC) raw.fnn.rpcUrl = env.CROWDCUE_FNN_RPC;
  if (env.CROWDCUE_CKB_RPC) raw.ckbRpcUrl = env.CROWDCUE_CKB_RPC;
  if (env.CROWDCUE_DATA_DIR) raw.dataDir = env.CROWDCUE_DATA_DIR;
  if (env.PORT && !raw.overlay.port) raw.overlay.port = Number(env.PORT);
  if (env.CROWDCUE_TWITCH_CLIENT_ID) (raw.chat ??= {}).twitch = { ...raw.chat.twitch, clientId: env.CROWDCUE_TWITCH_CLIENT_ID };
  if (env.CROWDCUE_YOUTUBE_CLIENT_ID || env.CROWDCUE_YOUTUBE_CLIENT_SECRET) {
    raw.chat ??= {};
    raw.chat.youtube = { ...raw.chat.youtube, ...(env.CROWDCUE_YOUTUBE_CLIENT_ID ? { clientId: env.CROWDCUE_YOUTUBE_CLIENT_ID } : {}), ...(env.CROWDCUE_YOUTUBE_CLIENT_SECRET ? { clientSecret: env.CROWDCUE_YOUTUBE_CLIENT_SECRET } : {}) };
  }
  const parsed = AgentConfig.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`bad agent config ${path ?? "(from the environment)"}:\n${issues}`);
  }
  return parsed.data;
}
