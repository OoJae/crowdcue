import { randomBytes } from "node:crypto";
import type { Script } from "@crowdcue/fiber-rpc";
import type { ApiError, FundingGrant, ViewerAccount } from "@crowdcue/protocol";
import type { Viewer } from "./auth.js";
import type { RelayConfig } from "./config.js";
import type { Logger } from "./log.js";
import type { RelayStore, SlotState, StreamerGrantRecord } from "./store.js";

type Refusal = { ok: false; status: number; error: ApiError };
export type FundingState = NonNullable<ViewerAccount["funding"]>["state"];
/** What a channel the treasury funds is in: CKB, or the treasury's token (config `udt`). */
export type FundingAsset = "ckb" | "udt";

/** The chain as the treasury uses it. The real one is in treasury-chain.ts; tests pass a fake. */
export interface TreasuryChain {
  /** The lock a key spends from. */
  lockOf(privateKey: string): Script;
  /** The key of funding slot `index`, derived from the treasury's key. */
  slotKey(index: number): string;
  /** CKB in live cells under a lock, in shannons. Plain cells only: a token cell's CKB isn't counted. */
  capacity(lock: Script): Promise<bigint>;
  /** How much of the treasury's token (config `udt`) a lock holds, in its smallest units. */
  udtBalance(lock: Script): Promise<bigint>;
  /**
   * Is this a funding transaction the slot may pay for? It must pay into exactly one Fiber funding
   * cell, send change only to locks that paid in, and take at most `maxSlotSpend` from the slot.
   * With `udtSpend`, the channel is in the treasury's token and the slot may lose at most that much
   * of it; without, the slot's token cells can't be spent.
   */
  check(tx: unknown, policy: { slotLock: Script; maxSlotSpend: bigint; udtSpend?: bigint }): Promise<{ ok: true; txHash: string; slotSpend: bigint } | { ok: false; reason: string }>;
  /** Signs the slot's inputs. Every other part of the transaction comes back as it was. */
  sign(slotKey: string, tx: unknown): Promise<unknown>;
  txStatus(hash: string): Promise<"committed" | "pending" | "unknown" | "rejected">;
  /**
   * Pays `outputs` from the key's own cells, and `tokens` (each in a cell of its own) from its token
   * cells. Returns the transaction's hash.
   */
  pay(fromKey: string, outputs: Array<{ lock: Script; capacity: bigint }>, tokens?: Array<{ lock: Script; amount: bigint }>): Promise<string>;
  /**
   * Moves everything under the key's lock, its token cells too, into new cells under the same lock,
   * so that a transaction signed earlier can no longer be used. Null if the lock holds nothing.
   */
  rotate(key: string): Promise<string | null>;
}

const CKB = 100_000_000n;
/** A change cell under the default lock can't be smaller than 61 CKB, so a slot must hold this much beyond what it pays. */
const MIN_CHANGE = 62n * CKB;
const REFILL_TIMEOUT_MS = 10 * 60_000;
/** Kept back for the fee when the treasury works out what it can spare. */
const FEE_MARGIN = 1n * CKB;
/** After cells for the hub commit, the indexer may take a moment to list them: don't count again until then. */
const FLOAT_QUIET_MS = 30_000;
/** After paying the hub's cells failed, try again this much later. */
const FLOAT_RETRY_MS = 5 * 60_000;
const ROTATE_RETRY_MS = 30_000;
/** Token slots are numbered from here, so their keys never meet a CKB slot's. */
const TOKEN_SLOT_BASE = 1000;

interface Slot {
  index: number;
  key: string;
  lock: Script;
  asset: FundingAsset;
  /** Plain CKB under the lock. Null until read from the chain. */
  balance: bigint | null;
  /** The token under the lock (token slots only). Null until read. */
  udt: bigint | null;
}

/**
 * Funds viewers' channels (spike 7).
 *
 * A viewer's node builds its channel's funding transaction from cells under a lock the treasury
 * names, and the treasury signs them. The rules that keep this safe:
 *
 *  - One lock ("slot") per opening in flight. Two openings spending from one lock pick the same
 *    cell, and the loser's channel never opens, without an error.
 *  - A slot is busy from the grant until its funding transaction is on chain. If a signed
 *    transaction never arrives, the slot's cells are moved before the slot is used again, so the
 *    old signature can't be used later against the next viewer.
 *  - Nothing is signed that pays anything but one Fiber funding cell, or takes more than the
 *    funding amount and a fee from the slot.
 *  - The money becomes the viewer's. So it is limited: per viewer, per IP address, per day.
 *  - Channels in a token have slots of their own, holding the token and the CKB the channel's cells
 *    take. A token grant may take at most its amount of the token; a CKB grant none of it.
 */
export class Treasury {
  private readonly slots: Slot[];
  private readonly treasuryLock: Script;
  private readonly funding: bigint;
  private readonly maxSpend: bigint;
  private readonly need: bigint;
  private readonly signing = new Set<number>();
  /** One per streamer, ever: tops its node up to this (0: no grants). */
  private readonly streamerGrantAmount: bigint;
  /** Token channels (config `udt`): the token, what goes in each, and what a token slot keeps in CKB. */
  private readonly token: { type: Script; funding: bigint; maxSpend: bigint; need: bigint } | null;
  /** Why the token slots couldn't be topped up, and not before when to try again. */
  private tokenNote: { problem: string | null; quietUntil: number; balance: bigint | null } = { problem: null, quietUntil: 0, balance: null };
  /** The treasury's own transaction in flight: slot top-ups and streamer grants. Its cells are spent one transaction at a time. */
  private refill: { txHash: string; at: number } | null = null;
  /** The treasury couldn't top the slots up: it is out of CKB, or its node isn't answering. */
  private dry: string | null = null;
  private balance: bigint | null = null;
  private readonly durations: number[] = [];
  /** The hub's wallet as last counted (hubFloat), and why the treasury couldn't top it up, if it couldn't. */
  private float: { cells: number | null; problem: string | null; quietUntil: number; carried: boolean } = { cells: null, problem: null, quietUntil: 0, carried: false };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private ticking: Promise<void> | null = null;
  readonly counters = { granted: 0, signed: 0, funded: 0, refused: 0, expired: 0, cancelled: 0, refills: 0, streamerGrants: 0, hubFloatCells: 0, tokenGranted: 0, tokenFunded: 0 };

  constructor(
    private readonly d: {
      config: NonNullable<RelayConfig["treasury"]>;
      chain: TreasuryChain;
      store: RelayStore;
      /** Has the hub's node a channel on its way with this id, from this viewer's node? */
      hubKnows: (node: string, channelId: string) => Promise<boolean>;
      /** The hub will accept a channel from this node. */
      register: (node: string) => void;
      /**
       * The hub drops the opens from this node that it hasn't signed for: each holds one of the
       * hub's cells, and a viewer who starts over would otherwise wait behind their own leftover.
       */
      dropOpens?: (node: string) => Promise<unknown>;
      /** A streamer's grant went out, or reached the chain: tell its agent. */
      onStreamerGrant?: (slug: string, grant: StreamerGrantRecord) => void;
      /** The hub's cells that can fund an accept, and its lock (config.hubFloat). Null: can't tell now. */
      hubCells?: () => Promise<{ lock: Script; cells: number } | null>;
      log: Logger;
      now?: () => number;
    },
  ) {
    const c = d.config;
    this.streamerGrantAmount = BigInt(c.streamerGrant);
    this.funding = BigInt(c.fundingAmount);
    this.maxSpend = this.funding + BigInt(c.feeAllowance);
    this.need = this.maxSpend + MIN_CHANGE;
    this.treasuryLock = d.chain.lockOf(c.privateKey);
    const u = c.udt;
    const reserve = u ? BigInt(u.reserve) + BigInt(c.feeAllowance) : 0n;
    this.token = u ? { type: u.script as Script, funding: BigInt(u.fundingAmount), maxSpend: reserve, need: reserve + MIN_CHANGE } : null;
    const slot = (index: number, asset: FundingAsset): Slot => {
      const key = d.chain.slotKey(index);
      return { index, key, lock: d.chain.lockOf(key), asset, balance: null, udt: null };
    };
    this.slots = [...Array.from({ length: c.slots }, (_, i) => slot(i, "ckb")), ...Array.from({ length: u?.slots ?? 0 }, (_, i) => slot(TOKEN_SLOT_BASE + i, "udt"))];
  }

  /** The plain CKB a free slot keeps, so it can pay its part of a channel and leave valid change. */
  private needOf(slot: Slot): bigint {
    return slot.asset === "udt" ? this.token!.need : this.need;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private state(slot: Slot): SlotState {
    return this.d.store.slot(slot.index);
  }

  private usable(slot: Slot): boolean {
    if (this.state(slot).state !== "free" || slot.balance === null || slot.balance < this.needOf(slot) || this.signing.has(slot.index)) return false;
    return slot.asset === "ckb" || (slot.udt ?? 0n) >= this.token!.funding;
  }

  /** How long an opening takes here: the median of this relay's own, or the configured guess. */
  expectedMs(): number {
    if (this.durations.length < 3) return this.d.config.expectedOpenMs;
    const s = [...this.durations].sort((a, b) => a - b);
    return Math.round(s[Math.floor(s.length / 2)]!);
  }

  private mine(args: string, asset: FundingAsset): { slot: Slot; state: Exclude<SlotState, { state: "free" | "rotating" }> } | null {
    for (const slot of this.slots) {
      if (slot.asset !== asset) continue;
      const st = this.state(slot);
      if ((st.state === "granted" || st.state === "signed") && st.viewer === args) return { slot, state: st };
    }
    return null;
  }

  /** What this viewer would be told if they asked for funding (in CKB, or in the token) now. */
  stateFor(args: string, ip: string, asset: FundingAsset = "ckb"): FundingState {
    if (asset === "udt" && !this.token) return "limit";
    const mine = this.mine(args, asset);
    if (mine) return mine.state.state === "granted" && mine.state.deadline > this.now() ? "available" : "busy";
    const funded = this.d.store.viewer(args)?.grants.filter((g) => g.state === "funded" && (g.asset ?? "ckb") === asset).length ?? 0;
    if (funded >= this.d.config.perViewer) return "used";
    const day = this.d.store.day();
    if (day.grants >= this.d.config.perDay || (day.ips[ip]?.g ?? 0) >= this.d.config.perIpPerDay) return "limit";
    if (this.slots.some((s) => s.asset === asset && this.usable(s))) return "available";
    return this.dry || (asset === "udt" && this.tokenNote.problem) ? "limit" : "busy";
  }

  account(args: string, ip: string): NonNullable<ViewerAccount["funding"]> {
    return { state: this.stateFor(args, ip), amount: this.funding.toString(), expectedMs: this.expectedMs() };
  }

  /** The same for a channel in the token, which a viewer may have besides one in CKB. Null: no token here. */
  tokenAccount(args: string, ip: string): NonNullable<ViewerAccount["fundingToken"]> | null {
    if (!this.token) return null;
    return { state: this.stateFor(args, ip, "udt"), amount: this.token.funding.toString(), expectedMs: this.expectedMs(), udt: this.token.type };
  }

  private toGrant(slot: Slot, st: Extract<SlotState, { state: "granted" }>): FundingGrant {
    const token = slot.asset === "udt" ? this.token! : null;
    return { id: st.grantId, fundingAmount: (token ? token.funding : this.funding).toString(), fundingLock: slot.lock, expiresAt: st.deadline, expectedMs: this.expectedMs(), ...(token ? { udt: token.type } : {}) };
  }

  /**
   * A streamer's agent connected and named its node's wallet. The first time (and until a grant has
   * gone out), the next pass tops the wallet up to `streamerGrant` if it holds less. Returns what is
   * on record for the streamer, or null when grants are off.
   */
  askStreamerGrant(slug: string, lock: StreamerGrantRecord["lock"]): StreamerGrantRecord | null {
    if (this.streamerGrantAmount === 0n) return null;
    const known = this.d.store.streamerGrant(slug);
    if (known && known.state !== "pending") return known;
    const record: StreamerGrantRecord = { lock, state: "pending", at: this.now() };
    this.d.store.setStreamerGrant(slug, record);
    void this.tick().catch(() => undefined);
    return record;
  }

  private async dropOpens(node: string): Promise<void> {
    await this.d.dropOpens?.(node).catch((e: unknown) => this.d.log.warn("treasury: couldn't clear a viewer's unfinished opens on the hub", { node, error: e }));
  }

  /**
   * Reserves a slot for this viewer's node. Asking again while the grant is good returns the same one.
   * Either way the viewer's node opens a channel next, so what it left unfinished on the hub is dropped first.
   */
  async grant(viewer: Viewer, ip: string, asset: FundingAsset = "ckb"): Promise<{ ok: true; grant: FundingGrant } | Refusal> {
    const refuse = (status: number, error: ApiError): Refusal => {
      this.counters.refused++;
      return { ok: false, status, error };
    };
    if (asset === "udt" && !this.token) return refuse(404, { error: "not_found", message: "this relay funds channels in CKB only" });
    const mine = this.mine(viewer.args, asset);
    if (mine?.state.state === "granted" && mine.state.deadline > this.now()) {
      // The same viewer on another device: the slot moves to the node that asked last.
      const moved = mine.state.node !== viewer.node ? mine.state.node : null;
      if (moved) {
        this.d.store.setSlot(mine.slot.index, { ...mine.state, node: viewer.node });
        this.d.store.updateGrant(viewer.args, mine.state.grantId, { node: viewer.node });
      }
      this.d.register(viewer.node);
      if (moved) await this.dropOpens(moved);
      await this.dropOpens(viewer.node);
      return { ok: true, grant: this.toGrant(mine.slot, { ...mine.state, node: viewer.node }) };
    }
    const state = this.stateFor(viewer.args, ip, asset);
    if (state === "used") return refuse(403, { error: "funding_used" });
    if (state === "limit") return refuse(429, { error: "funding_limit" });
    const slot = this.slots.find((s) => s.asset === asset && this.usable(s));
    if (state === "busy" || !slot) return refuse(503, { error: "busy", retryAfterMs: 3000 });

    const now = this.now();
    const st: Extract<SlotState, { state: "granted" }> = { state: "granted", grantId: randomBytes(12).toString("hex"), viewer: viewer.args, node: viewer.node, at: now, deadline: now + this.d.config.grantTtlMs };
    this.d.store.setSlot(slot.index, st);
    const amount = asset === "udt" ? this.token!.funding : this.funding;
    this.d.store.addGrant(viewer.args, { id: st.grantId, at: now, slot: slot.index, amount: amount.toString(), node: viewer.node, state: "granted", ip, ...(asset === "udt" ? { asset } : {}) });
    this.d.register(viewer.node);
    this.counters.granted++;
    if (asset === "udt") this.counters.tokenGranted++;
    this.d.log.info("treasury: slot reserved for a viewer's channel", { slot: slot.index, viewer: viewer.args, node: viewer.node, asset });
    await this.dropOpens(viewer.node);
    return { ok: true, grant: this.toGrant(slot, st) };
  }

  /** Signs the slot's part of the viewer's funding transaction, if it is one the treasury pays for. */
  async sign(viewer: Viewer, grantId: string, channelId: string, tx: unknown): Promise<{ ok: true; tx: unknown } | Refusal> {
    const refuse = (status: number, error: ApiError["error"], message: string): Refusal => {
      this.counters.refused++;
      this.d.log.warn("treasury: refused to sign", { viewer: viewer.args, grantId, channelId, reason: message });
      return { ok: false, status, error: { error, message } };
    };
    const slot = this.slots.find((s) => {
      const st = this.state(s);
      return (st.state === "granted" || st.state === "signed") && st.grantId === grantId && st.viewer === viewer.args;
    });
    if (!slot) return refuse(404, "not_found", "no such funding grant; ask for a new one");
    // An earlier request for this grant is still being worked on (the page gave up waiting for it): ask again shortly.
    if (this.signing.has(slot.index)) return { ok: false, status: 409, error: { error: "busy", message: "this grant is being signed already", retryAfterMs: 1000 } };
    this.signing.add(slot.index);
    try {
      const st = this.state(slot) as Extract<SlotState, { state: "granted" | "signed" }>;
      if (st.node !== viewer.node) return refuse(403, "funding_refused", "this grant is for another device");
      if (st.state === "granted" && st.deadline <= this.now()) return refuse(410, "funding_refused", "the funding grant has expired; ask for a new one");
      const known = await this.d.hubKnows(viewer.node, channelId).catch(() => null);
      // A hub busy with the chain may not answer for a while. That says nothing about the channel.
      if (known === null) return { ok: false, status: 503, error: { error: "internal", message: "the hub's node isn't answering; ask again", retryAfterMs: 2000 } };
      if (!known) return refuse(409, "funding_refused", "the hub has no channel on its way with this id from this wallet");

      const check = await this.d.chain.check(tx, slot.asset === "udt" ? { slotLock: slot.lock, maxSlotSpend: this.token!.maxSpend, udtSpend: this.token!.funding } : { slotLock: slot.lock, maxSlotSpend: this.maxSpend });
      if (!check.ok) return refuse(422, "funding_refused", check.reason);
      // Signing the same transaction twice is harmless (a retry after a lost answer). A second
      // transaction on the same slot would leave two valid signatures for one cell.
      if (st.state === "signed" && st.txHash !== check.txHash) return refuse(409, "funding_refused", "another transaction was already signed for this grant");

      const signed = await this.d.chain.sign(slot.key, tx);
      if (st.state === "granted") {
        this.d.store.setSlot(slot.index, { state: "signed", grantId, viewer: viewer.args, node: viewer.node, at: st.at, signedAt: this.now(), txHash: check.txHash, channelId });
        this.d.store.updateGrant(viewer.args, grantId, { state: "signed", txHash: check.txHash, channelId });
        this.counters.signed++;
        this.d.log.info("treasury: signed a funding transaction", { slot: slot.index, viewer: viewer.args, channelId, txHash: check.txHash, slotSpend: check.slotSpend });
      }
      return { ok: true, tx: signed };
    } finally {
      this.signing.delete(slot.index);
    }
  }

  /** One look at every slot: note what confirmed, free what expired, cancel what never arrived, top up what is short. */
  async tick(): Promise<void> {
    // One pass at a time: a second one would send a second refill.
    this.ticking ??= this.pass().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async pass(): Promise<void> {
    const c = this.d.config;
    const chain = this.d.chain;
    for (const slot of this.slots) {
      const st = this.state(slot);
      const now = this.now();
      if (st.state === "granted" && st.deadline <= now) {
        this.d.store.setSlot(slot.index, { state: "free" });
        this.d.store.updateGrant(st.viewer, st.grantId, { state: "expired" });
        this.counters.expired++;
        // Nothing was signed, so whatever that node has on its way to the hub can't complete.
        await this.dropOpens(st.node);
      } else if (st.state === "signed") {
        const status = await chain.txStatus(st.txHash);
        if (status === "committed") {
          this.d.store.setSlot(slot.index, { state: "free" });
          this.d.store.updateGrant(st.viewer, st.grantId, { state: "funded", fundedAt: now });
          this.d.store.countGrant(this.d.store.grant(st.viewer, st.grantId)?.ip ?? "unknown");
          this.counters.funded++;
          if (slot.asset === "udt") this.counters.tokenFunded++;
          this.durations.push(now - st.at);
          if (this.durations.length > 20) this.durations.shift();
          this.d.log.info("treasury: a viewer's channel is funded", { slot: slot.index, viewer: st.viewer, txHash: st.txHash, tookMs: now - st.at });
        } else if (now > st.signedAt + c.signedTtlMs) {
          // Signed, and not on chain after all this time. Make the signature worthless before the slot is used again.
          this.d.log.warn("treasury: a signed funding transaction never arrived; moving the slot's cells", { slot: slot.index, viewer: st.viewer, txHash: st.txHash });
          this.d.store.updateGrant(st.viewer, st.grantId, { state: "cancelled" });
          this.counters.cancelled++;
          await this.rotate(slot);
        }
      } else if (st.state === "rotating") {
        const status = st.txHash ? await chain.txStatus(st.txHash) : "unknown";
        if (status === "committed") this.d.store.setSlot(slot.index, { state: "free" });
        // "unknown" right after sending only means the node hasn't listed it yet.
        else if (status === "rejected" || (status === "unknown" && now > st.at + ROTATE_RETRY_MS) || now > st.at + REFILL_TIMEOUT_MS) await this.rotate(slot);
      }
      slot.balance = await chain.capacity(slot.lock);
      if (slot.asset === "udt") slot.udt = await chain.udtBalance(slot.lock);
    }

    if (this.refill) {
      const status = await chain.txStatus(this.refill.txHash);
      if (status === "committed" || status === "rejected" || this.now() > this.refill.at + REFILL_TIMEOUT_MS) {
        this.refill = null;
        if (this.float.carried) this.float.quietUntil = this.now() + FLOAT_QUIET_MS;
        this.float.carried = false;
      }
    }
    // Streamer grants out in a transaction (this process's, or one before a restart): on chain, or back in the queue.
    for (const [slug, g] of this.d.store.streamerGrants()) {
      if (g.state !== "sent" || !g.txHash) continue;
      const status = await chain.txStatus(g.txHash);
      if (status === "committed") {
        const done: StreamerGrantRecord = { ...g, state: "done", doneAt: this.now() };
        this.d.store.setStreamerGrant(slug, done);
        this.d.log.info("treasury: a streamer's grant is on chain", { slug, amount: g.amount, txHash: g.txHash });
        this.d.onStreamerGrant?.(slug, done);
      } else if (status === "rejected" || this.now() > (g.sentAt ?? g.at) + REFILL_TIMEOUT_MS) {
        this.d.store.setStreamerGrant(slug, { lock: g.lock, state: "pending", at: g.at });
        this.d.log.warn("treasury: a streamer's grant didn't reach the chain; sending it again", { slug, txHash: g.txHash, status });
      }
    }
    this.balance = await chain.capacity(this.treasuryLock);
    if (this.token) this.tokenNote.balance = await chain.udtBalance(this.treasuryLock);
    if (!this.refill) {
      const short = this.slots.filter((s) => this.state(s).state === "free" && s.balance !== null && s.balance < this.needOf(s));
      const outputs = short.map((s) => ({ lock: s.lock, capacity: this.needOf(s) - s.balance! < MIN_CHANGE ? MIN_CHANGE : this.needOf(s) - s.balance! }));
      // Token slots short of the token: topped up to one channel's worth, in the same transaction.
      const token = this.token;
      const tokenShort =
        token && this.now() >= this.tokenNote.quietUntil ? this.slots.filter((s) => s.asset === "udt" && this.state(s).state === "free" && s.udt !== null && s.udt < token.funding) : [];
      const tokens = tokenShort.map((s) => ({ lock: s.lock, amount: token!.funding - s.udt! }));
      // Streamers' nodes waiting for their grant: topped up to the grant (never less than one cell).
      const grants: Array<{ slug: string; record: StreamerGrantRecord; amount: bigint }> = [];
      for (const [slug, g] of this.d.store.streamerGrants()) {
        if (g.state !== "pending") continue;
        const has = await chain.capacity(g.lock as Script);
        if (has >= this.streamerGrantAmount) {
          // It holds enough already; asked again at its next connect, in case it spends it.
          this.d.store.setStreamerGrant(slug, null);
          continue;
        }
        const amount = this.streamerGrantAmount - has < MIN_CHANGE ? MIN_CHANGE : this.streamerGrantAmount - has;
        grants.push({ slug, record: g, amount });
        outputs.push({ lock: g.lock as Script, capacity: amount });
      }
      const planned = outputs.reduce((a, o) => a + o.capacity, 0n);
      const float = await this.floatOutputs(planned);
      if (outputs.length || float.length || tokens.length) {
        // One transaction for all of them: the treasury's own cells can only be spent one transaction at a time.
        try {
          let txHash: string | null = null;
          for (;;) {
            if (!outputs.length && !float.length && !tokens.length) break;
            try {
              txHash = await chain.pay(c.privateKey, [...outputs, ...float], tokens);
              break;
            } catch (e) {
              // The hub's cells, then the token slots, are dropped first: neither stops CKB slots being
              // topped up or streamers' grants going out, nor makes CKB funding look dry to viewers.
              const why = e instanceof Error ? e.message : String(e);
              if (float.length) {
                this.noteFloat(`couldn't pay the hub's cells (${why})`);
                this.float.quietUntil = this.now() + FLOAT_RETRY_MS;
                float.length = 0;
              } else if (tokens.length) {
                this.noteToken(`couldn't top the token slots up (${why})`);
                this.tokenNote.quietUntil = this.now() + FLOAT_RETRY_MS;
                tokens.length = 0;
                tokenShort.length = 0;
              } else throw e;
            }
          }
          if (txHash === null) {
            this.dry = null;
            return;
          }
          if (tokenShort.length) {
            this.tokenNote.problem = null;
            this.d.log.info("treasury: topping up token slots", { slots: tokenShort.map((s) => s.index), each: token!.funding.toString(), txHash });
          }
          this.refill = { txHash, at: this.now() };
          this.dry = null;
          if (float.length) {
            this.float.carried = true;
            this.counters.hubFloatCells += float.length;
            this.d.log.info("treasury: topping up the hub's wallet with cells it can accept channels from", { cells: float.length, each: float[0]!.capacity.toString(), hubHad: this.float.cells, target: c.hubFloat.cells, txHash });
          }
          if (short.length) {
            this.counters.refills++;
            this.d.log.info("treasury: topping up funding slots", { slots: short.map((s) => s.index), txHash });
          }
          for (const g of grants) {
            const sent: StreamerGrantRecord = { ...g.record, state: "sent", amount: g.amount.toString(), txHash, sentAt: this.now() };
            this.d.store.setStreamerGrant(g.slug, sent);
            this.counters.streamerGrants++;
            this.d.log.info("treasury: sending a streamer's node its grant", { slug: g.slug, amount: g.amount.toString(), txHash });
            this.d.onStreamerGrant?.(g.slug, sent);
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (this.dry !== message) this.d.log.error("treasury: couldn't pay out; channels can't be funded (nor streamers' grants sent) until it can", { error: message, treasuryBalance: this.balance });
          this.dry = message;
        }
      } else this.dry = null;
    }
  }

  /**
   * Cells for the hub's own lock, if it has fewer that can fund an accept than `hubFloat.cells`:
   * as many of the missing ones as the treasury can spare beyond what this pass already pays, and
   * beyond refilling every slot once.
   */
  private async floatOutputs(planned: bigint): Promise<Array<{ lock: Script; capacity: bigint }>> {
    const f = this.d.config.hubFloat;
    if (!f.cells || !this.d.hubCells || this.now() < this.float.quietUntil) return [];
    let hub: { lock: Script; cells: number } | null;
    try {
      hub = await this.d.hubCells();
    } catch (e) {
      this.noteFloat(`couldn't count the hub's cells (${e instanceof Error ? e.message : e})`);
      return [];
    }
    if (!hub) return [];
    this.float.cells = hub.cells;
    const missing = f.cells - hub.cells;
    if (missing <= 0) {
      this.float.problem = null;
      return [];
    }
    const each = BigInt(f.cellCkb) * CKB;
    const keep = this.slots.reduce((a, s) => a + this.needOf(s), 0n);
    const spare = (this.balance ?? 0n) - planned - keep - MIN_CHANGE - FEE_MARGIN;
    const n = spare > 0n ? Math.min(missing, Number(spare / each)) : 0;
    if (n <= 0) {
      this.noteFloat(`the treasury can't spare ${f.cellCkb} CKB for another of the hub's cells; it keeps enough to refill every slot once`);
      return [];
    }
    this.float.problem = null;
    return Array.from({ length: n }, () => ({ lock: hub.lock, capacity: each }));
  }

  /** Said once, until it changes. */
  private noteToken(problem: string): void {
    if (this.tokenNote.problem !== problem) this.d.log.warn(`treasury: ${problem}`, { tokenBalance: this.tokenNote.balance?.toString() ?? null });
    this.tokenNote.problem = problem;
  }

  /** Said once, until it changes. */
  private noteFloat(problem: string): void {
    if (this.float.problem !== problem) this.d.log.warn(`treasury: ${problem}`, { hubCells: this.float.cells, target: this.d.config.hubFloat.cells });
    this.float.problem = problem;
  }

  private async rotate(slot: Slot): Promise<void> {
    try {
      const txHash = await this.d.chain.rotate(slot.key);
      // Nothing under the lock: nothing a stale signature could spend either.
      this.d.store.setSlot(slot.index, txHash ? { state: "rotating", txHash, at: this.now() } : { state: "free" });
    } catch (e) {
      // Most likely the funding transaction went in after all and spent the cells: the next pass sees it.
      this.d.store.setSlot(slot.index, { state: "rotating", txHash: null, at: this.now() });
      this.d.log.warn("treasury: moving a slot's cells failed; trying again", { slot: slot.index, error: e });
    }
  }

  start(): void {
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (e) {
        this.d.log.warn("treasury: the chain didn't answer", { error: e });
      }
      if (!this.stopped) this.timer = setTimeout(() => void loop(), this.d.config.tickMs);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  stats() {
    const by: Record<string, number> = {};
    for (const s of this.slots) by[this.state(s).state] = (by[this.state(s).state] ?? 0) + 1;
    return {
      lock: this.treasuryLock,
      balance: this.balance?.toString() ?? null,
      slots: by,
      slotsFunded: this.slots.filter((s) => s.asset === "ckb" && s.balance !== null && s.balance >= this.need).length,
      token: this.token
        ? {
            fundingAmount: this.token.funding.toString(),
            balance: this.tokenNote.balance?.toString() ?? null,
            slotsFunded: this.slots.filter((s) => s.asset === "udt" && s.balance !== null && s.balance >= this.token!.need && (s.udt ?? 0n) >= this.token!.funding).length,
            problem: this.tokenNote.problem,
          }
        : null,
      fundingAmount: this.funding.toString(),
      streamerGrant: this.streamerGrantAmount.toString(),
      expectedMs: this.expectedMs(),
      problem: this.dry,
      hubFloat: this.d.config.hubFloat.cells ? { target: this.d.config.hubFloat.cells, cellCkb: this.d.config.hubFloat.cellCkb, hubCells: this.float.cells, problem: this.float.problem } : null,
      ...this.counters,
    };
  }
}
