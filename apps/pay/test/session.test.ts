import { RelayClient, memoryStore } from "@crowdcue/viewer";
import { afterEach, describe, expect, it } from "vitest";
import { HUB, ME, World, goal, info } from "../../../packages/viewer/test/fakes.js";
import { NodeError, type NodeHandle, type TabLink } from "../src/node.js";
import { CHANNEL_DEPOSIT, MAX_FUNDING, PaySession, type PayState, type Stage, UDT_OPEN_CKB, type WatchHealth } from "../src/session.js";
import { fromHex } from "../src/wallet.js";

const CKB = 100_000_000n;
const keys = { fiberKey: fromHex("11".repeat(32)), ckbKey: fromHex("22".repeat(32)), fresh: false };

const sessions: PaySession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.stop();
});

async function until(what: string, fn: () => unknown, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** The page's visibility, moved by the test: `set` is what the browser's events would say. */
function pageVisibility(hidden = false) {
  let fns: Array<(v: "hidden" | "visible" | "gone") => void> = [];
  return {
    hidden: () => hidden,
    onChange(fn: (v: "hidden" | "visible" | "gone") => void) {
      fns.push(fn);
      return () => void (fns = fns.filter((f) => f !== fn));
    },
    set(v: "hidden" | "visible" | "gone") {
      hidden = v !== "visible";
      for (const f of fns) f(v);
    },
    watchers: () => fns.length,
  };
}

function setup(
  opts: {
    l1?: bigint;
    /** What the wallet holds of the streamer's token, when they price in one. */
    token?: bigint;
    startNode?: () => Promise<NodeHandle>;
    world?: (w: World) => void;
    store?: ReturnType<typeof memoryStore>;
    health?: (url: string) => Promise<WatchHealth>;
    visibility?: ReturnType<typeof pageVisibility>;
    awayGraceMs?: number;
    pollMs?: number;
    l1PollMs?: number;
    /** The page reads the fake relay's clock. */
    clock?: boolean;
    tabs?: TabLink;
    reload?: () => void;
  } = {},
) {
  const w = new World();
  opts.world?.(w);
  const seen: PayState[] = [];
  const started: unknown[] = [];
  const stopped: number[] = [];
  let l1 = opts.l1 ?? 0n;
  let token = opts.token;
  const session = new PaySession({
    slug: "demo",
    relay: new RelayClient("http://relay.test", { fetch: w.fetch }),
    keys,
    store: opts.store ?? memoryStore(),
    startNode:
      opts.startNode ??
      (async (o) => {
        started.push(o);
        const n = started.length;
        return { rpc: w.rpc, pubkey: ME, stop: async () => void stopped.push(n) };
      }),
    l1Balance: async () => l1,
    ...(opts.token !== undefined ? { l1Token: async () => token! } : {}),
    onChange: (s) => seen.push(s),
    pollMs: opts.pollMs ?? 10,
    ...(opts.l1PollMs ? { l1PollMs: opts.l1PollMs, elsewhereCheckMs: opts.l1PollMs } : {}),
    chatCheckMs: 10,
    ...(opts.clock ? { now: w.now } : {}),
    ...(opts.tabs ? { tabs: opts.tabs } : {}),
    ...(opts.reload ? { reload: opts.reload } : {}),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 3))),
    ...(opts.health ? { health: opts.health, protectionCheckMs: 10 } : {}),
    ...(opts.visibility ? { visibility: opts.visibility, awayGraceMs: opts.awayGraceMs ?? 60_000, presenceMs: 20, redialMs: 30, linkCheckMs: 20 } : {}),
  });
  sessions.push(session);
  const stage = (want: Stage) => until(`stage ${want} (now ${session.state.stage})`, () => session.state.stage === want);
  return { w, session, seen, started, stopped, stage, setL1: (v: bigint) => void (l1 = v), setToken: (v: bigint) => void (token = v) };
}

describe("arriving at a streamer's page", () => {
  it("shows the streamer and is ready to tap when this browser already has a channel", async () => {
    const { session, stage, started, w } = setup();
    expect(session.state.stage).toBe("loading");
    await session.start();
    await stage("ready");
    const s = session.state;
    expect(s.info?.name).toBe("Demo");
    expect(s.nodePubkey).toBe(ME);
    expect(s.chain).toBe("dev");
    expect(s.wallet.address).toMatch(/^ckt1/);
    await until("the balance", () => session.state.channel?.balance === w.balance);
    // The node is started with this deployment's config, both keys, and a database of its own per chain.
    expect(started[0]).toMatchObject({ node: { chain: "dev", spec: 'name = "ckb_dev"\n' }, fiberKey: keys.fiberKey, ckbKey: keys.ckbKey, dbPrefix: "/crowdcue-dev" });
  });

  it("says so when there is no such streamer", async () => {
    const { session, stage } = setup({ world: (w) => void (w.streamerStatus = 404) });
    await session.start();
    await stage("not_found");
  });

  it("lets the viewer set up a wallet before the streamer has ever gone live", async () => {
    const { session, stage } = setup({ world: (w) => ((w.streamerStatus = 503), (w.channel = "none")) });
    await session.start();
    await stage("setup");
    expect(session.state.info).toBeNull();
    expect(session.state.offline).toBe(false);
    expect(session.cannotTap("wave")).toBe("wallet");
  });

  it("keeps trying while the relay can't be reached, and carries on when it is back", async () => {
    const { session, w, stage } = setup({ world: (w) => void (w.streamerStatus = 0) });
    void session.start();
    await until("the page to notice", () => session.state.offline);
    expect(session.state.stage).toBe("loading");
    w.streamerStatus = 200;
    await stage("ready");
    expect(session.state.offline).toBe(false);
  });

  it("explains why the wallet can't run: another tab, or a relay without wallet config", async () => {
    const tab = setup({
      startNode: async () => {
        throw new NodeError("other_tab", "Crowdcue is already open in another tab of this browser.");
      },
    });
    await tab.session.start();
    await tab.stage("blocked");
    expect(tab.session.state.problem).toMatchObject({ kind: "other_tab" });
    // The streamer is still shown; only tapping is off.
    expect(tab.session.state.info?.name).toBe("Demo");
    expect(tab.session.cannotTap("wave")).toBe("wallet");

    const bare = setup({ world: (w) => void (w.nodeConfig = null) });
    await bare.session.start();
    await bare.stage("blocked");
    expect(bare.session.state.problem?.kind).toBe("config");
  });
});

describe("setting up the wallet", () => {
  it("opens a private channel to the hub from the dev wallet, showing each step, then is ready", async () => {
    const { session, w, seen, stage } = setup({ l1: 500n * CKB, world: (w) => void (w.channel = "none") });
    await session.start();
    await stage("setup");
    await until("the L1 balance", () => session.state.wallet.l1 === 500n * CKB);
    // 62 CKB stays on L1: a change cell and the fee.
    expect(session.fundingRange()).toEqual({ min: 120n * CKB, max: 438n * CKB, enough: true });

    await session.openChannel(300n * CKB);
    await stage("ready");
    const open = w.calls.find((c) => c.method === "open_channel")!.params;
    expect(open).toEqual({ pubkey: HUB, funding_amount: `0x${(300n * CKB).toString(16)}`, public: false });
    // The hub only accepts channels from nodes that registered first.
    const order = [...w.relayCalls.map((c) => c.path), "open_channel"];
    expect(order.indexOf("/api/viewers")).toBeGreaterThanOrEqual(0);
    expect(w.relayCalls.find((c) => c.path === "/api/viewers")!.body).toEqual({ pubkey: ME });
    const steps = [...new Set(seen.filter((s) => s.opening).map((s) => s.opening!.step))];
    expect(steps).toEqual(["registering", "connecting", "opening", "waiting", "ready"].filter((x) => steps.includes(x as never)));
    expect(steps).toContain("opening");
    expect(steps).toContain("waiting");
    expect(session.state.opening).toBeNull();
    expect(CHANNEL_DEPOSIT).toBe(100n * CKB);
  });

  it("doesn't open with less than a channel needs or more than the wallet holds", async () => {
    const { session, w, stage } = setup({ l1: 150n * CKB, world: (w) => void (w.channel = "none") });
    await session.start();
    await stage("setup");
    await until("the L1 balance", () => session.state.wallet.l1 !== null);
    await session.openChannel(100n * CKB);
    expect(session.state.opening?.error).toMatch(/less than a channel needs/);
    await session.openChannel(150n * CKB);
    expect(session.state.opening?.error).toMatch(/doesn't hold that much/);
    expect(session.state.stage).toBe("setup");
    expect(w.calls.some((c) => c.method === "open_channel")).toBe(false);

    const poor = setup({ l1: 50n * CKB, world: (w) => void (w.channel = "none") });
    await poor.session.start();
    await poor.stage("setup");
    await until("the L1 balance", () => poor.session.state.wallet.l1 !== null);
    expect(poor.session.fundingRange().enough).toBe(false);
  });

  it("leaves a change cell and the fee on L1: a wallet of 300 CKB brings at most 238", async () => {
    const { session, stage } = setup({ l1: 300n * CKB, world: (w) => void (w.channel = "none") });
    await session.start();
    await stage("setup");
    await until("the L1 balance", () => session.state.wallet.l1 !== null);
    expect(session.fundingRange()).toEqual({ min: 120n * CKB, max: 238n * CKB, enough: true });
    // 182 CKB is the least that opens one (120 for the channel, 62 left); 181 is not enough.
    const poor = setup({ l1: 181n * CKB, world: (w) => void (w.channel = "none") });
    await poor.session.start();
    await poor.stage("setup");
    await until("the L1 balance", () => poor.session.state.wallet.l1 !== null);
    expect(poor.session.fundingRange().enough).toBe(false);
  });

  it("brings at most MAX_FUNDING at once, however much the wallet holds", async () => {
    const { session, w, stage } = setup({ l1: 100_000n * CKB, world: (w) => void (w.channel = "none") });
    await session.start();
    await stage("setup");
    await until("the L1 balance", () => session.state.wallet.l1 !== null);
    expect(session.fundingRange()).toEqual({ min: 120n * CKB, max: MAX_FUNDING, enough: true });
    await session.openChannel(MAX_FUNDING + CKB);
    expect(session.state.opening?.error).toMatch(/more than one channel takes/);
    expect(w.calls.some((c) => c.method === "open_channel")).toBe(false);
  });

  it("waits for a channel an earlier visit started instead of opening a second one", async () => {
    const { session, w, stage } = setup({ world: (w) => ((w.channel = "opening"), (w.openPolls = 4)) });
    await session.start();
    await stage("ready");
    expect(w.calls.some((c) => c.method === "open_channel")).toBe(false);
  });
});

describe("tapping", () => {
  it("holds an effect back once this viewer has had it as often as the streamer allows, and says when it's theirs again", async () => {
    const limited = info({ effects: [{ id: "wave", name: "Wave", price: "1000000", cooldownMs: 0, available: true, viewerLimit: { count: 2, windowMs: 600_000 } }] });
    const { session, w, stage } = setup({ world: (x) => void (x.streamerInfo = limited) });
    await session.start();
    await stage("ready");
    expect((await session.tap("wave"))?.phase).toBe("fired");
    expect(session.viewerLimitWait("wave")).toBe(0);
    expect((await session.tap("wave"))?.phase).toBe("fired");
    // Two in ten minutes: it's theirs again ten minutes after the first one fired.
    const [second, first] = session.state.taps.map((t) => t.endedAt!);
    expect(session.cannotTap("wave")).toBe("viewer_limit");
    expect(session.viewerLimitWait("wave", second!)).toBe(first! + 600_000 - second!);
    expect(await session.tap("wave")).toBeNull();
    expect(session.viewerLimitWait("wave", first! + 600_001)).toBe(0);
    // The relay keeps the count that decides (another device, a cleared page): its refusal says when, and the page keeps to it.
    const late = { ...limited, effects: [{ ...limited.effects[0]!, viewerLimit: { count: 5, windowMs: 600_000 } }] };
    w.streamerInfo = late;
    await until("the new limit", () => session.state.info?.effects[0]?.viewerLimit?.count === 5);
    w.refuse = { status: 429, error: { error: "viewer_limit", retryAfterMs: 120_000 } };
    const refused = await session.tap("wave");
    expect(refused).toMatchObject({ phase: "not_charged", why: { kind: "refused", error: "viewer_limit" } });
    w.refuse = null;
    expect(session.cannotTap("wave")).toBe("viewer_limit");
    expect(session.viewerLimitWait("wave", refused!.endedAt!)).toBe(120_000);
    expect(session.viewerLimitWait("wave", refused!.endedAt! + 120_000)).toBe(0);
  });

  it("shows a fired tap, adds what was charged, and refreshes the balance", async () => {
    const { session, w, stage, seen } = setup();
    await session.start();
    await stage("ready");
    w.balance -= 1_050_000n;
    const done = await session.tap("wave");
    expect(done).toMatchObject({ phase: "fired", amount: "1000000", fee: "50000" });
    expect(session.state.taps).toHaveLength(1);
    expect(session.state.taps[0]).toMatchObject({ phase: "fired", effectName: "Wave" });
    expect(session.state.spent).toBe(1_050_000n);
    await until("the new balance", () => session.state.channel?.balance === w.balance);
    // The screen saw it on its way, not only at the end.
    const phases = [...new Set(seen.flatMap((s) => s.taps.map((t) => t.phase)))];
    expect(phases).toContain("requesting");
    expect(phases).toContain("fired");
    expect(session.receipts()).toHaveLength(1);
    expect(session.exportReceipts()[0]).toMatchObject({ effectId: "wave", amount: "1000000", fee: "50000" });
  });

  it("catches up when the node's channel lags behind a tap that just ended", async () => {
    const { session, w, stage } = setup();
    await session.start();
    await stage("ready");
    await until("the balance", () => session.state.channel?.balance === w.balance);
    const before = w.balance;
    // The node reports the payment done while its channel still lists the money as held and unspent.
    w.heldOnChannel = 1_050_000n;
    expect((await session.tap("wave"))?.phase).toBe("fired");
    await until("the stale reading", () => session.state.channel?.held === 1_050_000n);
    expect(session.state.channel?.balance).toBe(before);
    // A moment later the channel has caught up. The wallet's slow look at the channel is seconds away.
    w.heldOnChannel = 0n;
    w.balance = before - 1_050_000n;
    await until("the wallet to catch up", () => session.state.channel?.balance === before - 1_050_000n && session.state.channel.held === 0n);
  });

  it("shows the streamer's new price at once when a tap is refused for an old one", async () => {
    // A page that polls once a minute: the new list must come from the refusal, not the next poll.
    const { session, w, stage } = setup({ pollMs: 60_000 });
    await session.start();
    await stage("ready");
    w.streamerInfo = { ...w.streamerInfo, effects: w.streamerInfo.effects.map((e) => (e.id === "wave" ? { ...e, price: "3000000" } : e)) };
    w.refuse = { status: 409, error: { error: "price_changed" } };
    const done = await session.tap("wave");
    expect(done).toMatchObject({ phase: "not_charged", why: { kind: "refused", error: "price_changed" } });
    expect(w.relayCalls.find((c) => c.path === "/api/s/demo/taps")?.body).toMatchObject({ effectId: "wave", price: "1000000" });
    await until("the new price", () => session.state.info?.effects.find((e) => e.id === "wave")?.price === "3000000");
    expect(session.state.spent).toBe(0n);
  });

  it("shows a tap that didn't fire as not charged and adds nothing", async () => {
    const { session, w, stage } = setup();
    await session.start();
    await stage("ready");
    w.script = "cancelled";
    const done = await session.tap("wave");
    expect(done?.phase).toBe("not_charged");
    expect(session.state.spent).toBe(0n);
    expect(session.state.taps[0]!.phase).toBe("not_charged");
    expect(session.receipts()).toHaveLength(0);

    // Newest first, and a later fired tap counts once however many updates it sends.
    w.script = "success";
    await session.tap("wave");
    expect(session.state.taps.map((t) => t.phase)).toEqual(["fired", "not_charged"]);
    expect(session.state.spent).toBe(1_050_000n);
  });

  it("doesn't tap while the stream is paused or the effect is unavailable, and sends nothing to the relay", async () => {
    const { session, w, stage } = setup();
    await session.start();
    await stage("ready");
    w.streamerInfo = info({ paused: "off_air" });
    await until("the pause", () => session.state.info?.paused === "off_air");
    expect(session.cannotTap("wave")).toBe("paused");
    expect(await session.tap("wave")).toBeNull();

    w.streamerInfo = info({ effects: [{ id: "wave", name: "Wave", price: "1000000", cooldownMs: 0, available: false }] });
    await until("the effect to go", () => session.state.info?.effects[0]?.available === false);
    expect(session.cannotTap("wave")).toBe("unavailable");
    expect(session.cannotTap("hat")).toBe("gone");
    expect(await session.tap("wave")).toBeNull();
    expect(w.relayCalls.some((c) => c.path.endsWith("/taps"))).toBe(false);
  });

  it("turns taps off when the relay names another node for the streamer, until the viewer accepts it", async () => {
    const store = memoryStore();
    const { session, w, stage } = setup({ store });
    await session.start();
    await stage("ready");
    const other = `03${"ee".repeat(32)}`;
    w.streamerInfo = info({ nodePubkey: other });
    await until("the change to be noticed", () => session.state.keyChanged !== null);
    expect(session.state.keyChanged).toEqual({ known: info().nodePubkey, offered: other });
    expect(session.cannotTap("wave")).toBe("key");
    expect(await session.tap("wave")).toBeNull();

    session.acceptNewKey();
    expect(session.state.keyChanged).toBeNull();
    expect(session.cannotTap("wave")).toBeNull();
    // The choice is kept: a later visit with the same storage sees the new key as the known one.
    const later = setup({ store, world: (x) => void (x.streamerInfo = info({ nodePubkey: other })) });
    await later.session.start();
    await later.stage("ready");
    await new Promise((r) => setTimeout(r, 40));
    expect(later.session.state.keyChanged).toBeNull();
  });
});

describe("a message read out on stream", () => {
  const say = { id: "say", name: "Say it", price: "1000000", cooldownMs: 0, available: true, message: { maxChars: 40, review: true, reviewMs: 120_000, turnMs: 600_000 } };

  it("sends the cleaned message with the tap, and shows it on the tap", async () => {
    const { session, w, stage } = setup({ world: (w) => void (w.streamerInfo = info({ effects: [...info().effects, say] })) });
    await session.start();
    await stage("ready");
    w.balance -= 1_050_000n;
    const done = await session.tap("say", { message: "  hello\u0007   stream  " });
    expect(done).toMatchObject({ phase: "fired", message: "hello stream", amount: "1000000" });
    expect(w.relayCalls.find((c) => c.path === "/api/s/demo/taps")?.body).toMatchObject({ effectId: "say", message: "hello stream" });
    expect(session.state.taps[0]).toMatchObject({ effectId: "say", message: "hello stream" });
  });

  it("is never free, even with free taps left and a price a free tap covers", async () => {
    const { session, w, stage } = setup({
      world: (w) => {
        w.streamerInfo = { ...info({ effects: [...info().effects, say] }), sponsored: { perViewer: 5, maxPrice: "100000000" } };
        w.account.sponsored = { left: 5, perViewer: 5, maxPrice: "100000000" };
      },
    });
    await session.start();
    await stage("ready");
    await until("the free taps", () => session.state.account?.sponsored?.left === 5);
    expect(session.canTapFree("wave")).toBe(true);
    expect(session.canTapFree("say")).toBe(false);
    await session.tap("say", { message: "hi" });
    expect(w.relayCalls.some((c) => c.path === "/api/s/demo/sponsored")).toBe(false);
  });
});

describe("a song request", () => {
  const song = { id: "song", name: "Song request", price: "2000000", cooldownMs: 0, available: true, request: { review: false, reviewMs: 120_000, turnMs: 1_800_000, tracks: [{ id: "rain", title: "Rain", artist: "Me", durationMs: 90_000 }] } };

  it("sends the song picked with the tap, and shows it on the tap", async () => {
    const { session, w, stage } = setup({ world: (w) => void (w.streamerInfo = info({ effects: [...info().effects, song] })) });
    await session.start();
    await stage("ready");
    w.balance -= 2_100_000n;
    const done = await session.tap("song", { trackId: "rain" });
    expect(done).toMatchObject({ phase: "fired", track: { id: "rain", title: "Rain", artist: "Me" }, amount: "2000000" });
    expect(w.relayCalls.find((c) => c.path === "/api/s/demo/taps")?.body).toMatchObject({ effectId: "song", trackId: "rain" });
    expect(session.state.taps[0]).toMatchObject({ effectId: "song", track: { title: "Rain" } });
    // Without a song (a card clicked before sign-in), nothing is sent: the page asks for one first.
    const calls = w.relayCalls.length;
    expect(await session.tap("song")).toBeNull();
    expect(w.relayCalls.length).toBe(calls);
  });

  it("is never free, even with free taps left and a price a free tap covers", async () => {
    const { session, w, stage } = setup({
      world: (w) => {
        w.streamerInfo = { ...info({ effects: [...info().effects, song] }), sponsored: { perViewer: 5, maxPrice: "100000000" } };
        w.account.sponsored = { left: 5, perViewer: 5, maxPrice: "100000000" };
      },
    });
    await session.start();
    await stage("ready");
    await until("the free taps", () => session.state.account?.sponsored?.left === 5);
    expect(session.canTapFree("wave")).toBe(true);
    expect(session.canTapFree("song")).toBe(false);
    await session.tap("song", { trackId: "rain" });
    expect(w.relayCalls.some((c) => c.path === "/api/s/demo/sponsored")).toBe(false);
  });
});

describe("withdrawing", () => {
  it("closes the channel to the wallet's own address and goes back to setup", async () => {
    const { session, w, stage } = setup();
    await session.start();
    await stage("ready");
    await session.withdraw();
    const close = w.calls.find((c) => c.method === "shutdown_channel")!.params;
    expect(close).toMatchObject({ channel_id: `0x${"aa".repeat(32)}`, close_script: { hash_type: "type", args: expect.stringMatching(/^0x[0-9a-f]{40}$/) } });
    await stage("setup");
    expect(session.state.closing).toBeNull();
    expect(session.state.channel).toBeNull();
  });

  it("waits for taps in flight: nothing is closed while money is held", async () => {
    const { session, w, stage } = setup({ world: (w) => void (w.heldOnChannel = 1_050_000n) });
    await session.start();
    await stage("ready");
    await session.withdraw();
    expect(session.state.closing?.error).toMatch(/still in progress/);
    expect(w.calls.some((c) => c.method === "shutdown_channel")).toBe(false);
    expect(session.state.stage).toBe("ready");
    // Once the tap has ended, the same button works.
    w.heldOnChannel = 0n;
    await session.withdraw();
    await stage("setup");
  });
});

describe("the wallet's link to the watchtower", () => {
  const WATCH = { url: `ws://watch.test/w/${ME}/tok`, health: `http://watch.test/health/${ME}/tok` };
  /** A world whose browser nodes must register with W through the watch proxy. */
  const watched = (w: World) => {
    w.nodeConfig = { chain: "dev", config: "fiber:\n  chain: dev\n  standalone_watchtower_rpc_url: ${WATCHTOWER_URL}\n  disable_built_in_watchtower: true\n", spec: 'name = "ckb_dev"\n', ckbRpcUrl: "http://ckb.test/" };
    (w.account as Record<string, unknown>).watchtower = WATCH;
  };

  it("doesn't start the node until the proxy answers, then starts it with this viewer's own URL", async () => {
    let proxy: WatchHealth | null = null;
    const asked: string[] = [];
    const { session, started, stage } = setup({ world: watched, health: async (url) => (asked.push(url), proxy ?? Promise.reject(new Error("down"))) });
    await session.start();
    await until("the page to say protection is offline", () => session.state.protection === "offline");
    expect(started).toHaveLength(0);
    expect(asked[0]).toBe(WATCH.health);
    proxy = { bootId: "b1", connected: true };
    await stage("ready");
    expect((started[0] as { node: { config: string } }).node.config).toContain(`standalone_watchtower_rpc_url: ${WATCH.url}`);
    await until("protection ok", () => session.state.protection === "ok");
    session.approveBudget(10n * CKB);
    expect(session.cannotTap("wave")).toBeNull();
  });

  it("starts the node again when the proxy restarted, with paid taps paused until the new socket is up", async () => {
    let proxy: WatchHealth = { bootId: "b1", connected: true };
    const { session, started, stopped, stage } = setup({ world: watched, health: async () => proxy });
    await session.start();
    await stage("ready");
    await until("protection ok", () => session.state.protection === "ok");
    session.approveBudget(10n * CKB);
    // The proxy restarts: every socket from before is gone.
    proxy = { bootId: "b2", connected: false };
    await until("the node to be started again", () => started.length === 2);
    expect(stopped).toEqual([1]);
    expect(session.cannotTap("wave")).toBe("protection");
    expect(session.cannotPledge("g1")).not.toBeNull();
    proxy = { bootId: "b2", connected: true };
    await until("protection ok again", () => session.state.protection === "ok");
    expect(session.cannotTap("wave")).toBeNull();
    expect(started).toHaveLength(2);
  });

  it("starts the node again when its socket dropped though the proxy didn't restart", async () => {
    let proxy: WatchHealth = { bootId: "b1", connected: true };
    const { session, started, stage } = setup({ world: watched, health: async () => proxy });
    await session.start();
    await stage("ready");
    await until("protection ok", () => session.state.protection === "ok");
    proxy = { bootId: "b1", connected: false };
    await until("the node to be started again", () => started.length === 2);
    proxy = { bootId: "b1", connected: true };
    await until("protection ok again", () => session.state.protection === "ok");
  });

  it("pauses paid taps while the proxy can't be reached, without restarting the node for nothing", async () => {
    let up = true;
    const { session, started, stage } = setup({ world: watched, health: async () => (up ? { bootId: "b1", connected: true } : Promise.reject(new Error("down"))) });
    await session.start();
    await stage("ready");
    await until("protection ok", () => session.state.protection === "ok");
    session.approveBudget(10n * CKB);
    up = false;
    await until("protection offline", () => session.state.protection === "offline");
    expect(session.cannotTap("wave")).toBe("protection");
    up = true;
    await until("protection ok again", () => session.state.protection === "ok");
    expect(started).toHaveLength(1);
  });

  it("doesn't pause paid taps for one unanswered check, only for two in a row", async () => {
    let fail = 0;
    const seen: string[] = [];
    const { session, started, stage } = setup({
      world: watched,
      health: async () => (fail > 0 ? (fail--, Promise.reject(new Error("slow"))) : { bootId: "b1", connected: true }),
    });
    await session.start();
    await stage("ready");
    await until("protection ok", () => session.state.protection === "ok");
    session.approveBudget(10n * CKB);
    const watch = setInterval(() => seen.push(session.state.protection), 5);
    try {
      fail = 1;
      await until("the miss to be used up", () => fail === 0);
      await new Promise((r) => setTimeout(r, 1700));
      expect(seen).not.toContain("offline");
      expect(session.state.protection).toBe("ok");
      expect(session.cannotTap("wave")).toBeNull();
      fail = 2;
      await until("protection offline", () => session.state.protection === "offline");
      expect(session.cannotTap("wave")).toBe("protection");
      await until("protection ok again", () => session.state.protection === "ok");
      expect(started).toHaveLength(1);
    } finally {
      clearInterval(watch);
    }
  });

  it("leaves the hub again at once when the node is started again while the page is hidden", async () => {
    let proxy: WatchHealth = { bootId: "b1", connected: true };
    const vis = pageVisibility();
    let world!: World;
    let starts = 0;
    const { session, stage, w } = setup({
      world: (x) => (watched(x), (world = x)),
      visibility: vis,
      health: async () => proxy,
      // A new node dials its bootnode, the hub, by itself.
      startNode: async () => ((world.connected = true), starts++, { rpc: world.rpc, pubkey: ME, stop: async () => undefined }),
    });
    await session.start();
    await stage("ready");
    await until("protection ok", () => session.state.protection === "ok");
    vis.set("hidden");
    await until("the node to leave", () => session.state.hubLink === "away");
    proxy = { bootId: "b2", connected: false };
    await until("the node to be started again", () => starts === 2);
    await until("the new node to leave too", () => session.state.hubLink === "away" && !w.connected);
    expect(w.calls.filter((c) => c.method === "disconnect_peer")).toHaveLength(2);
  });

  it("doesn't check anything on a chain whose wallets don't use the watchtower", async () => {
    const asked: string[] = [];
    const { session, stage } = setup({ health: async (url) => (asked.push(url), { bootId: "b", connected: true }) });
    await session.start();
    await stage("ready");
    expect(session.state.protection).toBe("none");
    expect(asked).toEqual([]);
  });
});

describe("leaving the hub while the page is hidden (fnn #1791)", () => {
  const inFlight = (session: PaySession) => ["requesting", "paying", "held"].includes(session.state.taps[0]?.phase ?? "");
  const count = (w: World, method: string) => w.calls.filter((c) => c.method === method).length;

  it("leaves once the tap in flight has ended, tells the relay, and comes back when the page is on screen", async () => {
    const vis = pageVisibility();
    const { session, w, stage } = setup({ visibility: vis });
    await session.start();
    await stage("ready");
    await until("the page to say it is here", () => w.presence[0] === true);
    w.holdPolls = 100;
    const tap = session.tap("wave");
    await until("the tap in flight", () => inFlight(session));
    vis.set("hidden");
    await new Promise((r) => setTimeout(r, 30));
    // Still with the hub, and the relay isn't told otherwise: it would have the hub drop the node mid-tap.
    expect(session.state.hubLink).toBe("connected");
    expect(w.presence).not.toContain(false);
    expect((await tap)?.phase).toBe("fired");
    await until("the node to leave", () => session.state.hubLink === "away");
    expect(w.connected).toBe(false);
    await until("the relay to be told", () => w.presence.at(-1) === false);
    // Only once the payment had ended.
    const methods = w.calls.map((c) => c.method);
    expect(methods.indexOf("disconnect_peer")).toBeGreaterThan(methods.lastIndexOf("get_payment"));
    expect(w.calls.find((c) => c.method === "disconnect_peer")!.params).toEqual({ pubkey: HUB });

    w.holdPolls = 2;
    vis.set("visible");
    expect(session.state.hubLink).toBe("reconnecting");
    expect(session.cannotTap("wave")).toBe("reconnecting");
    await until("the hub again", () => session.state.hubLink === "connected");
    expect(w.connected).toBe(true);
    expect(w.calls.find((c) => c.method === "connect_peer")!.params).toEqual({ address: info().hub.address });
    expect(session.cannotTap("wave")).toBeNull();
    await until("the relay to hear it is back", () => w.presence.at(-1) === true);
    expect((await session.tap("wave"))?.phase).toBe("fired");
  });

  it("doesn't wait for a tap past the grace period", async () => {
    const vis = pageVisibility();
    const { session, w, stage } = setup({ visibility: vis, awayGraceMs: 150 });
    await session.start();
    await stage("ready");
    w.script = "hold";
    void session.tap("wave");
    await until("the tap in flight", () => inFlight(session));
    const hiddenAt = Date.now();
    vis.set("hidden");
    await until("the node to leave", () => session.state.hubLink === "away");
    expect(Date.now() - hiddenAt).toBeGreaterThanOrEqual(140);
    expect(inFlight(session)).toBe(true);
  });

  it("leaves at once when the page is going away, tap in flight or not", async () => {
    const vis = pageVisibility();
    const { session, w, stage } = setup({ visibility: vis });
    await session.start();
    await stage("ready");
    w.script = "hold";
    void session.tap("wave");
    await until("the tap in flight", () => inFlight(session));
    vis.set("gone");
    await until("the node to leave", () => session.state.hubLink === "away");
    expect(w.connected).toBe(false);
  });

  it("leaves straight away with a pledge held, which has no update in flight", async () => {
    const vis = pageVisibility();
    const g = goal();
    const { session, w, stage } = setup({ visibility: vis, world: (x) => ((x.goals = [g]), (x.streamerInfo = info({ goals: [g] }))) });
    await session.start();
    await stage("ready");
    await until("a limit", () => session.state.budget !== null);
    void session.pledge("g1", "go", 5_000_000n);
    await until("the pledge held", () => session.myPledges("g1")[0]?.phase === "held");
    vis.set("hidden");
    await until("the node to leave", () => session.state.hubLink === "away");
    expect(w.connected).toBe(false);
    expect(session.myPledges("g1")[0]?.phase).toBe("held");
  });

  it("keeps dialling the hub until it answers, stops while hidden, and leaves again if hidden mid-dial", async () => {
    const vis = pageVisibility();
    const { session, w, stage } = setup({ visibility: vis, world: (x) => ((x.goals = [goal()]), (x.streamerInfo = info({ goals: [goal()] }))) });
    await session.start();
    await stage("ready");
    vis.set("hidden");
    await until("the node to leave", () => session.state.hubLink === "away");
    w.hubReachable = false;
    vis.set("visible");
    await until("a few dials", () => count(w, "connect_peer") >= 3);
    expect(session.state.hubLink).toBe("reconnecting");
    expect(session.cannotTap("wave")).toBe("reconnecting");
    expect(session.cannotPledge("g1")).toBe("reconnecting");
    await session.withdraw();
    expect(session.state.closing?.error).toMatch(/reconnecting/);
    expect(w.shutdowns).toHaveLength(0);

    vis.set("hidden");
    await until("away again", () => session.state.hubLink === "away");
    const dials = count(w, "connect_peer");
    await new Promise((r) => setTimeout(r, 100));
    expect(count(w, "connect_peer")).toBe(dials);

    w.hubReachable = true;
    vis.set("visible");
    await until("the hub again", () => session.state.hubLink === "connected");
    expect(w.connected).toBe(true);
  });

  it("dials the hub again when the link dropped while the page is on screen (a hub restart)", async () => {
    const vis = pageVisibility();
    const { session, w, stage } = setup({ visibility: vis });
    await session.start();
    await stage("ready");
    await new Promise((r) => setTimeout(r, 100));
    expect(w.calls.some((c) => c.method === "connect_peer")).toBe(false);
    // The hub goes away, and is down for a while.
    w.connected = false;
    w.hubReachable = false;
    await until("the page to notice and dial", () => session.state.hubLink === "reconnecting");
    expect(session.cannotTap("wave")).toBe("reconnecting");
    await until("a few dials", () => count(w, "connect_peer") >= 2);
    w.hubReachable = true;
    await until("the hub again", () => session.state.hubLink === "connected");
    expect(w.connected).toBe(true);
    expect((await session.tap("wave"))?.phase).toBe("fired");
  });

  it("opened in a background tab: leaves the hub once the node is up, and joins it when looked at", async () => {
    const vis = pageVisibility(true);
    const { session, w, stage } = setup({ visibility: vis });
    await session.start();
    await until("the node to leave", () => session.state.hubLink === "away");
    expect(w.connected).toBe(false);
    expect(w.presence).toEqual([false]);
    vis.set("visible");
    await until("the hub", () => session.state.hubLink === "connected");
    await stage("ready");
    expect(session.cannotTap("wave")).toBeNull();
  });

  it("finishes opening the channel before leaving: the open needs the hub", async () => {
    const vis = pageVisibility();
    const { session, w, stage, seen } = setup({ l1: 500n * CKB, visibility: vis, world: (x) => ((x.channel = "none"), (x.openPolls = 30)) });
    await session.start();
    await stage("setup");
    await until("the L1 balance", () => session.state.wallet.l1 === 500n * CKB);
    const opened = session.openChannel(300n * CKB);
    await until("the open to be sent", () => count(w, "open_channel") === 1);
    vis.set("hidden");
    await opened;
    await stage("ready");
    await until("the node to leave", () => session.state.hubLink === "away");
    const awayAt = seen.findIndex((x) => x.hubLink === "away");
    expect(seen[awayAt]!.stage).toBe("ready");
    const methods = w.calls.map((c) => c.method);
    expect(methods.indexOf("disconnect_peer")).toBeGreaterThan(methods.indexOf("open_channel"));
  });

  it("tells the relay it is there while on screen, stops when hidden, and lets go of the page when stopped", async () => {
    const vis = pageVisibility();
    const { session, w, stage } = setup({ visibility: vis });
    await session.start();
    await stage("ready");
    await until("a few beats", () => w.presence.length >= 3);
    expect(w.presence.every(Boolean)).toBe(true);
    vis.set("hidden");
    await until("the relay to be told", () => w.presence.at(-1) === false);
    const n = w.presence.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(w.presence.length).toBe(n);
    vis.set("visible");
    await until("beats again", () => w.presence.length >= n + 2 && w.presence.at(-1) === true);
    session.stop();
    expect(vis.watchers()).toBe(0);
  });
});

describe("the viewer's chat name on stream", () => {
  const chatOn = (w: World) => void (w.streamerInfo = { ...info(), chatNames: true });

  it("shows nothing about chat names until the streamer's chat is connected, then whether a name is linked", async () => {
    const { session, w, stage } = setup();
    await session.start();
    await stage("ready");
    await until("the sign-in", () => session.state.account);
    expect(session.state.chatName).toBeNull();
    expect(w.relayCalls.some((c) => c.path.startsWith("/api/s/demo/link"))).toBe(false);
    w.claim("Ann");
    chatOn(w);
    await until("the linked name", () => session.state.chatName?.state === "linked");
    expect(session.state.chatName).toEqual({ state: "linked", name: "Ann", platform: "twitch" });
    // The streamer's chat went away: the card goes with it.
    w.streamerInfo = info();
    await until("the card to go", () => session.state.chatName === null);
  });

  it("gets a claim code, and shows the name once chat used it", async () => {
    const { session, w, stage } = setup({ world: chatOn });
    await session.start();
    await stage("ready");
    await until("the card", () => session.state.chatName?.state === "unlinked");
    await session.getChatCode();
    expect(session.state.chatName).toEqual({ state: "code", command: "!cue 7KQ2", expiresAt: w.clock + 600_000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(session.state.chatName?.state).toBe("code");
    w.claim("Ann");
    await until("the linked name", () => session.state.chatName?.state === "linked");
    expect(session.state.chatName).toEqual({ state: "linked", name: "Ann", platform: "twitch" });
  });

  it("keeps the name already linked while a new code waits, and says when that code ran out", async () => {
    const { session, w, stage } = setup({ world: (w) => (chatOn(w), w.claim("Ann")), clock: true });
    await session.start();
    await stage("ready");
    await until("the linked name", () => session.state.chatName?.state === "linked");
    await session.getChatCode();
    // The relay still reports Ann alongside the new code: the page keeps waiting for the code.
    await new Promise((r) => setTimeout(r, 40));
    expect(session.state.chatName?.state).toBe("code");
    w.clock += 600_000;
    await until("the code to run out", () => session.state.chatName?.state !== "code");
    expect(session.state.chatName).toEqual({ state: "linked", name: "Ann", platform: "twitch", error: "That code ran out: get a new one" });
  });

  it("says when a code ran out with nothing linked, and when the streamer's chat can't take one", async () => {
    const { session, w, stage } = setup({ world: chatOn, clock: true });
    await session.start();
    await stage("ready");
    await until("the card", () => session.state.chatName?.state === "unlinked");
    await session.getChatCode();
    w.clock += 600_001;
    await until("the code to run out", () => session.state.chatName?.state !== "code");
    expect(session.state.chatName).toEqual({ state: "unlinked", error: "That code ran out: get a new one" });
    w.linkRefuse = { status: 409, error: { error: "unavailable", message: "This streamer's chat isn't connected right now" } };
    await session.getChatCode();
    expect(session.state.chatName).toEqual({ state: "unlinked", error: "This streamer's chat isn't connected right now" });
  });

  it("watches again for a code from before a reload, and unlinks", async () => {
    const { session, w, stage } = setup({ world: (w) => (chatOn(w), void (w.linkCode = { code: "7KQ2", command: "!cue 7KQ2", expiresAt: w.clock + 300_000 })), clock: true });
    await session.start();
    await stage("ready");
    await until("the code", () => session.state.chatName?.state === "code");
    w.claim("Ann");
    await until("the linked name", () => session.state.chatName?.state === "linked");
    await session.unlinkChatName();
    expect(session.state.chatName).toEqual({ state: "unlinked" });
    expect(w.link).toBeNull();
  });

  it("puts its token on paid taps once signed in, so the relay can name the viewer", async () => {
    const { session, w, stage } = setup({ world: chatOn });
    await session.start();
    await stage("ready");
    await until("the sign-in", () => session.state.account);
    await session.tap("wave");
    const tap = w.relayCalls.find((c) => c.path === "/api/s/demo/taps");
    expect(tap?.auth).toBe(`Bearer ${w.token}`);
    // The page never names the viewer itself.
    expect(tap?.body.viewerName).toBeUndefined();
  });
});

/** Two tabs of one browser, as the BroadcastChannel and the Web Lock would connect them. */
function tabLink(opts: { lets?: boolean } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const asked: string[] = [];
  const link: TabLink = {
    listen(prefix, onTake) {
      const set = listeners.get(prefix) ?? new Set();
      listeners.set(prefix, set);
      set.add(onTake);
      return () => void set.delete(onTake);
    },
    async take(prefix) {
      asked.push(prefix);
      for (const fn of listeners.get(prefix) ?? []) fn();
      return opts.lets ?? true;
    },
  };
  return { link, asked, listening: (prefix: string) => listeners.get(prefix)?.size ?? 0 };
}

describe("this wallet on another device", () => {
  const OTHER = `03${"77".repeat(32)}`;
  const channelThere = (n: number, over: Record<string, unknown> = {}) => ({ channelId: `0x${n.toString(16).padStart(64, "0")}`, node: OTHER, balance: "1500000000", state: "ready" as const, online: true, ...over });

  it("signs in with a proof that this node is the wallet's, so another device can bring its money away later", async () => {
    const { session, stage, w } = setup();
    await session.start();
    await stage("ready");
    await until("a session", () => w.sessions.length > 0);
    expect(w.sessions[0].nodeSignature).toMatch(/^0x[0-9a-f]{128}$/);
  });

  it("shows the channel on the other device, and brings it here: closed with that device, or by force when it's offline", async () => {
    const { session, stage, w, setL1 } = setup({ l1: 50n * CKB, l1PollMs: 10, world: (x) => ((x.channel = "none"), (x.elsewhere = { channels: [channelThere(1), channelThere(2, { online: false, balance: "700000000" })], force: true })) });
    await session.start();
    await stage("setup");
    await until("the other device's channels", () => session.state.elsewhere?.channels.length === 2);
    await until("the L1 balance", () => session.state.wallet.l1 === 50n * CKB);
    expect(session.state.elsewhere).toMatchObject({ force: true, returning: [], busy: null, error: null });
    await session.bringHere(channelThere(1).channelId);
    expect(w.closedElsewhere).toEqual([channelThere(1).channelId]);
    // Its balance and the deposit are on their way, on top of the 50 CKB the address held.
    expect(session.state.elsewhere?.returning).toEqual([{ channelId: channelThere(1).channelId, how: "cooperative", amount: 115n * CKB, base: 50n * CKB }]);
    // Read again after the close: that one is closing now.
    expect(session.state.elsewhere?.channels[0]?.state).toBe("closing");
    await session.bringHere(channelThere(2).channelId);
    expect(session.state.elsewhere?.returning[1]).toMatchObject({ channelId: channelThere(2).channelId, how: "force", amount: 107n * CKB });

    // The hub lists the first no more, but its money isn't here yet: it still shows as on its way.
    w.elsewhere!.channels = w.elsewhere!.channels.filter((c) => c.channelId !== channelThere(1).channelId);
    await until("the list read again", () => session.state.elsewhere?.channels.length === 1);
    expect(session.state.elsewhere?.returning).toHaveLength(2);
    // The viewer opens a channel here meanwhile, from what the address held: 30 CKB spent from it.
    setL1(20n * CKB);
    await until("the spend seen", () => session.state.elsewhere?.returning[0]?.base === 20n * CKB);
    // The first arrives, less a close fee.
    setL1(20n * CKB + 115n * CKB - 3000n);
    await until("the first to arrive", () => session.state.elsewhere?.returning.length === 1);
    expect(session.state.elsewhere?.returning[0]?.channelId).toBe(channelThere(2).channelId);
    // Then W returns the second.
    setL1(20n * CKB + 115n * CKB + 107n * CKB - 5000n);
    await until("the second to arrive", () => session.state.elsewhere?.returning.length === 0);
  });

  it("tells which money arrived when two are on their way and the later one comes first", async () => {
    const { session, stage, setL1 } = setup({ l1: 0n, l1PollMs: 10, world: (x) => ((x.channel = "none"), (x.elsewhere = { channels: [channelThere(1), channelThere(2, { online: false, balance: "700000000" })], force: true })) });
    await session.start();
    await stage("setup");
    await until("the other device's channels", () => session.state.elsewhere?.channels.length === 2);
    await until("the L1 balance", () => session.state.wallet.l1 === 0n);
    await session.bringHere(channelThere(1).channelId);
    await session.bringHere(channelThere(2).channelId);
    // The forced one's 107 CKB comes first: not enough to be the 115 CKB, so it is the 107.
    setL1(107n * CKB - 5000n);
    await until("one to arrive", () => session.state.elsewhere?.returning.length === 1);
    expect(session.state.elsewhere?.returning[0]).toMatchObject({ channelId: channelThere(1).channelId, base: 107n * CKB });
    setL1(222n * CKB - 8000n);
    await until("the other to arrive", () => session.state.elsewhere?.returning.length === 0);
  });

  it("for a streamer in a token: lists only channels in it, and waits for the tokens, not CKB, to arrive", async () => {
    const USD = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` } as const;
    const { session, stage, setL1, setToken } = setup({
      l1: 1_000n * CKB,
      token: 5_000_000n,
      l1PollMs: 10,
      world: (x) => {
        x.streamerInfo = info({ asset: { kind: "udt", script: USD as never, symbol: "USD", decimals: 6 } });
        x.channel = "none";
        x.elsewhere = { channels: [channelThere(1), channelThere(2, { online: false, balance: "4895000", udt: USD })], force: true };
      },
    });
    await session.start();
    await stage("setup");
    await until("the other device's channel in dollars", () => session.state.elsewhere?.channels.length === 1);
    expect(session.state.elsewhere?.channels[0]?.channelId).toBe(channelThere(2).channelId);
    await until("the token balance", () => session.state.wallet.token === 5_000_000n);
    await session.bringHere(channelThere(2).channelId);
    expect(session.state.elsewhere?.returning).toEqual([{ channelId: channelThere(2).channelId, how: "force", amount: 4_895_000n, base: 5_000_000n, in: "token" }]);
    // The CKB deposit coming back isn't what clears the note.
    setL1(1_180n * CKB);
    await new Promise((r) => setTimeout(r, 60));
    expect(session.state.elsewhere?.returning).toHaveLength(1);
    setToken(9_895_000n);
    await until("the tokens to arrive", () => session.state.elsewhere?.returning.length === 0);
  });

  it("says why when the hub won't close it, and shows nothing with an older relay", async () => {
    const { session, stage, w } = setup({ world: (x) => ((x.channel = "none"), (x.elsewhere = { channels: [channelThere(1)], force: false })) });
    w.closeElsewhereRefuse = { status: 409, error: { error: "busy", message: "a payment on that device's channel hasn't ended; try again in a minute" } };
    await session.start();
    await stage("setup");
    await until("the other device's channel", () => session.state.elsewhere?.channels.length === 1);
    await session.bringHere(channelThere(1).channelId);
    expect(session.state.elsewhere).toMatchObject({ busy: null, returning: [], error: "a payment on that device's channel hasn't ended; try again in a minute" });

    const older = setup({ world: (x) => void (x.channel = "none") });
    await older.session.start();
    await older.stage("setup");
    await until("a session", () => older.w.sessions.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(older.session.state.elsewhere).toBeNull();
  });
});

describe("moving the wallet to another tab", () => {
  it("hands it over when another tab asks: the node stops, lets go of its database, and the page says where it went", async () => {
    const tabs = tabLink();
    const handed: number[] = [];
    const a = setup({ tabs: tabs.link, startNode: async () => ({ rpc: new World().rpc, pubkey: ME, stop: async () => undefined, handOver: async () => void handed.push(1) }) });
    await a.session.start();
    await a.stage("ready");
    expect(tabs.listening("/crowdcue-dev")).toBe(1);
    expect(await tabs.link.take("/crowdcue-dev")).toBe(true);
    await a.stage("blocked");
    expect(handed).toEqual([1]);
    expect(a.session.state.problem).toMatchObject({ kind: "moved_tab", message: expect.stringMatching(/runs there now/) });
    expect(a.session.cannotTap("wave")).toBe("wallet");
    // It stopped listening: a second ask finds nobody here.
    expect(tabs.listening("/crowdcue-dev")).toBe(0);
    // And it can ask for the wallet back.
    expect(a.session.canTakeOver()).toBe(true);
  });

  it("lets a second tab ask for the wallet, and loads that page again once the first has let go", async () => {
    const tabs = tabLink();
    let reloads = 0;
    const b = setup({
      tabs: tabs.link,
      reload: () => void reloads++,
      startNode: async () => {
        throw new NodeError("other_tab", "Crowdcue is already open in another tab of this browser.");
      },
    });
    await b.session.start();
    await b.stage("blocked");
    expect(b.session.state.problem).toMatchObject({ kind: "other_tab" });
    expect(b.session.canTakeOver()).toBe(true);
    expect(await b.session.takeOver()).toBe(true);
    expect(tabs.asked).toEqual(["/crowdcue-dev"]);
    expect(reloads).toBe(1);
  });

  it("says so when the other tab doesn't let go, and can be asked again", async () => {
    const tabs = tabLink({ lets: false });
    let reloads = 0;
    const b = setup({
      tabs: tabs.link,
      reload: () => void reloads++,
      startNode: async () => {
        throw new NodeError("other_tab", "Crowdcue is already open in another tab of this browser.");
      },
    });
    await b.session.start();
    await b.stage("blocked");
    expect(await b.session.takeOver()).toBe(false);
    expect(reloads).toBe(0);
    expect(b.session.state.problem).toEqual({ kind: "other_tab", message: expect.stringMatching(/didn't let go/) });
    expect(await b.session.takeOver()).toBe(false);
    expect(tabs.asked).toHaveLength(2);
  });

  it("offers only a reload without a way to reach the other tab", async () => {
    const b = setup({
      startNode: async () => {
        throw new NodeError("other_tab", "Crowdcue is already open in another tab of this browser.");
      },
    });
    await b.session.start();
    await b.stage("blocked");
    expect(b.session.canTakeOver()).toBe(false);
    expect(await b.session.takeOver()).toBe(false);
  });
});

describe("a streamer who prices in a token", () => {
  const USD = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` } as const;
  const DOLLAR = 1_000_000n;
  const inDollars = (w: World) => void (w.streamerInfo = info({ asset: { kind: "udt", script: USD as never, symbol: "USD", decimals: 6 } }));

  it("brings dollars from what the wallet holds, up to $100 at once, and opens the channel in the token", async () => {
    const { session, w, stage } = setup({ l1: 1_000n * CKB, token: 1_000_000n * DOLLAR, world: (w) => (inDollars(w), (w.channel = "none")) });
    await session.start();
    await stage("setup");
    await until("the token balance", () => session.state.wallet.token === 1_000_000n * DOLLAR);
    expect(session.fundingRange()).toEqual({ min: DOLLAR, max: 100n * DOLLAR, enough: true, ckbShort: false });
    await session.openChannel(101n * DOLLAR);
    expect(session.state.opening?.error).toMatch(/more than one channel takes/);
    await session.openChannel(20n * DOLLAR);
    await stage("ready");
    const open = w.calls.find((c) => c.method === "open_channel")!.params;
    expect(open).toEqual({ pubkey: HUB, funding_amount: `0x${(20n * DOLLAR).toString(16)}`, public: false, funding_udt_type_script: USD });
    // In a token the deposit is CKB beside it, so every dollar brought is the viewer's to spend.
    expect(session.state.budget?.limit).toBe(20n * DOLLAR);
  });

  it("asks for CKB too: a channel in a token takes the viewer's CKB for its cells", async () => {
    const { session, w, stage } = setup({ l1: UDT_OPEN_CKB - CKB, token: 50n * DOLLAR, world: (w) => (inDollars(w), (w.channel = "none")) });
    await session.start();
    await stage("setup");
    await until("the token balance", () => session.state.wallet.token === 50n * DOLLAR);
    expect(session.fundingRange()).toEqual({ min: DOLLAR, max: 50n * DOLLAR, enough: false, ckbShort: true });
    await session.openChannel(20n * DOLLAR);
    expect(session.state.opening?.error).toMatch(/needs CKB on the address/);
    expect(w.calls.some((c) => c.method === "open_channel")).toBe(false);
  });

  it("doesn't count a CKB channel the wallet has with the hub: taps in the token can't go through it", async () => {
    const { session, stage } = setup({ l1: 1_000n * CKB, token: 50n * DOLLAR, world: (w) => (inDollars(w), (w.channel = "ready"), (w.channelUdt = null)) });
    await session.start();
    await stage("setup");
    expect(session.state.channel).toBeNull();
  });

  it("is ready with a channel in the token", async () => {
    const { session, w, stage } = setup({ l1: 1_000n * CKB, token: 50n * DOLLAR, world: (w) => (inDollars(w), (w.channel = "ready"), (w.channelUdt = USD)) });
    await session.start();
    await stage("ready");
    await until("the balance", () => session.state.channel?.balance === w.balance);
  });
});

describe("a hub that carries real money", () => {
  const caps = { maxChannel: (300n * CKB).toString(), maxPrice: (20n * CKB).toString(), perViewerPerDay: (60n * CKB).toString(), perStreamerPerDay: (1000n * CKB).toString() };
  const realMoney = (w: World) => {
    w.channel = "none";
    w.streamerInfo = info({ hub: { ...w.streamerInfo.hub, realMoney: caps } });
  };

  it("moves no money until the viewer agrees to its terms, then opens at most its channel cap", async () => {
    const store = memoryStore();
    const { session, w, stage } = setup({ l1: 1_000n * CKB, store, world: realMoney });
    await session.start();
    await stage("setup");
    await until("the L1 balance", () => session.state.wallet.l1 !== null);
    expect(session.realMoney()).toEqual(caps);
    expect(session.state.realMoneyAgreed).toBe(false);
    expect(session.cannotTap("wave")).toBe("terms");
    expect(await session.tap("wave")).toBeNull();
    await session.openChannel(200n * CKB);
    expect(w.calls.some((c) => c.method === "open_channel")).toBe(false);
    expect(session.state.stage).toBe("setup");

    session.agreeRealMoney();
    expect(session.state.realMoneyAgreed).toBe(true);
    // The cap is lower than what the wallet holds, and than MAX_FUNDING.
    expect(session.fundingRange()).toEqual({ min: 120n * CKB, max: 300n * CKB, enough: true });
    await session.openChannel(300n * CKB + 1n);
    expect(session.state.opening?.error).toMatch(/more than one channel takes/);
    await session.openChannel(300n * CKB);
    await stage("ready");
    expect(w.calls.find((c) => c.method === "open_channel")!.params).toMatchObject({ funding_amount: `0x${(300n * CKB).toString(16)}` });

    // Agreed once in this browser: the next page load doesn't ask again.
    const again = setup({ store, world: (x) => void (x.streamerInfo = info({ hub: { ...x.streamerInfo.hub, realMoney: caps } })) });
    expect(again.session.state.realMoneyAgreed).toBe(true);
  });

  it("asks nothing on a hub without caps", async () => {
    const { session, stage } = setup();
    await session.start();
    await stage("ready");
    expect(session.realMoney()).toBeNull();
    expect(session.cannotTap("wave")).not.toBe("terms");
  });
});
