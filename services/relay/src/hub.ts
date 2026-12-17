import { createHash } from "node:crypto";
import { CROWDCUE, type AcceptChannelParams, type Channel, type OpenChannelParams, type Script, acceptedByUs, fromHex, liveTlcs, toHex } from "@crowdcue/fiber-rpc";
import type { HubInfo } from "@crowdcue/protocol";
import type { RelayConfig } from "./config.js";
import type { Logger } from "./log.js";

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * A node's peer id, as it appears after /p2p/ in its addresses: base58 of the SHA-256 multihash
 * (0x12, 0x20, digest) of its compressed public key.
 */
export function peerIdOf(pubkey: string): string {
  const raw = Buffer.from(pubkey.replace(/^0x/, ""), "hex");
  if (raw.length !== 33) throw new Error(`not a compressed public key: ${pubkey}`);
  const bytes = Buffer.concat([Buffer.from([0x12, 0x20]), createHash("sha256").update(raw).digest()]);
  let n = BigInt(`0x${bytes.toString("hex")}`);
  let out = "";
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** A configured address may end in /p2p/{peerId}: a deployment knows its hostnames before it knows H's key. */
const withPeerId = (address: string | undefined, pubkey: string) => address?.replace("{peerId}", () => peerIdOf(pubkey));

/** The part of H's RPC the relay uses. `FiberRpc` satisfies it; tests pass a fake. */
export interface HubPort {
  nodeInfo(): Promise<{ pubkey: string; addresses: string[]; default_funding_lock_script?: Script; version?: string }>;
  listChannels(p?: { pubkey?: string; only_pending?: boolean; include_closed?: boolean }): Promise<Channel[]>;
  acceptChannel(p: AcceptChannelParams): Promise<{ channel_id: string }>;
  listPeers(): Promise<Array<{ pubkey: string }>>;
  /** Ends the hub's session with a peer (presence.ts). */
  disconnectPeer(pubkey: never): Promise<unknown>;
  openChannel(p: OpenChannelParams): Promise<{ temporary_channel_id: string }>;
  /** A free tap: the hub pays the streamer's invoice itself, over its own channel to the streamer. */
  sendPayment(p: { invoice: string; dry_run?: boolean }): Promise<{ status: string; failed_error?: string | null }>;
  getPayment(hash: `0x${string}`): Promise<{ status: string; failed_error?: string | null }>;
  /** Drops an open that hasn't completed. */
  abandonChannel(channelId: `0x${string}`): Promise<unknown>;
  /** Closes a channel: with the peer's agreement, or by force (idle.ts). */
  shutdownChannel(p: { channel_id: never; force?: boolean; fee_rate?: never }): Promise<unknown>;
}

/** Where the hub stands with one streamer's node. */
/** wallet_empty: the streamer's node holds too little CKB of its own to accept a channel (it puts in 100 CKB, 181 for a token channel). */
export type StreamerRoute = "ready" | "opening" | "not_connected" | "wallet_empty" | "none";

/** What a streamer prices effects in, as the hub needs it: CKB, or a token's type script. */
export type StreamerAsset = { kind: "ckb" } | { kind: "udt"; script: Script };

const sameScript = (a: Script, b: Script) => a.code_hash === b.code_hash && a.hash_type === b.hash_type && a.args === b.args;
/** A channel in this asset: CKB has no type script, a token's has its own. */
const inAsset = (c: Pick<Channel, "funding_udt_type_script">, asset: StreamerAsset) =>
  asset.kind === "ckb" ? !c.funding_udt_type_script : !!c.funding_udt_type_script && sameScript(c.funding_udt_type_script, asset.script);

const READY_CACHE_MS = 30_000;
const MAX_ACCEPT_ATTEMPTS = 5;
/** How long a count of H's cells is trusted; the loop asks again only when an open is waiting. */
const CELLS_CACHE_MS = 5_000;
/** fnn's router found no way to the streamer (a dry run of one of its invoices). */
const ROUTE_FAILED = /no path found|failed to build route/i;
/** Dry runs that must fail in a row before the hub drops a streamer's node to clear its history. */
const ROUTE_STRIKES = 2;
/** At most one such reset per streamer in this long. */
const ROUTE_RESET_EVERY_MS = 5 * 60_000;
const CKB_SHANNONS = 100_000_000n;
/** What closing a drained channel to a streamer pays per kB, as idle.ts and the pay page's withdrawals do. */
const CLOSE_FEE_RATE = "0x3fc";

/**
 * The states an open is in before H has signed its funding transaction. That transaction spends
 * one of H's cells, so it cannot confirm without H's signature, and dropping the open in one of
 * these states cannot strand anyone's money.
 *
 * A channel opened with H's own or the viewer's CKB passes through them in milliseconds. One the
 * treasury funds waits in `SigningCommitment` for the treasury's signature, and stays there for
 * good if the viewer's page goes away first. fnn doesn't time that out, and the open holds one of
 * H's cells for as long as it is listed (M2 probe: with H's wallet in one cell, the next accept
 * failed `capacity not enough` until the stuck open was abandoned on H).
 */
const UNSIGNED = new Set(["NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment"]);
/** An open the hub has already accepted (see acceptedByUs): not a new open waiting for an accept. */
const weAccepted = acceptedByUs;

/**
 * The relay's view of H: who it is, which viewers may open a channel to it, and the loop that
 * accepts those channels.
 *
 * Every accept costs H 100 CKB of its own (181 for a UDT channel) until the channel closes, and
 * one free cell until the funding tx confirms (spike 7). So the loop accepts only private channels
 * from viewers who registered in the last few minutes, one channel per viewer, and only
 * `maxConcurrent` at a time.
 */
export class Hub {
  private pubkey = "";
  private address = "";
  private p2pAddress: string | undefined;
  private readonly opened = new Map<string, number>();
  private readonly registered = new Map<string, number>();
  private readonly readyUntil = new Map<string, number>();
  private readonly attempts = new Map<string, number>();
  private readonly noted = new Set<string>();
  /**
   * Opens fnn lists but can't abandon: `abandon_channel` answers "not found". fnn stops only channels
   * it has accepted (a channel actor); an open still waiting for acceptance, or one whose attempt failed,
   * is listed from memory or the store without one. Seen on testnet with an open the hub never accepted
   * (it had no free cell). They hold no cell, and asking again every pass only fills the log, so they
   * are left alone until fnn stops listing them.
   */
  private readonly ghosts = new Set<string>();
  /** The cell count the last "split it" warning named. */
  private cellsWarned: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private fundingLock: Script | null = null;
  /** H's cells that can fund an accept, as last counted; null when not counted. */
  private cells: { n: number; at: number } | null = null;
  readonly counters = { accepted: 0, acceptFailed: 0, ignored: 0, abandoned: 0, ghostOpens: 0, overCapRefused: 0, heldBackForCells: 0, streamerRefills: 0, streamerDrainedClosed: 0, routeFailures: 0, routeResets: 0 };
  /** Dry runs to each streamer's node that found no route, in a row; and when the hub last dropped that node for it. */
  private readonly routeStrikes = new Map<string, number>();
  private readonly routeResetAt = new Map<string, number>();
  /** Streamers' nodes whose channels the hub is topping up: checked more often until it's done. */
  private readonly refilling = new Set<string>();
  private readonly closing = new Set<string>();
  /** Streamers' nodes last seen with too little in their wallet to accept a channel. */
  private readonly walletShort = new Set<string>();

  constructor(
    private readonly d: {
      rpc: HubPort;
      config: Pick<RelayConfig, "hub" | "accept"> & Partial<Pick<RelayConfig, "realMoney" | "ckbPrice">>;
      log: Logger;
      /** UDT channels are accepted only for an asset some connected streamer prices effects in. */
      udtAllowed: (script: Script) => boolean;
      /** Counts H's plain cells of at least this many shannons (see hub-cells.ts). Left out, only `maxConcurrent` limits accepts. */
      countCells?: (lock: Script, minCapacity: bigint) => Promise<number>;
      /** CKB in a lock's plain cells (see hub-cells.ts). Left out, the hub opens to a streamer without looking at its wallet. */
      walletOf?: (lock: Script) => Promise<bigint>;
      /** Told of each viewer channel the hub accepts (the activity record). */
      onAccepted?: (peer: string, asset: "ckb" | "udt") => void;
      now?: () => number;
    },
  ) {}

  /**
   * How many opens may be in flight right now: `maxConcurrent`, or fewer if H has fewer cells that
   * can fund an accept. A count that fails leaves `maxConcurrent`: the accept itself then fails as
   * it would have, and is retried.
   */
  private async capacity(): Promise<number> {
    const max = this.d.config.accept.maxConcurrent;
    if (!this.d.countCells || !this.fundingLock) return max;
    if (!this.cells || this.now() - this.cells.at > CELLS_CACHE_MS) {
      try {
        const n = await this.d.countCells(this.fundingLock, BigInt(this.d.config.hub.minCellCkb) * CKB_SHANNONS);
        this.cells = { n, at: this.now() };
        // Once per shortfall, and again only if it gets worse.
        if (n < max && (this.cellsWarned === null || n < this.cellsWarned)) {
          this.cellsWarned = n;
          this.d.log.warn("the hub's wallet has fewer free cells than opens it may accept at once; split it", { cells: n, maxConcurrent: max, minCellCkb: this.d.config.hub.minCellCkb });
        } else if (n >= max) this.cellsWarned = null;
      } catch (e) {
        this.d.log.warn("couldn't count the hub's cells", { error: e });
        return max;
      }
    }
    return Math.min(max, this.cells.n);
  }

  /**
   * H's cells that can fund an accept, counted now (not the accept loop's cached count), and the lock
   * they are under. Null before `init`, or without a CKB node to count with.
   */
  async freeCells(): Promise<{ lock: Script; cells: number } | null> {
    if (!this.d.countCells || !this.fundingLock) return null;
    const cells = await this.d.countCells(this.fundingLock, BigInt(this.d.config.hub.minCellCkb) * CKB_SHANNONS);
    return { lock: this.fundingLock, cells };
  }

  /** Forget the last count, e.g. after an accept spent a cell. */
  private spentCell(): void {
    this.cells = null;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** Waits for H's fnn (it may still be starting) and works out the address browsers dial. */
  async init(waitS = 60): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const info = await this.d.rpc.nodeInfo();
        this.pubkey = info.pubkey;
        this.fundingLock = info.default_funding_lock_script ?? null;
        const first = info.addresses[0];
        this.p2pAddress = withPeerId(this.d.config.hub.p2pAddress, info.pubkey) ?? (first && !first.includes("/ws") ? first : undefined);
        // fnn's WebSocket listener is the same port with /ws in the address (what fiber-js dials).
        const derived = first ? (first.includes("/ws") ? first : first.replace("/p2p/", "/ws/p2p/")) : undefined;
        const address = withPeerId(this.d.config.hub.address, info.pubkey) ?? derived;
        if (!address) throw new Error("the hub reports no address; set hub.address in the relay config");
        this.address = address;
        return;
      } catch (e) {
        if (attempt >= waitS || (e instanceof Error && e.message.includes("hub.address"))) throw new Error(`hub fnn at ${this.d.config.hub.rpcUrl}: ${e instanceof Error ? e.message : e}`);
        if (attempt % 10 === 0) this.d.log.info("waiting for the hub's fnn", { rpcUrl: this.d.config.hub.rpcUrl });
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  info(): HubInfo {
    const rm = this.d.config.realMoney;
    const price = this.d.config.ckbPrice;
    return {
      pubkey: this.pubkey,
      address: this.address,
      ...(rm ? { realMoney: { maxChannel: rm.maxChannel, maxPrice: rm.maxPrice, perViewerPerDay: rm.perViewerPerDay, perStreamerPerDay: rm.perStreamerPerDay } } : {}),
      ...(price ? { ckbPrice: { usd: price.usd, at: price.at } } : {}),
    };
  }

  /** The address a native node (a streamer's) dials; undefined if the hub reports none. */
  nativeAddress(): string | undefined {
    return this.p2pAddress;
  }

  /**
   * Checks the hub's channel to a streamer's node and, if the operator allows it, opens one.
   * Every tap to this streamer travels over it, so without a ready channel the streamer stays paused.
   *
   * The channel is one-way: every tap moves the hub's CKB to the streamer's side for good. So once
   * the hub's free balance on its ready channels falls below `refillBelowPercent` of a channel's
   * funding, it opens another beside them (H routes each payment as trampoline, over whichever
   * channel has room), and closes the drained one once nothing is in flight on it. The close puts
   * the streamer's takings on chain at their node's own lock, and gives H back what it had left.
   */
  async ensureStreamerChannel(nodePubkey: string, asset: StreamerAsset, wallet?: Script): Promise<StreamerRoute> {
    const live = await this.d.rpc.listChannels({ pubkey: nodePubkey });
    // Only channels in the streamer's asset carry its taps: a streamer that moved from CKB to a token needs a new one.
    const ready = live.filter((c) => c.state.state_name === "ChannelReady" && !c.is_acceptor && inAsset(c, asset));
    const pending = (await this.d.rpc.listChannels({ pubkey: nodePubkey, only_pending: true })).filter((c) => c.state.state_name !== "Closed" && c.state.state_name !== "ChannelReady" && inAsset(c, asset));
    if (ready.length) {
      // A channel in the hub's store is no route while the streamer's node isn't connected. After the
      // node restarts, its agent is often back before the node has dialled the hub, and a tap then could
      // only end "not charged". (Topping up waits too: closing a drained channel needs the peer.)
      if (!(await this.d.rpc.listPeers()).some((p) => p.pubkey === nodePubkey)) return "not_connected";
      await this.keepFunded(nodePubkey, asset, ready, pending.length > 0, wallet).catch((e: unknown) => this.d.log.warn("couldn't top up the hub's channel to a streamer", { nodePubkey, error: e }));
      return "ready";
    }
    if (pending.length) return "opening";
    return this.openTo(nodePubkey, asset, false, wallet);
  }

  /**
   * Can H still pay this streamer's node over its own ready channel? Asked with a dry run of one of
   * the streamer's invoices: fnn builds the route and sends nothing.
   *
   * fnn's payment history can mark H's own channel to a streamer as failing. If the streamer's node
   * refuses a TLC outright (FinalIncorrectTlcAmount, say), fnn fails the whole node in H's history,
   * at amount 0, and for hours every tap to this streamer then fails at H with "no path found",
   * though the channel is ready and funded (history.rs, fail_node). fnn forgets a channel's history
   * when the channel comes back up (graph.rs, OwnedChannelUpdateEvent::Up). So after two such dry
   * runs in a row, H drops the streamer's node, and its agent dials H again within seconds
   * (HubLink). Only when nothing is in flight on the channel, and at most once every 5 minutes.
   *
   * "failing" after the first such answer (ask again soon), "waiting" when a reset is due but held
   * back, "skipped" when there is nothing to ask about: no ready channel with room for the amount, the
   * node not connected, or an answer that isn't about the route (those are handled elsewhere).
   */
  async checkRoute(nodePubkey: string, probe: { invoice: string; amount: bigint }, asset: StreamerAsset = { kind: "ckb" }): Promise<"ok" | "failing" | "waiting" | "reset" | "skipped"> {
    const ready = (await this.d.rpc.listChannels({ pubkey: nodePubkey })).filter((c) => c.state.state_name === "ChannelReady" && !c.is_acceptor && inAsset(c, asset));
    if (!ready.some((c) => fromHex(c.local_balance) >= probe.amount)) return "skipped";
    if (!(await this.d.rpc.listPeers()).some((p) => p.pubkey === nodePubkey)) return "skipped";
    try {
      await this.d.rpc.sendPayment({ invoice: probe.invoice, dry_run: true });
      if (this.routeStrikes.delete(nodePubkey)) this.d.log.info("the hub can route to this streamer again", { nodePubkey });
      return "ok";
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!ROUTE_FAILED.test(message)) return "skipped";
      const strikes = (this.routeStrikes.get(nodePubkey) ?? 0) + 1;
      this.routeStrikes.set(nodePubkey, strikes);
      this.counters.routeFailures++;
      if (strikes < ROUTE_STRIKES) {
        this.d.log.warn("the hub found no route to a streamer over its own ready channel; checking again", { nodePubkey, amount: probe.amount.toString(), error: message });
        return "failing";
      }
      // Dropping the peer with payments in flight would hold them up: wait until the channel is quiet.
      const idle = ready.every((c) => liveTlcs(c).length === 0 && fromHex(c.offered_tlc_balance) === 0n);
      const last = this.routeResetAt.get(nodePubkey);
      if (!idle || (last !== undefined && this.now() - last < ROUTE_RESET_EVERY_MS)) return "waiting";
      await this.d.rpc.disconnectPeer(nodePubkey as never);
      this.routeResetAt.set(nodePubkey, this.now());
      this.routeStrikes.delete(nodePubkey);
      this.counters.routeResets++;
      this.d.log.warn("the hub still can't route to a streamer over its own ready channel: dropping the streamer's node, which dials back, so the channel comes back up and fnn forgets its history", { nodePubkey, error: message });
      return "reset";
    }
  }

  /** True while the hub is opening another channel to this streamer's node, or closing a drained one. */
  isRefilling(nodePubkey: string): boolean {
    return this.refilling.has(nodePubkey);
  }

  /** The hub's side of a new channel to a streamer, in the asset's smallest units. */
  private fundingOf(asset: StreamerAsset): bigint {
    const policy = this.d.config.hub.streamerChannel;
    return BigInt(asset.kind === "udt" ? policy.udtFundingAmount : policy.fundingAmount);
  }

  private async openTo(nodePubkey: string, asset: StreamerAsset, refill = false, wallet?: Script): Promise<StreamerRoute> {
    const policy = this.d.config.hub.streamerChannel;
    if (!policy.open) return "none";
    // The streamer's node dials the hub (it knows the hub's address; the hub doesn't know its).
    if (!(await this.d.rpc.listPeers()).some((p) => p.pubkey === nodePubkey)) return "not_connected";
    // An open the streamer's node can't pay its side of would sit unanswered (and look "opening" for
    // good): wait until its wallet holds its side and a change cell. If the wallet can't be read, open anyway.
    if (wallet && this.d.walletOf) {
      // Its side, 100 CKB for a CKB channel or 181 CKB for a token's, and a change cell of 61 CKB (spikes 2 and 12).
      const need = (asset.kind === "udt" ? 181n : 100n) * CKB_SHANNONS + 61n * CKB_SHANNONS;
      const has = await this.d.walletOf(wallet).catch((e: unknown) => {
        this.d.log.warn("couldn't read a streamer's wallet; opening the hub's channel anyway", { nodePubkey, error: e });
        return null;
      });
      if (has !== null && has < need) {
        // Said once until the wallet has enough again.
        if (!this.walletShort.has(nodePubkey)) this.d.log.warn(refill ? "the hub's channel to this streamer is running low, but its node can't accept another until its wallet holds more" : "not opening the hub's channel to this streamer yet: its node's wallet can't pay its side", { nodePubkey, has: has.toString(), need: need.toString() });
        this.walletShort.add(nodePubkey);
        return "wallet_empty";
      }
      this.walletShort.delete(nodePubkey);
    }
    // open_channel returns before the channel shows up as pending; don't open a second one meanwhile.
    if (this.now() - (this.opened.get(nodePubkey) ?? 0) < 60_000) return "opening";
    this.opened.set(nodePubkey, this.now());
    const funding = this.fundingOf(asset);
    try {
      await this.d.rpc.openChannel({
        pubkey: nodePubkey,
        funding_amount: toHex(funding),
        ...(asset.kind === "udt" ? { funding_udt_type_script: asset.script } : {}),
        public: false,
        one_way: true,
        tlc_fee_proportional_millionths: toHex(this.d.config.hub.feeMillionths),
      });
    } catch (e) {
      // Most often H's wallet doesn't hold enough of the token: say so once, and try again next round.
      this.opened.delete(nodePubkey);
      if (asset.kind === "udt") {
        this.note(`${nodePubkey}:udt-open-failed`, "couldn't open the hub's token channel to a streamer: does H's wallet hold enough of the token, and 181 CKB besides?", { nodePubkey, fundingAmount: funding.toString(), error: e instanceof Error ? e.message : String(e) });
        return "none";
      }
      throw e;
    }
    if (refill) this.counters.streamerRefills++;
    this.d.log.info(refill ? "the hub's channel to a streamer is running low; opening another beside it" : "opening the hub's channel to a streamer", { nodePubkey, fundingAmount: funding.toString(), asset: asset.kind });
    return "opening";
  }

  private async keepFunded(nodePubkey: string, asset: StreamerAsset, ready: Channel[], opening: boolean, wallet?: Script): Promise<void> {
    const policy = this.d.config.hub.streamerChannel;
    const below = (this.fundingOf(asset) * BigInt(policy.refillBelowPercent)) / 100n;
    if (!policy.open || below === 0n) return;
    const free = (c: Channel) => fromHex(c.local_balance);
    const total = ready.reduce((a, c) => a + free(c), 0n);
    let busy = opening;
    if (total < below && !opening) {
      if ((await this.openTo(nodePubkey, asset, true, wallet)) === "opening") busy = true;
    }
    // A drained channel beside a fuller one: close it once nothing is in flight on it.
    const best = ready.reduce((a, c) => (free(c) > free(a) ? c : a));
    if (ready.length > 1 && free(best) >= below) {
      for (const c of ready) {
        if (c === best || free(c) >= below || this.closing.has(c.channel_id)) continue;
        busy = true;
        // A removed TLC stays listed (RemoveAckConfirmed) until the channel's next commitment, which a
        // drained channel may never get: only live ones count as in flight.
        if (liveTlcs(c).length || fromHex(c.offered_tlc_balance) > 0n) continue;
        this.closing.add(c.channel_id);
        try {
          await this.d.rpc.shutdownChannel({ channel_id: c.channel_id as never, fee_rate: CLOSE_FEE_RATE as never });
          this.counters.streamerDrainedClosed++;
          this.d.log.info("closing the hub's drained channel to a streamer; their takings go on chain", { nodePubkey, channel: c.channel_id, hubLeft: free(c).toString(), streamer: c.remote_balance });
        } catch (e) {
          this.closing.delete(c.channel_id);
          throw e;
        }
      }
    }
    if (busy) this.refilling.add(nodePubkey);
    else this.refilling.delete(nodePubkey);
  }

  /** A viewer says it is about to open a channel to H. */
  register(pubkey: string): void {
    this.registered.set(pubkey, this.now() + this.d.config.accept.registrationTtlMs);
  }

  isRegistered(pubkey: string): boolean {
    return (this.registered.get(pubkey) ?? 0) > this.now();
  }

  /**
   * Drops the opens from `pubkey` that H hasn't signed for. Called when that viewer starts over,
   * or when the treasury's offer to them ran out, so the cell each one holds is free again at once.
   */
  async dropUnsignedOpens(pubkey: string): Promise<number> {
    const pending = await this.d.rpc.listChannels({ pubkey, only_pending: true });
    let dropped = 0;
    for (const c of pending) if (c.is_acceptor && UNSIGNED.has(c.state.state_name) && !this.ghosts.has(c.channel_id) && (await this.abandon(c, "the viewer started over, or the treasury's offer ran out"))) dropped++;
    return dropped;
  }

  private async abandon(c: Channel, why: string): Promise<boolean> {
    try {
      await this.d.rpc.abandonChannel(c.channel_id);
      this.counters.abandoned++;
      this.d.log.info("dropped an open that was never signed", { channel: c.channel_id, peer: c.pubkey, state: c.state.state_name, why });
      return true;
    } catch (e) {
      if (/not found/i.test(e instanceof Error ? e.message : String(e))) {
        this.ghosts.add(c.channel_id);
        this.counters.ghostOpens++;
        this.d.log.info("fnn lists an open it can't abandon (never accepted, or already gone); leaving it be", { channel: c.channel_id, peer: c.pubkey, state: c.state.state_name });
        return false;
      }
      this.d.log.warn("abandon_channel failed", { channel: c.channel_id, peer: c.pubkey, error: e });
      return false;
    }
  }

  /** Is a channel with this id on its way between H and `pubkey`, accepted by H? The treasury signs for nothing else. */
  async hasPendingChannel(pubkey: string, channelId: string): Promise<boolean> {
    const pending = await this.d.rpc.listChannels({ pubkey, only_pending: true });
    return pending.some((c) => c.channel_id === channelId && c.is_acceptor && c.state.state_name !== "Closed" && c.state.state_name !== "NegotiatingFunding");
  }

  /** True if `pubkey` has a usable channel with H, i.e. it could actually pay an invoice. */
  async hasReadyChannel(pubkey: string): Promise<boolean> {
    if ((this.readyUntil.get(pubkey) ?? 0) > this.now()) return true;
    const channels = await this.d.rpc.listChannels({ pubkey });
    const ready = channels.some((c) => c.state.state_name === "ChannelReady");
    if (ready) this.readyUntil.set(pubkey, this.now() + READY_CACHE_MS);
    return ready;
  }

  private note(key: string, msg: string, fields: Record<string, unknown>): void {
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.counters.ignored++;
    this.d.log.warn(msg, fields);
  }

  /** One pass of the accept loop. */
  async tick(): Promise<void> {
    // fnn keeps listing opens that ended `Closed / FUNDING_ABORTED` (spike 7). They hold nothing.
    let pending = (await this.d.rpc.listChannels({ only_pending: true })).filter((c) => c.state.state_name !== "Closed");
    const listed = new Set<string>(pending.map((c) => c.channel_id));
    for (const id of this.ghosts) if (!listed.has(id)) this.ghosts.delete(id);
    pending = pending.filter((c) => !this.ghosts.has(c.channel_id));

    // Opens nobody is going to finish: see UNSIGNED.
    const stale: Channel[] = [];
    for (const c of pending) if (c.is_acceptor && UNSIGNED.has(c.state.state_name) && this.now() - Number(fromHex(c.created_at)) >= this.d.config.accept.staleOpenMs) stale.push(c);
    for (const c of stale) await this.abandon(c, "it went unsigned for too long");
    if (stale.length) pending = pending.filter((c) => !stale.includes(c));

    const ids = new Set<string>(pending.map((c) => c.channel_id));
    for (const id of this.attempts.keys()) if (!ids.has(id)) this.attempts.delete(id);
    for (const id of this.noted) if (!ids.has(id.split(":")[0] ?? "")) this.noted.delete(id);

    // Accepted, funding tx not confirmed yet: each one holds one of H's cells.
    let inFlight = pending.filter((c) => c.is_acceptor && (c.state.state_name !== "NegotiatingFunding" || weAccepted(c))).length;
    const peersThisPass = new Set<string>();
    let cap: number | null = null; // counted once a waiting open is found

    for (const c of pending) {
      const waiting = c.is_acceptor && c.state.state_name === "NegotiatingFunding" && BigInt(c.local_balance) === 0n && !weAccepted(c);
      if (!waiting) continue;
      const id = c.channel_id;
      if ((this.attempts.get(id) ?? 0) >= MAX_ACCEPT_ATTEMPTS) continue;
      if (!this.isRegistered(c.pubkey)) {
        this.note(`${id}:unregistered`, "channel open from a node that didn't register; ignoring it", { channel: id, peer: c.pubkey });
        continue;
      }
      if (c.is_public) {
        this.note(`${id}:public`, "viewer asked for a public channel; ignoring it", { channel: id, peer: c.pubkey });
        continue;
      }
      const udt = c.funding_udt_type_script;
      if (udt && !this.d.udtAllowed(udt)) {
        this.note(`${id}:udt`, "viewer asked for a channel in an asset no streamer uses; ignoring it", { channel: id, peer: c.pubkey });
        continue;
      }
      // Real-money caps: no channel holds more than `maxChannel` of the viewer's CKB, and none is in a token.
      // fnn lists an incoming open's funding net of the opener's reserve (the OpenChannel message carries
      // the two apart), so the 100 CKB deposit is added back: a 300 CKB channel lists as 200.
      // Such an open is never accepted. It can't be abandoned either: fnn stops only channels it has
      // accepted (an open waiting for acceptance answers "not found"). The viewer's node gives up on it.
      const rm = this.d.config.realMoney;
      const brought = BigInt(c.remote_balance) + CROWDCUE.CKB_CHANNEL_RESERVE;
      if (rm && (udt || brought > BigInt(rm.maxChannel))) {
        if (!this.noted.has(`${id}:over-cap`)) this.counters.overCapRefused++;
        this.note(`${id}:over-cap`, udt ? "viewer asked for a channel in a token under real-money caps; not accepting it" : "viewer's open is above the real-money cap; not accepting it", { channel: id, peer: c.pubkey, funding: brought.toString(), cap: rm.maxChannel });
        continue;
      }
      if (peersThisPass.has(c.pubkey)) continue;
      cap ??= await this.capacity();
      if (inFlight >= cap) {
        // The rest wait for the next pass: a funding transaction confirms and frees its cell.
        if (cap < this.d.config.accept.maxConcurrent) this.counters.heldBackForCells++;
        break;
      }
      // One channel per viewer, whether it is ready or still opening.
      const opening = pending.some((x) => x.pubkey === c.pubkey && x.channel_id !== id && (x.state.state_name !== "NegotiatingFunding" || weAccepted(x)));
      const existing = opening ? [] : await this.d.rpc.listChannels({ pubkey: c.pubkey });
      if (opening || existing.some((x) => x.channel_id !== id && x.state.state_name !== "Closed")) {
        this.note(`${id}:second`, "viewer already has a channel with the hub; ignoring a second one", { channel: id, peer: c.pubkey });
        continue;
      }
      peersThisPass.add(c.pubkey);
      this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1);
      try {
        await this.d.rpc.acceptChannel({
          temporary_channel_id: id,
          // UDT: fnn adds the 181 CKB reserve itself. CKB: our side is exactly the 100 CKB reserve.
          funding_amount: udt ? "0x0" : CROWDCUE.ACCEPT_CKB_FUNDING,
          max_tlc_number_in_flight: CROWDCUE.VIEWER_MAX_TLC_IN_FLIGHT,
        });
        inFlight++;
        this.spentCell();
        this.counters.accepted++;
        this.d.log.info("accepted a viewer channel", { channel: id, peer: c.pubkey, asset: udt ? "udt" : "ckb" });
        this.d.onAccepted?.(c.pubkey, udt ? "udt" : "ckb");
      } catch (e) {
        this.counters.acceptFailed++;
        this.d.log.warn("accept_channel failed", { channel: id, peer: c.pubkey, attempt: this.attempts.get(id), error: e });
      }
    }

    const now = this.now();
    for (const [pubkey, until] of this.registered) if (until <= now) this.registered.delete(pubkey);
    for (const [pubkey, until] of this.readyUntil) if (until <= now) this.readyUntil.delete(pubkey);
  }

  start(): void {
    if (!this.d.config.accept.enabled) return;
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (e) {
        this.d.log.warn("accept loop: the hub's RPC didn't answer", { error: e });
      }
      if (!this.stopped) this.timer = setTimeout(() => void loop(), this.d.config.accept.pollMs);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  stats() {
    // The lock args of H's own wallet (secp256k1): where to send the CKB it opens channels with. Public, like any address.
    return { pubkey: this.pubkey, address: this.address, nativeAddress: this.p2pAddress ?? null, walletLockArgs: this.fundingLock?.args ?? null, registered: this.registered.size, cells: this.cells?.n ?? null, ...this.counters };
  }
}
