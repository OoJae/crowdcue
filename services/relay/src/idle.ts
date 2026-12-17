/**
 * H closes viewer channels nobody uses.
 *
 * A browser wallet keeps its channel state in the site's storage, and Safari (every browser on an
 * iPhone) deletes that after 7 days of browsing without a visit. A channel whose viewer's storage
 * is gone can only be closed by H, and the viewer's share then comes back through W (the watch
 * proxy's sweep). Each open channel also holds 100 CKB of H's (181 for a UDT channel).
 *
 *  - Unused for `coopAfterMs` (no payment moved on it) and the viewer's node is connected right now:
 *    H closes it cooperatively. The viewer's balance goes to the lock their wallet set when it
 *    opened the channel, in one transaction, at once.
 *  - The viewer not seen for `forceAfterMs` (no payment, no page on screen): H force-closes it, and
 *    W returns the viewer's share to the same lock. Only with a watchtower configured: without one,
 *    the share would wait for a node that may never come back, so the relay only says so.
 *
 * Only channels H accepted are touched: those are the viewers'. H opens its channels to streamers.
 * A channel with a payment in flight is in use, whatever the clock says.
 */
import type { Channel } from "@crowdcue/fiber-rpc";
import type { HubPort } from "./hub.js";
import type { Logger } from "./log.js";
import type { IdleRecord, RelayStore } from "./store.js";

export type IdleRpc = Pick<HubPort, "listChannels" | "listPeers" | "shutdownChannel">;

export interface IdleConfig {
  enabled: boolean;
  coopAfterMs: number;
  forceAfterMs: number;
  checkMs: number;
}

/** What a cooperative close pays per kB, as the pay page's own withdrawals do. */
const CLOSE_FEE_RATE = "0x3fc";
/** A viewer's node is noted as seen at most this often (the store is written on each). */
const SEEN_EVERY_MS = 60_000;

export class IdleChannels {
  readonly counters = { checks: 0, coopClosed: 0, forceClosed: 0, heldBackNoWatchtower: 0, failed: 0 };

  constructor(
    private readonly d: {
      rpc: IdleRpc;
      store: RelayStore;
      config: IdleConfig;
      /** W can return a force-closed viewer's share. */
      watchtower: boolean;
      log: Logger;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The viewer's page is on screen, or the viewer did something: their node counts as seen. */
  seen(node: string): void {
    const at = this.d.store.nodeSeen(node);
    if (at !== null && this.now() - at < SEEN_EVERY_MS) return;
    this.d.store.seeNode(node, this.now());
  }

  /** One pass over H's channels. Resolves to what it closed. */
  async tick(): Promise<{ coop: string[]; force: string[] }> {
    const out = { coop: [] as string[], force: [] as string[] };
    if (!this.d.config.enabled) return out;
    this.counters.checks++;
    const now = this.now();
    const channels = (await this.d.rpc.listChannels()).filter((c) => c.is_acceptor && c.state.state_name === "ChannelReady");
    const live = new Set<string>(channels.map((c) => c.channel_id));
    for (const id of this.d.store.idleChannelIds()) if (!live.has(id)) this.d.store.forgetIdleChannel(id);

    let peers: Set<string> | null = null;
    for (const c of channels) {
      const fingerprint = `${c.local_balance}/${c.remote_balance}/${c.offered_tlc_balance}/${c.received_tlc_balance}/${c.pending_tlcs.length}`;
      const known = this.d.store.idleChannel(c.channel_id);
      // First sight (or a relay that just started keeping track): used now, never closed on the spot.
      if (!known || known.fingerprint !== fingerprint || c.pending_tlcs.length > 0) {
        this.d.store.setIdleChannel(c.channel_id, { node: c.pubkey, fingerprint, usedAt: now });
        continue;
      }
      if (known.closing && now - known.closing.at < this.d.config.checkMs * 3) continue;
      const unused = now - known.usedAt;
      const absent = now - Math.max(known.usedAt, this.d.store.nodeSeen(c.pubkey) ?? 0);

      if (absent >= this.d.config.forceAfterMs) {
        if (!this.d.watchtower) {
          if (!known.closing) {
            this.counters.heldBackNoWatchtower++;
            this.d.log.warn("a viewer's channel has gone unused past the force-close age, but with no watchtower the viewer's share would be stranded; leaving it open", { channel: c.channel_id, peer: c.pubkey, absentDays: +(absent / 86_400_000).toFixed(1) });
            this.d.store.setIdleChannel(c.channel_id, { ...known, closing: { how: "held", at: now } });
          }
          continue;
        }
        if (await this.close(c, known, "force")) out.force.push(c.channel_id);
        continue;
      }
      if (unused >= this.d.config.coopAfterMs) {
        peers ??= new Set((await this.d.rpc.listPeers()).map((p) => p.pubkey));
        if (peers.has(c.pubkey) && (await this.close(c, known, "coop"))) out.coop.push(c.channel_id);
      }
    }
    return out;
  }

  private async close(c: Channel, known: IdleRecord, how: "coop" | "force"): Promise<boolean> {
    try {
      const id = c.channel_id as never;
      await this.d.rpc.shutdownChannel(how === "force" ? { channel_id: id, force: true } : { channel_id: id, fee_rate: CLOSE_FEE_RATE as never });
    } catch (e) {
      this.counters.failed++;
      this.d.log.warn(`couldn't close an idle viewer channel (${how})`, { channel: c.channel_id, peer: c.pubkey, error: e });
      return false;
    }
    this.d.store.setIdleChannel(c.channel_id, { ...known, closing: { how, at: this.now() } });
    if (how === "coop") this.counters.coopClosed++;
    else this.counters.forceClosed++;
    const days = +((this.now() - known.usedAt) / 86_400_000).toFixed(1);
    this.d.log.info(how === "coop" ? "closed an unused viewer channel with the viewer's node" : "force-closed the channel of a viewer gone too long; W returns their share", { channel: c.channel_id, peer: c.pubkey, unusedDays: days });
    return true;
  }
}
