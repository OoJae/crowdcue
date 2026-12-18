import { type Channel, type FiberRpc, type Hex, type Script, fromHex, liveTlcs, toHex } from "@crowdcue/fiber-rpc";
import type { FundingGrant, HubInfo } from "@crowdcue/protocol";
import type { RelaySession } from "./account.js";
import { type RelayClient, RelayError } from "./relay-client.js";
import type { KeyValueStore } from "./store.js";

export interface HubChannel {
  state: "none" | "opening" | "ready";
  /** The viewer's side of the ready channel(s), in the smallest unit. Includes money held by taps in flight. */
  balance: bigint;
  /** Money locked in taps that haven't ended. */
  held: bigint;
  channels: Channel[];
}

/**
 * Which of a node's channels with the hub count: those in CKB (`null`), those in one token (its
 * type script), or all of them (`undefined`, for callers that only ever use one). A wallet can hold
 * a CKB channel and a token channel with the hub at once, for streamers who price in each.
 */
export type ChannelAsset = Script | null | undefined;

export const inChannelAsset = (c: Pick<Channel, "funding_udt_type_script">, asset: ChannelAsset): boolean =>
  asset === undefined ? true : asset === null ? !c.funding_udt_type_script : !!c.funding_udt_type_script && c.funding_udt_type_script.code_hash === asset.code_hash && c.funding_udt_type_script.hash_type === asset.hash_type && c.funding_udt_type_script.args === asset.args;

/** The channel asset a streamer's prices are in: CKB, or their token's type script. */
export const channelAssetOf = (asset: { kind: "ckb" } | { kind: "udt"; script: unknown }): Script | null => (asset.kind === "udt" ? (asset.script as Script) : null);

/** The viewer's channel with the hub, as the pay page shows it: the ones in `asset`. */
export async function hubChannel(rpc: FiberRpc, hubPubkey: string, asset?: ChannelAsset): Promise<HubChannel> {
  const ready = (await rpc.listChannels({ pubkey: hubPubkey })).filter((c) => c.state.state_name === "ChannelReady" && inChannelAsset(c, asset));
  if (ready.length) {
    const held = ready.reduce((a, c) => a + liveTlcs(c).reduce((b, t) => b + ("Outbound" in t.status ? fromHex(t.amount) : 0n), 0n), 0n);
    return { state: "ready", balance: ready.reduce((a, c) => a + fromHex(c.local_balance), 0n), held, channels: ready };
  }
  const pending = (await rpc.listChannels({ pubkey: hubPubkey, only_pending: true }).catch(() => [])).filter((c) => c.state.state_name !== "Closed" && c.state.state_name !== "ChannelReady" && inChannelAsset(c, asset));
  return { state: pending.length ? "opening" : "none", balance: 0n, held: 0n, channels: pending };
}

/** `queued` and `signing` happen only when the treasury funds the channel. */
export type OpenStep = "registering" | "connecting" | "queued" | "opening" | "signing" | "waiting" | "ready";

const REDIAL_MS = 5000;
/** Shown to the viewer as it is. */
export const HUB_UNREACHABLE = "Your wallet couldn't reach the hub. Nothing was spent. Check your connection and try again.";
export const STILL_CONFIRMING = "The network is taking longer than usual to confirm your channel. Nothing is lost: press “Open my wallet” to keep waiting for the same channel.";
export const OPEN_FAILED = "The hub couldn't start your channel just now. Nothing was spent. Try again in a moment.";
/** An open from the wallet's own CKB whose funding transaction was never agreed (a wallet left with too little change, say). */
export const OPEN_STALLED = "Your channel didn't get started: after three minutes your wallet and the hub still hadn't agreed its funding transaction, so it was called off. Nothing left your wallet. Try again; if your wallet is nearly empty, bring a little less.";

/** How long an open from the wallet's own CKB may sit with nobody signing before it is called off. */
export const UNSIGNED_STALL_MS = 3 * 60_000;
/** How long `open_channel` itself may take to answer. */
const OPEN_CALL_MS = 2 * 60_000;

type Timing = { sleep: (ms: number) => Promise<void>; now: () => number };

/**
 * Dials the hub until it is a peer. One dial can be lost (the hub restarting, a socket that drops
 * as it opens), so dial again every few seconds, and say so after a minute instead of leaving the
 * viewer looking at a spinner.
 */
async function connectToHub(rpc: FiberRpc, hub: HubInfo, by: number, t: Timing): Promise<void> {
  const connected = async () => (await rpc.listPeers()).some((p) => p.pubkey === hub.pubkey);
  let dialled = Number.NEGATIVE_INFINITY;
  while (!(await connected())) {
    if (t.now() > by) throw new Error(HUB_UNREACHABLE);
    if (t.now() - dialled >= REDIAL_MS) {
      dialled = t.now();
      await rpc.connectPeer({ address: hub.address }).catch(() => undefined);
    }
    await t.sleep(250);
  }
}

/**
 * fnn lists the hub as a peer as soon as the connection is up, but refuses to open a channel to it
 * until the hub's Init message has arrived ("…'s feature not found, waiting for peer to send Init
 * message"). Over a slow link that comes a few hundred milliseconds later: in the WAN load run, 5 of
 * 17 viewers in California opened too soon. So ask again, briefly, while that is the answer.
 */
const AWAITING_INIT = /waiting for peer to send Init message/i;
const INIT_WAIT_MS = 15_000;

async function oncePeerReady<T>(open: () => Promise<T>, t: Timing): Promise<T> {
  const by = t.now() + INIT_WAIT_MS;
  for (;;) {
    try {
      return await open();
    } catch (e) {
      if (!AWAITING_INIT.test(e instanceof Error ? e.message : String(e)) || t.now() >= by) throw e;
      await t.sleep(250);
    }
  }
}

/**
 * The states an open is in before either side has signed the funding transaction. Abandoning an
 * open in one of them loses nothing: the transaction can't confirm.
 *
 * An open paid with the viewer's own CKB passes through them in milliseconds once the hub has
 * accepted. One the treasury pays for stops in `SigningCommitment` until the treasury's signature
 * is handed to the node, and stays there if the page went away first (M2 probe).
 */
const UNSIGNED = new Set(["NegotiatingFunding", "CollaboratingFundingTx", "SigningCommitment"]);

/** Abandons this node's opens to the hub that nobody signed for. `keep` is left alone. Resolves to how many went. */
export async function dropUnsignedOpens(rpc: FiberRpc, hubPubkey: string, opts: { olderThanMs?: number; keep?: string; now?: () => number } = {}): Promise<number> {
  const now = (opts.now ?? Date.now)();
  const pending = await rpc.listChannels({ pubkey: hubPubkey, only_pending: true }).catch(() => []);
  let dropped = 0;
  for (const c of pending) {
    if (c.is_acceptor || !UNSIGNED.has(c.state.state_name) || c.channel_id === opts.keep) continue;
    if (opts.olderThanMs && now - Number(fromHex(c.created_at)) < opts.olderThanMs) continue;
    if (await rpc.abandonChannel(c.channel_id).then(() => true, () => false)) dropped++;
  }
  return dropped;
}

/**
 * Opens the viewer's channel to the hub, paid from the viewer's own CKB (M1; the treasury funds it
 * from M2). The relay is told first, because the hub accepts channels only from nodes that registered.
 */
export async function openHubChannel(
  rpc: FiberRpc,
  relay: RelayClient,
  hub: HubInfo,
  opts: {
    /** The viewer's side: shannons, or the token's smallest units with `udt`. */
    fundingAmount: bigint;
    /** Open the channel in this token (its type script) instead of CKB. */
    udt?: Script;
    onStep?: (step: OpenStep) => void;
    /** For the whole opening, most of which is the chain confirming the funding transaction. */
    timeoutMs?: number;
    /** For reaching the hub, which takes a second when it works. */
    connectTimeoutMs?: number;
    /** For `open_channel` to answer, in real time. */
    openCallMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): Promise<Channel> {
  const step = opts.onStep ?? (() => undefined);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.timeoutMs ?? 180_000);
  const me = (await rpc.nodeInfo()).pubkey;

  step("registering");
  await relay.registerViewer(me);

  step("connecting");
  await connectToHub(rpc, hub, Math.min(deadline, now() + (opts.connectTimeoutMs ?? 60_000)), { sleep, now });

  // An open that has sat unsigned for half a minute isn't going anywhere (a treasury-funded one
  // whose page went away, or a request the hub never took). Waiting for it would wait for ever.
  await dropUnsignedOpens(rpc, hub.pubkey, { olderThanMs: 30_000, now });
  const asset = opts.udt ?? null;
  const before = await hubChannel(rpc, hub.pubkey, asset);
  if (before.state === "ready") return before.channels[0]!;
  if (before.state === "none") {
    step("opening");
    // A node that never answers would leave the page on "Opening your channel" for ever.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      oncePeerReady(() => rpc.openChannel({ pubkey: hub.pubkey, funding_amount: toHex(opts.fundingAmount), public: false, ...(opts.udt ? { funding_udt_type_script: opts.udt } : {}) }), { sleep, now }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(OPEN_FAILED)), opts.openCallMs ?? OPEN_CALL_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  step("waiting");
  let lastRegistered = now();
  const waitingSince = now();
  for (;;) {
    const ch = await hubChannel(rpc, hub.pubkey, asset);
    if (ch.state === "ready") {
      step("ready");
      return ch.channels[0]!;
    }
    // Nobody has signed a funding transaction after minutes: it isn't coming. Before this, such an
    // open sat at "opening" until the deadline, then said the network was slow (a wallet of 300 CKB
    // opening 299, which leaves no change cell, 17 Dec 2026). Calling it off loses nothing.
    if (ch.state === "opening" && now() - waitingSince > UNSIGNED_STALL_MS && ch.channels.every((c) => !c.is_acceptor && UNSIGNED.has(c.state.state_name))) {
      await dropUnsignedOpens(rpc, hub.pubkey, { now });
      throw new Error(OPEN_STALLED);
    }
    if (now() > deadline) throw new Error(STILL_CONFIRMING);
    // Keep the registration fresh while the hub's accept loop gets to us.
    if (now() - lastRegistered > 60_000) {
      lastRegistered = now();
      await relay.registerViewer(me).catch(() => undefined);
    }
    await sleep(1000);
  }
}

// ---- A channel the treasury pays for -------------------------------------------------------------

const PENDING_OPEN_KEY = "crowdcue.funding.v1";
/** An open that was sent to the relay for signing: enough to finish it after a reload. */
interface PendingOpen {
  hub: string;
  grantId: string;
  channelId: string;
  tx: unknown;
  /** When the grant runs out; older saves don't have it. */
  expiresAt?: number;
}
const readPendingOpen = (store: KeyValueStore | undefined, hub: string): PendingOpen | null => {
  try {
    const p = JSON.parse(store?.getItem(PENDING_OPEN_KEY) ?? "null") as PendingOpen | null;
    return p && p.hub === hub && typeof p.channelId === "string" && typeof p.grantId === "string" ? p : null;
  } catch {
    return null;
  }
};
const writePendingOpen = (store: KeyValueStore | undefined, p: PendingOpen | null): void => {
  try {
    store?.setItem(PENDING_OPEN_KEY, JSON.stringify(p));
  } catch {
    // Without storage a reload mid-open starts over, which costs a few seconds and no money.
  }
};

/** An earlier page load sent a treasury-funded open to the relay and didn't see it through. */
export function hasSavedFundedOpen(store: KeyValueStore, hubPubkey: string): boolean {
  return readPendingOpen(store, hubPubkey) !== null;
}

/**
 * Opens the viewer's channel to the hub with the treasury's CKB, so a new viewer needs none.
 *
 *  1. The relay reserves a funding slot for this viewer and tells the hub to expect their node.
 *  2. This node opens the channel, building the funding transaction from the slot's cells
 *     (`funding_lock_script`). The money is the viewer's from then on: `shutdown_script` is their
 *     own lock, which only their CKB key opens.
 *  3. The relay checks that transaction and signs the slot's inputs; this node submits it.
 *
 * Nothing here can cost the viewer money: they have none in it until the channel is theirs.
 * A reload at any point is picked up: an open that was signed is waited for, one that reached the
 * relay is signed again and submitted, and anything earlier is abandoned and started over.
 *
 * Throws `RelayError` when the relay won't fund this viewer (`funding_used`, `funding_limit`,
 * `busy` after `queueTimeoutMs`, `funding_refused`), and an `Error` with words for the viewer otherwise.
 */
export async function openFundedChannel(
  rpc: FiberRpc,
  session: RelaySession,
  hub: HubInfo,
  opts: {
    /** Where the viewer's side goes when the channel closes: their own lock. */
    shutdownScript: Script;
    /** Remembers an open across a reload. `localStorage` fits. */
    store?: KeyValueStore;
    onStep?: (step: OpenStep) => void;
    onGrant?: (grant: FundingGrant) => void;
    /** For the chain to confirm the funding transaction. */
    timeoutMs?: number;
    connectTimeoutMs?: number;
    /** How long to keep asking while every funding slot is in use. */
    queueTimeoutMs?: number;
    /** What the channel is in: CKB (null, the default) or a token's type script. The grant must be in the same. */
    asset?: Script | null;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): Promise<Channel> {
  const step = opts.onStep ?? (() => undefined);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const store = opts.store;
  const asset = opts.asset ?? null;

  step("connecting");
  await connectToHub(rpc, hub, now() + (opts.connectTimeoutMs ?? 60_000), { sleep, now });

  // The relay checks the transaction against the chain and asks the hub about it before signing.
  // Either can be slow or not answer for a while; signing twice is harmless, so ask again until the
  // grant runs out. A refusal ends it at once.
  const sign = async (grantId: string, req: { channelId: string; tx: unknown }, until: number): Promise<unknown> => {
    for (let wait = 1000; ; wait = Math.min(wait * 2, 8000)) {
      try {
        return await session.signFunding(grantId, req);
      } catch (e) {
        const again = e instanceof RelayError && (e.status === 0 || e.status >= 500 || e.api.error === "busy");
        const pause = e instanceof RelayError ? (e.api.retryAfterMs ?? wait) : wait;
        if (!again || now() + pause >= until) throw e;
        await sleep(pause);
      }
    }
  };

  const submit = async (channelId: string, signed: unknown) => {
    try {
      await rpc.submitSignedFundingTx(channelId as Hex, signed);
    } catch (e) {
      // The page reloaded after the node took it: fine.
      if (!/already been submitted/i.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  };

  const before = await hubChannel(rpc, hub.pubkey, asset);
  if (before.state === "ready") {
    writePendingOpen(store, null);
    return before.channels[0]!;
  }
  // What an earlier page load left on its way.
  let onItsWay = before.channels.some((c) => !c.is_acceptor && !UNSIGNED.has(c.state.state_name));
  const saved = readPendingOpen(store, hub.pubkey);
  if (!onItsWay && saved && before.channels.some((c) => c.channel_id === saved.channelId && c.state.state_name === "SigningCommitment")) {
    step("signing");
    try {
      await submit(saved.channelId, await sign(saved.grantId, { channelId: saved.channelId, tx: saved.tx }, saved.expiresAt ?? now() + 60_000));
      onItsWay = true;
    } catch {
      // The offer ran out, or the hub let go of the channel. Start over below.
    }
  }
  if (!onItsWay) {
    await dropUnsignedOpens(rpc, hub.pubkey);
    writePendingOpen(store, null);

    step("registering");
    const queueBy = now() + (opts.queueTimeoutMs ?? 120_000);
    let grant: FundingGrant;
    for (;;) {
      try {
        grant = await session.funding(asset ? "udt" : "ckb");
        break;
      } catch (e) {
        if (!(e instanceof RelayError) || e.api.error !== "busy" || now() > queueBy) throw e;
        step("queued");
        await sleep(Math.min(e.api.retryAfterMs ?? 3000, 10_000));
      }
    }
    // A relay that funds a token other than this streamer's can't open the channel they need.
    if (asset ? !grant.udt || !inChannelAsset({ funding_udt_type_script: grant.udt as Script }, asset) : !!grant.udt) throw new Error(OPEN_FAILED);
    opts.onGrant?.(grant);

    step("opening");
    let opened: { channel_id: string; unsigned_funding_tx: unknown };
    try {
      // Resolves once the hub has accepted and both nodes have built the transaction.
      opened = await oncePeerReady(
        () =>
          rpc.openChannelWithExternalFunding({
            pubkey: hub.pubkey,
            funding_amount: toHex(BigInt(grant.fundingAmount)),
            public: false,
            shutdown_script: opts.shutdownScript,
            funding_lock_script: grant.fundingLock as Script,
            ...(grant.udt ? { funding_udt_type_script: grant.udt as Script } : {}),
          }),
        { sleep, now },
      );
    } catch (e) {
      await dropUnsignedOpens(rpc, hub.pubkey);
      throw new Error(OPEN_FAILED, { cause: e });
    }
    writePendingOpen(store, { hub: hub.pubkey, grantId: grant.id, channelId: opened.channel_id, tx: opened.unsigned_funding_tx, expiresAt: grant.expiresAt });

    step("signing");
    try {
      await submit(opened.channel_id, await sign(grant.id, { channelId: opened.channel_id, tx: opened.unsigned_funding_tx }, grant.expiresAt));
    } catch (e) {
      // Not signed, or not taken by the node: this open can't complete.
      await rpc.abandonChannel(opened.channel_id as Hex).catch(() => undefined);
      writePendingOpen(store, null);
      if (e instanceof RelayError) throw e;
      throw new Error(OPEN_FAILED, { cause: e });
    }
  }

  step("waiting");
  const deadline = now() + (opts.timeoutMs ?? 180_000);
  let gone = 0;
  for (;;) {
    const ch = await hubChannel(rpc, hub.pubkey, asset);
    if (ch.state === "ready") {
      writePendingOpen(store, null);
      step("ready");
      return ch.channels[0]!;
    }
    // The funding transaction was dropped (the hub or the chain refused it): nothing is on its way
    // any more. Seen twice running, because a channel that becomes ready between the two lists
    // `hubChannel` reads is in neither of them for that one look.
    gone = ch.state === "none" ? gone + 1 : 0;
    if (gone >= 2) {
      writePendingOpen(store, null);
      throw new Error(OPEN_FAILED);
    }
    if (now() > deadline) throw new Error(STILL_CONFIRMING);
    await sleep(1000);
  }
}
