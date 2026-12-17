import { createHash } from "node:crypto";
import { type AcceptChannelParams, type Channel, FiberRpcError, FiberTransportError, type OpenChannelParams, type Script } from "@crowdcue/fiber-rpc";
import { fromHex, lockArgsOf, nodePubkeyOf, publicKeyOf, signAuth, signNodeProof, toHex } from "@crowdcue/keys";
import { type AgentToRelay, PROTOCOL_VERSION, type PooledInvoice, type RelayToAgent } from "@crowdcue/protocol";
import WebSocket from "ws";
import { RelayConfig } from "../src/config.js";
import type { HubPort } from "../src/hub.js";
import type { TreasuryChain } from "../src/treasury.js";

export const HUB_PUBKEY = `02${"ab".repeat(32)}`;
export const STREAMER_PUBKEY = `03${"cd".repeat(32)}`;
export const viewerKey = (n: number) => `02${n.toString(16).padStart(64, "0")}`;
export const TOKEN = "relay-token-0123456789";
export const hashOf = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, "0")}`;

export function channel(over: Partial<Channel> & { pubkey: string; channel_id: string }): Channel {
  return {
    is_public: false,
    is_acceptor: true,
    is_one_way: false,
    channel_outpoint: null,
    funding_udt_type_script: null,
    state: { state_name: "ChannelReady" },
    local_balance: "0x0",
    offered_tlc_balance: "0x0",
    remote_balance: "0x0",
    received_tlc_balance: "0x0",
    pending_tlcs: [],
    latest_commitment_transaction_hash: null,
    created_at: `0x${Date.now().toString(16)}`,
    enabled: true,
    tlc_expiry_delta: "0xdbba00",
    tlc_fee_proportional_millionths: "0x0",
    shutdown_transaction_hash: null,
    ...over,
  } as Channel;
}

/** H's RPC, as far as the relay uses it. */
/** H's own lock, where its CKB is. */
export const HUB_LOCK = { code_hash: `0x${"9b".repeat(32)}` as const, hash_type: "type" as const, args: `0x${"48".repeat(20)}` as const };

export class FakeHub implements HubPort {
  channels: Channel[] = [];
  accepted: AcceptChannelParams[] = [];
  failAccept = 0;
  down = false;
  calls = { listChannels: 0, acceptChannel: 0 };

  async nodeInfo() {
    if (this.down) throw new Error("connection refused");
    return { pubkey: HUB_PUBKEY, addresses: ["/ip4/127.0.0.1/tcp/8545/p2p/QmHub"], default_funding_lock_script: HUB_LOCK };
  }

  async listChannels(p: { pubkey?: string; only_pending?: boolean } = {}) {
    if (this.down) throw new Error("connection refused");
    this.calls.listChannels++;
    // As fnn 0.10.1 lists them: an open that was aborted stays under `only_pending` as Closed (spike 7).
    const pending = (c: Channel) => c.state.state_name !== "ChannelReady" && (c.state.state_name !== "Closed" || (c.state as { state_flags?: string }).state_flags === "FUNDING_ABORTED");
    // Modelled strictly: without `only_pending`, fnn is assumed to leave pending channels out. It lists
    // the active ones: ready, and shutting down until the close is on chain.
    return this.channels.filter((c) => (!p.pubkey || c.pubkey === p.pubkey) && (p.only_pending ? pending(c) : c.state.state_name === "ChannelReady" || c.state.state_name === "ShuttingDown"));
  }

  abandoned: string[] = [];
  failAbandon = false;
  /** Opens fnn lists but no longer holds: abandon_channel says "not found" and they stay listed. */
  ghosts = new Set<string>();
  abandonCalls = 0;
  async abandonChannel(channelId: string) {
    this.abandonCalls++;
    if (this.failAbandon) throw new Error("connection refused");
    if (this.ghosts.has(channelId)) throw new Error(`abandon_channel: Invalid parameter: Channel Hash256(${channelId}) not found`);
    this.abandoned.push(channelId);
    const c = this.channels.find((x) => x.channel_id === channelId);
    if (c) c.state = { state_name: "Closed", state_flags: "FUNDING_ABORTED" } as Channel["state"];
    return null;
  }

  async acceptChannel(p: AcceptChannelParams) {
    this.calls.acceptChannel++;
    if (this.failAccept > 0) {
      this.failAccept--;
      throw new Error("capacity not enough");
    }
    this.accepted.push(p);
    const c = this.channels.find((x) => x.channel_id === p.temporary_channel_id);
    if (c) c.state = { state_name: "CollaboratingFundingTx" };
    return { channel_id: p.temporary_channel_id };
  }

  shutdowns: Array<{ channel_id: string; force?: boolean; fee_rate?: string }> = [];
  async shutdownChannel(p: { channel_id: never; force?: boolean; fee_rate?: never }) {
    this.shutdowns.push(p);
    const c = this.channels.find((x) => x.channel_id === p.channel_id);
    if (c) c.state = { state_name: "ShuttingDown" } as Channel["state"];
    return null;
  }

  peers: string[] = [];
  opened: OpenChannelParams[] = [];

  async listPeers() {
    return this.peers.map((pubkey) => ({ pubkey }));
  }

  disconnected: string[] = [];
  async disconnectPeer(pubkey: never) {
    this.disconnected.push(pubkey);
    this.peers = this.peers.filter((p) => p !== pubkey);
    return null;
  }

  /** open_channel fails with this error (H's wallet short of a token, say). */
  failOpen: string | null = null;
  async openChannel(p: OpenChannelParams) {
    this.opened.push(p);
    const id = hashOf(0xd000 + this.channels.length);
    if (this.failOpen) throw new Error(this.failOpen);
    this.channels.push(channel({ pubkey: p.pubkey, channel_id: id, is_acceptor: false, is_one_way: true, state: { state_name: "NegotiatingFunding" }, ...(p.funding_udt_type_script ? { funding_udt_type_script: p.funding_udt_type_script } : {}) }));
    return { temporary_channel_id: id };
  }

  /** Free taps: what the hub's node was asked to pay, and how each payment stands. Tests end them by hand. */
  sent: string[] = [];
  payments = new Map<string, { status: string; failed_error?: string | null }>();
  /** The node answers send_payment with this error. */
  failSend: string | null = null;
  /** send_payment gets no answer: the call times out, whatever the node then does. */
  sendUnanswered = false;
  /** While set, send_payment waits for it, as on a node busy with the chain. */
  sendGate: Promise<void> | null = null;
  /** get_payment gets no answer. */
  getUnanswered = false;

  /** Dry runs (nothing sent): which invoices were checked, and the router's answer when it finds no route. */
  dryRuns: string[] = [];
  failDryRun: string | null = null;

  async sendPayment(p: { invoice: string; dry_run?: boolean }) {
    if (p.dry_run) {
      this.dryRuns.push(p.invoice);
      if (this.failDryRun) throw new FiberRpcError("send_payment", -32000, this.failDryRun);
      return { status: "Created" };
    }
    if (this.sendGate) await this.sendGate;
    if (this.failSend) throw new FiberRpcError("send_payment", -32000, this.failSend);
    this.sent.push(p.invoice);
    const pay = { status: "Inflight" };
    this.payments.set(hashOfInvoice.get(p.invoice) ?? "0x", pay);
    if (this.sendUnanswered) throw new FiberTransportError("send_payment", 0, "The operation was aborted due to timeout");
    return pay;
  }

  async getPayment(hash: `0x${string}`) {
    if (this.getUnanswered) throw new FiberTransportError("get_payment", 0, "The operation was aborted due to timeout");
    const pay = this.payments.get(hash);
    if (!pay) throw new FiberRpcError("get_payment", -32000, "Payment session not found");
    return pay;
  }

  /** The hub's own channel to a streamer's node, ready, with the node connected. */
  route(pubkey: string): void {
    this.channels.push(channel({ pubkey, channel_id: hashOf(0xe000 + this.channels.length), is_acceptor: false, is_one_way: true }));
    if (!this.peers.includes(pubkey)) this.peers.push(pubkey);
  }

  /** A viewer with a working channel. */
  ready(pubkey: string): void {
    this.channels.push(channel({ pubkey, channel_id: hashOf(0xc000 + this.channels.length) }));
  }
}

export const EFFECTS = [
  { id: "wave", name: "Wave", price: "1000000", cooldownMs: 0 },
  { id: "hat", name: "Hat", emoji: "🎩", price: "25000001", cooldownMs: 30_000 },
];

export const config = (over: Record<string, unknown> = {}) =>
  RelayConfig.parse({ host: "127.0.0.1", port: 0, streamers: [{ slug: "demo", token: TOKEN }], accept: { enabled: false }, ...over });

let serial = 1;
/** Which hash each made-up invoice pays, so the fake hub can keep a payment under it. */
export const hashOfInvoice = new Map<string, string>();
export const invoices = (n: number, lifeMs = 600_000): PooledInvoice[] =>
  Array.from({ length: n }, () => {
    const i = serial++;
    const inv = { hash: hashOf(i), invoice: `fibd1${"q".repeat(30)}${i}`, expiresAt: Date.now() + lifeMs };
    hashOfInvoice.set(inv.invoice, inv.hash);
    return inv;
  });

// ---- Viewers who sign in ------------------------------------------------------------------------

/** A viewer's keys, as a passkey would derive them. `n` makes each one different. */
export function person(n: number, device = 1) {
  const ckbKey = fromHex(n.toString(16).padStart(64, "0"));
  const fiberKey = fromHex((n * 1000 + device).toString(16).padStart(64, "0"));
  const ckbPubkey = toHex(publicKeyOf(ckbKey));
  return { ckbKey, ckbPubkey, fiberKey, args: lockArgsOf(publicKeyOf(ckbKey)), node: nodePubkeyOf(fiberKey), credential: `0x${createHash("sha256").update(`credential-${n}`).digest("hex")}` };
}
export type Person = ReturnType<typeof person>;

/** Signs in at a relay the way the pay page does. Returns the session, or the refusal. */
export async function signIn(url: string, who: Person, over: { credential?: string | null; signWith?: Person; headers?: Record<string, string>; proveNode?: boolean; proveWith?: Person } = {}) {
  const post = (path: string, body: unknown) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...over.headers }, body: JSON.stringify(body) });
  const challenge = (await (await post("/api/viewers/challenge", {})).json()) as { nonce: string; hub: string };
  const signature = signAuth((over.signWith ?? who).ckbKey, { hub: challenge.hub, node: who.node, nonce: challenge.nonce });
  const credential = over.credential === null ? undefined : (over.credential ?? who.credential);
  // The pay page's node proof: the node's own key signs for this viewer (proveWith signs with another node's key instead).
  const nodeSignature = over.proveNode || over.proveWith ? signNodeProof((over.proveWith ?? who).fiberKey, { hub: challenge.hub, viewer: who.ckbPubkey, nonce: challenge.nonce }) : undefined;
  const res = await post("/api/viewers/session", { nonce: challenge.nonce, ckbPubkey: who.ckbPubkey, nodePubkey: who.node, ...(credential ? { credential } : {}), signature, ...(nodeSignature ? { nodeSignature } : {}) });
  const body = (await res.json()) as any;
  return { status: res.status, body, auth: { authorization: `Bearer ${body.token}` } as Record<string, string> };
}

// ---- The chain, as the treasury sees it ---------------------------------------------------------

export const CKB = 100_000_000n;
export const TREASURY_KEY = `0x${"7e".repeat(32)}`;
const SECP = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8" as const;

/** A funding transaction as a test writes it: which slot it spends from, and how much. */
/** `udt`: how much of the treasury's token it takes from the slot. */
export const fundingTx = (slotLock: { args: string }, n: number, over: { spend?: bigint; bad?: string; udt?: bigint } = {}) => ({
  inputs: [{ previous_output: { tx_hash: hashOf(0xf000 + n), index: "0x0" } }],
  outputs: [{ capacity: "0x0" }],
  fake: {
    hash: hashOf(0xa000 + n),
    slot: slotLock.args,
    spend: (over.spend ?? 300n * CKB + 1000n).toString(),
    ...(over.bad ? { bad: over.bad } : {}),
    ...(over.udt !== undefined ? { udt: over.udt.toString() } : {}),
  } as { hash: string; slot: string; spend: string; bad?: string; udt?: string },
});

/**
 * A chain with balances per lock and transactions that confirm when the test says so.
 * Committing a payment moves its outputs; committing a funding transaction takes its spend from the slot.
 */
export class FakeChain implements TreasuryChain {
  balances = new Map<string, bigint>();
  /** The treasury's token, by lock args. */
  tokens = new Map<string, bigint>();
  txs = new Map<string, { status: "pending" | "committed" | "rejected"; apply: () => void }>();
  paid: Array<{ hash: string; from: string; outputs: Array<{ lock: Script; capacity: bigint }>; tokens: Array<{ lock: Script; amount: bigint }> }> = [];
  /** Each check's policy, as the treasury asked for it. */
  policies: Array<{ slotLock: Script; maxSlotSpend: bigint; udtSpend?: bigint }> = [];
  failTokens: string | null = null;
  rotated: Array<{ hash: string; args: string }> = [];
  signedWith: string[] = [];
  failPay: string | null = null;
  private n = 0;

  lockOf(key: string): Script {
    return { code_hash: SECP, hash_type: "type", args: `0x${createHash("sha256").update(key).digest("hex").slice(0, 40)}` };
  }
  slotKey(index: number): string {
    return `0x${(index + 1).toString(16).padStart(64, "0")}`;
  }
  async capacity(lock: Script) {
    return this.balances.get(lock.args) ?? 0n;
  }
  async udtBalance(lock: Script) {
    return this.tokens.get(lock.args) ?? 0n;
  }
  async check(tx: any, policy: { slotLock: Script; maxSlotSpend: bigint; udtSpend?: bigint }) {
    this.policies.push(policy);
    if (!tx?.fake) return { ok: false as const, reason: "not a transaction" };
    if (tx.fake.bad) return { ok: false as const, reason: tx.fake.bad as string };
    if (tx.fake.slot !== policy.slotLock.args) return { ok: false as const, reason: "transaction spends nothing from the slot" };
    if (BigInt(tx.fake.spend) > policy.maxSlotSpend) return { ok: false as const, reason: `slot spend ${tx.fake.spend} exceeds cap ${policy.maxSlotSpend}` };
    const udt = BigInt(tx.fake.udt ?? 0);
    if (udt > (policy.udtSpend ?? 0n)) return { ok: false as const, reason: policy.udtSpend === undefined ? "input 0 is a typed cell of the slot this grant can't spend" : `slot token spend ${udt} exceeds cap ${policy.udtSpend}` };
    return { ok: true as const, txHash: tx.fake.hash as string, slotSpend: BigInt(tx.fake.spend) };
  }
  async sign(slotKey: string, tx: any) {
    this.signedWith.push(slotKey);
    return { ...tx, witnesses: [`signed:${slotKey}`] };
  }
  async txStatus(hash: string) {
    return this.txs.get(hash)?.status ?? ("unknown" as const);
  }
  async pay(fromKey: string, outputs: Array<{ lock: Script; capacity: bigint }>, tokens: Array<{ lock: Script; amount: bigint }> = []) {
    if (this.failPay) throw new Error(this.failPay);
    if (tokens.length && this.failTokens) throw new Error(this.failTokens);
    const from = this.lockOf(fromKey).args;
    // A token cell takes 143 CKB of its own.
    const total = outputs.reduce((a, o) => a + o.capacity, 0n) + BigInt(tokens.length) * 143n * CKB;
    const tokenTotal = tokens.reduce((a, t) => a + t.amount, 0n);
    if ((this.balances.get(from) ?? 0n) < total) throw new Error("Insufficient CKB, need more capacity");
    if ((this.tokens.get(from) ?? 0n) < tokenTotal) throw new Error("Insufficient coin, need more UDT");
    const hash = hashOf(0xb000 + ++this.n);
    this.paid.push({ hash, from, outputs, tokens });
    this.txs.set(hash, {
      status: "pending",
      apply: () => {
        this.balances.set(from, (this.balances.get(from) ?? 0n) - total);
        for (const o of outputs) this.balances.set(o.lock.args, (this.balances.get(o.lock.args) ?? 0n) + o.capacity);
        this.tokens.set(from, (this.tokens.get(from) ?? 0n) - tokenTotal);
        for (const t of tokens) this.tokens.set(t.lock.args, (this.tokens.get(t.lock.args) ?? 0n) + t.amount);
      },
    });
    return hash;
  }
  async rotate(key: string) {
    const args = this.lockOf(key).args;
    if (!(this.balances.get(args) ?? 0n) && !(this.tokens.get(args) ?? 0n)) return null;
    const hash = hashOf(0xc000 + ++this.n);
    this.rotated.push({ hash, args });
    this.txs.set(hash, { status: "pending", apply: () => undefined });
    return hash;
  }

  /** A viewer's node (and the hub) broadcast the funding transaction the treasury signed. */
  broadcast(tx: ReturnType<typeof fundingTx>): void {
    this.txs.set(tx.fake.hash, {
      status: "pending",
      apply: () => {
        this.balances.set(tx.fake.slot, (this.balances.get(tx.fake.slot) ?? 0n) - BigInt(tx.fake.spend));
        if (tx.fake.udt) this.tokens.set(tx.fake.slot, (this.tokens.get(tx.fake.slot) ?? 0n) - BigInt(tx.fake.udt));
      },
    });
  }
  /** The chain confirms a transaction (all pending ones when no hash is given). */
  commit(hash?: string): void {
    for (const [h, t] of this.txs) {
      if ((hash && h !== hash) || t.status !== "pending") continue;
      t.status = "committed";
      t.apply();
    }
  }
}

/** A cue agent as the relay sees it: a WebSocket that says hello and records what comes back. */
export class TestAgent {
  ws!: WebSocket;
  got: RelayToAgent[] = [];
  closed: { code: number } | null = null;
  private waiters: Array<{ test: (m: RelayToAgent) => boolean; resolve: (m: RelayToAgent) => void }> = [];

  static async connect(url: string, over: Partial<Extract<AgentToRelay, { type: "hello" }>> = {}, opts: { expectWelcome?: boolean } = {}): Promise<TestAgent> {
    const a = new TestAgent();
    a.ws = new WebSocket(`${url.replace(/^http/, "ws")}/agent`);
    a.ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as RelayToAgent;
      a.got.push(m);
      if (m.type === "ping") a.send({ type: "pong", t: m.t });
      a.waiters = a.waiters.filter((w) => {
        if (!w.test(m)) return true;
        w.resolve(m);
        return false;
      });
    });
    a.ws.on("close", (code) => (a.closed = { code }));
    await new Promise<void>((resolve, reject) => {
      a.ws.once("open", () => resolve());
      a.ws.once("error", reject);
    });
    a.send({ type: "hello", v: PROTOCOL_VERSION, slug: "demo", token: TOKEN, name: "Demo", nodePubkey: STREAMER_PUBKEY, asset: { kind: "ckb", symbol: "CKB", decimals: 8 }, effects: EFFECTS, ...over });
    if (opts.expectWelcome !== false) await a.next("welcome");
    return a;
  }

  send(m: AgentToRelay): void {
    this.ws.send(JSON.stringify(m));
  }

  /** The next message of `type` (one already received counts). */
  next<T extends RelayToAgent["type"]>(type: T, from = 0): Promise<Extract<RelayToAgent, { type: T }>> {
    const seen = this.got.slice(from).find((m) => m.type === type);
    if (seen) return Promise.resolve(seen as Extract<RelayToAgent, { type: T }>);
    return new Promise((resolve) => this.waiters.push({ test: (m) => m.type === type, resolve: resolve as (m: RelayToAgent) => void }));
  }

  of<T extends RelayToAgent["type"]>(type: T): Array<Extract<RelayToAgent, { type: T }>> {
    return this.got.filter((m) => m.type === type) as Array<Extract<RelayToAgent, { type: T }>>;
  }

  /** Live, with `n` invoices for each effect. */
  goLive(n = 3): void {
    this.send({ type: "status", paused: null, unavailable: [] });
    for (const e of EFFECTS) this.send({ type: "invoices", effectId: e.id, items: invoices(n) });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((r) => {
      this.ws.once("close", () => r());
      this.ws.close();
    });
  }
}

export const until = async (cond: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
