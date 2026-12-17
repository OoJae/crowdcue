/**
 * Which viewers' pages are on screen, from what the pages say (POST /api/viewers/presence), and the
 * hub dropping the nodes of pages that went quiet.
 *
 * fnn force-closes a channel when an update to it goes unanswered for 30 s, and keeps counting while
 * the peer is away (fnn #1791). A page hidden on a phone can be frozen with its node still connected:
 * an update the hub sends it then (a goal's outcome reaching the viewer's pledge, say) can't be
 * answered. A page that is hidden leaves the hub by itself (apps/pay session.ts). This is the second
 * line, for pages that froze before they could: once a page says it is hidden, or hasn't been heard
 * from for `staleMs`, the hub disconnects its node. Updates for a node that isn't connected wait,
 * with no clock running, until the node is back.
 */
import type { Logger } from "./log.js";

export interface PresenceRpc {
  listPeers(): Promise<Array<{ pubkey: string }>>;
  disconnectPeer(pubkey: never): Promise<unknown>;
}

const FORGET_MS = 3600_000;

export class Presence {
  private readonly seen = new Map<string, { visible: boolean; at: number; dropped: boolean }>();
  readonly counters = { beats: 0, dropped: 0 };

  constructor(private readonly d: { rpc: PresenceRpc; log: Logger; staleMs: number; now?: () => number }) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  beat(node: string, visible: boolean): void {
    this.seen.set(node, { visible, at: this.now(), dropped: false });
    this.counters.beats++;
  }

  /**
   * here: on screen and heard from lately. away: hidden, or quiet for `staleMs`. unknown: a page that
   * has said nothing since this relay started.
   */
  state(node: string): "here" | "away" | "unknown" {
    const s = this.seen.get(node);
    if (!s) return "unknown";
    return s.visible && this.now() - s.at <= this.d.staleMs ? "here" : "away";
  }

  /**
   * Disconnects from the hub each of `nodes` (all known nodes when left out) whose page is away and
   * that is still connected. Resolves to the ones it dropped.
   */
  async dropAway(nodes?: Iterable<string>): Promise<string[]> {
    const now = this.now();
    for (const [n, s] of this.seen) if (now - s.at > FORGET_MS) this.seen.delete(n);
    const want = [...(nodes ?? this.seen.keys())].filter((n) => this.state(n) === "away" && !this.seen.get(n)!.dropped);
    if (!want.length) return [];
    const peers = new Set((await this.d.rpc.listPeers()).map((p) => p.pubkey));
    const dropped: string[] = [];
    for (const n of want) {
      if (!peers.has(n)) continue;
      await this.d.rpc.disconnectPeer(n as never);
      this.seen.get(n)!.dropped = true;
      this.counters.dropped++;
      dropped.push(n);
      this.d.log.info("dropped the node of a viewer whose page went quiet", { node: n, hidden: !this.seen.get(n)!.visible });
    }
    return dropped;
  }
}
