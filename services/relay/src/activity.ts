import { appendFileSync, createReadStream, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { ActivityEvent, Asset, GoalLog, PauseReason, ReleaseReason } from "@crowdcue/protocol";
import type { Logger } from "./log.js";

/** A free tap's mark is forgotten after this, if its outcome never came. */
const SPONSORED_TTL_MS = 6 * 3600_000;
const DAY_MS = 86_400_000;

/** What the record needs of a streamer's session: whether taps are taken, and the unit of its prices. */
export interface LiveSource {
  readonly slug: string;
  readonly paused: PauseReason | null;
  readonly hello: { asset: Asset } | null;
}

/** How one tap ended, as the session tells it. `viewer` is the node that asked for the invoice. */
export interface TapOutcome {
  hash: string;
  effectId: string;
  viewer: string;
  amount: string;
  state: "fired" | "released";
  reason?: ReleaseReason;
}

/**
 * The pilot's activity record (docs/runbook.md, "Pilot report"): one JSON line per thing the report
 * counts, appended to `activity.jsonl` in the relay's data directory. It holds no keys, addresses or
 * names: viewers are keyed hashes of their lock args (a node's key until they sign in), visits a
 * keyed hash of the address, made with the relay's secret.
 *
 * Nothing here can stop a tap or a sign-in: a write that fails is counted and logged, once a minute.
 */
export class ActivityRecord {
  private readonly file: string | null;
  private readonly whoOfNode = new Map<string, string>();
  private readonly sponsored = new Map<string, number>();
  private readonly once = new Set<string>();
  private onceDay = -1;
  private readonly live = new Map<string, boolean>();
  private readonly goals = new Set<string>();
  private lastFailLog = 0;
  readonly counters = { written: 0, failed: 0 };

  constructor(
    private readonly d: {
      /** The relay's data directory; null keeps nothing (the record is off). */
      dir: string | null;
      /** A keyed hash of `value` under `kind`: the relay's secret, so the same viewer gives the same tag after a restart. */
      tag: (kind: string, value: string) => string;
      /** The lock args a node proved it belongs to, if the relay knows. */
      ownerOf: (node: string) => string | null;
      /** The streamers, looked at before each visit, sign-in and tap so a stream's start is always written first. */
      streams?: () => Iterable<LiveSource>;
      log: Logger;
      now?: () => number;
    },
  ) {
    this.file = d.dir ? join(d.dir, "activity.jsonl") : null;
  }

  get enabled(): boolean {
    return this.file !== null;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private write(event: ActivityEvent): void {
    if (!this.file) return;
    try {
      mkdirSync(this.d.dir!, { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(event)}\n`);
      this.counters.written++;
    } catch (e) {
      this.counters.failed++;
      const now = this.now();
      if (now - this.lastFailLog > 60_000) {
        this.lastFailLog = now;
        this.d.log.warn("couldn't write the activity record", { error: e instanceof Error ? e.message : String(e), failed: this.counters.failed });
      }
    }
  }

  /** True the first time `key` is seen today (UTC). */
  private firstToday(key: string): boolean {
    const day = Math.floor(this.now() / DAY_MS);
    if (day !== this.onceDay) {
      this.once.clear();
      this.onceDay = day;
    }
    if (this.once.has(key)) return false;
    this.once.add(key);
    return true;
  }

  /** A viewer's pseudonym: from their lock args when the node is known to be theirs, else from the node. */
  whoOf(node: string): string {
    const known = this.whoOfNode.get(node);
    if (known) return known;
    const args = this.d.ownerOf(node);
    const who = args ? `v${this.d.tag("activity-viewer", args)}` : `n${this.d.tag("activity-node", node)}`;
    this.whoOfNode.set(node, who);
    return who;
  }

  // ---- Events -----------------------------------------------------------------------------------

  start(): void {
    this.write({ t: this.now(), e: "start" });
  }

  /** Whether each streamer is taking taps; written when it changes. */
  tick(sessions: Iterable<LiveSource> = this.d.streams?.() ?? []): void {
    if (!this.file) return;
    for (const s of sessions) {
      const live = s.paused === null;
      if ((this.live.get(s.slug) ?? false) === live) continue;
      this.live.set(s.slug, live);
      const asset = s.hello?.asset;
      this.write({ t: this.now(), e: "live", slug: s.slug, live, ...(live && asset ? { symbol: asset.symbol, decimals: asset.decimals } : {}) });
    }
  }

  /** The relay is stopping: streams it had as live end here, as far as the record knows. */
  stop(): void {
    for (const [slug, live] of this.live) if (live) this.write({ t: this.now(), e: "live", slug, live: false });
    this.live.clear();
  }

  visit(slug: string, ipTag: string): void {
    this.tick();
    if (this.firstToday(`visit ${slug} ${ipTag}`)) this.write({ t: this.now(), e: "visit", slug, ip: ipTag });
  }

  signin(viewer: { args: string; node: string }): void {
    const who = `v${this.d.tag("activity-viewer", viewer.args)}`;
    this.whoOfNode.set(viewer.node, who);
    this.tick();
    if (this.firstToday(`signin ${who}`)) this.write({ t: this.now(), e: "signin", who });
  }

  /** The hub pays for this tap (a free tap). Its outcome is then recorded as not paid. */
  markSponsored(hash: string): void {
    const now = this.now();
    this.sponsored.set(hash, now);
    for (const [h, at] of this.sponsored) if (now - at > SPONSORED_TTL_MS) this.sponsored.delete(h);
  }

  tap(slug: string, o: TapOutcome): void {
    this.tick();
    const paid = !this.sponsored.has(o.hash);
    if (o.state === "fired") this.sponsored.delete(o.hash);
    this.write({
      t: this.now(),
      e: "tap",
      slug,
      who: this.whoOf(o.viewer),
      id: o.hash.replace(/^0x/, "").slice(0, 12),
      effect: o.effectId,
      paid,
      state: o.state,
      ...(o.reason ? { reason: o.reason } : {}),
      amount: o.amount,
    });
  }

  channel(node: string, asset: "ckb" | "udt"): void {
    this.write({ t: this.now(), e: "channel", who: this.whoOf(node), asset });
  }

  /** A goal's published record. `paid` is what the relay saw of its pledges (GoalDesk.paidPledges). Each goal once. */
  goal(log: GoalLog, paid: { nodes: string[]; unrecorded: number }): void {
    const r = log.record;
    const key = `${r.slug} ${r.goal.id}`;
    if (this.goals.has(key)) return;
    this.goals.add(key);
    const sum = (outcome?: "settled") => r.pledges.reduce((s, p) => (outcome && p.outcome !== outcome ? s : s + BigInt(p.amount)), 0n).toString();
    this.write({
      t: this.now(),
      e: "goal",
      slug: r.slug,
      goal: r.goal.id,
      kind: r.goal.kind,
      mode: r.goal.mode,
      result: r.result,
      ...(r.goal.target ? { target: r.goal.target } : {}),
      pledges: r.pledges.length,
      pledgers: new Set(paid.nodes.map((n) => this.whoOf(n))).size,
      total: sum(),
      charged: sum("settled"),
      unrecorded: paid.unrecorded,
      hubCount: log.count?.count ?? null,
    });
  }

  // ---- Reading it back --------------------------------------------------------------------------

  /** The record as written, for GET /api/pilot/activity; null when there is none. */
  read(): Readable | null {
    return this.file && existsSync(this.file) ? createReadStream(this.file) : null;
  }
}
