import type { Channel } from "@crowdcue/fiber-rpc";
import type { GoalHistoryEntry, PauseReason } from "@crowdcue/protocol";
import type { HubPort } from "./hub.js";
import type { Logger } from "./log.js";
import type { TallyView } from "./tally.js";

/** The page asks every few seconds; the hub's node is asked at most this often. */
const CACHE_MS = 10_000;
const RECENT_CHANNELS = 12;
const RECENT_GOALS = 10;
const WATCH_TIMEOUT_MS = 3_000;
const SHANNONS = 100_000_000n;

const EXPLORERS: Record<"dev" | "testnet" | "mainnet", string | null> = {
  dev: null,
  testnet: "https://testnet.explorer.nervos.org/transaction/",
  mainnet: "https://explorer.nervos.org/transaction/",
};

export type ChannelKind = "viewer" | "streamer";
export type ChannelPhase = "opening" | "open" | "closing" | "closed";
export type ClosedHow = "cooperative" | "force" | "other";

export interface RecentChannel {
  kind: ChannelKind;
  openedAt: number;
  phase: ChannelPhase;
  closed: ClosedHow | null;
  fundingTx: string | null;
  closeTx: string | null;
}

/** What /api/status shows anyone. Nothing in it identifies a viewer: no node keys, no addresses. */
export interface PublicStatus {
  generatedAt: number;
  chain: "dev" | "testnet" | "mainnet";
  /** A transaction's page is this followed by its hash; null on a local chain. */
  explorer: string | null;
  hub: { up: boolean; version: string | null; pubkey: string | null; peers: number | null; relayUptimeS: number; feePercent: number };
  watchtower: {
    configured: boolean;
    up: boolean | null;
    /**
     * Viewers' shares of force-closed channels that W took (from the watch proxy's public log):
     * how many are back at the viewer's own address, on their way, or waiting. Null without a log.
     */
    recovered: { returned: number; returning: number; waiting: number; returnedCkb: string } | null;
    /** The watch proxy's public log of what W recovered and where it went. */
    log: string | null;
  };
  streamers: Array<{ slug: string; name: string | null; online: boolean; paused: PauseReason | null }>;
  /** The always-on stage, when the operator runs one: its page, and the slug of the streamer it is the overlay of. */
  stage: { url: string; slug: string } | null;
  /** Null while the hub's node doesn't answer. */
  channels: {
    open: Record<ChannelKind, number>;
    opening: number;
    closing: number;
    /** CKB on the hub's side of its open CKB channels, and in payments held in them right now. */
    hubSideCkb: string;
    heldCkb: string;
    /** Every channel the hub's node has had, by how it ended. */
    closed: Record<ClosedHow, number>;
    recent: RecentChannel[];
  } | null;
  totals: TallyView;
  goals: Array<GoalHistoryEntry & { slug: string }>;
  /**
   * Under real-money caps (relay config realMoney): the caps, in CKB, and today's totals across
   * every streamer and wallet (no one wallet's figures). Null on a hub without them.
   */
  realMoney: { maxChannelCkb: string; maxPriceCkb: string; perViewerPerDayCkb: string; perStreamerPerDayCkb: string; today: { spentCkb: string; takenCkb: string; wallets: number; resetsAt: number } } | null;
}

export interface StatusDeps {
  rpc: Pick<HubPort, "nodeInfo" | "listChannels" | "listPeers">;
  chain: "dev" | "testnet" | "mainnet";
  startedAt: number;
  feeMillionths: number;
  streamers: () => Array<{ slug: string; name: string | null; online: boolean; paused: PauseReason | null }>;
  goals: () => Array<GoalHistoryEntry & { slug: string }>;
  tally: () => TallyView;
  /** The watch proxy's address as browsers reach it (wss://…); its /health is asked. */
  watchtowerUrl: string | null;
  stage?: { url: string; slug: string } | null;
  /** The real-money caps' figures (caps.ts SpendCaps.stats), if the hub has them. */
  realMoney?: () => { maxChannel: string; maxPrice: string; perViewerPerDay: string; perStreamerPerDay: string; today: { spent: string; taken: string; wallets: number; resetsAt: number } } | null;
  fetch?: typeof fetch;
  now?: () => number;
  log?: Logger;
}

/** CKB with up to 8 decimals, trailing zeros dropped. */
export function ckb(shannons: bigint): string {
  const whole = shannons / SHANNONS;
  const frac = (shannons % SHANNONS).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

function realMoneyView(r: ReturnType<NonNullable<StatusDeps["realMoney"]>> | null): PublicStatus["realMoney"] {
  if (!r) return null;
  const c = (x: string) => ckb(BigInt(x));
  return { maxChannelCkb: c(r.maxChannel), maxPriceCkb: c(r.maxPrice), perViewerPerDayCkb: c(r.perViewerPerDay), perStreamerPerDayCkb: c(r.perStreamerPerDay), today: { spentCkb: c(r.today.spent), takenCkb: c(r.today.taken), wallets: r.today.wallets, resetsAt: r.today.resetsAt } };
}

function big(hex: string | null | undefined): bigint {
  try {
    return hex ? BigInt(hex) : 0n;
  } catch {
    return 0n;
  }
}

export function phaseOf(c: Channel): ChannelPhase {
  switch (c.state.state_name) {
    case "ChannelReady":
      return "open";
    case "ShuttingDown":
      return "closing";
    case "Closed":
      return "closed";
    default:
      return "opening";
  }
}

/** fnn 0.10.1 marks a closed channel COOPERATIVE or UNCOOPERATIVE; ABANDONED and FUNDING_ABORTED were never funded. */
export function closedHow(c: Channel): ClosedHow {
  const flags = JSON.stringify(c.state.state_flags ?? "").toUpperCase();
  if (flags.includes("UNCOOPERATIVE")) return "force";
  if (flags.includes("COOPERATIVE")) return "cooperative";
  return "other";
}

/** Streamers' channels are the hub's one-way ones; viewers' are two-way. */
export function kindOf(c: Channel): ChannelKind {
  return c.is_one_way ? "streamer" : "viewer";
}

function fundingTx(c: Channel): string | null {
  const op = c.channel_outpoint as unknown;
  if (typeof op === "string") return op.length >= 66 ? op.slice(0, 66) : null;
  if (op && typeof op === "object" && typeof (op as { tx_hash?: unknown }).tx_hash === "string") return (op as { tx_hash: string }).tx_hash;
  return null;
}

/** Builds the public status page's data, at most once per CACHE_MS. */
export class StatusBoard {
  private cached: { at: number; value: PublicStatus } | null = null;
  private pending: Promise<PublicStatus> | null = null;
  private readonly now: () => number;
  private readonly fetch: typeof fetch;

  constructor(private readonly d: StatusDeps) {
    this.now = d.now ?? Date.now;
    this.fetch = d.fetch ?? fetch;
  }

  get(): Promise<PublicStatus> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return Promise.resolve(this.cached.value);
    this.pending ??= this.build()
      .then((value) => {
        this.cached = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  private async build(): Promise<PublicStatus> {
    const [info, channels, peers, watchUp] = await Promise.all([
      this.d.rpc.nodeInfo().catch(() => null),
      this.d.rpc.listChannels({ include_closed: true }).catch(() => null),
      this.d.rpc.listPeers().catch(() => null),
      this.watchtower(),
    ]);
    const at = this.now();
    return {
      generatedAt: at,
      chain: this.d.chain,
      explorer: EXPLORERS[this.d.chain],
      hub: {
        up: info !== null,
        version: (info as { version?: string } | null)?.version ?? null,
        pubkey: info?.pubkey ?? null,
        peers: peers?.length ?? null,
        relayUptimeS: Math.round((at - this.d.startedAt) / 1000),
        feePercent: this.d.feeMillionths / 10_000,
      },
      watchtower: { configured: !!this.d.watchtowerUrl, ...watchUp },
      streamers: this.d.streamers(),
      stage: this.d.stage ?? null,
      channels: channels ? summarise(channels) : null,
      totals: this.d.tally(),
      goals: this.d
        .goals()
        .sort((a, b) => b.closedAt - a.closedAt)
        .slice(0, RECENT_GOALS),
      realMoney: realMoneyView(this.d.realMoney?.() ?? null),
    };
  }

  private async watchtower(): Promise<Omit<PublicStatus["watchtower"], "configured">> {
    if (!this.d.watchtowerUrl) return { up: null, recovered: null, log: null };
    const at = (path: string) => {
      const url = new URL(this.d.watchtowerUrl!);
      url.protocol = url.protocol === "ws:" ? "http:" : "https:";
      url.pathname = path;
      url.search = "";
      return url;
    };
    let up: boolean;
    try {
      const res = await this.fetch(at("/health"), { signal: AbortSignal.timeout(WATCH_TIMEOUT_MS) });
      const body = res.ok ? ((await res.json().catch(() => null)) as { ok?: unknown; sweep?: unknown } | null) : null;
      up = res.ok && body?.ok !== false;
      // No sweep job behind this proxy: there is no log to read.
      if (!up || !body?.sweep) return { up, recovered: null, log: null };
    } catch (e) {
      this.d.log?.warn("the watchtower's health didn't answer", { error: e });
      return { up: false, recovered: null, log: null };
    }
    const log = at("/sweeps");
    try {
      const res = await this.fetch(log, { signal: AbortSignal.timeout(WATCH_TIMEOUT_MS) });
      const body = (await res.json()) as { recovered?: Array<{ status?: string; amount?: string }> };
      const recovered = { returned: 0, returning: 0, waiting: 0, returnedCkb: "0" };
      let returned = 0n;
      for (const r of body.recovered ?? []) {
        if (r.status === "returned") {
          recovered.returned++;
          // big() reads any string BigInt takes, decimal included, and 0 for anything else.
          returned += big(r.amount);
        } else if (r.status === "returning") recovered.returning++;
        else recovered.waiting++;
      }
      recovered.returnedCkb = ckb(returned);
      return { up, recovered, log: log.toString() };
    } catch (e) {
      this.d.log?.warn("the watchtower's recovery log didn't answer", { error: e });
      return { up, recovered: null, log: log.toString() };
    }
  }
}

export function summarise(channels: Channel[]): NonNullable<PublicStatus["channels"]> {
  const open: Record<ChannelKind, number> = { viewer: 0, streamer: 0 };
  const closed: Record<ClosedHow, number> = { cooperative: 0, force: 0, other: 0 };
  let opening = 0;
  let closing = 0;
  let hubSide = 0n;
  let held = 0n;
  for (const c of channels) {
    const phase = phaseOf(c);
    if (phase === "open") open[kindOf(c)]++;
    else if (phase === "opening") opening++;
    else if (phase === "closing") closing++;
    else closed[closedHow(c)]++;
    // Token channels count in another unit; the balances here are CKB channels only.
    if ((phase === "open" || phase === "closing") && !c.funding_udt_type_script) {
      hubSide += big(c.local_balance);
      held += big(c.offered_tlc_balance) + big(c.received_tlc_balance);
    }
  }
  const recent = [...channels]
    .sort((a, b) => Number(big(b.created_at) - big(a.created_at)))
    .slice(0, RECENT_CHANNELS)
    .map((c): RecentChannel => {
      const phase = phaseOf(c);
      return { kind: kindOf(c), openedAt: Number(big(c.created_at)), phase, closed: phase === "closed" ? closedHow(c) : null, fundingTx: fundingTx(c), closeTx: c.shutdown_transaction_hash ?? null };
    });
  return { open, opening, closing, hubSideCkb: ckb(hubSide), heldCkb: ckb(held), closed, recent };
}
