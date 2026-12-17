/**
 * A viewer's wallet on more than one device.
 *
 * A passkey that syncs (iCloud Keychain, Google Password Manager) gives the same CKB key, so the
 * same wallet address, on every device it reaches. Each device still runs a Fiber node of its own
 * (its key comes from the passkey and a salt kept on that device), and a channel lives in the node
 * that opened it. Moving the wallet to a new device is closing the old device's channel, so that
 * its money comes back to the wallet's address, and opening one on the new device from it.
 *
 * The old device can do that itself (Withdraw). When it isn't at hand, the viewer asks from the new
 * one, and H closes the channel: together with the old node if it is connected right now, or by
 * force, after which W returns the viewer's share to the same address, as for an idle channel.
 * Either way the money goes only to the lock the wallet set when it opened the channel, so asking
 * can't send it anywhere else. A node counts as the viewer's only if it signed for them at sign-in
 * (keys: signNodeProof), so nobody can have the hub close a channel that isn't theirs by naming it.
 */
import { type Channel, fromHex } from "@crowdcue/fiber-rpc";
import type { ApiError, ElsewhereChannel, ElsewhereClosed, ViewerElsewhere } from "@crowdcue/protocol";
import type { Viewer } from "./auth.js";
import type { HubPort } from "./hub.js";
import type { Logger } from "./log.js";
import type { RelayStore } from "./store.js";

export type DevicesRpc = Pick<HubPort, "listChannels" | "listPeers" | "shutdownChannel">;

/** What a cooperative close pays per kB, as the pay page's own withdrawals do. */
const CLOSE_FEE_RATE = "0x3fc";

type Refusal = { ok: false; status: number; error: ApiError };

export class Devices {
  readonly counters = { listed: 0, coopClosed: 0, forceClosed: 0, refused: 0, failed: 0 };

  constructor(
    private readonly d: {
      rpc: DevicesRpc;
      store: RelayStore;
      /** W can return a force-closed viewer's share. Without it, an offline device's channel stays open. */
      watchtower: boolean;
      log: Logger;
      /** A channel H is closing is noted for the idle policy, so it doesn't try again. */
      closing?: (channelId: string, node: string, how: "coop" | "force") => void;
    },
  ) {}

  /** H's viewer channels with this viewer's other devices: those H accepted, open or closing. */
  private async channelsOf(viewer: Viewer): Promise<Channel[]> {
    const others = this.d.store.devicesOf(viewer.args).filter((n) => n !== viewer.node);
    const out: Channel[] = [];
    for (const node of others) {
      const list = await this.d.rpc.listChannels({ pubkey: node });
      out.push(...list.filter((c) => c.is_acceptor && c.pubkey === node && (c.state.state_name === "ChannelReady" || c.state.state_name === "ShuttingDown")));
    }
    return out;
  }

  async list(viewer: Viewer): Promise<ViewerElsewhere> {
    this.counters.listed++;
    const channels = await this.channelsOf(viewer);
    const peers = channels.length ? new Set((await this.d.rpc.listPeers()).map((p) => p.pubkey)) : new Set<string>();
    return {
      channels: channels.map(
        (c): ElsewhereChannel => ({
          channelId: c.channel_id,
          node: c.pubkey,
          balance: fromHex(c.remote_balance).toString(),
          state: c.state.state_name === "ChannelReady" ? "ready" : "closing",
          online: peers.has(c.pubkey),
          ...(c.funding_udt_type_script ? { udt: c.funding_udt_type_script as ElsewhereChannel["udt"] } : {}),
        }),
      ),
      force: this.d.watchtower,
    };
  }

  async close(viewer: Viewer, channelId: string): Promise<{ ok: true; closed: ElsewhereClosed } | Refusal> {
    const refuse = (status: number, error: ApiError): Refusal => {
      this.counters.refused++;
      return { ok: false, status, error };
    };
    const c = (await this.channelsOf(viewer)).find((x) => x.channel_id === channelId);
    if (!c) return refuse(404, { error: "not_found", message: "no channel of this wallet's on another device has that id" });
    if (c.state.state_name !== "ChannelReady") return refuse(409, { error: "busy", message: "that channel is closing already" });
    // A payment in flight finishes first: closing now could leave it to the chain.
    if (c.pending_tlcs.length > 0) return refuse(409, { error: "busy", message: "a payment on that device's channel hasn't ended; try again in a minute", retryAfterMs: 30_000 });
    const online = (await this.d.rpc.listPeers()).some((p) => p.pubkey === c.pubkey);
    if (!online && !this.d.watchtower) return refuse(409, { error: "busy", message: "that device is offline, and without a watchtower its channel can only be closed from it: open Crowdcue there and withdraw" });
    const how = online ? "coop" : "force";
    try {
      const id = c.channel_id as never;
      await this.d.rpc.shutdownChannel(how === "force" ? { channel_id: id, force: true } : { channel_id: id, fee_rate: CLOSE_FEE_RATE as never });
    } catch (e) {
      this.counters.failed++;
      this.d.log.warn("couldn't close a viewer's channel on their other device", { channel: c.channel_id, peer: c.pubkey, how, error: e });
      return { ok: false, status: 502, error: { error: "internal", message: "the hub couldn't close that channel just now; try again" } };
    }
    this.d.closing?.(c.channel_id, c.pubkey, how);
    if (how === "coop") this.counters.coopClosed++;
    else this.counters.forceClosed++;
    this.d.log.info(how === "coop" ? "closed a viewer's channel on their other device, with that device" : "force-closed a viewer's channel on their offline other device; W returns their share", {
      channel: c.channel_id,
      peer: c.pubkey,
      viewer: viewer.args,
    });
    return { ok: true, closed: { how: how === "coop" ? "cooperative" : "force" } };
  }
}
