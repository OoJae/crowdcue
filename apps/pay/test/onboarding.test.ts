import { lockArgsOf, nodePubkeyOf, publicKeyOf } from "@crowdcue/keys";
import { RelayClient, memoryStore } from "@crowdcue/viewer";
import { afterEach, describe, expect, it } from "vitest";
import { ME, World } from "../../../packages/viewer/test/fakes.js";
import type { NodeHandle, StartNodeOptions } from "../src/node.js";
import { PaySession, type Stage } from "../src/session.js";
import { VaultError, type WalletKeys } from "../src/vault.js";
import { addressOf, fromHex, lockOf } from "../src/wallet.js";

const PASSKEY: WalletKeys = { fiberKey: fromHex("31".repeat(32)), ckbKey: fromHex("32".repeat(32)), fresh: true, source: "passkey", credential: `0x${"cc".repeat(32)}` };
const BROWSER: WalletKeys = { fiberKey: fromHex("41".repeat(32)), ckbKey: fromHex("42".repeat(32)), fresh: true, source: "device" };
const FREE = { left: 2, perViewer: 2, maxPrice: "1000000" };
const FUNDING = { state: "available" as const, amount: "30000000000", expectedMs: 90_000 };

const sessions: PaySession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.stop();
});

async function until(what: string, fn: () => unknown, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function vault(o: { known?: boolean; stored?: WalletKeys | null; passkeys?: boolean; prf?: boolean | null; failures?: Error[]; keys?: WalletKeys } = {}) {
  const asked: string[] = [];
  let made = false;
  return {
    asked,
    stored: () => o.stored ?? null,
    hasPasskey: () => !!o.known || made,
    canUsePasskeys: () => o.passkeys ?? true,
    prfSupport: async () => (o.prf === undefined ? true : o.prf),
    unlockPasskey: async (mode: "create" | "existing") => {
      asked.push(mode);
      const fail = o.failures?.shift();
      if (fail) throw fail;
      made = true;
      return { ...(o.keys ?? PASSKEY), fresh: mode === "create" };
    },
    makeDeviceWallet: () => BROWSER,
    forgetPasskey: () => void (asked.push("forget"), (made = false), (o.known = false)),
  };
}

function setup(opts: { world?: (w: World) => void; vault?: ReturnType<typeof vault>; store?: ReturnType<typeof memoryStore>; holdNode?: boolean } = {}) {
  const w = new World();
  w.channel = "none";
  opts.world?.(w);
  const v = opts.vault ?? vault();
  const started: StartNodeOptions[] = [];
  let release: () => void = () => undefined;
  const gate = opts.holdNode ? new Promise<void>((r) => (release = r)) : Promise.resolve();
  const store = opts.store ?? memoryStore();
  const session = new PaySession({
    slug: "demo",
    relay: new RelayClient("http://relay.test", { fetch: w.fetch }),
    vault: v,
    store,
    startNode: async (o): Promise<NodeHandle> => {
      started.push(o);
      await gate;
      return { rpc: w.rpc, pubkey: ME, stop: async () => undefined };
    },
    l1Balance: async () => 0n,
    persistStorage: async () => true,
    env: { inApp: null, android: false, ios: true, webkit: true, standalone: false },
    pollMs: 10,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 3))),
  });
  sessions.push(session);
  const stage = (want: Stage, ms = 3000) => until(`stage ${want} (now ${session.state.stage})`, () => session.state.stage === want, ms);
  return { w, v, session, started, stage, store, releaseNode: () => release() };
}

describe("a new viewer, from the passkey to a paid tap", () => {
  it("fires a free tap before the wallet's node has started, then the treasury funds the channel", async () => {
    const { w, v, session, started, stage, releaseNode, store } = setup({
      holdNode: true,
      world: (w) => {
        const say = { id: "say", name: "Say it", price: "1000", cooldownMs: 0, available: true, message: { maxChars: 40, review: true, reviewMs: 120_000, turnMs: 600_000 } };
        const song = { id: "song", name: "Song", price: "1000", cooldownMs: 0, available: true, request: { review: false, reviewMs: 120_000, turnMs: 1_800_000, tracks: [{ id: "rain", title: "Rain" }] } };
        w.streamerInfo = { ...w.streamerInfo, effects: [...w.streamerInfo.effects, say, song], sponsored: { perViewer: FREE.perViewer, maxPrice: FREE.maxPrice } };
        w.account.sponsored = { ...FREE };
        w.account.funding = { ...FUNDING };
      },
    });
    await session.start();
    await stage("signin");
    // Before sign-in, the relay's published terms say which effects a first tap gets free.
    expect(session.freeAtStart("wave")).toBe(true);
    expect(session.freeAtStart("hat")).toBe(false);
    expect(session.freeAtStart("say")).toBe(false); // a message is always paid by the viewer who writes it
    expect(session.freeAtStart("song")).toBe(false); // and a song by the viewer who picks it
    expect(session.state.keys).toMatchObject({ source: null, known: false, passkeys: true, prf: true, device: true });
    // Nothing is tappable for money yet, but a click on a card is how a viewer starts.
    expect(session.cannotTap("wave")).toBeNull();

    // The click makes the passkey, signs in, and the tap goes out free.
    const first = await session.tap("wave");
    expect(v.asked).toEqual(["create"]);
    expect(first).toMatchObject({ phase: "fired", sponsored: true, fee: "0" });
    expect(session.state.keys).toMatchObject({ source: "passkey", known: true });
    expect(w.sessions[0]).toMatchObject({ nodePubkey: nodePubkeyOf(PASSKEY.fiberKey), credential: PASSKEY.credential });
    expect(w.sessions[0].ckbPubkey).toMatch(/^0x0[23][0-9a-f]{64}$/);
    // The node is still starting: the free tap didn't need it.
    expect(started).toHaveLength(1);
    expect(session.state.stage).toBe("starting");
    expect(w.calls).toEqual([]);
    expect(session.state.account?.sponsored?.left).toBe(1);
    // A passkey wallet's node gets a database of its own.
    expect(started[0]!.dbPrefix).toBe(`/crowdcue-dev-${nodePubkeyOf(PASSKEY.fiberKey).slice(2, 18)}`);
    expect(started[0]!.fiberKey).toEqual(PASSKEY.fiberKey);

    // The node is up: the treasury funds the channel by itself.
    w.account.sponsored = { ...FREE, left: 1 };
    releaseNode();
    await stage("opening");
    expect(session.state.opening).toMatchObject({ funded: true });
    await stage("ready");
    const lock = lockOf(PASSKEY.ckbKey);
    expect(w.externalOpens).toEqual([expect.objectContaining({ funding_amount: "0x6fc23ac00", public: false, shutdown_script: lock, funding_lock_script: { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"51".repeat(20)}` } })]);
    expect(w.signedForRelay).toHaveLength(1);
    expect(w.submittedFunding[0].signed_funding_tx.witnesses).toEqual(["0xsigned"]);
    expect(JSON.parse(store.getItem("crowdcue.funding.v1")!)).toBeNull();
    expect(session.state.storage).toEqual({ persisted: true, webkit: true });

    // A funded channel waits for the viewer's limit before they pay for anything.
    await until("the balance", () => session.state.channel !== null);
    expect(session.state.budget).toBeNull();
    expect(session.cannotTap("hat")).toBe("budget");
    // The last free tap still works for a cheap effect.
    expect(session.canTapFree("wave")).toBe(true);
    expect(session.canTapFree("hat")).toBe(false); // 0.25 CKB is over what a free tap covers

    const choices = session.budgetChoices();
    // A tenth, a quarter, half and all of the 100 CKB balance.
    expect(choices.map(String)).toEqual(["1000000000", "2500000000", "5000000000", "10000000000"]);
    session.approveBudget(choices[0]!);
    expect(session.cannotTap("hat")).toBeNull();
    const paid = await session.tap("hat");
    expect(paid).toMatchObject({ phase: "fired", amount: "25000001", fee: "1250001" });
    expect(paid?.sponsored).toBeUndefined();
    expect(session.state.budget).toEqual({ limit: 1_000_000_000n, spent: 26_250_002n });
    // Remembered in this browser, under this wallet's node.
    expect(JSON.parse(store.getItem("crowdcue.budget.v1")!)).toEqual({ [ME]: { limit: "1000000000", spent: "26250002" } });
  });

  it("refuses a paid tap that would take the viewer over their limit", async () => {
    const { session, stage, w } = setup({ vault: vault({ stored: BROWSER }), world: (w) => void (w.channel = "ready") });
    await session.start();
    await stage("ready");
    await until("the balance", () => session.state.channel !== null);
    // A wallet kept in the browser from before limits existed starts with its whole balance.
    expect(session.state.budget?.limit).toBe(w.balance);
    session.approveBudget(26_250_001n); // one shannon short of the hat with its fee
    expect(session.cannotTap("hat")).toBe("limit");
    expect(await session.tap("hat")).toBeNull();
    expect(session.cannotTap("wave")).toBeNull();
  });

  it("leaves the limit to the viewer when the treasury funded the channel, whatever holds the keys", async () => {
    // A wallet made in this browser, funded on this visit.
    const fresh = setup({ vault: vault({ prf: false }), world: (w) => void (w.account.funding = { ...FUNDING }) });
    await fresh.session.start();
    await fresh.stage("signin");
    expect(await fresh.session.useBrowserWallet()).toBe(true);
    await fresh.stage("ready", 5000);
    await until("the balance", () => fresh.session.state.channel !== null);
    expect(fresh.session.state.keys.source).toBe("device");
    expect(fresh.w.grantsGiven).toBe(1);
    expect(fresh.session.state.budget).toBeNull();
    expect(fresh.session.cannotTap("wave")).toBe("budget");

    // The same, back on a later visit before a limit was chosen: the relay says it funded this viewer.
    const back = setup({
      vault: vault({ stored: BROWSER }),
      world: (w) => {
        w.channel = "ready";
        w.account.funding = { ...FUNDING, state: "used" };
      },
    });
    await back.session.start();
    await back.stage("ready");
    await until("the balance", () => back.session.state.channel !== null);
    await until("the account", () => back.session.state.account !== null);
    expect(back.session.state.budget).toBeNull();
  });

  it("lets the viewer unlock without tapping, and remembers the passkey for next time", async () => {
    const { session, stage, v } = setup({ vault: vault({ known: true }), world: (w) => void (w.channel = "ready") });
    await session.start();
    await stage("signin");
    expect(session.state.keys.known).toBe(true);
    expect(await session.tap("wave")).toBeNull(); // no free taps here: the click only unlocks
    expect(v.asked).toEqual(["existing"]);
    await stage("ready");
    expect(session.state.keys.source).toBe("passkey");
  });
});

describe("when the passkey doesn't work", () => {
  it("stays on the unlock step and says what happened when the prompt is closed", async () => {
    const { session, stage, v, started } = setup({ vault: vault({ failures: [new VaultError("cancelled", "closed")] }) });
    await session.start();
    await stage("signin");
    expect(await session.unlock("create")).toBe(false);
    expect(session.state.stage).toBe("signin");
    expect(session.state.keys.error).toMatch(/closed before it finished/);
    expect(session.state.keys.failure).toBe("cancelled");
    expect(started).toEqual([]);
    expect(await session.unlock("create")).toBe(true);
    expect(v.asked).toEqual(["create", "create"]);
    await stage("setup");
  });

  it("offers a wallet kept in the browser on a test chain, and never on mainnet", async () => {
    const test = setup({ vault: vault({ prf: false }) });
    await test.session.start();
    await test.stage("signin");
    expect(test.session.state.keys).toMatchObject({ prf: false, device: true });
    expect(await test.session.useBrowserWallet()).toBe(true);
    await test.stage("setup");
    expect(test.session.state.keys.source).toBe("device");
    expect(test.started[0]!.dbPrefix).toBe("/crowdcue-dev");
    // No credential: there is no passkey to check.
    expect("credential" in test.w.sessions[0]).toBe(false);

    const main = setup({ vault: vault({ prf: false, stored: BROWSER }), world: (w) => void (w.nodeConfig = { chain: "mainnet", config: "fiber:\n  chain: mainnet\n", ckbRpcUrl: "http://ckb.test/" }) });
    await main.session.start();
    await main.stage("signin");
    // A wallet already in this browser isn't used on mainnet either.
    expect(main.session.state.keys).toMatchObject({ device: false, source: null });
    expect(await main.session.useBrowserWallet()).toBe(false);
    expect(main.started).toEqual([]);
  });

  it("stops before the node starts when the passkey gives other keys than the relay saw first", async () => {
    const { session, stage, started, w } = setup({ world: (w) => void (w.sessionRefuse = { status: 409, error: { error: "keys_changed" } }) });
    await session.start();
    await stage("signin");
    expect(await session.unlock("existing")).toBe(false);
    await stage("blocked");
    expect(session.state.problem?.kind).toBe("keys_changed");
    expect(started).toEqual([]);
    expect(w.externalOpens).toEqual([]);
  });

  it("after other keys, goes back to sign-in with that passkey forgotten, and another one opens the wallet", async () => {
    const v = vault({ known: true });
    const { session, stage, started, w } = setup({ vault: v, world: (w) => void (w.sessionRefuse = { status: 409, error: { error: "keys_changed" } }) });
    await session.start();
    await stage("signin");
    expect(await session.unlock("existing")).toBe(false);
    await stage("blocked");
    session.chooseAnotherPasskey();
    expect(session.state.stage).toBe("signin");
    expect(session.state.problem).toBeNull();
    // Forgotten: the next prompt offers every passkey, and the page no longer says "welcome back".
    expect(v.asked).toContain("forget");
    expect(session.state.keys).toMatchObject({ known: false, source: null, unlocking: false });
    expect(session.state.keys.error).toMatch(/Choose the passkey you used first, or make a new wallet/);
    expect(session.state.wallet.address).toBe("");
    // The one they used first: the relay takes it.
    w.sessionRefuse = null;
    expect(await session.unlock("existing")).toBe(true);
    await stage("setup");
    expect(session.state.account).not.toBeNull();
    expect(started).toHaveLength(1);
  });

  it("keeps paid taps working when the relay can't sign viewers in", async () => {
    const { session, stage } = setup({ vault: vault({ stored: BROWSER }), world: (w) => ((w.sessionRefuse = { status: 404, error: { error: "not_found" } }), (w.channel = "ready")) });
    await session.start();
    await stage("ready");
    expect(session.state.account).toBeNull();
    expect((await session.tap("wave"))?.phase).toBe("fired");
  });
});

describe("the treasury's funding", () => {
  it("falls back to the viewer's own CKB when the treasury won't fund them, and can be tried again", async () => {
    const { session, stage, w } = setup({
      world: (w) => {
        w.account.funding = { ...FUNDING };
        w.fundingRefuse = { status: 429, error: { error: "funding_limit" } };
      },
    });
    await session.start();
    await stage("signin");
    await session.unlock("create");
    await stage("setup");
    expect(session.state.opening).toMatchObject({ funded: true, error: expect.stringMatching(/as many wallets as it can/) });
    expect(w.externalOpens).toEqual([]);

    w.fundingRefuse = null;
    await session.retryFunding();
    await stage("ready");
    expect(w.grantsGiven).toBe(1);
  });

  it("funds a wallet in dollars for a streamer who prices in dollars, when the relay funds that token", async () => {
    const USD = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` } as const;
    const { session, stage, w } = setup({
      world: (w) => {
        w.streamerInfo = { ...w.streamerInfo, asset: { kind: "udt", script: USD as never, symbol: "USD", decimals: 6 } };
        w.account.funding = { ...FUNDING };
        w.account.fundingToken = { state: "available", amount: "20000000", expectedMs: 90_000, udt: USD };
      },
    });
    await session.start();
    await stage("signin");
    await session.unlock("create");
    await stage("ready");
    expect(w.fundingAssets).toEqual(["udt"]);
    expect(w.externalOpens).toEqual([expect.objectContaining({ funding_amount: "0x1312d00", funding_udt_type_script: USD })]);
  });

  it("doesn't use the CKB offer for a streamer who prices in a token the relay doesn't fund", async () => {
    const USD = { code_hash: `0x${"cd".repeat(32)}`, hash_type: "data2", args: `0x${"ef".repeat(32)}` } as const;
    const { session, stage, w } = setup({
      world: (w) => {
        w.streamerInfo = { ...w.streamerInfo, asset: { kind: "udt", script: USD as never, symbol: "USD", decimals: 6 } };
        w.account.funding = { ...FUNDING };
        w.account.fundingToken = { state: "available", amount: "20000000", expectedMs: 90_000, udt: { ...USD, args: `0x${"77".repeat(32)}` } };
      },
    });
    await session.start();
    await stage("signin");
    await session.unlock("create");
    await stage("setup");
    expect(session.fundingOffer()).toBeNull();
    expect(w.grantsGiven).toBe(0);
  });

  it("doesn't fund a wallet whose channel the treasury funded before", async () => {
    const { session, stage, w } = setup({ world: (w) => void (w.account.funding = { ...FUNDING, state: "used" }) });
    await session.start();
    await stage("signin");
    await session.unlock("existing");
    await stage("setup");
    expect(session.state.opening).toBeNull();
    expect(w.grantsGiven).toBe(0);
  });

  it("finishes an open a previous visit left with the relay, without asking for a new grant", async () => {
    const store = memoryStore();
    const hub = new World().streamerInfo.hub.pubkey;
    store.setItem("crowdcue.funding.v1", JSON.stringify({ hub, grantId: "grant-7-0000", channelId: `0x${"aa".repeat(32)}`, tx: { inputs: [{}], outputs: [{}] } }));
    const { session, stage, w } = setup({ store, world: (w) => ((w.channel = "signing"), (w.account.funding = { ...FUNDING, state: "busy" })) });
    await session.start();
    await stage("signin");
    await session.unlock("existing");
    await stage("ready");
    expect(w.grantsGiven).toBe(0);
    expect(w.signedForRelay).toHaveLength(1);
    expect(w.relayCalls.some((c) => c.path === "/api/viewers/funding/grant-7-0000/sign")).toBe(true);
  });
});

describe("withdrawing to another address", () => {
  it("closes to the lock that address names", async () => {
    const { session, stage, w } = setup({ vault: vault({ stored: BROWSER }), world: (w) => void (w.channel = "ready") });
    await session.start();
    await stage("ready");
    const elsewhere = { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args: lockArgsOf(publicKeyOf(fromHex("55".repeat(32)))) } as const;
    const address = addressOf(elsewhere, "testnet");
    await session.withdraw(`  ${address} `);
    expect(w.shutdowns).toEqual([expect.objectContaining({ close_script: elsewhere })]);
    expect(session.state.closing).toMatchObject({ error: null, to: address });
  });

  it("refuses an address for the other network, or one that isn't an address", async () => {
    const { session, stage, w } = setup({ vault: vault({ stored: BROWSER }), world: (w) => void (w.channel = "ready") });
    await session.start();
    await stage("ready");
    const mainnet = addressOf(lockOf(fromHex("55".repeat(32))), "mainnet");
    await session.withdraw(mainnet);
    expect(session.state.closing?.error).toMatch(/mainnet address/);
    await session.withdraw("ckt1nonsense");
    expect(session.state.closing?.error).toMatch(/isn't a CKB address/);
    expect(w.shutdowns).toEqual([]);
  });
});
