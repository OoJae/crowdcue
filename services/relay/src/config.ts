import { readFileSync } from "node:fs";
import { z } from "zod";
import { CkbPrice, Script, Slug } from "@crowdcue/protocol";

const Shannons = z.string().regex(/^[1-9]\d*$/, "a whole number of shannons");
const PrivateKey = z.string().regex(/^0x[0-9a-f]{64}$/, "32-byte 0x hex");

export const RelayConfig = z.object({
  host: z.string().default("0.0.0.0"),
  port: z.number().int().min(0).max(65535).default(8787),
  /**
   * Where viewers reach the pay page, e.g. https://pay.example. It goes into the overlay's QR code.
   * Left out, it is http://localhost:<port>: passkeys need a domain name or `localhost`, never an IP.
   */
  publicUrl: z.string().url().optional(),
  /**
   * An always-on stage (tools/stage): a stand-in streamer, live all the time, that anyone can try.
   * The landing page and /api/status link to it and to its streamer's pay page.
   */
  stage: z.object({ url: z.string().url(), slug: z.string().regex(/^[a-z0-9-]{1,32}$/) }).optional(),
  /**
   * Where the relay keeps what must survive a restart: who used their free taps, whose channel was
   * funded, which treasury slots are in use. Left out, all of it is forgotten when the relay stops.
   */
  dataDir: z.string().optional(),
  /** Signs viewer sessions. Left out, it is made at first start and kept in `dataDir` (or lasts until the relay stops). */
  secret: z.string().min(32).optional(),
  hub: z
    .object({
    /** H's own fnn RPC. Loopback: the relay runs on the hub's machine. */
    rpcUrl: z.string().default("http://127.0.0.1:8227"),
    /**
     * The address browser nodes dial, e.g. /dns4/hub.example/tcp/443/wss/p2p/Qm…
     * Left out, it is H's first announced address with /ws added (fine on a devnet). Here and in
     * `p2pAddress`, a literal `{peerId}` is replaced with H's peer id, worked out from its key.
     */
    address: z.string().optional(),
    /**
     * The address streamers' nodes dial (fnn's TCP listener, not the WebSocket one), e.g.
     * /dns4/hub.example/tcp/8228/p2p/Qm… Left out, it is H's first announced address, which an
     * unannounced hub doesn't have.
     */
    p2pAddress: z.string().regex(/^\/(ip4|ip6|dns4|dns6)\/[^/]+\/tcp\/\d+\/p2p\/(\w+|\{peerId\})$/, "a multiaddr like /dns4/hub.example/tcp/8228/p2p/Qm…").optional(),
    /**
     * H's fnn p2p listener as host:port, e.g. 127.0.0.1:8228. Set, every WebSocket upgrade the relay
     * gets other than an agent's (/agent) is passed through to it untouched, so browser wallets reach
     * H at the relay's own HTTPS domain (`address` then names that domain, port 443, /wss). For a host
     * that gives a service one domain, such as Railway. fnn takes WebSocket and TCP on the same port.
     */
    wsForward: z.string().regex(/^[^\s:/]+:\d+$/, "host:port").optional(),
    /** Connections one IP address may hold through `wsForward` at once. A browser wallet needs one. */
    wsForwardPerIp: z.number().int().min(1).default(8),
    /**
     * A CKB node's RPC, to count H's free cells. Set, the relay accepts only as many opens at once
     * as H has cells of at least `minCellCkb` (and never more than `accept.maxConcurrent`); left
     * out, it trusts `maxConcurrent` alone.
     */
    ckbRpcUrl: z.string().url().optional(),
    /** A cell that can fund one accept: the 100 CKB side, the fee, and change worth keeping. */
    minCellCkb: z.number().int().min(101).default(200),
    /** H's fee on each tap, fixed when the H->S channels were opened. Shown to viewers. */
    feeMillionths: z.number().int().min(0).max(1_000_000).default(50_000),
    /**
     * The hub's channel to each streamer's node, which carries every tap. With `open` on, the relay
     * opens one (private, one-way, the fee above) when a streamer's agent connects and none exists.
     * It spends the hub's own CKB, so it is off unless the operator turns it on.
     */
    streamerChannel: z
      .object({
        open: z.boolean().default(false),
        /** The hub's side in shannons: how much can be in flight or paid out to this streamer before the channel is used up. */
        fundingAmount: z.string().regex(/^[1-9]\d*$/).default("50000000000"),
        /**
         * Once the hub's free balance to a streamer falls below this share of `fundingAmount`, it
         * opens another channel beside the old one, then closes the old one when nothing is in
         * flight on it (the streamer's takings go on chain). 0 turns topping up off.
         */
        refillBelowPercent: z.number().int().min(0).max(90).default(30),
        /**
         * The hub's side of a channel in a token (a streamer pricing effects in test-USD, say), in the
         * token's smallest units: test-USD has 6 decimals, so 500000000 is $500. H's wallet must hold the
         * token; the channel's cells also take 181 CKB from each side (spike 12).
         */
        udtFundingAmount: z.string().regex(/^[1-9]\d*$/).default("500000000"),
      })
      .default({}),
  })
    .default({}),
  /** Who may connect as a cue agent. M5's studio onboarding replaces this list. */
  streamers: z.array(z.object({ slug: Slug, token: z.string().min(16) })).default([]),
  accept: z
    .object({
      /** Accept channels that registered viewers open to H. */
      enabled: z.boolean().default(true),
      pollMs: z.number().int().min(100).default(1000),
      /** A registration is good for this long. */
      registrationTtlMs: z.number().int().default(15 * 60_000),
      /** Opens accepted at once; each one ties up one of H's cells until its funding tx confirms (spike 7). */
      maxConcurrent: z.number().int().min(1).default(8),
      /**
       * An open that H hasn't signed for is dropped after this long. It must be longer than
       * `treasury.grantTtlMs`: until then the treasury may still sign for it.
       */
      staleOpenMs: z.number().int().min(10_000).default(6 * 60_000),
    })
    .default({}),
  limits: z
    .object({
      /** Taps per second for one viewer, and the burst allowed on top. */
      tapsPerSecond: z.number().min(0.1).default(2),
      tapBurst: z.number().int().min(1).default(4),
      /** The same for one IP address: several viewers can share one. */
      ipTapsPerSecond: z.number().min(0.1).default(10),
      ipTapBurst: z.number().int().min(1).default(30),
      /**
       * Taps (paid and free) all viewers together may send one streamer per second, and the burst on
       * top. Refused taps move no money. The agent fires 4 effects a second (its default) and
       * releases a paid tap as "busy" once it has waited 5 s for its turn: 16 at once and then 4 a
       * second keep that wait near 3 s, so what is let through fires. It also keeps the hub's node
       * well inside what the streamer's node takes from it: each tap is about 5 Fiber messages, and
       * fnn drops a peer that sends more than 200 a second (burst 400).
       */
      streamerTapsPerSecond: z.number().min(0.1).default(4),
      streamerTapBurst: z.number().int().min(1).default(16),
      /** The same for pledges to one streamer's goals: one goal's 60 pledges get in within a few seconds. */
      streamerPledgesPerSecond: z.number().min(0.1).default(10),
      streamerPledgeBurst: z.number().int().min(1).default(30),
      /** New viewer registrations one IP address may make per minute. */
      registrationsPerMinute: z.number().int().min(1).default(20),
      /** Sign-in steps (a nonce, then a session) one IP address may make per minute. A page load makes two. */
      sessionsPerMinute: z.number().int().min(2).default(60),
      /** Hand invoices only to nodes that have a ready channel with H, i.e. that could pay. */
      requireChannel: z.boolean().default(true),
      /** Unpaid invoices one viewer may hold at once. */
      maxOpenPerViewer: z.number().int().min(1).default(6),
      /** Never hand out an invoice with less than this left before it expires. */
      minInvoiceLifeMs: z.number().int().default(120_000),
      /** How long a tap waits for the agent to send a fresh invoice when the pool is empty. */
      invoiceWaitMs: z.number().int().default(3000),
    })
    .default({}),
  goals: z
    .object({
      /** Pledge invoices one viewer may hold unpaid at once. */
      maxUnpaidPerViewer: z.number().int().min(1).default(3),
      /** Pledges one viewer may have held on one goal. Each is a TLC on their channel, which takes 20. */
      maxHeldPerViewer: z.number().int().min(1).max(20).default(10),
      /** How long a pledge request waits for the streamer's node to make the invoice. */
      pledgeWaitMs: z.number().int().min(500).default(5000),
    })
    .default({}),
  /**
   * Free taps for new viewers. The hub's own node pays the streamer's invoice, so a free tap is
   * held and released like any other and costs the operator its price only if the effect fires.
   */
  sponsor: z
    .object({
      enabled: z.boolean().default(false),
      /** Free taps that may fire for one viewer, ever. */
      tapsPerViewer: z.number().int().min(1).max(100).default(5),
      /** Effects priced above this are never free. Default 1 CKB. */
      maxPrice: Shannons.default("100000000"),
      /** Free taps that may fire in a day from one IP address, and for all viewers together. */
      perIpPerDay: z.number().int().min(1).default(25),
      perDay: z.number().int().min(1).default(2000),
      /**
       * The longest a free tap's request waits for the hub's node to take the payment. A node busy
       * with the chain can take far longer; the page then hears the tap is on its way, and its
       * status says how it ended.
       */
      answerWithinMs: z.number().int().min(0).max(60_000).default(5000),
    })
    .default({}),
  /**
   * Funds a new viewer's channel to the hub, so nobody has to bring CKB before their first paid tap.
   * The money is the viewer's from then on: it comes back to their own address when they withdraw.
   * For testnets, or for an operator who means to give it away.
   */
  treasury: z
    .object({
      /** Holds the treasury's CKB. Each funding slot's key is derived from it. */
      privateKey: PrivateKey,
      chain: z.enum(["dev", "testnet", "mainnet"]).default("testnet"),
      ckbRpcUrl: z.string().url(),
      /** A dev chain only: the transaction whose first output is the secp256k1 dep group. */
      secp256k1DepGroupTxHash: z.string().regex(/^0x[0-9a-f]{64}$/).optional(),
      /** Fiber's FundingLock on this chain. A funding transaction pays into exactly one cell with this lock. */
      fundingLockCodeHash: z.string().regex(/^0x[0-9a-f]{64}$/),
      /** Channels that can be funded at the same moment. Each slot has its own lock (spike 7). */
      slots: z.number().int().min(1).max(256).default(8),
      /** What goes into a viewer's channel: 100 CKB is the channel's deposit, the rest is theirs to spend. Default 300 CKB. */
      fundingAmount: Shannons.default("30000000000"),
      /** The most a slot may pay on top, for the transaction fee. */
      feeAllowance: Shannons.default("100000000"),
      /** A viewer has this long from the grant to send the funding transaction for signing. */
      grantTtlMs: z.number().int().min(10_000).default(300_000),
      /** A signed funding transaction not on chain after this long is cancelled by moving the slot's cells. */
      signedTtlMs: z.number().int().min(10_000).default(20 * 60_000),
      /** Channels funded for one viewer, ever; and in a day for one IP address and for all viewers. */
      perViewer: z.number().int().min(1).default(1),
      perIpPerDay: z.number().int().min(1).default(5),
      perDay: z.number().int().min(1).default(200),
      /** Shown to a viewer as the wait, until this relay has measured some openings itself. */
      expectedOpenMs: z.number().int().min(1000).default(100_000),
      /**
       * Each streamer's node is topped up to this much CKB once, ever, when its agent first
       * connects, so it can accept the hub's channels (spike 2: 261 CKB for two CKB channels). A
       * node that already holds this much is sent nothing, and asks again at its next connect. "0": off.
       */
      streamerGrant: z.string().regex(/^(0|[1-9]\d*)$/, "a whole number of shannons").default("0"),
      /**
       * Keeps the hub's wallet in enough cells to accept `cells` opens at once. Each accept ties up
       * one of H's cells until its funding transaction confirms (spike 7, finding 5), so a wallet in
       * one cell takes one open per block. When H has fewer cells of `hub.minCellCkb` than `cells`
       * (counted through `hub.ckbRpcUrl`), the treasury pays H's own lock the missing ones, of
       * `cellCkb` each, in its next transaction. It never goes below what refilling every slot once
       * needs: viewers' channels come first. Nothing touches H's own cells, so H's key stays with
       * fnn. 0: off.
       */
      hubFloat: z.object({ cells: z.number().int().min(0).max(200).default(0), cellCkb: z.number().int().min(101).default(300) }).default({}),
      /**
       * Channels in a token too (test-USD, say), for viewers of streamers who price effects in it.
       * Token channels have slots of their own (`slots`, beside the CKB ones), each holding
       * `fundingAmount` of the token and the CKB the channel's cells take from its side (`reserve`:
       * 181 CKB, spike 12). The treasury's own lock must hold the token. The limits above count CKB
       * and token channels apart: a viewer may have one of each. Left out: CKB only.
       */
      udt: z
        .object({
          script: Script,
          /** The token script's code cell, for transactions that move the token. */
          cellDep: z.object({ txHash: z.string().regex(/^0x[0-9a-f]{64}$/), index: z.number().int().min(0) }),
          /** In the token's smallest units: test-USD has 6 decimals, so 20000000 is $20. */
          fundingAmount: z.string().regex(/^[1-9]\d*$/).default("20000000"),
          slots: z.number().int().min(1).max(64).default(4),
          reserve: Shannons.default("18100000000"),
        })
        .optional(),
      tickMs: z.number().int().min(200).default(3000),
    })
    .optional(),
  /**
   * Caps for a hub that carries real money (caps.ts). Required when viewers' wallets run on mainnet.
   * With them the relay refuses to start with a treasury or free taps, on any chain: nobody is given
   * money, so every amount the caps count is the viewer's own. Allowed on a test chain, to try them. CKB only: a streamer who prices in a token
   * takes no taps or pledges under it. Shown to viewers on the pay page (HubInfo.realMoney).
   */
  realMoney: z
    .object({
      /** The most a viewer may put into one channel with H, its 100 CKB deposit included. An open above it is dropped. Default 300 CKB. */
      maxChannel: Shannons.default("30000000000"),
      /** Effects priced above this aren't offered, and no pledge may be larger. Default 20 CKB. */
      maxPrice: Shannons.default("2000000000"),
      /** The most one viewer's wallet may spend in a UTC day, the hub's fee included. Default 60 CKB. */
      perViewerPerDay: Shannons.default("6000000000"),
      /** The most one streamer may take in a UTC day; after that their taps and pledges stop until midnight UTC. Default 1,000 CKB. */
      perStreamerPerDay: Shannons.default("100000000000"),
    })
    .optional(),
  /**
   * The operator's price of 1 CKB in US dollars and when it was taken (HubInfo.ckbPrice): the pay
   * page shows "≈" dollar figures beside CKB amounts. Display only; nothing is charged in dollars.
   */
  ckbPrice: CkbPrice.optional(),
  /** The built pay page, served with the headers fiber-js needs. Left out, the relay is API only. */
  payDir: z.string().optional(),
  /**
   * What viewers' browser nodes are started with (GET /api/node). `configFile` is a fiber-js YAML;
   * `${HUB_ADDRESS}` in it becomes the address above, so the hub is the bootnode.
   */
  viewerNode: z
    .object({
      chain: z.enum(["dev", "testnet", "mainnet"]).default("testnet"),
      configFile: z.string(),
      /** The chain spec, for a dev chain. */
      specFile: z.string().optional(),
      ckbRpcUrl: z.string().url(),
    })
    .optional(),
  /**
   * The watch proxy in front of the operator's watchtower W. Set, each signed-in viewer is given its
   * own URL there (ViewerAccount.watchtower), which its browser node registers its channels through.
   */
  watchtower: z
    .object({
      /** As browsers reach it, e.g. wss://watch.example. */
      url: z.string().url(),
      /** Shared with the watch proxy (its `secret`). */
      secret: z.string().min(32),
    })
    .optional(),
  /**
   * The hub drops the node of a viewer whose page says it is hidden, or hasn't said anything for
   * `staleMs`, so that a frozen page can't sit on an update it can't answer (fnn #1791; presence.ts).
   */
  presence: z.object({ staleMs: z.number().int().min(5000).default(30_000), checkMs: z.number().int().min(500).default(5000) }).default({}),
  /**
   * Posts errors, anomalies and the warnings that hold viewers or streamers up (alerts.ts) to the
   * operator's webhook, so an operator who is live on camera hears about them. The URL is a
   * secret: set it with CROWDCUE_ALERT_WEBHOOK, not in the file.
   */
  /**
   * The pilot report (tools/pilot) reads the activity record the relay keeps in `dataDir` from
   * GET /api/pilot/activity with this token as a bearer token. Left out, that route doesn't exist
   * (the record is still kept). A secret: set it with CROWDCUE_PILOT_TOKEN.
   */
  pilot: z.object({ token: z.string().min(24) }).optional(),
  /**
   * The operator adds and revokes streamers while the relay runs (GET, POST /api/invites and
   * DELETE /api/invites/:slug; `pnpm invite`), with this token as a bearer token. Left out, those
   * routes don't exist. A secret: set it with CROWDCUE_INVITE_TOKEN.
   */
  invites: z.object({ token: z.string().min(24) }).optional(),
  alerts: z
    .object({
      webhookUrl: z.string().url(),
      minIntervalMs: z.number().int().min(10_000).default(10 * 60_000),
      maxPerHour: z.number().int().min(1).default(20),
      name: z.string().min(1).max(40).default("Crowdcue relay"),
    })
    .optional(),
  /**
   * H closes viewer channels nobody uses (idle.ts): cooperatively once unused for `coopAfterMs` and
   * the viewer's node is connected; by force once the viewer hasn't been seen for `forceAfterMs`,
   * only with a watchtower to return their share. Safari deletes a site's storage after 7 days
   * without a visit, and with it the wallet's side of the channel.
   */
  idle: z
    .object({
      enabled: z.boolean().default(true),
      coopAfterMs: z.number().int().min(60_000).default(5 * 86_400_000),
      forceAfterMs: z.number().int().min(60_000).default(7 * 86_400_000),
      checkMs: z.number().int().min(1000).default(600_000),
    })
    .refine((x) => x.forceAfterMs > x.coopAfterMs, { message: "forceAfterMs must be longer than coopAfterMs" })
    .default({}),
  /**
   * The operator's Kick app, for streamers' Kick chat bots (kick.ts). Kick sends chat to one public
   * webhook per app, so the relay holds it: register the app on kick.com with the redirect URL
   * `<publicUrl>/kick/callback` and the webhook URL `<publicUrl>/kick/webhook`, and turn on the
   * chat.message.sent event. Left out, Kick isn't offered.
   */
  kick: z
    .object({
      clientId: z.string().min(1),
      clientSecret: z.string().min(1),
      /** Kick's OAuth server and public API. Changed only for tests. */
      authUrl: z.string().url().default("https://id.kick.com"),
      apiUrl: z.string().url().default("https://api.kick.com/public/v1"),
      /** How often each streamer's chat subscription is checked, and made again if Kick dropped it. */
      checkMs: z.number().int().min(10_000).default(3_600_000),
      /** How often a missing subscription is tried again. */
      retryMs: z.number().int().min(1000).default(60_000),
    })
    .optional(),
  /** Behind a reverse proxy: take the client's address from X-Forwarded-For. Leave off when the relay faces the internet itself. */
  trustProxy: z.boolean().default(false),
  /**
   * Behind a proxy that writes the client's address into a header of its own, which a client can't
   * set: take it from there (Railway: x-real-ip). Wins over `trustProxy`, whose X-Forwarded-For a
   * client can start with an address of its choosing.
   */
  clientIpHeader: z.string().regex(/^[a-z0-9-]+$/, "a header name in lower case").optional(),
  /** Origins allowed to call the API from a browser. "*" allows any. */
  corsOrigins: z.array(z.string()).default(["*"]),
}).superRefine((c, ctx) => {
  const issue = (path: string[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (c.viewerNode && c.treasury && c.viewerNode.chain !== c.treasury.chain) issue(["treasury", "chain"], "the treasury's chain must be the viewers' chain");
  // Mainnet is real money: capped. Under the caps (on any chain) nobody is handed money, so every
  // amount they count is the viewer's own.
  if ((c.viewerNode?.chain === "mainnet" || c.treasury?.chain === "mainnet") && !c.realMoney) issue(["realMoney"], "a mainnet relay needs its caps (realMoney)");
  if (!c.realMoney) return;
  if (c.treasury) issue(["treasury"], "under real-money caps the relay funds nobody's channel: leave the treasury out");
  if (c.sponsor.enabled) issue(["sponsor", "enabled"], "under real-money caps the relay gives no free taps: turn sponsor off");
});
export type RelayConfig = z.infer<typeof RelayConfig>;

/** Reads the JSON config; CROWDCUE_HUB_RPC, CROWDCUE_HUB_ADDRESS, CROWDCUE_HUB_P2P_ADDRESS, CROWDCUE_CKB_RPC, CROWDCUE_HUB_WS_FORWARD, CROWDCUE_TRUST_PROXY ("1"), CROWDCUE_CLIENT_IP_HEADER, CROWDCUE_STREAMERS ("slug:token,slug:token"), CROWDCUE_PUBLIC_URL, CROWDCUE_STAGE_URL with CROWDCUE_STAGE_SLUG (default demo), CROWDCUE_DATA_DIR, CROWDCUE_RELAY_SECRET, CROWDCUE_TREASURY_KEY, CROWDCUE_ALERT_WEBHOOK with CROWDCUE_ALERT_NAME, CROWDCUE_PILOT_TOKEN, CROWDCUE_INVITE_TOKEN, CROWDCUE_KICK_CLIENT_ID with CROWDCUE_KICK_CLIENT_SECRET, CROWDCUE_REAL_MONEY (and its caps), and PORT override it. */
export function loadConfig(path: string | null, env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const raw = (path ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, any>;
  raw.hub ??= {};
  if (env.CROWDCUE_HUB_RPC) raw.hub.rpcUrl = env.CROWDCUE_HUB_RPC;
  if (env.CROWDCUE_HUB_ADDRESS) raw.hub.address = env.CROWDCUE_HUB_ADDRESS;
  if (env.CROWDCUE_HUB_P2P_ADDRESS) raw.hub.p2pAddress = env.CROWDCUE_HUB_P2P_ADDRESS;
  if (env.CROWDCUE_CKB_RPC) raw.hub.ckbRpcUrl = env.CROWDCUE_CKB_RPC;
  if (env.CROWDCUE_HUB_WS_FORWARD) raw.hub.wsForward = env.CROWDCUE_HUB_WS_FORWARD;
  if (env.CROWDCUE_CLIENT_IP_HEADER) raw.clientIpHeader = env.CROWDCUE_CLIENT_IP_HEADER.toLowerCase();
  if (env.CROWDCUE_TRUST_PROXY) raw.trustProxy = env.CROWDCUE_TRUST_PROXY === "1" || env.CROWDCUE_TRUST_PROXY === "true";
  if (env.CROWDCUE_STREAMERS)
    raw.streamers = env.CROWDCUE_STREAMERS.split(",").map((pair) => {
      const [slug, token] = pair.split(":");
      return { slug, token };
    });
  if (env.CROWDCUE_PAY_DIR) raw.payDir = env.CROWDCUE_PAY_DIR;
  if (env.CROWDCUE_PUBLIC_URL) raw.publicUrl = env.CROWDCUE_PUBLIC_URL;
  if (env.CROWDCUE_STAGE_URL) raw.stage = { url: env.CROWDCUE_STAGE_URL, slug: env.CROWDCUE_STAGE_SLUG ?? "demo" };
  if (env.CROWDCUE_DATA_DIR) raw.dataDir = env.CROWDCUE_DATA_DIR;
  if (env.CROWDCUE_RELAY_SECRET) raw.secret = env.CROWDCUE_RELAY_SECRET;
  if (env.CROWDCUE_WATCH_URL && env.CROWDCUE_WATCH_SECRET) raw.watchtower = { url: env.CROWDCUE_WATCH_URL, secret: env.CROWDCUE_WATCH_SECRET };
  if (env.CROWDCUE_KICK_CLIENT_ID && env.CROWDCUE_KICK_CLIENT_SECRET) raw.kick = { ...raw.kick, clientId: env.CROWDCUE_KICK_CLIENT_ID, clientSecret: env.CROWDCUE_KICK_CLIENT_SECRET };
  // Kept out of the config file on a deployment: the key that holds the treasury's CKB.
  if (env.CROWDCUE_TREASURY_KEY && raw.treasury) raw.treasury.privateKey = env.CROWDCUE_TREASURY_KEY;
  if (env.CROWDCUE_PILOT_TOKEN) raw.pilot = { token: env.CROWDCUE_PILOT_TOKEN };
  if (env.CROWDCUE_INVITE_TOKEN) raw.invites = { token: env.CROWDCUE_INVITE_TOKEN };
  if (env.CROWDCUE_ALERT_WEBHOOK) raw.alerts = { ...raw.alerts, webhookUrl: env.CROWDCUE_ALERT_WEBHOOK, ...(env.CROWDCUE_ALERT_NAME ? { name: env.CROWDCUE_ALERT_NAME } : {}) };
  // Real-money caps: CROWDCUE_REAL_MONEY=1 for the defaults; each CROWDCUE_REAL_MONEY_<CAP> (shannons) sets one.
  const caps = { maxChannel: env.CROWDCUE_REAL_MONEY_MAX_CHANNEL, maxPrice: env.CROWDCUE_REAL_MONEY_MAX_PRICE, perViewerPerDay: env.CROWDCUE_REAL_MONEY_PER_VIEWER_PER_DAY, perStreamerPerDay: env.CROWDCUE_REAL_MONEY_PER_STREAMER_PER_DAY };
  if (env.CROWDCUE_REAL_MONEY === "1" || Object.values(caps).some(Boolean)) raw.realMoney = { ...raw.realMoney, ...Object.fromEntries(Object.entries(caps).filter(([, v]) => v)) };
  // The CKB price for "≈ $" figures: CROWDCUE_CKB_USD (dollars per CKB) with CROWDCUE_CKB_USD_AT (when, ISO 8601).
  if (env.CROWDCUE_CKB_USD) {
    const at = Date.parse(env.CROWDCUE_CKB_USD_AT ?? "");
    if (!Number.isFinite(at)) throw new Error("bad relay config:\n  ckbPrice: CROWDCUE_CKB_USD needs CROWDCUE_CKB_USD_AT, the time the price was taken (ISO 8601)");
    raw.ckbPrice = { usd: Number(env.CROWDCUE_CKB_USD), at };
  }
  if (env.PORT) raw.port = Number(env.PORT);
  const parsed = RelayConfig.safeParse(raw);
  if (!parsed.success) throw new Error(`bad relay config:\n${parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`);
  return parsed.data;
}
