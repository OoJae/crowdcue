import { createHash, randomBytes } from "node:crypto";
import { type CkbInvoice, FiberRpc, type PaymentResult, type Script, scriptToMolecule } from "@crowdcue/fiber-rpc";
import type { ApiError, GoalView, PledgeStatus, StreamerInfo, TapStatus } from "@crowdcue/protocol";
import { hubFee } from "../src/checks.js";

export const HUB = `02${"ab".repeat(32)}`;
export const STREAMER = `03${"cd".repeat(32)}`;
export const ME = `02${"11".repeat(32)}`;
export const T0 = 1_800_000_000_000;

export const info = (over: Partial<StreamerInfo> = {}): StreamerInfo => ({
  slug: "demo",
  name: "Demo",
  nodePubkey: STREAMER,
  hub: { pubkey: HUB, address: "/ip4/127.0.0.1/tcp/1/ws/p2p/QmHub" },
  asset: { kind: "ckb", symbol: "CKB", decimals: 8 },
  effects: [
    { id: "wave", name: "Wave", price: "1000000", cooldownMs: 0, available: true },
    { id: "hat", name: "Hat", price: "25000001", cooldownMs: 30_000, available: true },
  ],
  paused: null,
  hubFeeMillionths: 50_000,
  goals: [],
  ...over,
});

/** A goal as the relay shows it: "Hat rain", 2 minutes, pledges of 0.01 to 0.1 CKB. */
export const goal = (over: Partial<GoalView> = {}): GoalView => ({
  id: "g1",
  kind: "goal",
  title: "Hat rain",
  mode: "refundable",
  target: "30000000",
  options: [{ id: "go", label: "Hat rain", total: "0", pledges: 0 }],
  startedAt: T0,
  endsAt: T0 + 120_000,
  minPledge: "1000000",
  maxPledge: "10000000",
  suggested: ["1000000", "5000000"],
  reward: { effectId: "hat", name: "Hat" },
  phase: "open",
  ...over,
});

export interface Minted {
  hash: `0x${string}`;
  preimage: `0x${string}`;
  address: string;
  invoice: CkbInvoice;
}

/** A hold invoice as fnn 0.10.1 describes it. */
export function mint(over: { amount?: bigint; payee?: string; expiresInS?: number; algo?: string; trampoline?: boolean; udt?: Script; now?: number } = {}): Minted {
  const p = randomBytes(32);
  const preimage = `0x${p.toString("hex")}` as const;
  const hash = `0x${createHash("sha256").update(p).digest("hex")}` as const;
  const attrs: Array<Record<string, unknown>> = [
    { expiry_time: `0x${(over.expiresInS ?? 600).toString(16)}` },
    ...(over.trampoline === false ? [] : [{ feature: ["TRAMPOLINE_ROUTING_OPTIONAL"] }]),
    { final_htlc_minimum_expiry_delta: "0xdbba00" },
    ...(over.udt ? [{ udt_script: scriptToMolecule(over.udt) }] : []),
    { hash_algorithm: over.algo ?? "sha256" },
    { payee_public_key: over.payee ?? STREAMER },
  ];
  return {
    hash,
    preimage,
    address: `fibd1${hash.slice(2, 50)}`,
    invoice: { currency: "Fibd", amount: `0x${(over.amount ?? 1_000_000n).toString(16)}`, signature: null, data: { timestamp: `0x${(over.now ?? T0).toString(16)}`, payment_hash: hash, attrs } },
  };
}

type Script_ = "success" | "cancelled" | "hold" | "no_path_then_success" | "no_path" | "node_failure";

/**
 * The viewer's node and the relay in one object: `rpc` is a FiberRpc over a fake transport,
 * `fetch` answers the relay's HTTP API.
 */
export class World {
  clock = T0;
  minted = new Map<string, Minted>();
  byAddress = new Map<string, Minted>();
  payments = new Map<string, PaymentResult & { polls: number }>();
  calls: Array<{ method: string; params: any }> = [];
  relayCalls: Array<{ path: string; body: any; auth?: string }> = [];
  /** The chat name linked for demo, as the relay would report it. */
  link: { name: string; platform: "twitch" | "youtube" | "kick"; at: number } | null = null;
  /** The claim code demo's relay holds for this viewer, until chat uses it or it runs out. */
  linkCode: { code: string; command: string; expiresAt: number } | null = null;
  /** Set to make getting a claim code fail. */
  linkRefuse: { status: number; error: unknown } | null = null;
  /** What the next invoice's payment does. */
  script: Script_ = "success";
  /** The relay's next answer to a tap, instead of an invoice. */
  refuse: { status: number; error: ApiError } | null = null;
  /** Change the invoice the relay hands out. */
  tamper: Parameters<typeof mint>[0] | null = null;
  tamperGrant: (g: any) => any = (g) => g;
  outcomes = new Map<string, TapStatus>();
  sendFailures = 0;
  /** What a payment that found no route ends with. */
  noPathError = "Failed to build route, PathFind error: no path found";
  sendThrows: string | null = null;
  /** The node believes its channel can't carry the payment, until it reconnects to the hub. */
  poisoned = false;
  /** Sends right after a reconnect that find the channel still being re-established: "max outbound liquidity 0". */
  gapAfterReconnect = 0;
  private gapLeft = 0;
  connected = true;
  /** Whether a dial to the hub gets through. */
  hubReachable = true;
  /** What the page told the relay about being on screen, in order. */
  presence: boolean[] = [];
  /** Money locked in payments in flight on the hub channel. */
  heldOnChannel = 0n;
  /**
   * The viewer's channel with the hub. `open_channel` starts one; it is ready after `openPolls`
   * looks at the pending list. `signing`: opened with external funding, waiting for the signature.
   */
  channel: "none" | "signing" | "opening" | "ready" = "ready";
  /** The token the viewer's channel is in (its funding_udt_type_script), or null for CKB. */
  channelUdt: unknown = null;
  /** Treasury funding: the grants the relay gave, the transactions it signed, the opens the node made. */
  grantsGiven = 0;
  fundingRefuse: { status: number; error: ApiError } | null = null;
  signRefuse: { status: number; error: ApiError } | null = null;
  signedForRelay: any[] = [];
  externalOpens: any[] = [];
  submittedFunding: any[] = [];
  shutdowns: any[] = [];
  openPolls = 2;
  /** What GET /api/s/demo answers instead of the streamer: 404, or 503 before the agent has connected. */
  streamerStatus: 200 | 404 | 503 | 0 = 200;
  nodeConfig: unknown = { chain: "dev", config: "fiber:\n  chain: dev\n", spec: "name = \"ckb_dev\"\n", ckbRpcUrl: "http://ckb.test/" };
  balance = 10_000_000_000n;
  streamerInfo = info();
  /** How many polls an Inflight payment stays Inflight before it ends. */
  holdPolls = 2;
  /** Told of every get_payment, before the answer: a test can change what the relay or the node says next. */
  onPoll: ((hash: string, pay: PaymentResult & { polls: number }) => void) | null = null;

  // ---- Signed-in viewers (free taps) ------------------------------------------------------------
  /** What the relay will do for the viewer who signed in. */
  account = {
    lockArgs: `0x${"aa".repeat(20)}`,
    sponsored: null as { left: number; perViewer: number; maxPrice: string } | null,
    funding: null as null | { state: "available" | "busy" | "used" | "limit"; amount: string; expectedMs: number },
    fundingToken: null as null | { state: "available" | "busy" | "used" | "limit"; amount: string; expectedMs: number; udt: unknown },
  };
  /** What each funding request asked for ("ckb" or "udt"). */
  fundingAssets: string[] = [];
  /** The token the relay accepts now. Changing it makes the old one a 401. */
  token = "token-000000000000000001";
  tokenLifeMs = 12 * 3_600_000;
  challengeHub = HUB;
  sessionRefuse: { status: number; error: ApiError } | null = null;
  sessions: any[] = [];
  /** This wallet's channels on other devices, as GET /api/viewers/elsewhere gives them; null: an older relay. */
  elsewhere: { channels: Array<{ channelId: string; node: string; balance: string; state: "ready" | "closing"; online: boolean }>; force: boolean } | null = null;
  closedElsewhere: string[] = [];
  closeElsewhereRefuse: { status: number; error: { error: string; message?: string } } | null = null;
  /** The relay's next answer to a free tap, instead of starting one. */
  freeRefuse: { status: number; error: ApiError } | null = null;
  /** How a free tap ends, after `holdPolls` looks at its status. */
  freeScript: "fired" | "released" | "hold" | "lost" = "fired";
  free = new Map<string, { polls: number; effectId: string }>();

  // ---- Goals ------------------------------------------------------------------------------------
  goals: GoalView[] = [goal()];
  /** The relay's next answer to a pledge, instead of an invoice. */
  pledgeRefuse: { status: number; error: ApiError } | null = null;
  /** Pledges handed out, and what the relay knows of each. */
  pledges = new Map<string, PledgeStatus>();
  /**
   * When the goal closes, and how. Until then every pledge payment stays Inflight; from then on it
   * ends Success (settled) or Failed with InvoiceCancelled (released), as fnn reports it.
   */
  goalEnd: { at: number; outcome: "settled" | "released"; reason?: "missed" | "lost" | "cancelled" | "late" | "reward_failed" } | null = null;
  /** Whether the relay says why a released pledge was released (false: it lost track, e.g. restarted). */
  pledgeReasons = true;
  /** Ended goals' public records, by goal id. */
  goalLogs = new Map<string, unknown>();

  readonly rpc = new FiberRpc("fake://viewer", { transport: async (method, params) => this.handle(method, (params[0] ?? {}) as any) });

  readonly sleep = async (ms: number) => {
    this.clock += ms;
  };
  readonly now = () => this.clock;

  /** Someone typed demo's claim code in chat, as `name`. */
  claim(name: string, platform: "twitch" | "youtube" | "kick" = "twitch"): void {
    this.link = { name, platform, at: this.clock };
    this.linkCode = null;
  }

  private handle(method: string, p: any): unknown {
    this.calls.push({ method, params: p });
    switch (method) {
      case "node_info":
        return { pubkey: ME, addresses: [] };
      case "parse_invoice": {
        const m = this.byAddress.get(p.invoice);
        if (!m) throw new Error("invalid invoice");
        return { invoice: m.invoice };
      }
      case "send_payment": {
        const m = this.byAddress.get(p.invoice)!;
        if (this.sendThrows) throw new Error(this.sendThrows);
        if (this.gapLeft > 0) {
          this.gapLeft--;
          const error = `Failed to build route, Insufficient balance: max outbound liquidity 0 is insufficient, required amount: ${p.amount ?? "25000000"}`;
          // fnn keeps the failed attempt as the payment's state, and the call fails with the same words.
          this.payments.set(m.hash, { payment_hash: m.hash, created_at: "0x0", last_updated_at: "0x0", fee: p.max_fee_amount, polls: 0, status: "Failed", failed_error: error });
          throw new Error(`Send payment error: ${error}`);
        }
        const attempt = this.calls.filter((c) => c.method === "send_payment" && c.params.invoice === p.invoice).length;
        const noPath = this.poisoned || !this.connected || this.script === "no_path" || (this.script === "no_path_then_success" && attempt <= this.sendFailures);
        const base = { payment_hash: m.hash, created_at: "0x0" as const, last_updated_at: "0x0" as const, fee: p.max_fee_amount, polls: 0 };
        if (noPath) this.payments.set(m.hash, { ...base, status: "Failed", failed_error: this.noPathError });
        else this.payments.set(m.hash, { ...base, status: "Inflight" });
        return this.payments.get(m.hash);
      }
      case "get_payment": {
        const pay = this.payments.get(p.payment_hash);
        if (!pay) throw new Error("Payment session not found");
        this.onPoll?.(p.payment_hash, pay);
        const pledge = this.pledges.get(p.payment_hash);
        if (pledge) {
          if (pay.status === "Inflight" && this.goalEnd && this.clock >= this.goalEnd.at) {
            const m = this.minted.get(p.payment_hash)!;
            const goalId = "goalId" in pledge ? pledge.goalId : "g1";
            if (this.goalEnd.outcome === "settled") {
              Object.assign(pay, { status: "Success", payment_preimage: m.preimage });
              this.pledges.set(p.payment_hash, { state: "settled", goalId });
            } else {
              Object.assign(pay, { status: "Failed", failed_error: "InvoiceCancelled" });
              this.pledges.set(p.payment_hash, this.pledgeReasons ? { state: "released", goalId, reason: this.goalEnd.reason ?? "missed" } : { state: "unknown" });
            }
          } else if (pay.status === "Inflight" && pledge.state === "handed") this.pledges.set(p.payment_hash, { state: "held", goalId: pledge.goalId });
          return pay;
        }
        if (pay.status === "Inflight" && this.script !== "hold" && ++pay.polls > this.holdPolls) {
          const m = this.minted.get(p.payment_hash)!;
          if (this.script === "success" || this.script === "no_path_then_success") Object.assign(pay, { status: "Success", payment_preimage: m.preimage });
          else if (this.script === "cancelled") Object.assign(pay, { status: "Failed", failed_error: "InvoiceCancelled" });
          else if (this.script === "node_failure") Object.assign(pay, { status: "Failed", failed_error: "TemporaryNodeFailure" });
        }
        return pay;
      }
      case "list_channels": {
        const tlcs = this.heldOnChannel > 0n ? [{ id: "0x1", amount: `0x${this.heldOnChannel.toString(16)}`, payment_hash: `0x${"00".repeat(32)}`, expiry: "0x0", status: { Outbound: "Committed" } }] : [];
        const one = (state_name: string) => ({ channel_id: `0x${"aa".repeat(32)}`, pubkey: HUB, is_acceptor: false, created_at: `0x${this.clock.toString(16)}`, state: { state_name }, local_balance: `0x${this.balance.toString(16)}`, pending_tlcs: tlcs, ...(this.channelUdt ? { funding_udt_type_script: this.channelUdt } : {}) });
        if (this.channel === "opening" && p.only_pending && --this.openPolls <= 0) this.channel = "ready";
        if (p.only_pending) return { channels: this.channel === "opening" ? [one("AwaitingChannelReady")] : this.channel === "signing" ? [one("SigningCommitment")] : [] };
        return { channels: this.channel === "ready" ? [one("ChannelReady")] : [] };
      }
      case "open_channel":
        this.channel = "opening";
        this.channelUdt = p.funding_udt_type_script ?? null;
        return { temporary_channel_id: `0x${"bb".repeat(32)}` };
      case "shutdown_channel":
        this.shutdowns.push(p);
        this.channel = "none";
        return null;
      case "open_channel_with_external_funding":
        this.externalOpens.push(p);
        this.channel = "signing";
        this.channelUdt = p.funding_udt_type_script ?? null;
        return { channel_id: `0x${"aa".repeat(32)}`, unsigned_funding_tx: { inputs: [{ previous_output: { tx_hash: `0x${"f0".repeat(32)}`, index: "0x0" } }], outputs: [{ capacity: "0x1" }], witnesses: [] } };
      case "submit_signed_funding_tx":
        this.submittedFunding.push(p);
        this.channel = "opening";
        this.openPolls = 2;
        return { channel_id: p.channel_id, funding_tx_hash: `0x${"fe".repeat(32)}` };
      case "abandon_channel":
        this.channel = "none";
        return null;
      case "list_peers":
        return { peers: this.connected ? [{ pubkey: HUB, address: "/ip4/127.0.0.1/tcp/1/ws/p2p/QmHub" }] : [] };
      case "disconnect_peer":
        this.connected = false;
        return null;
      case "connect_peer":
        if (!this.hubReachable) throw new Error("dial failed");
        // Re-establishing the channel is what makes fnn drop its history.
        this.connected = true;
        this.poisoned = false;
        this.gapLeft = this.gapAfterReconnect;
        return null;
      default:
        throw new Error(`fake node: ${method} not implemented`);
    }
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    this.relayCalls.push({ path, body, ...(auth ? { auth } : {}) });
    const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
    if (this.streamerStatus === 0) throw new TypeError("fetch failed");
    if (path === "/api/node") return this.nodeConfig ? reply(200, this.nodeConfig) : reply(404, { error: "not_found" });
    const authed = (init?.headers as Record<string, string> | undefined)?.authorization === `Bearer ${this.token}`;
    if (path === "/api/viewers/challenge") return reply(200, { nonce: `nonce-${this.relayCalls.length.toString().padStart(12, "0")}`, hub: this.challengeHub, expiresAt: this.clock + 120_000 });
    if (path === "/api/viewers/session") {
      if (this.sessionRefuse) return reply(this.sessionRefuse.status, this.sessionRefuse.error);
      this.sessions.push(body);
      return reply(200, { token: this.token, expiresAt: this.clock + this.tokenLifeMs, account: this.account, hub: this.streamerInfo.hub });
    }
    if (path === "/api/viewers/presence") {
      if (!authed) return reply(401, { error: "unauthorized" });
      this.presence.push(body.visible);
      return reply(200, { ok: true });
    }
    if (path === "/api/viewers/me") return authed ? reply(200, this.account) : reply(401, { error: "unauthorized" });
    if (path === "/api/viewers/elsewhere") return !authed ? reply(401, { error: "unauthorized" }) : this.elsewhere ? reply(200, this.elsewhere) : reply(404, { error: "not_found" });
    if (path === "/api/viewers/elsewhere/close") {
      if (!authed) return reply(401, { error: "unauthorized" });
      if (this.closeElsewhereRefuse) return reply(this.closeElsewhereRefuse.status, this.closeElsewhereRefuse.error);
      const c = this.elsewhere?.channels.find((x) => x.channelId === body.channelId);
      if (!c) return reply(404, { error: "not_found" });
      this.closedElsewhere.push(body.channelId);
      c.state = "closing";
      return reply(200, { how: c.online ? "cooperative" : "force" });
    }
    if (path === "/api/viewers/funding") {
      if (!authed) return reply(401, { error: "unauthorized" });
      if (this.fundingRefuse) return reply(this.fundingRefuse.status, this.fundingRefuse.error);
      this.grantsGiven++;
      const asset = body?.asset === "udt" ? "udt" : "ckb";
      this.fundingAssets.push(asset);
      const token = asset === "udt" ? this.account.fundingToken : null;
      return reply(200, {
        id: `grant-${this.grantsGiven}-0000`,
        fundingAmount: token ? token.amount : "30000000000",
        fundingLock: { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"51".repeat(20)}` },
        expiresAt: this.clock + 300_000,
        expectedMs: 90_000,
        ...(token ? { udt: token.udt } : {}),
      });
    }
    if (/^\/api\/viewers\/funding\/[^/]+\/sign$/.test(path)) {
      if (!authed) return reply(401, { error: "unauthorized" });
      if (this.signRefuse) return reply(this.signRefuse.status, this.signRefuse.error);
      this.signedForRelay.push(body);
      return reply(200, { tx: { ...body.tx, witnesses: ["0xsigned"] } });
    }
    if (path === "/api/s/demo/sponsored") {
      if (!authed) return reply(401, { error: "unauthorized" });
      if (this.freeRefuse) return reply(this.freeRefuse.status, this.freeRefuse.error);
      const effect = this.streamerInfo.effects.find((e) => e.id === body.effectId);
      if (!effect) return reply(404, { error: "unknown_effect" });
      const m = mint({ amount: BigInt(effect.price), now: this.clock });
      this.free.set(m.hash, { polls: 0, effectId: effect.id });
      return reply(200, { hash: m.hash, effectId: effect.id, amount: effect.price });
    }
    if (path === "/api/viewers") return reply(200, { ok: true, hub: this.streamerInfo.hub });
    if (path === "/api/s/demo") {
      if (this.streamerStatus === 404) return reply(404, { error: "not_found" });
      if (this.streamerStatus === 503) return reply(503, { error: "paused", paused: "agent_offline" });
      return reply(200, this.streamerInfo);
    }
    if (path === "/api/s/demo/taps") {
      if (this.refuse) return reply(this.refuse.status, this.refuse.error);
      const effect = this.streamerInfo.effects.find((e) => e.id === body.effectId)!;
      const m = mint({ amount: BigInt(effect.price), now: this.clock, ...(this.tamper ?? {}) });
      this.minted.set(m.hash, m);
      this.byAddress.set(m.address, m);
      return reply(200, this.tamperGrant({ hash: m.hash, invoice: m.address, effectId: effect.id, amount: effect.price, fee: hubFee(BigInt(effect.price), this.streamerInfo.hubFeeMillionths).toString(), expiresAt: this.clock + 600_000 }));
    }
    if (path === "/api/s/demo/goals") return reply(200, { goals: this.goals, history: [] });
    if (path === "/api/s/demo/link" || path === "/api/s/demo/link/forget") {
      if (!authed) return reply(401, { error: "unauthorized" });
      if (path.endsWith("/forget")) (this.link = null), (this.linkCode = null);
      if (init?.method === "POST" && !path.endsWith("/forget")) {
        if (this.linkRefuse) return reply(this.linkRefuse.status, this.linkRefuse.error);
        this.linkCode = { code: "7KQ2", command: "!cue 7KQ2", expiresAt: this.clock + 600_000 };
        return reply(200, this.linkCode);
      }
      if (this.linkCode && this.linkCode.expiresAt <= this.clock) this.linkCode = null;
      return reply(200, { linked: this.link, code: this.linkCode });
    }
    const logAt = /^\/api\/s\/demo\/goals\/([^/]+)\/log$/.exec(path);
    if (logAt) return this.goalLogs.has(logAt[1]!) ? reply(200, this.goalLogs.get(logAt[1]!)) : reply(404, { error: "not_found" });
    const pledgeAt = /^\/api\/s\/demo\/goals\/([^/]+)\/pledges$/.exec(path);
    if (pledgeAt) {
      if (this.pledgeRefuse) return reply(this.pledgeRefuse.status, this.pledgeRefuse.error);
      const g = this.goals.find((x) => x.id === pledgeAt[1]);
      if (!g) return reply(404, { error: "unknown_goal" });
      // As the agent issues it: payable until 2 minutes after the goal ends.
      const m = mint({ amount: BigInt(body.amount), now: this.clock, expiresInS: Math.ceil((g.endsAt + 120_000 - this.clock) / 1000), ...(this.tamper ?? {}) });
      this.minted.set(m.hash, m);
      this.byAddress.set(m.address, m);
      this.pledges.set(m.hash, { state: "handed", goalId: g.id });
      return reply(200, this.tamperGrant({ hash: m.hash, invoice: m.address, goalId: g.id, optionId: body.optionId, amount: body.amount, fee: hubFee(BigInt(body.amount), this.streamerInfo.hubFeeMillionths).toString(), expiresAt: g.endsAt + 120_000, endsAt: g.endsAt }));
    }
    const pledgeStatus = /^\/api\/pledges\/(0x[0-9a-f]{64})$/.exec(path);
    if (pledgeStatus) return reply(200, this.pledges.get(pledgeStatus[1]!) ?? { state: "unknown" });
    if (/^\/api\/pledges\/0x[0-9a-f]{64}\/abandon$/.test(path)) return reply(200, { ok: true });
    const status = /^\/api\/taps\/(0x[0-9a-f]{64})$/.exec(path);
    const free = status ? this.free.get(status[1]!) : undefined;
    if (free) {
      if (this.freeScript === "lost") return reply(200, { state: "unknown" });
      if (this.freeScript === "hold" || ++free.polls <= this.holdPolls) return reply(200, { state: "handed" });
      return reply(200, this.freeScript === "fired" ? { state: "fired" } : { state: "released", reason: "vts_queue_full" });
    }
    if (status) return reply(200, this.outcomes.get(status[1]!) ?? (this.minted.has(status[1]!) ? { state: "handed" } : { state: "unknown" }));
    if (/^\/api\/taps\/0x[0-9a-f]{64}\/abandon$/.test(path)) return reply(200, { ok: true });
    return reply(404, { error: "not_found" });
  };

  sent(): any[] {
    return this.calls.filter((c) => c.method === "send_payment").map((c) => c.params);
  }
  abandoned(): string[] {
    return this.relayCalls.filter((c) => c.path.endsWith("/abandon")).map((c) => c.path.split("/")[3]!);
  }
  pledgeRequests(): any[] {
    return this.relayCalls.filter((c) => /\/goals\/[^/]+\/pledges$/.test(c.path)).map((c) => c.body);
  }
}
