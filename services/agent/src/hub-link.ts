import { CROWDCUE, type AcceptChannelParams, type Channel, type Script, acceptedByUs } from "@crowdcue/fiber-rpc";
import type { Asset } from "@crowdcue/protocol";
import type { Logger } from "./log.js";

/** The part of S's RPC this needs. `FiberRpc` satisfies it. */
export interface HubLinkPort {
  listPeers(): Promise<Array<{ pubkey: string }>>;
  connectPeer(p: { address: string }): Promise<unknown>;
  listChannels(p?: { pubkey?: string; only_pending?: boolean }): Promise<Channel[]>;
  acceptChannel(p: AcceptChannelParams): Promise<unknown>;
}

const CONNECT_EVERY_MS = 5000;
const MAX_ATTEMPTS = 5;
const sameScript = (a: Script, b: Script) => a.code_hash === b.code_hash && a.hash_type === b.hash_type && a.args === b.args;

/**
 * Keeps the streamer's node connected to the hub and accepts the hub's channels.
 *
 * Every tap arrives over a channel the hub opens to this node. The hub can't dial a streamer's
 * node (it isn't announced and may have no public address), so this node dials the hub; and fnn's
 * auto-accept is off, so someone has to say yes to the hub's open. Each accept puts 100 CKB of the
 * streamer's own money in reserve (181 for a token channel) until the channel closes, which is why
 * only the hub named by the relay is accepted, and only `max` channels.
 */
export class HubLink {
  private hub: { pubkey: string; address?: string } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private lastConnect = 0;
  private readonly attempts = new Map<string, number>();
  private readonly noted = new Set<string>();
  readonly state = { connected: false, ready: 0, opening: 0, accepted: 0 };

  constructor(
    private readonly d: {
      rpc: HubLinkPort;
      asset: Asset;
      max: number;
      log: Logger;
      pollMs?: number;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The relay said which hub this streamer is on. */
  setHub(pubkey: string, address?: string): void {
    if (this.hub?.pubkey !== pubkey) this.lastConnect = 0;
    this.hub = { pubkey, ...(address ? { address } : {}) };
  }

  private note(key: string, msg: string, fields: Record<string, unknown>): void {
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.d.log.warn(msg, fields);
  }

  async tick(): Promise<void> {
    const hub = this.hub;
    if (!hub) return;
    const { rpc } = this.d;

    this.state.connected = (await rpc.listPeers()).some((p) => p.pubkey === hub.pubkey);
    if (!this.state.connected && hub.address && this.now() - this.lastConnect >= CONNECT_EVERY_MS) {
      this.lastConnect = this.now();
      await rpc.connectPeer({ address: hub.address }).catch((e) => this.d.log.warn("couldn't dial the hub", { address: hub.address, error: e }));
    }

    const ready = (await rpc.listChannels({ pubkey: hub.pubkey })).filter((c) => c.state.state_name === "ChannelReady" && c.is_acceptor);
    const pending = (await rpc.listChannels({ pubkey: hub.pubkey, only_pending: true })).filter((c) => c.is_acceptor && c.state.state_name !== "Closed" && c.state.state_name !== "ChannelReady");
    // An open this node accepted stays in NegotiatingFunding a moment under its new id: opening, not offered.
    const opening = pending.filter((c) => c.state.state_name !== "NegotiatingFunding" || acceptedByUs(c));
    this.state.ready = ready.length;
    this.state.opening = opening.length;

    let have = ready.length + opening.length;
    for (const c of pending) {
      if (c.state.state_name !== "NegotiatingFunding" || acceptedByUs(c) || BigInt(c.local_balance) !== 0n) continue;
      const id = c.channel_id;
      if ((this.attempts.get(id) ?? 0) >= MAX_ATTEMPTS) continue;
      if (c.is_public) {
        this.note(`${id}:public`, "the hub offered a public channel; not accepting it", { channel: id });
        continue;
      }
      const udt = c.funding_udt_type_script;
      const wanted = this.d.asset.kind === "udt" ? (this.d.asset.script as Script) : null;
      if ((udt && !wanted) || (!udt && wanted) || (udt && wanted && !sameScript(udt, wanted))) {
        this.note(`${id}:asset`, "the hub offered a channel in a different asset than this streamer's effects; not accepting it", { channel: id });
        continue;
      }
      if (have >= this.d.max) {
        this.note(`${id}:max`, "already at the channel limit with the hub; not accepting another", { channel: id, max: this.d.max });
        continue;
      }
      this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1);
      try {
        await rpc.acceptChannel({
          temporary_channel_id: id,
          // Token channel: fnn adds the 181 CKB reserve itself. CKB channel: our side is exactly the 100 CKB reserve.
          funding_amount: udt ? "0x0" : CROWDCUE.ACCEPT_CKB_FUNDING,
          max_tlc_number_in_flight: CROWDCUE.STREAMER_MAX_TLC_IN_FLIGHT,
        });
        have++;
        this.state.accepted++;
        this.state.opening++;
        this.d.log.info("accepted the hub's channel", { channel: id, asset: udt ? "udt" : "ckb" });
      } catch (e) {
        this.d.log.warn("accept_channel failed", { channel: id, attempt: this.attempts.get(id), error: e });
      }
    }
  }

  start(): void {
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (e) {
        this.d.log.warn("hub link: fnn didn't answer", { error: e });
      }
      // Quick while a channel is being set up, slow once the stream can take taps.
      if (!this.stopped) this.timer = setTimeout(() => void loop(), this.state.ready > 0 && this.state.connected ? Math.max(this.d.pollMs ?? 2000, 10_000) : (this.d.pollMs ?? 2000));
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
