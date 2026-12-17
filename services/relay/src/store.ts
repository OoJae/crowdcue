import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "./log.js";

/** One funded (or attempted) channel for a viewer. */
export interface GrantRecord {
  id: string;
  at: number;
  slot: number;
  amount: string;
  /** The viewer's Fiber node the channel is for. */
  node: string;
  /**
   * granted   the slot is reserved, nothing is signed
   * signed    the treasury signed a funding transaction; it isn't on chain yet
   * funded    the funding transaction is on chain. Counts against the viewer's allowance.
   * expired   the viewer never sent a transaction to sign
   * cancelled a signed transaction never reached the chain and was made unusable
   */
  state: "granted" | "signed" | "funded" | "expired" | "cancelled";
  channelId?: string;
  txHash?: string;
  fundedAt?: number;
  /** A keyed hash of the IP address that asked, for the per-address limit. */
  ip?: string;
  /** "udt": a channel in the treasury's token. Left out: CKB. */
  asset?: "udt";
}

export interface ViewerRecord {
  /** Lock args of the viewer's CKB key: their id. */
  args: string;
  firstSeen: number;
  lastSeen: number;
  /** Free taps that fired. */
  sponsoredFired: number;
  grants: GrantRecord[];
  /** Nodes that proved at sign-in they are this viewer's (one per device), the latest last. */
  nodes?: string[];
}

/** What the idle-channel policy knows of one of H's viewer channels (idle.ts). */
export interface IdleRecord {
  node: string;
  /** The channel's balances and payments in flight, as last seen: a change means it was used. */
  fingerprint: string;
  usedAt: number;
  /** H asked for it to be closed (or, "held", would have but has no watchtower). */
  closing?: { how: "coop" | "force" | "held"; at: number };
}

/** A streamer the operator invited while the relay ran (invites.ts). */
export interface InviteRecord {
  /** SHA-256 of their relay token, hex. The token itself was shown once, to the operator. */
  tokenHash: string;
  name?: string;
  createdAt: number;
  /** Revoked: their agent is refused, and the slug isn't given to anyone else. */
  revokedAt?: number;
}

/** The treasury's one-time grant to a streamer's node (treasury.streamerGrant). */
export interface StreamerGrantRecord {
  /** The node's own lock, as its agent said. */
  lock: { code_hash: string; hash_type: string; args: string };
  /**
   * pending  asked for; goes out in the treasury's next transaction
   * sent     in a transaction not yet on chain
   * done     on chain: this streamer is never sent another
   */
  state: "pending" | "sent" | "done";
  at: number;
  amount?: string;
  txHash?: string;
  sentAt?: number;
  doneAt?: number;
}

/** A viewer's chat name for one streamer, linked with a claim code (chat-links.ts). */
export interface ChatLinkRecord {
  name: string;
  platform: "twitch" | "youtube" | "kick";
  /** The platform's id for the chatter: one chat account is linked to one viewer per streamer. */
  chatter: string;
  at: number;
}

/** A streamer's Kick account, connected for their chat bot (kick.ts). The tokens are the streamer's: kept only in this file. */
export interface KickAccountRecord {
  /** Kick's id for the account: its channel's broadcaster id. */
  userId: number;
  name: string;
  access: string;
  refresh: string;
  /** When the access token runs out. */
  expiresAt: number;
  /** The relay's subscription to this channel's chat, or null while Kick hasn't one. */
  subscriptionId: string | null;
  at: number;
}

/** What one treasury slot is doing. Kept, because a restart must not hand a slot with a signed transaction outstanding to someone else. */
export type SlotState =
  | { state: "free" }
  | { state: "granted"; grantId: string; viewer: string; node: string; at: number; deadline: number }
  | { state: "signed"; grantId: string; viewer: string; node: string; at: number; signedAt: number; txHash: string; channelId: string }
  | { state: "rotating"; txHash: string | null; at: number };

export interface DayCount {
  sponsored: number;
  grants: number;
  /** Per IP address, keyed by a keyed hash of it: the address itself is never written down. */
  ips: Record<string, { s: number; g: number }>;
  /** Real-money caps (caps.ts): shannons each viewer's node spent today, fees included. */
  spent?: Record<string, string>;
  /** The same, taken by each streamer (by slug). */
  taken?: Record<string, string>;
}

interface Data {
  v: 1;
  viewers: Record<string, ViewerRecord>;
  /** SHA-256 of a passkey's credential id -> the lock args first seen with it. */
  credentials: Record<string, string>;
  days: Record<string, DayCount>;
  slots: Record<string, SlotState>;
  /** Streamer slug -> the goal-outcome key its agent first announced. */
  outcomeKeys: Record<string, string>;
  /** H's viewer channels by id, for the idle-channel policy. */
  idle: Record<string, IdleRecord>;
  /** Viewer node -> when its page was last on screen, or the viewer last did something. */
  nodes: Record<string, number>;
  /** Streamer slug -> the treasury's start-up grant to its node. */
  streamerGrants: Record<string, StreamerGrantRecord>;
  /** Streamer slug -> viewer (lock args) -> their linked chat name there. */
  chatLinks: Record<string, Record<string, ChatLinkRecord>>;
  /** Streamer slug -> their connected Kick account. */
  kick: Record<string, KickAccountRecord>;
  /** Streamer slug -> their invite, for streamers added while the relay ran. */
  invites: Record<string, InviteRecord>;
}

/** Devices kept per viewer. */
const MAX_DEVICES = 8;
const empty = (): Data => ({ v: 1, viewers: {}, credentials: {}, days: {}, slots: {}, outcomeKeys: {}, idle: {}, nodes: {}, streamerGrants: {}, chatLinks: {}, kick: {}, invites: {} });
/** A node not seen for this long is forgotten: by then the idle-channel policy has closed its channel. */
const FORGET_NODE_MS = 60 * 86_400_000;
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * What the relay must remember across restarts, as one JSON file written whole and renamed into
 * place. Without a directory it lives in memory, which is what the tests and an API-only relay use.
 */
export class RelayStore {
  private data: Data = empty();
  private readonly file: string | null;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    dir: string | null,
    private readonly log?: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.file = dir ? join(dir, "relay-state.json") : null;
    if (!dir || !this.file) return;
    mkdirSync(dir, { recursive: true });
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Data>;
      if (raw.v !== 1) throw new Error(`unknown version ${String(raw.v)}`);
      this.data = { ...empty(), ...raw } as Data;
    } catch (e) {
      // Starting empty would give everyone their free taps and funding again: stop instead.
      throw new Error(`${this.file} can't be read (${e instanceof Error ? e.message : e}). Move it away to start with no history.`);
    }
  }

  // ---- Viewers ----------------------------------------------------------------------------------

  viewer(args: string): ViewerRecord | null {
    return this.data.viewers[args] ?? null;
  }

  /** The viewer's record, made on first sight. */
  touch(args: string): ViewerRecord {
    const now = this.now();
    const v = (this.data.viewers[args] ??= { args, firstSeen: now, lastSeen: now, sponsoredFired: 0, grants: [] });
    v.lastSeen = now;
    this.changed();
    return v;
  }

  /**
   * Ties a passkey to the keys it gave the first time. Returns the lock args on record, which
   * differ from `args` when the same passkey now derives other keys (spike 6: a passkey copied
   * without its PRF secret).
   */
  bindCredential(credential: string, args: string): string {
    const known = this.data.credentials[credential];
    if (known) return known;
    this.data.credentials[credential] = args;
    this.changed();
    return args;
  }

  /** Keeps a node that proved it is this viewer's, as their latest device. At most MAX_DEVICES, oldest forgotten. */
  addDevice(args: string, node: string): void {
    const v = this.touch(args);
    const nodes = (v.nodes ?? []).filter((n) => n !== node);
    nodes.push(node);
    v.nodes = nodes.slice(-MAX_DEVICES);
    this.changed();
  }

  /** The nodes that proved they are this viewer's. */
  devicesOf(args: string): string[] {
    return this.data.viewers[args]?.nodes ?? [];
  }

  /** The viewer a node proved it belongs to, or null. */
  ownerOf(node: string): string | null {
    for (const v of Object.values(this.data.viewers)) if (v.nodes?.includes(node)) return v.args;
    return null;
  }

  // ---- Streamers --------------------------------------------------------------------------------

  /** The outcome key on record for a streamer, or null before its agent first connected. */
  outcomeKey(slug: string): string | null {
    return this.data.outcomeKeys[slug] ?? null;
  }

  /** Keeps the first outcome key a streamer's agent announces, and returns the one on record. */
  pinOutcomeKey(slug: string, key: string): string {
    const known = this.data.outcomeKeys[slug];
    if (known) return known;
    this.data.outcomeKeys[slug] = key;
    this.changed();
    return key;
  }

  invites(): Array<[string, InviteRecord]> {
    return Object.entries(this.data.invites);
  }

  invite(slug: string): InviteRecord | null {
    return this.data.invites[slug] ?? null;
  }

  addInvite(slug: string, record: InviteRecord): void {
    this.data.invites[slug] = record;
    this.changed();
  }

  /** Marks the invite revoked. False if there is none, or it already was. */
  revokeInvite(slug: string): boolean {
    const r = this.data.invites[slug];
    if (!r || r.revokedAt) return false;
    r.revokedAt = this.now();
    this.changed();
    return true;
  }

  /** Whether this store is written to disk: without a data directory, invites end with the process. */
  get persisted(): boolean {
    return this.file !== null;
  }

  streamerGrant(slug: string): StreamerGrantRecord | null {
    return this.data.streamerGrants[slug] ?? null;
  }

  streamerGrants(): Array<[string, StreamerGrantRecord]> {
    return Object.entries(this.data.streamerGrants);
  }

  setStreamerGrant(slug: string, record: StreamerGrantRecord | null): void {
    if (record) this.data.streamerGrants[slug] = record;
    else delete this.data.streamerGrants[slug];
    this.changed();
  }

  // ---- Chat names -------------------------------------------------------------------------------

  chatLink(slug: string, args: string): ChatLinkRecord | null {
    return this.data.chatLinks[slug]?.[args] ?? null;
  }

  /** Links `args` to this chat account for this streamer, unlinking whoever had it there before. Null unlinks `args`. */
  setChatLink(slug: string, args: string, record: ChatLinkRecord | null): void {
    const links = (this.data.chatLinks[slug] ??= {});
    if (record) {
      for (const [other, r] of Object.entries(links)) if (other !== args && r.platform === record.platform && r.chatter === record.chatter) delete links[other];
      links[args] = record;
    } else delete links[args];
    this.changed();
  }

  // ---- Kick accounts ----------------------------------------------------------------------------

  kickAccount(slug: string): KickAccountRecord | null {
    return this.data.kick[slug] ?? null;
  }

  kickAccounts(): Array<[string, KickAccountRecord]> {
    return Object.entries(this.data.kick);
  }

  /** The streamer whose Kick channel this is, if one connected it. */
  kickSlugOf(userId: number): string | null {
    for (const [slug, a] of Object.entries(this.data.kick)) if (a.userId === userId) return slug;
    return null;
  }

  setKickAccount(slug: string, record: KickAccountRecord | null): void {
    if (record) this.data.kick[slug] = record;
    else delete this.data.kick[slug];
    this.changed();
  }

  // ---- Idle channels ----------------------------------------------------------------------------

  idleChannel(id: string): IdleRecord | null {
    return this.data.idle[id] ?? null;
  }

  idleChannelIds(): string[] {
    return Object.keys(this.data.idle);
  }

  setIdleChannel(id: string, record: IdleRecord): void {
    this.data.idle[id] = record;
    this.changed();
  }

  forgetIdleChannel(id: string): void {
    delete this.data.idle[id];
    this.changed();
  }

  nodeSeen(node: string): number | null {
    return this.data.nodes[node] ?? null;
  }

  seeNode(node: string, at: number): void {
    this.data.nodes[node] = at;
    for (const [n, t] of Object.entries(this.data.nodes)) if (at - t > FORGET_NODE_MS) delete this.data.nodes[n];
    this.changed();
  }

  // ---- Day counters -----------------------------------------------------------------------------

  day(): DayCount {
    const key = dayOf(this.now());
    const d = (this.data.days[key] ??= { sponsored: 0, grants: 0, ips: {} });
    for (const k of Object.keys(this.data.days)) if (k < dayOf(this.now() - 2 * 86_400_000)) delete this.data.days[k];
    return d;
  }

  countSponsored(args: string, ip: string): void {
    const v = this.touch(args);
    v.sponsoredFired++;
    const d = this.day();
    d.sponsored++;
    (d.ips[ip] ??= { s: 0, g: 0 }).s++;
    this.changed();
  }

  /** What this viewer's node spent today under the real-money caps. */
  spentToday(node: string): bigint {
    return BigInt(this.day().spent?.[node] ?? "0");
  }

  /** What this streamer took today under the real-money caps. */
  takenToday(slug: string): bigint {
    return BigInt(this.day().taken?.[slug] ?? "0");
  }

  addSpend(node: string, slug: string, paid: bigint, taken: bigint): void {
    const d = this.day();
    d.spent ??= {};
    d.taken ??= {};
    d.spent[node] = (BigInt(d.spent[node] ?? "0") + paid).toString();
    d.taken[slug] = (BigInt(d.taken[slug] ?? "0") + taken).toString();
    this.changed();
  }

  /** Today's totals under the real-money caps, for the status page: no one viewer's figures. */
  spendTotals(): { spent: bigint; taken: bigint; wallets: number } {
    const d = this.day();
    const sum = (r: Record<string, string> | undefined) => Object.values(r ?? {}).reduce((a, v) => a + BigInt(v), 0n);
    return { spent: sum(d.spent), taken: sum(d.taken), wallets: Object.keys(d.spent ?? {}).length };
  }

  countGrant(ip: string): void {
    const d = this.day();
    d.grants++;
    (d.ips[ip] ??= { s: 0, g: 0 }).g++;
    this.changed();
  }

  // ---- Treasury ---------------------------------------------------------------------------------

  slot(index: number): SlotState {
    return this.data.slots[index] ?? { state: "free" };
  }

  setSlot(index: number, state: SlotState): void {
    this.data.slots[index] = state;
    this.changed();
  }

  grant(args: string, id: string): GrantRecord | null {
    return this.data.viewers[args]?.grants.find((g) => g.id === id) ?? null;
  }

  addGrant(args: string, grant: GrantRecord): void {
    const v = this.touch(args);
    v.grants.push(grant);
    // A viewer who keeps asking and never signs shouldn't grow the file without bound.
    const dead = v.grants.filter((g) => g.state === "expired" || g.state === "cancelled");
    if (dead.length > 20) v.grants = v.grants.filter((g) => !dead.slice(0, dead.length - 20).includes(g));
    this.changed();
  }

  updateGrant(args: string, id: string, patch: Partial<GrantRecord>): void {
    const g = this.grant(args, id);
    if (!g) return;
    Object.assign(g, patch);
    this.changed();
  }

  // ---- Writing ----------------------------------------------------------------------------------

  private changed(): void {
    if (!this.file) return;
    this.dirty = true;
    this.timer ??= setTimeout(() => this.flush(), 200);
  }

  /** Writes now. Called on a timer after a change, and when the relay stops. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    try {
      const tmp = `${this.file}.tmp`;
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeSync(fd, JSON.stringify(this.data));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file);
    } catch (e) {
      this.dirty = true;
      this.log?.error("couldn't write the relay's state file", { file: this.file, error: e });
    }
  }

  stats() {
    const d = this.day();
    return { viewers: Object.keys(this.data.viewers).length, today: { sponsored: d.sponsored, grants: d.grants } };
  }
}
