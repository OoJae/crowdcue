/**
 * Everything the pay page does, without the screen: one `PaySession` per page.
 *
 * It follows the streamer's state at the relay, gets the viewer's keys (a passkey, or a wallet
 * kept in this browser on test chains), signs in at the relay, starts the viewer's node, gets it a
 * channel to the hub, and runs taps. The screen draws `state` and calls the methods; `onChange`
 * fires after every change. Nothing here touches the DOM, so the tests drive it with a fake node
 * and a fake relay.
 *
 * A new viewer's first minute:
 *   passkey → signed in → free taps work at once (the hub pays) → the node starts → the treasury
 *   funds the viewer's channel → the viewer sets a spending limit → taps they pay for.
 */
import { nodePubkeyOf, publicKeyOf, signAuth, signNodeProof, toHex as keyHex } from "@crowdcue/keys";
import { type ChatPlatform, type ElsewhereChannel, type ElsewhereClosed, type GoalView, type LinkCode, type LinkStatus, type RealMoneyCaps, type StreamerInfo, type ViewerAccount, type ViewerNodeConfig, WATCHTOWER_URL_PLACEHOLDER } from "@crowdcue/protocol";
import {
  type GoalLogCheck,
  type KeyValueStore,
  type OpenStep,
  type RelayClient,
  RelayError,
  RelaySession,
  type TapRecord,
  Viewer,
  type ChannelAsset,
  channelAssetOf,
  inChannelAsset,
  checkGoalLog,
  hasSavedFundedOpen,
  hubChannel,
  hubFee,
  openFundedChannel,
  openHubChannel,
} from "@crowdcue/viewer";
import type { Environment } from "./env.js";
import { NodeError, type NodeHandle, type NodeProblem, type StartNodeOptions, type TabLink } from "./node.js";
import { type KeySource, type KeyVault, VaultError, type VaultProblem, type WalletKeys } from "./vault.js";
import { type AnyScript, type DevKeys, type LockScript, addressOf, lockFromAddress, lockOf } from "./wallet.js";

export type Stage =
  /** Asking the relay about this streamer and this deployment. */
  | "loading"
  | "not_found"
  /** Waiting for the viewer to unlock (or make) their wallet: a passkey needs a click. */
  | "signin"
  /** The viewer's node is starting. */
  | "starting"
  /** The wallet can't run here; `problem` says why. */
  | "blocked"
  /** The node runs but has no channel to the hub, and the treasury isn't funding one. */
  | "setup"
  /** The channel is on its way. */
  | "opening"
  | "ready";

export type ProblemKind = NodeProblem | "config" | "keys_changed" | "no_wallet" | "moved_tab";

/**
 * Money from a channel on another device that this page asked the hub to close, on its way to the
 * wallet's address: how it was closed, how much (the balance and the deposit), and what the address
 * would hold without it. It has arrived when the address holds that much more.
 */
export interface Returning {
  channelId: string;
  how: ElsewhereClosed["how"];
  /** What comes back, and what the address held before it: in CKB, or in the streamer's token for a channel in one. */
  amount: bigint;
  base: bigint;
  in?: "ckb" | "token";
}

/**
 * Which of `list` (in the order asked for) have reached an address now holding `now`, that held `prev`
 * at the last look: money spent from it meanwhile lowers each one's base, and each arrival counts as
 * held before the rest.
 */
function arrivals(list: Returning[], now: bigint | null, prev: bigint | null, slack: bigint): { left: Returning[]; changed: boolean } {
  if (!list.length || now === null) return { left: list, changed: false };
  const spent = prev !== null && now < prev ? prev - now : 0n;
  const all = list.map((r) => (spent ? { ...r, base: r.base - spent } : r));
  const arrived = new Set<Returning>();
  let left = now;
  for (const r of all) {
    if (left + slack >= r.base + r.amount) {
      arrived.add(r);
      left -= r.amount;
    }
  }
  const got = [...arrived].reduce((n, r) => n + r.amount, 0n);
  return { left: all.filter((r) => !arrived.has(r)).map((r) => (got ? { ...r, base: r.base + got } : r)), changed: spent > 0n || arrived.size > 0 };
}

export interface PayState {
  stage: Stage;
  slug: string;
  /** Null until the relay has something to show for this streamer. */
  info: StreamerInfo | null;
  /** The relay can't be reached right now. What is on screen may be stale. */
  offline: boolean;
  /** The relay names a different node for this streamer than the one this browser saw first. Paid taps are off until the viewer decides. */
  keyChanged: { known: string; offered: string } | null;
  /** `taking`: asking the tab that runs the wallet to let go of it (takeOver). */
  problem: { kind: ProblemKind; message: string; taking?: boolean } | null;
  chain: ViewerNodeConfig["chain"] | null;
  nodePubkey: string | null;
  keys: {
    /** Where this page's keys came from; null until unlocked. */
    source: KeySource | null;
    /** This browser has unlocked a passkey before. */
    known: boolean;
    /** Passkeys can work here: WebAuthn, on a domain name. */
    passkeys: boolean;
    /** The browser says it supports PRF; null when it doesn't say. */
    prf: boolean | null;
    /** A wallet kept in this browser may be made here (test chains only). */
    device: boolean;
    unlocking: boolean;
    error: string | null;
    /** Why the last unlock failed, for the screen to choose what to offer next. */
    failure: VaultProblem | null;
  };
  /** The wallet's L1 address and what it holds there (null: not known yet). Empty until unlocked. */
  /** `token`: what the address holds of the streamer's token, when they price in one (null: not known yet, or CKB). */
  wallet: { address: string; l1: bigint | null; fresh: boolean; token?: bigint | null };
  /** What the relay will do for this viewer: free taps, a funded channel. Null before sign-in, or if it failed. */
  account: ViewerAccount | null;
  /**
   * This wallet's channels on its other devices (a passkey that syncs), which the hub can close so
   * the money comes back to this wallet's address. `returning`: closes asked for from this page
   * whose money hasn't reached the address yet.
   */
  elsewhere: { channels: ElsewhereChannel[]; force: boolean; returning: Returning[]; busy: string | null; error: string | null } | null;
  /** `id` and `fundingTx`: the channel's id on the node, and the transaction that opened it, for the details sheet. */
  channel: { balance: bigint; held: bigint; id?: string; fundingTx?: string } | null;
  /** `funded`: the treasury pays for this channel. `expectedMs`: how long an opening usually takes here. */
  opening: { step: OpenStep; startedAt: number; error: string | null; funded: boolean; expectedMs: number | null } | null;
  /** A withdrawal: the channel is closing and its balance is on the way to `to` (or the wallet's own address). */
  closing: { startedAt: number; error: string | null; to: string | null } | null;
  /** This page load's taps, newest first. */
  taps: TapRecord[];
  /** Charged since the page loaded: prices plus fees of the viewer's own taps that fired. */
  spent: bigint;
  /** Free taps this page started that haven't ended. */
  freeInFlight: number;
  /** Locked in pledges whose goals haven't ended, fees included: charged only if they hit. Part of `channel.held`. */
  heldInGoals: bigint;
  /** Ended goals' public records, checked in this browser: by goal id. */
  goalChecks: Record<string, { state: "checking" } | { state: "unavailable"; message: string } | ({ state: "checked"; url: string; proofUrl: string } & GoalLogCheck)>;
  /**
   * The viewer's spending limit for this channel, and what fired taps have cost under it. Null
   * until approved: taps the viewer pays for are off until then. Kept in this browser.
   */
  budget: { limit: bigint; spent: bigint } | null;
  /** Whether the browser promised to keep this site's storage; `webkit` browsers delete it after 7 idle days. */
  storage: { persisted: boolean | null; webkit: boolean };
  env: Environment | null;
  /**
   * The node's link to the operator's watchtower W, through the watch proxy. While it is in doubt,
   * paid taps and pledges wait: a channel update W never hears of can't be defended after a force-close.
   *  - none: wallets on this chain don't use one
   *  - checking: before the node starts, until the proxy answers
   *  - ok: the node's socket to the proxy is up
   *  - offline: the proxy can't be reached
   *  - reconnecting: the socket is gone; the node is being started again to make a new one
   */
  protection: "none" | "checking" | "ok" | "offline" | "reconnecting";
  /**
   * The node's link to the hub, as this page wants it (fnn #1791). A channel update that goes
   * unanswered for 30 s force-closes the channel, and a hidden tab's node can be frozen mid-update.
   * So while the page is hidden the node leaves the hub cleanly, after any tap in flight has ended,
   * and the hub holds its updates until the page is back.
   *  - connected: as usual
   *  - away: the page is hidden; the node has left the hub
   *  - reconnecting: the page is back; the node is dialling the hub
   */
  hubLink: "connected" | "away" | "reconnecting";
  /**
   * The viewer's chat name for this streamer: null until they are signed in and the streamer's chat
   * bot listens.
   *  - unlinked: taps show on stream as "a viewer"
   *  - code: type `command` in the streamer's chat before `expiresAt`
   *  - linked: taps show `name` (the platform is for the viewer's eyes only)
   */
  chatName: { state: "unlinked"; error?: string } | { state: "code"; command: string; expiresAt: number } | { state: "linked"; name: string; platform: ChatPlatform; error?: string } | null;
  /**
   * On a hub that carries real money (info.hub.realMoney): the viewer has said they are 18 or over, an
   * adult where they live, and not in a country it isn't offered in, and seen its caps. Until then no
   * money goes in or out of their wallet from this page. Kept in this browser.
   */
  realMoneyAgreed: boolean;
}

/** A token's type script, as fnn and the viewer library name it. */
type ChannelScript = Exclude<ChannelAsset, null | undefined>;
type Vault = Pick<KeyVault, "stored" | "hasPasskey" | "canUsePasskeys" | "prfSupport" | "unlockPasskey" | "makeDeviceWallet"> & Partial<Pick<KeyVault, "forgetPasskey">>;

export interface SessionDeps {
  slug: string;
  relay: RelayClient;
  store: KeyValueStore;
  /** Keys known up front (a test's, or a page that has them already). Skips the vault. */
  keys?: DevKeys | WalletKeys;
  vault?: Vault;
  startNode(o: StartNodeOptions): Promise<NodeHandle>;
  l1Balance(ckbRpcUrl: string, lock: LockScript): Promise<bigint>;
  /** What `lock` holds of a token (the sum of its xUDT cells' amounts), for streamers who price in one. */
  l1Token?(ckbRpcUrl: string, lock: LockScript, type: ChannelScript): Promise<bigint>;
  /** Asks the browser to keep this site's storage. */
  persistStorage?: () => Promise<boolean | null>;
  env?: Environment;
  onChange?: (state: PayState) => void;
  now?: () => number;
  /** How often the streamer's state is fetched. */
  pollMs?: number;
  /** Replaces the waits inside the viewer's payment and channel loops (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Reads the watch proxy's view of this node's link (ViewerAccount.watchtower.health). */
  health?: (url: string) => Promise<WatchHealth>;
  /** How often the link to the watchtower is checked once the node runs. */
  protectionCheckMs?: number;
  /** How often the wallet's L1 balance is read while it matters (default 3 s). */
  l1PollMs?: number;
  /** How often the wallet's channels on other devices are read again while money from one is on its way. */
  elsewhereCheckMs?: number;
  /** Whether the page is on screen, and when that changes (document.visibilityState, pagehide). */
  visibility?: PageVisibility;
  /** How long a page that was just hidden waits for a tap in flight before leaving the hub anyway. */
  awayGraceMs?: number;
  /** How often a visible page tells the relay it is still there. */
  presenceMs?: number;
  /** Back on screen: how often the hub is dialled until it answers. */
  redialMs?: number;
  /** How often the node's link to the hub is checked while the page wants it. */
  linkCheckMs?: number;
  /** How often the page asks whether a claim code was typed in chat yet. */
  chatCheckMs?: number;
  /** Moving the wallet between this browser's tabs (node.ts browserTabLink). Left out: a second tab can only say so. */
  tabs?: TabLink;
  /** Loads the page again: after another tab let go of the wallet, this one starts it. */
  reload?: () => void;
}

/** A tab asked to give up the wallet waits this long for a payment it is sending. */
const HANDOVER_WAIT_MS = 8000;

/** The page's visibility. "gone": the page is being unloaded or put in the back-forward cache. */
export interface PageVisibility {
  hidden(): boolean;
  onChange(fn: (v: "hidden" | "visible" | "gone") => void): () => void;
}

export interface WatchHealth {
  /** Changes when the proxy restarts: every socket from before is gone. */
  bootId: string;
  /** This node has a socket to the proxy now. */
  connected: boolean;
}

const fetchHealth = async (url: string): Promise<WatchHealth> => {
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`the watch proxy answered ${res.status}`);
  const body = (await res.json()) as { bootId?: unknown; connected?: unknown };
  if (typeof body.bootId !== "string") throw new Error("the watch proxy's answer has no bootId");
  return { bootId: body.bootId, connected: body.connected === true };
};
/** Once the node runs: how often its link to the watchtower is checked. */
/** The transaction that opened a channel, from fnn's outpoint: a 0x string (hash then index) or an object. */
function fundingTxOf(op: unknown): string | null {
  if (typeof op === "string") return /^0x[0-9a-f]{64}/i.test(op) ? op.slice(0, 66) : null;
  if (op && typeof op === "object" && typeof (op as { tx_hash?: unknown }).tx_hash === "string") return (op as { tx_hash: string }).tx_hash;
  return null;
}

const PROTECTION_CHECK_MS = 10_000;
/** While the watch proxy can't be reached: how often to try again. */
const PROTECTION_RETRY_MS = 3_000;
/**
 * One unanswered check while the link was fine is asked again this soon, before the page says the
 * proxy can't be reached. A single slow answer (seen: 7.7 s, once in 40, over a home connection) is
 * no risk to the money, which a dispute protects for hours, and isn't worth pausing paid taps for.
 */
const PROTECTION_BLIP_RETRY_MS = 1_500;
/**
 * A page just hidden waits this long for a tap in flight to end before leaving the hub. Browsers
 * keep a hidden page's timers running for at least this long; leaving mid-update is what #1791
 * force-closes on.
 */
const AWAY_GRACE_MS = 5_000;
/** A visible page tells the relay it is there this often; the hub drops nodes it hasn't heard of for 30 s. */
const PRESENCE_MS = 10_000;
/** Back on screen: how often to dial the hub until it answers. */
const REDIAL_MS = 3_000;
/** How often the node's link to the hub is checked while the page wants it. */
const LINK_CHECK_MS = 5_000;

/** A CKB channel keeps this much of the funding aside as a deposit; it comes back when the channel closes (spike 2). */
export const CHANNEL_DEPOSIT = 100n * 100_000_000n;
/** The least a channel is opened with: the deposit plus something to spend. */
export const MIN_FUNDING = CHANNEL_DEPOSIT + 20n * 100_000_000n;
/** Waits between looks at the channel after a tap ended, until the node shows the tap's effect (about 3 s in all). */
const CATCH_UP_MS = [100, 200, 400, 800, 1600];
/**
 * The most one channel is opened with. A wallet in a browser holds what a viewer spends on a stream
 * or two, not their savings: if the browser's storage is lost while a channel is open, the money in
 * it waits for the watchtower. The rest stays on the address, and another channel can be opened later.
 */
export const MAX_FUNDING = 2_000n * 100_000_000n;
/** The same for a channel in a token: this many whole units ($100 in test dollars). */
export const MAX_TOKEN_UNITS = 100n;
/**
 * Left on L1 when a channel opens from the wallet's own CKB: a change cell (61 CKB, the least a cell
 * with the wallet's lock holds) and the fee. With less left, the funding transaction can't be built
 * and the open stalls at "opening" (a wallet of 300 CKB opening 299, 17 Dec 2026).
 */
export const L1_RESERVE = 62n * 100_000_000n;
/** A channel in a token holds this much of the viewer's CKB besides the token, returned at withdrawal (spike 12). */
export const UDT_CHANNEL_DEPOSIT = 181n * 100_000_000n;
/**
 * The CKB a wallet needs to open a channel in a token: the deposit, a cell for the token it keeps
 * (about 143 CKB), a change cell (61) and the fee.
 */
export const UDT_OPEN_CKB = 400n * 100_000_000n;
const BUDGET_KEY = "crowdcue.budget.v1";
/** The viewer agreed to a real-money hub's terms in this browser (a relay is one origin, so one hub). */
const REAL_MONEY_KEY = "crowdcue.realMoney.v1";
const readItem = (store: KeyValueStore, key: string): string | null => {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
};
/** How long a page waits before trying a failed sign-in again (paid taps don't need one meanwhile). */
const SIGN_IN_RETRY_MS = 15_000;
/** How often to look again while money from another device's channel is on its way here. */
const ELSEWHERE_RECHECK_MS = 5000;
/** What a close and W's sweep may take from money on its way back in fees, at most: more than they ever do. */
const RETURN_SLACK = 100_000_000n;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function unlockText(e: unknown): string {
  if (e instanceof VaultError) {
    if (e.problem === "cancelled") return "The passkey prompt closed before it finished. Try again when you're ready.";
    if (e.problem === "no_prf") return "This passkey can't hold a wallet (it has no PRF support). Try another browser or device, or a password manager that supports it.";
    if (e.problem === "unsupported") return "Passkeys don't work in this browser on this address.";
  }
  return `Your wallet didn't unlock: ${errorText(e)}`;
}

function fundingText(e: unknown): string {
  if (e instanceof RelayError) {
    switch (e.api.error) {
      case "funding_used":
        return "Crowdcue funded a channel for this wallet before. To open another, bring your own CKB.";
      case "funding_limit":
        return "Crowdcue has set up as many wallets as it can for now. Try again tomorrow, or bring your own CKB.";
      case "busy":
        return "Everyone is setting up at once. Try again in a minute.";
      case "funding_refused":
        return `Crowdcue didn't fund this channel${e.api.message ? `: ${e.api.message}` : "."}`;
      case "keys_changed":
        return "Your passkey gave different keys than before.";
    }
    if (e.status === 0) return "Crowdcue can't be reached right now. Nothing was spent.";
  }
  return errorText(e);
}

export class PaySession {
  state: PayState;
  private viewer: Viewer | null = null;
  private node: NodeHandle | null = null;
  private nodeConfig: ViewerNodeConfig | null = null;
  /** What the node was started with, to start it again with a new socket to the watchtower. */
  private nodeStart: { keys: WalletKeys; dbPrefix: string } | null = null;
  /** Checks of the watch proxy in a row that got no answer while the link was fine (0 or 1). */
  private protectionMisses = 0;
  /** The watch proxy's boot the node's socket was made with. */
  private watchBoot: string | null = null;
  private restartingNode = false;
  /** Listening for another tab asking for the wallet; and handing it over now. */
  private unlistenTabs: (() => void) | null = null;
  private handingOver = false;
  /** The page is hidden: the node should be away from the hub. */
  private wantAway = false;
  private returning = false;
  private unwatchVisibility: (() => void) | null = null;
  private relaySession: RelaySession | null = null;
  private lock: LockScript | null = null;
  private keysDecided = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  private openingNow = false;
  /** Which claim code the page is watching for: a newer code ends the older watch. */
  private chatWatch = 0;
  private catchingUp = false;
  /** The treasury's funding failed on this page; the viewer retries by hand rather than in a loop. */
  private fundingFailed = false;
  /** A channel this page opened with the viewer's own CKB: the limit is what they chose to bring. */
  private autoBudget: bigint | null = null;
  /** This page funded the channel through the relay: its limit is the viewer's to choose, whatever the keys. */
  private fundedHere = false;
  private readonly listeners = new Set<(state: PayState) => void>();

  constructor(private readonly d: SessionDeps) {
    this.state = {
      stage: "loading",
      slug: d.slug,
      info: null,
      offline: false,
      keyChanged: null,
      problem: null,
      chain: null,
      nodePubkey: null,
      keys: { source: null, known: false, passkeys: false, prf: null, device: false, unlocking: false, error: null, failure: null },
      wallet: { address: "", l1: null, fresh: false },
      account: null,
      elsewhere: null,
      channel: null,
      opening: null,
      closing: null,
      taps: [],
      spent: 0n,
      freeInFlight: 0,
      heldInGoals: 0n,
      goalChecks: {},
      budget: null,
      storage: { persisted: null, webkit: !!d.env?.webkit },
      env: d.env ?? null,
      protection: "none",
      hubLink: "connected",
      chatName: null,
      realMoneyAgreed: readItem(d.store, REAL_MONEY_KEY) === "1",
    };
  }

  /** The hub's real-money caps, or null on a hub without them (any test hub). */
  realMoney(): RealMoneyCaps | null {
    return this.state.info?.hub.realMoney ?? null;
  }

  /** The viewer agrees to a real-money hub's terms (see PayState.realMoneyAgreed). */
  agreeRealMoney(): void {
    try {
      this.d.store.setItem(REAL_MONEY_KEY, "1");
    } catch {
      // Storage refused: agreed for this page load only.
    }
    this.set({ realMoneyAgreed: true });
  }

  private needsAgreement(): boolean {
    return !!this.realMoney() && !this.state.realMoneyAgreed;
  }

  /** The most one channel may be opened with: MAX_FUNDING, or the hub's real-money cap if lower. */
  private channelCap(): bigint {
    const rm = this.realMoney();
    const cap = rm ? BigInt(rm.maxChannel) : MAX_FUNDING;
    return cap < MAX_FUNDING ? cap : MAX_FUNDING;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private set(patch: Partial<PayState>): void {
    this.state = { ...this.state, ...patch };
    this.d.onChange?.(this.state);
    for (const fn of this.listeners) fn(this.state);
  }

  /** Calls `fn` after every change. Returns the way to stop. */
  subscribe(fn: (state: PayState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private later(ms: number, fn: () => void | Promise<void>): void {
    if (this.stopped) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.stopped) void fn();
    }, ms);
    this.timers.add(t);
  }

  // ---- Start ------------------------------------------------------------------------------------

  /** Begins following the streamer and gets the wallet going. Returns once both have had their first answer. */
  async start(): Promise<void> {
    this.unwatchVisibility = this.d.visibility?.onChange((v) => this.onVisibility(v)) ?? null;
    this.wantAway = !!this.d.visibility?.hidden();
    await Promise.all([this.pollStreamer(), this.boot()]);
  }

  stop(): void {
    this.unlistenTabs?.();
    this.unlistenTabs = null;
    this.unwatchVisibility?.();
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** The streamer's page data, every `pollMs`. It decides what can be tapped, so it is never cached for long. */
  private async pollStreamer(): Promise<void> {
    try {
      const info = await this.d.relay.streamer(this.d.slug);
      this.gotInfo(info);
    } catch (e) {
      if (e instanceof RelayError && e.status === 404) {
        this.set({ stage: "not_found", info: null });
        return; // a slug doesn't appear later; a reload is the way back
      }
      // 503 before the streamer's agent has ever connected: the relay is there, the streamer isn't.
      const relayUp = e instanceof RelayError && e.status !== 0;
      this.set({ offline: !relayUp });
      if (this.state.stage === "loading" && relayUp) this.settle();
    }
    this.later(this.d.pollMs ?? 2000, () => this.pollStreamer());
  }

  private gotInfo(info: StreamerInfo): void {
    const pin = this.viewer ? this.viewer.pin(info) : null;
    this.set({
      info,
      offline: false,
      keyChanged: pin?.status === "changed" ? { known: pin.key, offered: pin.offered } : null,
    });
    if (this.state.stage === "loading") this.settle();
    if (info.chatNames && this.state.account && this.state.chatName === null) void this.refreshChatName();
    if (!info.chatNames && this.state.chatName !== null) this.set({ chatName: null });
    // A goal this viewer pledged to has ended and their pledges with it: check its public record.
    for (const g of info.goals) if (g.phase === "ended" && !this.state.goalChecks[g.id] && this.myPledges(g.id).length && this.myPledges(g.id).every((p) => p.endedAt !== undefined)) void this.checkGoal(g.id);
  }

  /** Leaves "loading" for whatever the wallet has reached. */
  private settle(): void {
    if (this.state.stage !== "loading") return;
    if (this.state.problem) this.set({ stage: "blocked" });
    else if (!this.keysDecided) this.set({ stage: "starting" });
    else if (!this.state.keys.source) this.set({ stage: "signin" });
    else if (!this.node) this.set({ stage: "starting" });
    else void this.checkChannel();
  }

  /** Learns the chain, then either uses keys this browser holds or waits for the viewer to unlock. */
  private async boot(): Promise<void> {
    try {
      this.nodeConfig = await this.retry(() => this.d.relay.nodeConfig(), (e) => e instanceof RelayError && e.status === 404);
    } catch (e) {
      return this.block("config", e instanceof RelayError && e.status === 404 ? "This Crowdcue relay isn't set up for browser wallets." : errorText(e));
    }
    const chain = this.nodeConfig.chain;
    const vault = this.d.vault;
    const given = this.d.keys ? ({ source: "device", ...this.d.keys } as WalletKeys) : null;
    // A wallet kept in the browser is never made, or used, on mainnet: there it is passkeys only.
    const stored = given ?? (chain !== "mainnet" ? (vault?.stored() ?? null) : null);
    const prf = stored || !vault ? null : await vault.prfSupport();
    this.set({ chain, keys: { ...this.state.keys, known: !!vault?.hasPasskey(), passkeys: !!vault?.canUsePasskeys(), prf, device: chain !== "mainnet" } });
    if (stored) return this.useKeys(stored);
    this.keysDecided = true;
    if (!vault) return this.block("no_wallet", "This page has no way to hold a wallet here.");
    if (this.state.stage === "starting") this.set({ stage: "signin" });
  }

  /** Keeps trying a relay call while the relay is unreachable; gives up at once on `fatal` errors. */
  private async retry<T>(fn: () => Promise<T>, fatal: (e: unknown) => boolean): Promise<T> {
    for (let wait = 500; ; wait = Math.min(wait * 2, 5000)) {
      try {
        return await fn();
      } catch (e) {
        if (fatal(e) || this.stopped) throw e;
        await new Promise<void>((r) => this.later(wait, r));
      }
    }
  }

  private block(kind: ProblemKind, message: string): void {
    this.set({ problem: { kind, message }, ...(this.state.stage === "loading" ? {} : { stage: "blocked" as const }) });
  }

  // ---- Keys and sign-in -------------------------------------------------------------------------

  /**
   * The viewer unlocks their wallet with a passkey (`create` makes one). Must run from a click.
   * Resolves true once signed in, so a free tap can follow straight away.
   */
  async unlock(mode: "create" | "existing"): Promise<boolean> {
    const vault = this.d.vault;
    if (this.state.stage !== "signin" || this.state.keys.unlocking || !vault) return false;
    this.set({ keys: { ...this.state.keys, unlocking: true, error: null, failure: null } });
    let keys: WalletKeys;
    try {
      keys = await vault.unlockPasskey(mode);
    } catch (e) {
      this.set({ keys: { ...this.state.keys, unlocking: false, error: unlockText(e), failure: e instanceof VaultError ? e.problem : "failed" } });
      return false;
    }
    await this.useKeys(keys);
    return this.state.problem === null;
  }

  /**
   * After `keys_changed`: back to sign-in, with this passkey forgotten, so the viewer can choose
   * the one they used first (a browser can hold several) or make a new wallet. Nothing was started
   * with the keys the relay refused: sign-in comes before the node.
   */
  chooseAnotherPasskey(): void {
    if (this.state.problem?.kind !== "keys_changed") return;
    this.d.vault?.forgetPasskey?.();
    this.relaySession = null;
    this.lock = null;
    this.viewer = null;
    this.keysDecided = false;
    this.set({
      stage: "signin",
      problem: null,
      nodePubkey: null,
      account: null,
      elsewhere: null,
      budget: null,
      wallet: { address: "", l1: null, fresh: false },
      keys: {
        ...this.state.keys,
        source: null,
        known: false,
        unlocking: false,
        error: "That passkey gave different keys than the first time it was used here. Choose the passkey you used first, or make a new wallet.",
        failure: null,
      },
    });
  }

  /** A wallet kept in this browser instead of a passkey (test chains, and browsers without PRF). */
  async useBrowserWallet(): Promise<boolean> {
    const vault = this.d.vault;
    if (this.state.stage !== "signin" || !this.state.keys.device || !vault || this.state.chain === "mainnet") return false;
    await this.useKeys(vault.makeDeviceWallet());
    return this.state.problem === null;
  }

  private async useKeys(keys: WalletKeys): Promise<void> {
    if (!this.nodeConfig) return;
    this.keysDecided = true;
    const chain = this.nodeConfig.chain;
    this.lock = lockOf(keys.ckbKey);
    const nodePubkey = nodePubkeyOf(keys.fiberKey);
    this.viewer = new Viewer({ relay: this.d.relay, store: this.d.store, ...(this.d.sleep ? { sleep: this.d.sleep } : {}) });
    this.set({
      // `known`: a passkey made just now is one this browser knows from here on.
      keys: { ...this.state.keys, source: keys.source, known: this.d.vault?.hasPasskey() ?? this.state.keys.known, unlocking: false, error: null, failure: null },
      nodePubkey,
      wallet: { address: addressOf(this.lock, chain), l1: null, fresh: keys.fresh },
      budget: this.readBudget(nodePubkey),
      heldInGoals: this.state.info ? this.viewer.receipts.heldInGoals(this.state.info.asset.symbol) : 0n,
      ...(this.state.stage === "signin" ? { stage: "starting" as const } : {}),
    });
    // The pin can only be checked now that there is somewhere to keep it.
    if (this.state.info) this.gotInfo(this.state.info);
    // Free taps an earlier visit left unfinished: the relay knows how they ended.
    if (this.viewer.receipts.pendingSponsored().length) void this.viewer.resumeFree((tap) => this.sawTap(tap));

    this.relaySession = new RelaySession(
      this.d.relay,
      {
        ckbPubkey: keyHex(publicKeyOf(keys.ckbKey)),
        nodePubkey,
        ...(keys.credential ? { credential: keys.credential } : {}),
        sign: (c) => signAuth(keys.ckbKey, c),
        // This node is one of the viewer's devices: its channel can then be closed from another.
        signNode: (p) => signNodeProof(keys.fiberKey, p),
      },
      { ...(this.d.now ? { now: this.d.now } : {}), onAccount: (account) => this.gotAccount(account) },
    );
    // Signed in before the node starts: a passkey that now gives other keys must stop here, before
    // anything is funded for keys the viewer can't get back.
    if (!(await this.signIn())) return;
    if (this.stopped) return;
    void this.startWalletNode(keys, chain);
    void this.checkElsewhere();
  }

  // ---- This wallet on another device -------------------------------------------------------------

  /** Asks the relay for this wallet's channels on its other devices. An older relay has none to say. */
  private elsewhereTimer = false;

  private async checkElsewhere(): Promise<void> {
    if (!this.relaySession || !this.state.account) return;
    try {
      const e = await this.relaySession.elsewhere();
      if (this.stopped) return;
      const cur = this.state.elsewhere;
      // Only channels in this streamer's currency: one in another can't carry these taps, and its amounts are in another unit.
      const asset = this.channelAsset();
      const channels = e.channels.filter((c) => inChannelAsset({ funding_udt_type_script: c.udt as never }, asset));
      this.set({ elsewhere: { channels, force: e.force, returning: cur?.returning ?? [], busy: null, error: cur?.error ?? null } });
    } catch {
      /* nothing to show */
    }
    // Money on its way back: look again until its channel is gone from the list, so the note goes
    // when the money is here.
    const e = this.state.elsewhere;
    if (!this.elsewhereTimer && e?.channels.some((c) => c.state === "closing" || e.returning.some((r) => r.channelId === c.channelId))) {
      this.elsewhereTimer = true;
      this.later(this.d.elsewhereCheckMs ?? ELSEWHERE_RECHECK_MS, () => {
        this.elsewhereTimer = false;
        return this.checkElsewhere();
      });
    }
  }

  /**
   * "Bring it here": the hub closes this wallet's channel on another device. Its balance and deposit
   * go to this wallet's own address, where this page then sees them and can open a channel here.
   */
  async bringHere(channelId: string): Promise<void> {
    const e = this.state.elsewhere;
    const c = e?.channels.find((x) => x.channelId === channelId);
    if (!e || !c || e.busy || !this.relaySession) return;
    this.set({ elsewhere: { ...e, busy: channelId, error: null } });
    // What the address holds now, before any of this money can reach it. A channel in a token is watched for by its tokens.
    const inToken = !!c.udt;
    const base = (inToken ? this.state.wallet.token : this.state.wallet.l1) ?? 0n;
    try {
      const r = await this.relaySession.closeElsewhere(channelId);
      const cur = this.state.elsewhere ?? e;
      const coming: Returning = inToken ? { channelId, how: r.how, amount: BigInt(c.balance), base, in: "token" } : { channelId, how: r.how, amount: BigInt(c.balance) + CHANNEL_DEPOSIT, base };
      this.set({ elsewhere: { ...cur, busy: null, returning: [...cur.returning.filter((x) => x.channelId !== channelId), coming] } });
      // It may have arrived while the hub was answering.
      this.sawL1(null);
      void this.pollL1();
      await this.checkElsewhere();
    } catch (err) {
      const cur = this.state.elsewhere ?? e;
      this.set({ elsewhere: { ...cur, busy: null, error: err instanceof RelayError ? (err.api.message ?? fundingText(err)) : errorText(err) } });
    }
  }

  /** Resolves false if the page must stop. Any other failure leaves the page working without a session. */
  private async signIn(): Promise<boolean> {
    try {
      await this.relaySession!.signIn();
      return true;
    } catch (e) {
      if (e instanceof RelayError && e.api.error === "keys_changed") {
        this.block(
          "keys_changed",
          "This passkey gave different keys than the first time you used it here. That happens when a passkey is copied without its secret part. Use the device or password manager where you first made it.",
        );
        return false;
      }
      // An older relay, or one that can't be reached right now: taps the viewer pays for don't need a session.
      this.later(SIGN_IN_RETRY_MS, async () => {
        if (!this.state.account && this.relaySession && !this.state.problem) await this.signIn();
      });
      return true;
    }
  }

  private gotAccount(account: ViewerAccount): void {
    const first = !this.state.account;
    this.set({ account });
    if (first && this.state.info?.chatNames) void this.refreshChatName();
    // A session that arrived late (the relay was down at first) can still fund the channel.
    if (this.state.stage === "setup" && !this.openingNow && this.fundable()) void this.runFunded();
  }

  private async startWalletNode(keys: WalletKeys, chain: ViewerNodeConfig["chain"]): Promise<void> {
    void this.pollL1();
    // A passkey wallet's node has a database of its own: another passkey in this browser is another node.
    const dbPrefix = keys.source === "device" ? `/crowdcue-${chain}` : `/crowdcue-${chain}-${this.state.nodePubkey!.slice(2, 18)}`;
    this.nodeStart = { keys, dbPrefix };
    const watched = this.usesWatchtower();
    // A node whose channels W must watch doesn't start until the way to W is there.
    if (watched && !(await this.waitForWatchtower())) return;
    try {
      this.node = await this.d.startNode({ node: this.configWithWatchtower()!, fiberKey: keys.fiberKey, ckbKey: keys.ckbKey, dbPrefix });
    } catch (e) {
      return this.block(e instanceof NodeError ? e.problem : "start_failed", errorText(e));
    }
    this.viewer!.attach(this.node.rpc);
    this.set({ nodePubkey: this.node.pubkey });
    this.unlistenTabs = this.d.tabs?.listen(dbPrefix, () => void this.handOver()) ?? null;
    if (watched) void this.checkProtection();
    // Opened in a background tab: no need to stay with the hub until someone looks.
    if (this.wantAway) void this.goAway(false);
    else void this.reportPresence();
    this.watchHubLink();
    if (this.state.stage === "starting") await this.checkChannel();
  }

  // ---- Another tab -------------------------------------------------------------------------------

  /**
   * Another tab of this browser asked for the wallet. A payment this tab is sending finishes first
   * (up to HANDOVER_WAIT_MS); one already held at the streamer's is the other tab's node's to see
   * through, from the same database. Then the node stops, the lock goes, and this page says where
   * the wallet went.
   */
  private async handOver(): Promise<void> {
    const node = this.node;
    if (!node || this.handingOver) return;
    this.handingOver = true;
    const until = this.now() + HANDOVER_WAIT_MS;
    while (this.state.taps.some((t) => t.phase === "requesting" || t.phase === "paying") && this.now() < until) await new Promise((r) => setTimeout(r, 200));
    this.node = null;
    this.stop();
    await (node.handOver ?? node.stop)().catch(() => undefined);
    this.block("moved_tab", "You opened your wallet in another tab of this browser, so it runs there now: your balance, taps and goals are all there.");
  }

  /** This page can ask another tab for the wallet (it knows which one, and how to ask). */
  canTakeOver(): boolean {
    return !!this.nodeStart && !!this.d.tabs;
  }

  /**
   * "Use it in this tab": asks the tab that runs the wallet to let go of it, then loads this page
   * again, which starts it here.
   */
  async takeOver(): Promise<boolean> {
    const prefix = this.nodeStart?.dbPrefix;
    const p = this.state.problem;
    if (!prefix || !this.d.tabs || !p || p.taking) return false;
    this.set({ problem: { ...p, taking: true } });
    const ok = await this.d.tabs.take(prefix);
    if (ok) {
      this.d.reload?.();
      return true;
    }
    this.set({ problem: { kind: p.kind, message: "The other tab didn't let go of your wallet. Close it, then reload this one." } });
    return false;
  }

  // ---- The link to the watchtower ---------------------------------------------------------------

  private usesWatchtower(): boolean {
    return !!this.nodeConfig?.config.includes(WATCHTOWER_URL_PLACEHOLDER);
  }

  /** The node's config with this viewer's watch-proxy URL in it; null without one. */
  private configWithWatchtower(): ViewerNodeConfig | null {
    const c = this.nodeConfig!;
    if (!this.usesWatchtower()) return c;
    const w = this.state.account?.watchtower;
    return w ? { ...c, config: c.config.replaceAll(WATCHTOWER_URL_PLACEHOLDER, w.url) } : null;
  }

  private health(url: string): Promise<WatchHealth> {
    return (this.d.health ?? fetchHealth)(url);
  }

  /** Before the first start: waits until the relay has given a watch-proxy URL and the proxy answers. False if the page stopped. */
  private async waitForWatchtower(): Promise<boolean> {
    this.set({ protection: "checking" });
    for (;;) {
      if (this.stopped) return false;
      const w = this.state.account?.watchtower;
      const h = w ? await this.health(w.health).catch(() => null) : null;
      if (h) {
        this.watchBoot = h.bootId;
        this.set({ protection: "checking" });
        return true;
      }
      this.set({ protection: "offline" });
      // Without a session there is no URL: sign in again (the relay may have been down).
      if (!this.state.account && this.relaySession && !this.state.problem) await this.relaySession.signIn().catch(() => undefined);
      await new Promise((r) => this.later(PROTECTION_RETRY_MS, () => r(undefined)));
    }
  }

  /**
   * While the node runs: is its socket to the proxy still there, from the same proxy boot? If the
   * proxy restarted or the socket dropped, fiber-js won't open a new one by itself (spike 3b), so
   * the node is started again, same keys and database. That also sends W the channel's current
   * state. Paid taps and pledges wait meanwhile.
   */
  private async checkProtection(): Promise<void> {
    if (this.stopped || !this.node || this.restartingNode) return;
    const w = this.state.account?.watchtower;
    const h = w ? await this.health(w.health).catch(() => null) : null;
    if (this.stopped) return;
    if (h && h.connected && h.bootId === this.watchBoot) {
      this.protectionMisses = 0;
      if (this.state.protection !== "ok") this.set({ protection: "ok" });
      return this.later(this.d.protectionCheckMs ?? PROTECTION_CHECK_MS, () => this.checkProtection());
    }
    if (!h) {
      // One miss while all was well: ask again soon, and say nothing yet.
      if (this.state.protection === "ok" && this.protectionMisses === 0) {
        this.protectionMisses = 1;
        return this.later(PROTECTION_BLIP_RETRY_MS, () => this.checkProtection());
      }
      // Can't be mended from here: wait for the proxy.
      if (this.state.protection !== "offline") this.set({ protection: "offline" });
      return this.later(PROTECTION_RETRY_MS, () => this.checkProtection());
    }
    this.protectionMisses = 0;
    // A node just started may not have its socket counted yet: one more look before restarting it.
    if (h.bootId === this.watchBoot && this.state.protection === "checking") {
      return this.later(500, async () => {
        if (this.state.protection === "checking") this.set({ protection: "reconnecting" });
        await this.checkProtection();
      });
    }
    await this.restartNode(h.bootId);
    this.later(1000, () => this.checkProtection());
  }

  private async restartNode(bootId: string): Promise<void> {
    if (!this.node || !this.nodeStart || this.restartingNode) return;
    this.restartingNode = true;
    this.set({ protection: "reconnecting" });
    try {
      await this.node.stop().catch(() => undefined);
      const { keys, dbPrefix } = this.nodeStart;
      this.node = await this.d.startNode({ node: this.configWithWatchtower()!, fiberKey: keys.fiberKey, ckbKey: keys.ckbKey, dbPrefix });
      this.viewer!.attach(this.node.rpc);
      this.watchBoot = bootId;
      this.set({ protection: "checking" });
      // A new node dials the hub by itself (it is the node's bootnode): leave again if nobody is looking.
      if (this.wantAway) {
        this.set({ hubLink: "connected" });
        void this.goAway(true);
      }
    } catch {
      // The next check tries again.
      this.set({ protection: "offline" });
    } finally {
      this.restartingNode = false;
    }
  }

  // ---- Away from the hub while hidden (#1791) ------------------------------------------------------

  private onVisibility(v: "hidden" | "visible" | "gone"): void {
    this.wantAway = v !== "visible";
    if (this.wantAway) return void this.goAway(v === "gone");
    void this.comeBack();
    void this.reportPresence();
  }

  private sleep(ms: number): Promise<void> {
    return this.d.sleep ? this.d.sleep(ms) : new Promise((r) => this.later(ms, () => r()));
  }

  /** A payment of the viewer's own, or a withdrawal, is between steps: leaving the hub now could leave an update unanswered. */
  private paymentInFlight(): boolean {
    if (this.state.closing?.error === null) return true;
    return this.state.taps.some((t) => !t.sponsored && (t.phase === "requesting" || t.phase === "paying" || (!t.goalId && t.phase === "held")));
  }

  /**
   * Leaves the hub cleanly. A pledge that is held can stay held: it has no update in flight, and the
   * hub keeps the goal's outcome for this channel until the node is back. `now`: the page is going
   * away, there is no time to wait for a tap.
   */
  private async goAway(now: boolean): Promise<void> {
    // An open in progress needs the hub, and has no update for #1791 to catch: it leaves when done.
    if (!this.node || this.state.hubLink === "away" || this.returning || this.openingNow) return;
    if (!now) {
      const until = this.now() + (this.d.awayGraceMs ?? AWAY_GRACE_MS);
      while (this.paymentInFlight() && this.now() < until && this.wantAway && !this.stopped) await this.sleep(100);
      if (!this.wantAway || this.stopped || this.openingNow) return;
    }
    const hub = this.state.info?.hub ?? this.relaySession?.hub;
    if (!hub || !this.node) return;
    await this.node.rpc.disconnectPeer(hub.pubkey).catch(() => undefined);
    // The node won't dial the hub again until asked to (fnn keeps a peer it was told to leave).
    this.set({ hubLink: "away" });
    // Only now: the relay has the hub drop pages that say they are away, and this one had a tap to finish.
    void this.reportPresence();
    if (!this.wantAway) void this.comeBack();
  }

  /** A channel open dials the hub by itself, whether or not the page is on screen. */
  private openDials(): void {
    if (this.state.hubLink === "away") this.set({ hubLink: "connected" });
  }

  /** Back on screen: dials the hub until it is a peer again. */
  private async comeBack(): Promise<void> {
    if (this.state.hubLink === "connected") return;
    await this.dialHub();
  }

  /**
   * Keeps the node with the hub while the page wants it there. When its connection drops, fiber-js
   * dials its bootnode once; if the hub is down at that moment (a restart), it never tries again
   * (drill restart-hub). So every LINK_CHECK_MS a node that should be with the hub and isn't, twice
   * in a row, dials it. Twice: the viewer's own reconnect that clears the router's memory of a
   * failed route (viewer.ts) takes under a second.
   */
  private linkMissed = 0;
  private watchHubLink(): void {
    this.later(this.d.linkCheckMs ?? LINK_CHECK_MS, async () => {
      const hub = this.state.info?.hub ?? this.relaySession?.hub;
      const wanted = this.node && hub && !this.wantAway && !this.returning && !this.openingNow && this.state.hubLink === "connected" && this.state.stage === "ready";
      const peers = wanted ? await this.node!.rpc.listPeers().catch(() => null) : null;
      if (peers && !peers.some((p) => p.pubkey === hub!.pubkey)) {
        if (++this.linkMissed >= 2) {
          this.linkMissed = 0;
          void this.dialHub();
        }
      } else this.linkMissed = 0;
      this.watchHubLink();
    });
  }

  /** Dials the hub until it is a peer. Paid taps wait for it. */
  private async dialHub(): Promise<void> {
    if (!this.node || this.returning) return;
    this.returning = true;
    this.set({ hubLink: "reconnecting" });
    try {
      let dialled = Number.NEGATIVE_INFINITY;
      while (!this.stopped && !this.wantAway && this.node) {
        const hub = this.state.info?.hub ?? this.relaySession?.hub;
        if (hub) {
          const peers = await this.node.rpc.listPeers().catch(() => []);
          if (peers.some((p) => p.pubkey === hub.pubkey)) break;
          if (this.now() - dialled >= (this.d.redialMs ?? REDIAL_MS)) {
            dialled = this.now();
            await this.node.rpc.connectPeer({ address: hub.address }).catch(() => undefined);
          }
        }
        await this.sleep(150);
      }
      if (this.stopped || this.wantAway) return;
      this.set({ hubLink: "connected" });
      void this.refreshChannel();
    } finally {
      this.returning = false;
      // Hidden again while dialling: leave again.
      if (this.wantAway && this.state.hubLink === "reconnecting") {
        this.set({ hubLink: "connected" });
        void this.goAway(false);
      }
    }
  }

  /**
   * Tells the relay whether this page is on screen, every PRESENCE_MS while it is. The hub drops a
   * node it hasn't heard from, before a goal it pledged to is settled, so that a page frozen in the
   * background can't sit on an unanswered update (#1791).
   */
  private presenceTimer = false;
  private async reportPresence(): Promise<void> {
    if (!this.relaySession || !this.node || this.stopped) return;
    await this.relaySession.presence(!this.wantAway).catch(() => undefined);
    if (this.presenceTimer || this.wantAway) return;
    this.presenceTimer = true;
    this.later(this.d.presenceMs ?? PRESENCE_MS, () => {
      this.presenceTimer = false;
      if (!this.wantAway) void this.reportPresence();
    });
  }

  /** What the wallet holds on L1. Polled while it matters: before and during the channel's opening. */
  private async pollL1(): Promise<void> {
    if (!this.nodeConfig || !this.lock) return;
    // A call while a loop runs starts a new one now, at the rhythm of now; the old one stops.
    const round = ++this.l1Round;
    await this.readL1();
    if (round !== this.l1Round) return;
    const watching = (this.state.stage !== "ready" && this.state.stage !== "not_found" && this.state.stage !== "blocked") || !!this.state.elsewhere?.returning.length;
    this.later(watching ? (this.d.l1PollMs ?? 3000) : 30_000, () => (round === this.l1Round ? this.pollL1() : undefined));
  }

  private l1Round = 0;

  private async readL1(): Promise<void> {
    if (!this.nodeConfig || !this.lock) return;
    const prev = this.state.wallet.l1;
    const prevToken = this.state.wallet.token ?? null;
    try {
      const l1 = await this.d.l1Balance(this.nodeConfig.ckbRpcUrl, this.lock);
      const udt = this.channelAsset();
      const token = udt && this.d.l1Token ? await this.d.l1Token(this.nodeConfig.ckbRpcUrl, this.lock, udt) : null;
      if (l1 !== prev || token !== (this.state.wallet.token ?? null)) this.set({ wallet: { ...this.state.wallet, l1, token } });
    } catch {
      // The CKB endpoint didn't answer; the last figure stays.
    }
    this.sawL1(prev, prevToken);
  }

  /**
   * The L1 balance was read: money from another device's channel that has reached the address
   * stops showing as on its way. Money spent from the address meanwhile (a channel opened here from
   * it) lowers what the address would hold without what's coming. With more than one on its way,
   * each rise is matched to one of them, in the order they were asked for, and what arrived counts
   * as held before the rest.
   */
  private sawL1(prev: bigint | null, prevToken: bigint | null = null): void {
    const e = this.state.elsewhere;
    if (!e?.returning.length) return;
    // CKB and a token are counted apart: a channel in a token is watched for by its tokens, which come back exactly.
    const ckb = arrivals(e.returning.filter((r) => r.in !== "token"), this.state.wallet.l1, prev, RETURN_SLACK);
    const token = arrivals(e.returning.filter((r) => r.in === "token"), this.state.wallet.token ?? null, prevToken, 0n);
    if (ckb.changed || token.changed) this.set({ elsewhere: { ...e, returning: [...ckb.left, ...token.left] } });
  }

  // ---- The channel to the hub -------------------------------------------------------------------

  /**
   * The treasury's offer for the channel this streamer needs: one in CKB, or one in their token if
   * the relay funds that token. Null: no offer for it.
   */
  fundingOffer(): NonNullable<ViewerAccount["funding"]> | null {
    const a = this.state.account;
    const asset = this.channelAsset();
    if (!a) return null;
    if (!asset) return a.funding;
    const t = a.fundingToken;
    return t && inChannelAsset({ funding_udt_type_script: t.udt as never }, asset) ? t : null;
  }

  /** Can the treasury fund this viewer's channel? */
  private fundable(): boolean {
    const f = this.fundingOffer();
    return !this.fundingFailed && !!f && (f.state === "available" || f.state === "busy");
  }

  /** Looks at the node's channel with the hub and moves to setup, opening or ready. */
  private async checkChannel(): Promise<void> {
    const hub = this.state.info?.hub ?? this.relaySession?.hub ?? (await this.hubFromRelay());
    if (!this.node || !hub) {
      // No streamer data and no relay: try again shortly.
      this.set({ stage: "starting" });
      this.later(2000, () => this.checkChannel());
      return;
    }
    const ch = await hubChannel(this.node.rpc, hub.pubkey, this.channelAsset()).catch(() => null);
    if (!ch) {
      this.later(1000, () => this.checkChannel());
      return;
    }
    if (ch.state === "ready") return this.becomeReady();
    if (ch.state === "opening") {
      // A channel from an earlier visit is still on its way: see it through instead of opening another.
      const funded = hasSavedFundedOpen(this.d.store, hub.pubkey) || ch.channels.some((c) => c.state.state_name === "SigningCommitment");
      this.set({ stage: "opening", opening: { step: "waiting", startedAt: this.now(), error: null, funded, expectedMs: null } });
      void (funded ? this.runFunded() : this.runOpen(0n));
      return;
    }
    if (this.fundable()) {
      void this.runFunded();
      return;
    }
    this.set({ stage: "setup", channel: null });
  }

  /** The hub's address without a streamer: registering returns it. */
  private async hubFromRelay(): Promise<StreamerInfo["hub"] | null> {
    if (!this.node) return null;
    return this.d.relay
      .registerViewer(this.node.pubkey)
      .then((r) => r.hub)
      .catch(() => null);
  }

  /** The most the wallet can put into a channel from its own CKB right now, and whether that is enough. */
  fundingRange(): { min: bigint; max: bigint; enough: boolean; ckbShort?: boolean } {
    const l1 = this.state.wallet.l1 ?? 0n;
    if (this.channelAsset()) {
      // In a token: what the wallet holds of it, from one whole unit ($1) to MAX_TOKEN_UNITS, and the CKB the channel's cells take.
      const unit = 10n ** BigInt(this.state.info?.asset.decimals ?? 0);
      const held = this.state.wallet.token ?? 0n;
      const max = held < MAX_TOKEN_UNITS * unit ? held : MAX_TOKEN_UNITS * unit;
      const ckbShort = l1 < UDT_OPEN_CKB;
      return { min: unit, max, enough: max >= unit && !ckbShort, ckbShort };
    }
    const spendable = l1 > L1_RESERVE ? l1 - L1_RESERVE : 0n;
    const cap = this.channelCap();
    const max = spendable < cap ? spendable : cap;
    return { min: MIN_FUNDING, max, enough: max >= MIN_FUNDING };
  }

  /**
   * The channel asset this streamer's prices are in: CKB (null) or their token's type script.
   * Undefined until the streamer's info is known: then any channel with the hub counts.
   */
  channelAsset(): ChannelAsset {
    return this.state.info ? channelAssetOf(this.state.info.asset) : undefined;
  }

  /**
   * Opens the channel to the hub with `funding` shannons from the wallet's own CKB.
   * Of that, CHANNEL_DEPOSIT is set aside and returned at withdrawal; the rest is the balance.
   */
  async openChannel(funding: bigint): Promise<void> {
    if (this.state.stage !== "setup" || this.openingNow || this.needsAgreement()) return;
    const { min, max, ckbShort } = this.fundingRange();
    if (funding < min || funding > max || ckbShort) {
      const capped = max === (this.channelAsset() ? MAX_TOKEN_UNITS * 10n ** BigInt(this.state.info?.asset.decimals ?? 0) : this.channelCap());
      const error = ckbShort
        ? "A channel in this currency also needs CKB on the address for its deposit."
        : funding < min
          ? "That is less than a channel needs."
          : capped
            ? "That is more than one channel takes. Bring less now; you can open another later."
            : "The wallet doesn't hold that much.";
      this.set({ opening: { step: "registering", startedAt: this.now(), error, funded: false, expectedMs: null } });
      return;
    }
    this.set({ stage: "opening", opening: { step: "registering", startedAt: this.now(), error: null, funded: false, expectedMs: null } });
    // In a token the deposit is CKB, beside it: every unit brought is the viewer's to spend.
    this.autoBudget = this.channelAsset() ? funding : funding - CHANNEL_DEPOSIT;
    await this.runOpen(funding);
  }

  private async runOpen(funding: bigint): Promise<void> {
    if (this.openingNow || !this.node) return;
    this.openingNow = true;
    this.openDials();
    const startedAt = this.state.opening?.startedAt ?? this.now();
    try {
      const hub = this.state.info?.hub ?? (await this.hubFromRelay());
      if (!hub) throw new Error("Crowdcue can't be reached right now.");
      const udt = this.channelAsset();
      await openHubChannel(this.node.rpc, this.d.relay, hub, {
        fundingAmount: funding,
        ...(udt ? { udt } : {}),
        onStep: (step) => this.set({ opening: { step, startedAt, error: null, funded: false, expectedMs: null } }),
        // A testnet funding transaction can take a few minutes to confirm.
        timeoutMs: 15 * 60_000,
        ...(this.d.sleep ? { sleep: this.d.sleep } : {}),
      });
      await this.becomeReady();
    } catch (e) {
      this.autoBudget = null;
      this.set({ stage: "setup", opening: { step: this.state.opening?.step ?? "registering", startedAt, error: errorText(e), funded: false, expectedMs: null } });
    } finally {
      this.openingNow = false;
      if (this.wantAway) void this.goAway(false);
    }
  }

  /** The viewer asks for the treasury's funding again after it failed. */
  async retryFunding(): Promise<void> {
    if (this.state.stage !== "setup" || this.openingNow) return;
    this.fundingFailed = false;
    await this.relaySession?.refresh().catch(() => undefined);
    if (this.fundable()) await this.runFunded();
  }

  /** Opens the channel with the treasury's CKB. The money is the viewer's from then on. */
  private async runFunded(): Promise<void> {
    if (this.openingNow || !this.node || !this.relaySession || !this.lock) return;
    this.openingNow = true;
    this.openDials();
    this.fundedHere = true;
    const startedAt = this.state.opening?.startedAt ?? this.now();
    let expectedMs = this.state.opening?.expectedMs ?? this.fundingOffer()?.expectedMs ?? null;
    const asset = this.channelAsset() ?? null;
    const show = (step: OpenStep, error: string | null = null) => this.set({ opening: { step, startedAt, error, funded: true, expectedMs } });
    this.set({ stage: "opening" });
    show(this.state.opening?.step ?? "connecting");
    try {
      const hub = this.state.info?.hub ?? this.relaySession.hub ?? (await this.hubFromRelay());
      if (!hub) throw new Error("Crowdcue can't be reached right now.");
      await openFundedChannel(this.node.rpc, this.relaySession, hub, {
        shutdownScript: this.lock,
        asset,
        store: this.d.store,
        onStep: (step) => show(step),
        onGrant: (grant) => {
          expectedMs = grant.expectedMs;
          show(this.state.opening?.step ?? "opening");
        },
        timeoutMs: 15 * 60_000,
        ...(this.d.sleep ? { sleep: this.d.sleep } : {}),
      });
      void this.relaySession.refresh().catch(() => undefined);
      await this.becomeReady();
    } catch (e) {
      this.fundingFailed = true;
      void this.relaySession.refresh().catch(() => undefined);
      this.set({ stage: "setup", opening: { step: this.state.opening?.step ?? "connecting", startedAt, error: fundingText(e), funded: true, expectedMs } });
    } finally {
      this.openingNow = false;
      if (this.wantAway) void this.goAway(false);
    }
  }

  private async becomeReady(): Promise<void> {
    this.set({ stage: "ready", opening: null });
    await this.refreshChannel();
    if (!this.state.budget && this.state.channel) {
      // The viewer chose what to bring, so that is the limit. A wallet kept in the browser from
      // before limits existed gets its balance. A funded channel waits for the viewer to choose:
      // one this page funded, or one the relay says it funded for this viewer.
      const funded = this.fundedHere || this.fundingOffer()?.state === "used";
      if (this.autoBudget !== null) this.approveBudget(this.autoBudget);
      else if (this.state.keys.source === "device" && !funded) this.approveBudget(this.state.channel.balance);
    }
    this.autoBudget = null;
    void this.watchChannel();
    void this.keepStorage();
    // Payments a previous visit left in flight: each ends as fired or not charged.
    const hub = this.state.info?.hub;
    if (this.viewer && hub && this.viewer.receipts.pending().length) {
      void this.viewer.resume(hub.pubkey, (tap) => this.sawTap(tap)).then(() => this.refreshChannel());
    }
  }

  /** The channel's state lives in this browser's storage: ask the browser to keep it. */
  private async keepStorage(): Promise<void> {
    if (!this.d.persistStorage || this.state.storage.persisted === true) return;
    const persisted = await this.d.persistStorage().catch(() => null);
    this.set({ storage: { ...this.state.storage, persisted } });
  }

  private async refreshChannel(): Promise<void> {
    const hub = this.state.info?.hub ?? this.relaySession?.hub;
    if (!this.node || !hub) return;
    const ch = await hubChannel(this.node.rpc, hub.pubkey, this.channelAsset()).catch(() => null);
    if (!ch) return;
    if (ch.state !== "ready") {
      // The channel closed: a withdrawal finished, the hub closed an idle one, or it was force-closed.
      if (this.state.stage === "ready") {
        this.saveBudget(null);
        this.set({ stage: "setup", channel: null, closing: null, opening: null });
      }
      return;
    }
    const cur = this.state.channel;
    const first = ch.channels[0];
    const id = first?.channel_id;
    const fundingTx = first ? fundingTxOf(first.channel_outpoint) : null;
    if (!cur || cur.balance !== ch.balance || cur.held !== ch.held || cur.id !== id || (cur.fundingTx ?? null) !== fundingTx)
      this.set({ channel: { balance: ch.balance, held: ch.held, ...(id ? { id } : {}), ...(fundingTx ? { fundingTx } : {}) } });
  }

  /**
   * A tap just ended. The node reports the payment done a moment before its channel shows it: for
   * that moment the money is still listed as held and the balance is the old one. So read again,
   * a little later each time, until nothing is held that no tap of ours accounts for.
   */
  private catchUp(round = 0): void {
    if (round === 0) {
      if (this.catchingUp) return;
      this.catchingUp = true;
    }
    void this.refreshChannel().then(() => {
      const ch = this.state.channel;
      const tapsInFlight = this.state.taps.some((t) => !t.sponsored && (t.phase === "requesting" || t.phase === "paying" || t.phase === "held"));
      if (this.state.stage !== "ready" || !ch || ch.held === 0n || tapsInFlight || round >= CATCH_UP_MS.length) {
        this.catchingUp = false;
        return;
      }
      this.later(CATCH_UP_MS[round]!, () => this.catchUp(round + 1));
    });
  }

  private async watchChannel(): Promise<void> {
    if (this.state.stage !== "ready") return;
    await this.refreshChannel();
    this.later(this.state.closing ? 1000 : 5000, () => this.watchChannel());
  }

  /**
   * Withdraws everything: closes the channel with the hub's agreement, and the balance plus the
   * deposit go to `to` (a CKB address), or to the wallet's own address. Taps still in flight must end first.
   */
  async withdraw(to?: string): Promise<void> {
    const hub = this.state.info?.hub ?? this.relaySession?.hub;
    if (this.state.stage !== "ready" || this.state.closing?.error === null || !this.node || !hub || !this.lock) return;
    const startedAt = this.now();
    let closeScript: AnyScript = this.lock;
    let toAddress: string | null = null;
    try {
      if (to?.trim()) {
        const { lock, network } = lockFromAddress(to);
        const mainnet = this.state.chain === "mainnet";
        if (mainnet !== (network === "mainnet")) throw new Error(mainnet ? "That is a testnet address; this wallet holds real CKB." : "That is a mainnet address; this wallet holds test CKB.");
        closeScript = lock;
        toAddress = to.trim();
      }
      if (this.state.hubLink !== "connected") throw new Error("Your wallet is reconnecting to the hub. Try again in a few seconds.");
      const ch = await hubChannel(this.node.rpc, hub.pubkey, this.channelAsset());
      if (ch.state !== "ready") throw new Error("There is no open channel to withdraw from.");
      if (ch.held > 0n) throw new Error("A tap is still in progress. Try again in a few seconds.");
      this.set({ closing: { startedAt, error: null, to: toAddress } });
      for (const c of ch.channels) await this.node.rpc.shutdownChannel({ channel_id: c.channel_id, close_script: closeScript, fee_rate: "0x3fc" });
      void this.pollL1();
      void this.watchChannel();
    } catch (e) {
      this.set({ closing: { startedAt, error: errorText(e), to: toAddress } });
    }
  }

  // ---- The spending limit -----------------------------------------------------------------------

  private readBudget(node: string): PayState["budget"] {
    try {
      const all = JSON.parse(this.d.store.getItem(BUDGET_KEY) ?? "{}") as Record<string, { limit: string; spent: string }>;
      const b = all[node];
      return b ? { limit: BigInt(b.limit), spent: BigInt(b.spent) } : null;
    } catch {
      return null;
    }
  }

  private saveBudget(budget: PayState["budget"]): void {
    const node = this.state.nodePubkey;
    this.set({ budget });
    if (!node) return;
    try {
      const all = JSON.parse(this.d.store.getItem(BUDGET_KEY) ?? "{}") as Record<string, { limit: string; spent: string }>;
      if (budget) all[node] = { limit: budget.limit.toString(), spent: budget.spent.toString() };
      else delete all[node];
      this.d.store.setItem(BUDGET_KEY, JSON.stringify(all));
    } catch {
      // Without storage the limit lasts for this page load.
    }
  }

  /** The viewer allows taps up to `limit` in all, from this channel. Raising it keeps what was spent. */
  approveBudget(limit: bigint): void {
    if (limit <= 0n) return;
    this.saveBudget({ limit, spent: this.state.budget?.spent ?? 0n });
  }

  /** What the viewer can still spend under their limit, after taps in flight. Null with no limit set. */
  budgetLeft(): bigint | null {
    const b = this.state.budget;
    if (!b) return null;
    const left = b.limit - b.spent - (this.state.channel?.held ?? 0n);
    return left > 0n ? left : 0n;
  }

  /** Limits to offer, above the current one: a tenth, a quarter, half, and all of the balance, in whole units. */
  budgetChoices(): bigint[] {
    const balance = this.state.channel?.balance ?? 0n;
    const unit = 10n ** BigInt(this.state.info?.asset.decimals ?? 8);
    const spent = this.state.budget?.spent ?? 0n;
    const current = this.state.budget?.limit ?? 0n;
    const picks = [balance / 10n, balance / 4n, balance / 2n].map((v) => (v / unit) * unit).filter((v) => v >= unit);
    return [...new Set([...picks, balance].map((v) => v + spent))].filter((v) => v > current).sort((a, b) => (a < b ? -1 : 1));
  }

  // ---- Taps -------------------------------------------------------------------------------------

  /** Would a tap on this effect be free (the hub pays)? */
  /**
   * Before sign-in: whether a tap on this effect would go out free, by the terms the relay publishes
   * for everyone. After sign-in `canTapFree` answers from the viewer's own count.
   */
  freeAtStart(effectId: string): boolean {
    const s = this.state;
    const sp = s.info?.sponsored;
    if (s.stage !== "signin" || s.account || !sp || !s.info || s.info.paused || s.keyChanged) return false;
    const effect = s.info.effects.find((e) => e.id === effectId);
    // A message is always paid by the viewer who writes it, and a song by the viewer who picks it.
    return !!effect?.available && !effect.message && !effect.request && BigInt(effect.price) <= BigInt(sp.maxPrice);
  }

  /**
   * How long until this viewer may tap `effectId` again under the streamer's per-viewer limit: 0 if
   * they may now, null while only their own taps in flight stand in the way. The relay keeps the
   * count that decides; this is the page's own, from its receipts, so the card can say so first.
   */
  viewerLimitWait(effectId: string, now = this.now()): number | null {
    const s = this.state;
    const limit = s.info?.effects.find((e) => e.id === effectId)?.viewerLimit;
    if (!limit || !s.info) return 0;
    const seen = new Map<string, TapRecord>();
    for (const t of [...(this.viewer?.receipts.all() ?? []), ...s.taps]) seen.set(t.hash ?? t.id, t);
    const mine = [...seen.values()].filter((t) => t.slug === s.info!.slug && t.effectId === effectId && !t.goalId);
    let until = 0;
    for (const t of mine) if (t.why?.kind === "refused" && t.why.error === "viewer_limit" && t.why.retryAfterMs && t.endedAt) until = Math.max(until, t.endedAt + t.why.retryAfterMs);
    const fired = mine
      .filter((t) => t.phase === "fired")
      .map((t) => t.endedAt ?? t.startedAt)
      .filter((at) => at > now - limit.windowMs)
      .sort((a, b) => a - b);
    if (fired.length >= limit.count) until = Math.max(until, fired[fired.length - limit.count]! + limit.windowMs);
    if (until > now) return until - now;
    const inFlight = mine.filter((t) => t.phase === "requesting" || t.phase === "paying" || t.phase === "held").length;
    return fired.length + inFlight >= limit.count ? null : 0;
  }

  canTapFree(effectId: string): boolean {
    const s = this.state;
    const sp = s.account?.sponsored;
    if (!sp || !this.relaySession || !this.viewer || !s.info || s.info.paused || s.keyChanged || s.problem) return false;
    const effect = s.info.effects.find((e) => e.id === effectId);
    if (!effect?.available || effect.message || effect.request || BigInt(effect.price) > BigInt(sp.maxPrice)) return false;
    return sp.left - s.freeInFlight > 0;
  }

  /**
   * Why this effect can't be tapped right now, or null if it can. The screen greys the card out on this.
   *   wallet: the wallet isn't ready (or is withdrawing)   key: the streamer's node changed
   *   terms: a real-money hub's terms aren't agreed yet
   *   paused, gone, unavailable: the streamer's side       budget: no spending limit set yet
   *   limit: the tap costs more than is left under the limit
   *   protection: the link to the watchtower is down       reconnecting: back on screen, the node is dialling the hub
   */
  cannotTap(effectId: string): string | null {
    const s = this.state;
    if (!s.info) return "wallet";
    if (this.needsAgreement()) return "terms";
    if (s.keyChanged) return "key";
    if (s.info.paused) return "paused";
    const effect = s.info.effects.find((e) => e.id === effectId);
    if (!effect) return "gone";
    if (!effect.available) return "unavailable";
    if (this.viewerLimitWait(effectId) !== 0) return "viewer_limit";
    // The click unlocks the wallet (a passkey needs one), and fires the tap if it can be free.
    if (s.stage === "signin") return s.keys.unlocking ? "wallet" : null;
    if (this.canTapFree(effectId)) return null;
    if (s.stage !== "ready" || !this.viewer) return "wallet";
    if (s.protection !== "none" && s.protection !== "ok") return "protection";
    if (s.hubLink !== "connected") return "reconnecting";
    if (s.closing && !s.closing.error) return "wallet";
    if (!s.budget) return "budget";
    const price = BigInt(effect.price);
    const left = this.budgetLeft();
    if (left !== null && price + hubFee(price, s.info.hubFeeMillionths) > left) return "limit";
    return null;
  }

  /**
   * One tap: free while the viewer has free taps for it, paid by the viewer otherwise. Resolves when
   * it has ended. `message`: what to read out, for an effect that reads one; `trackId`: the song, for
   * one that plays requests. Neither is ever free.
   */
  async tap(effectId: string, pick: { message?: string; trackId?: string } = {}): Promise<TapRecord | null> {
    if (this.needsAgreement()) return null;
    if (this.state.stage === "signin") {
      if (this.state.keys.unlocking || !(await this.unlock(this.state.keys.known ? "existing" : "create"))) return null;
    }
    const info = this.state.info;
    if (!info || !this.viewer) return null;
    // A click before sign-in on a message or song effect only unlocks the wallet: the page then asks what to send.
    const effect = info.effects.find((e) => e.id === effectId);
    if ((effect?.message && pick.message === undefined) || (effect?.request && pick.trackId === undefined)) return null;
    if (this.canTapFree(effectId)) return this.freeTap(info, effectId);
    if (this.cannotTap(effectId)) return null;
    // Signed in already: the tap carries the viewer's linked chat name. Not signed in: it goes without, rather than wait for a sign-in.
    const done = await this.viewer.tap(info, effectId, (tap) => this.sawTap(tap), { ...pick, token: this.relaySession?.freshToken() ?? null });
    this.sawTap(done);
    return done;
  }

  // ---- Chat name (claim codes) ------------------------------------------------------------------

  private chatNameFrom(status: LinkStatus): { state: "unlinked" } | { state: "linked"; name: string; platform: ChatPlatform } {
    return status.linked ? { state: "linked", name: status.linked.name, platform: status.linked.platform } : { state: "unlinked" };
  }

  private async refreshChatName(): Promise<void> {
    if (!this.relaySession || !this.state.info?.chatNames) return;
    const status = await this.relaySession.linkStatus(this.d.slug).catch(() => null);
    if (!status || this.stopped) return;
    // A code from before a reload, not used yet: show it and watch for it again.
    if (!status.linked && status.code && status.code.expiresAt > this.now()) return this.watchCode(status.code, null, ++this.chatWatch);
    this.set({ chatName: this.chatNameFrom(status) });
  }

  /** A claim code for the viewer to type in chat. A name already linked stays linked until chat uses the code. */
  async getChatCode(): Promise<void> {
    const relay = this.relaySession;
    if (!relay) return;
    const c = this.state.chatName;
    const prior = c?.state === "linked" ? { state: "linked" as const, name: c.name, platform: c.platform } : null;
    const mine = ++this.chatWatch;
    let code: LinkCode;
    try {
      code = await relay.linkCode(this.d.slug);
    } catch (e) {
      const message = e instanceof RelayError ? (e.api.message ?? "Couldn't get a code") : "Couldn't get a code";
      if (mine === this.chatWatch) this.set({ chatName: { ...(prior ?? { state: "unlinked" as const }), error: message } });
      return;
    }
    if (!this.stopped && mine === this.chatWatch) this.watchCode(code, prior, mine);
  }

  /**
   * Shows the code and checks until the relay no longer holds it: gone while it still worked means
   * chat used it; still there when it runs out means it wasn't.
   */
  private watchCode(code: LinkCode, prior: { state: "linked"; name: string; platform: ChatPlatform } | null, mine: number): void {
    this.set({ chatName: { state: "code", command: code.command, expiresAt: code.expiresAt } });
    const watch = async (): Promise<void> => {
      const relay = this.relaySession;
      if (this.stopped || mine !== this.chatWatch || !relay) return;
      const status = await relay.linkStatus(this.d.slug).catch(() => null);
      if (this.stopped || mine !== this.chatWatch) return;
      const gone = status !== null && status.code?.code !== code.code;
      const live = code.expiresAt > this.now();
      if (!gone && live) return void this.later(this.d.chatCheckMs ?? 3000, watch);
      if (gone && live && status.linked) return this.set({ chatName: this.chatNameFrom(status) });
      const kept = status?.linked ? this.chatNameFrom(status) : prior;
      const error = "That code ran out: get a new one";
      this.set({ chatName: kept ? { ...kept, error } : { state: "unlinked", error } });
    };
    this.later(this.d.chatCheckMs ?? 3000, watch);
  }

  /** Taps go back to showing as "a viewer". */
  async unlinkChatName(): Promise<void> {
    if (!this.relaySession) return;
    this.chatWatch++;
    const status = await this.relaySession.unlink(this.d.slug).catch(() => null);
    if (status) this.set({ chatName: this.chatNameFrom(status) });
    else if (this.state.chatName?.state === "linked") this.set({ chatName: { ...this.state.chatName, error: "Couldn't unlink: try again" } });
  }

  private async freeTap(info: StreamerInfo, effectId: string): Promise<TapRecord> {
    this.set({ freeInFlight: this.state.freeInFlight + 1 });
    try {
      const done = await this.viewer!.freeTap(info, effectId, this.relaySession!, (tap) => this.sawTap(tap));
      this.sawTap(done);
      return done;
    } finally {
      this.set({ freeInFlight: this.state.freeInFlight - 1 });
      void this.relaySession?.refresh().catch(() => undefined);
    }
  }

  private sawTap(tap: TapRecord): void {
    const before = this.state.taps.find((t) => t.id === tap.id);
    const taps = before ? this.state.taps.map((t) => (t.id === tap.id ? tap : t)) : [tap, ...this.state.taps].slice(0, 100);
    const newlyFired = tap.phase === "fired" && before?.phase !== "fired";
    if (tap.sponsored) {
      const sp = this.state.account?.sponsored;
      // Counted down at once; the relay's own count follows.
      const account = newlyFired && sp && this.state.account ? { ...this.state.account, sponsored: { ...sp, left: Math.max(0, sp.left - 1) } } : this.state.account;
      this.set({ taps, account });
      return;
    }
    const cost = BigInt(tap.amount ?? "0") + BigInt(tap.fee ?? "0");
    const heldInGoals = this.viewer && this.state.info ? this.viewer.receipts.heldInGoals(this.state.info.asset.symbol) : this.state.heldInGoals;
    this.set({ taps, spent: newlyFired ? this.state.spent + cost : this.state.spent, heldInGoals });
    if (newlyFired && this.state.budget) this.saveBudget({ ...this.state.budget, spent: this.state.budget.spent + cost });
    // Held money shows up at once; an ended tap changes the channel again, a moment after it ends.
    if (tap.phase === "held") void this.refreshChannel();
    else if (tap.phase === "fired" || tap.phase === "not_charged") this.catchUp();
    // A pledge moves its goal's totals, which reach the relay a moment after the streamer's node has it:
    // fetch them soon rather than at the next poll, so "You: Held" never sits beside "0 pledges".
    // The streamer changed their effects since this page last asked: show the new list now, not at the next poll.
    const why = tap.phase === "not_charged" && before?.phase !== "not_charged" ? tap.why : undefined;
    if (why && ((why.kind === "refused" && (why.error === "price_changed" || why.error === "unknown_effect")) || (why.kind === "released" && why.reason === "effect_removed"))) {
      void this.d.relay.streamer(this.d.slug).then((info) => this.gotInfo(info), () => undefined);
    }
    if (tap.goalId && tap.phase !== before?.phase && (tap.phase === "held" || tap.phase === "fired" || tap.phase === "not_charged")) {
      for (const ms of [250, 1000]) this.later(ms, () => void this.d.relay.streamer(this.d.slug).then((info) => this.gotInfo(info), () => undefined));
    }
  }

  // ---- Goals and votes --------------------------------------------------------------------------

  /** This viewer's pledges to a goal, from this page and earlier visits, newest first. */
  myPledges(goalId: string): TapRecord[] {
    // Kept receipts cover earlier visits; this page's list adds pledges the relay refused (they have no hash, so aren't kept).
    const kept = this.viewer?.receipts.all().filter((t) => t.goalId === goalId) ?? [];
    const here = this.state.taps.filter((t) => t.goalId === goalId && !kept.some((k) => k.hash && k.hash === t.hash));
    return [...here, ...kept].sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * Why the viewer can't pledge `amount` to this goal right now, or null if they can.
   *   wallet: the wallet isn't ready      key: the streamer's node changed     paused: the streamer is offline
   *   terms: a real-money hub's terms aren't agreed yet
   *   gone: no such goal                  closed: time's up                    budget: no spending limit yet
   *   amount: outside the goal's range    limit: over what's left under the limit
   *   balance: more than the channel holds         protection, reconnecting: as for a tap
   */
  cannotPledge(goalId: string, amount?: bigint): string | null {
    const s = this.state;
    if (!s.info) return "wallet";
    if (this.needsAgreement()) return "terms";
    if (s.keyChanged) return "key";
    if (s.info.paused === "agent_offline") return "paused";
    const goal = s.info.goals.find((g) => g.id === goalId);
    if (!goal) return "gone";
    if (goal.phase !== "open" || goal.endsAt - this.now() < 3000) return "closed";
    if (s.stage !== "ready" || !this.viewer) return "wallet";
    if (s.protection !== "none" && s.protection !== "ok") return "protection";
    if (s.hubLink !== "connected") return "reconnecting";
    if (s.closing && !s.closing.error) return "wallet";
    if (!s.budget) return "budget";
    if (amount !== undefined) {
      if (amount < BigInt(goal.minPledge) || amount > BigInt(goal.maxPledge)) return "amount";
      const total = amount + hubFee(amount, s.info.hubFeeMillionths);
      const left = this.budgetLeft();
      if (left !== null && total > left) return "limit";
      if (s.channel && s.channel.balance < total) return "balance";
    }
    return null;
  }

  /** One pledge. Resolves when the goal has ended and the pledge was charged or released (or the wait ran out). */
  async pledge(goalId: string, optionId: string, amount: bigint): Promise<TapRecord | null> {
    const info = this.state.info;
    const goal: GoalView | undefined = info?.goals.find((g) => g.id === goalId);
    if (!info || !goal || !this.viewer || this.cannotPledge(goalId, amount)) return null;
    const done = await this.viewer.pledge(info, goal, optionId, amount, (p) => this.sawTap(p));
    this.sawTap(done);
    return done;
  }

  /** Fetches an ended goal's public record and checks it here, against this viewer's own pledges. */
  async checkGoal(goalId: string): Promise<void> {
    const info = this.state.info;
    if (!info) return;
    const put = (c: PayState["goalChecks"][string]) => this.set({ goalChecks: { ...this.state.goalChecks, [goalId]: c } });
    put({ state: "checking" });
    try {
      const log = await this.d.relay.goalLog(info.slug, goalId);
      const pinned = this.viewer?.pin(info);
      const streamerKey = pinned && pinned.status !== "changed" ? pinned.key : info.nodePubkey;
      const mine = this.myPledges(goalId)
        .filter((p) => p.hash && (p.phase === "fired" || p.why?.kind === "pledge_released"))
        .map((p) => ({ hash: p.hash!, outcome: p.phase === "fired" ? ("settled" as const) : ("released" as const) }));
      // The proof page gets this viewer's own pledge hashes in its #fragment, which browsers don't send to the relay.
      const proofUrl = `${this.d.relay.goalProofUrl(info.slug, goalId)}${mine.length ? `#mine=${mine.map((p) => p.hash).join(",")}` : ""}`;
      put({ state: "checked", url: this.d.relay.goalLogUrl(info.slug, goalId), proofUrl, ...checkGoalLog(log, { slug: info.slug, streamerKey, mine }) });
    } catch (e) {
      const notYet = e instanceof RelayError && e.status === 404;
      put({ state: "unavailable", message: notYet ? "The signed record isn't published yet." : `Couldn't fetch the signed record: ${errorText(e)}` });
      // The record follows the outcome by a moment: look again.
      if (notYet) this.later(3000, () => this.checkGoal(goalId));
    }
  }

  /** The viewer chose to trust the node the relay now names for this streamer. */
  acceptNewKey(): void {
    const s = this.state;
    if (!this.viewer || !s.info || !s.keyChanged) return;
    this.viewer.trustKey(s.info.slug, s.keyChanged.offered);
    this.set({ keyChanged: null });
  }

  /** Fired taps the viewer paid for, kept in this browser, for the receipts list and its downloads. */
  receipts(): TapRecord[] {
    return this.viewer ? this.viewer.receipts.all().filter((t) => t.phase === "fired" && !t.sponsored) : [];
  }

  exportReceipts(): ReturnType<Viewer["receipts"]["export"]> {
    return this.viewer ? this.viewer.receipts.export() : [];
  }
}
