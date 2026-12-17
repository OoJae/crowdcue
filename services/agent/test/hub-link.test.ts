import type { AcceptChannelParams, Channel, Script } from "@crowdcue/fiber-rpc";
import { describe, expect, it } from "vitest";
import { HubLink, type HubLinkPort } from "../src/hub-link.js";
import { memoryLogger } from "../src/log.js";

const HUB = `02${"ab".repeat(32)}`;
const OTHER = `03${"cd".repeat(32)}`;
const id = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, "0")}`;

class FakeNode implements HubLinkPort {
  peers: string[] = [];
  channels: Channel[] = [];
  dialled: string[] = [];
  accepted: AcceptChannelParams[] = [];
  failAccept = 0;
  async listPeers() {
    return this.peers.map((pubkey) => ({ pubkey }));
  }
  async connectPeer(p: { address: string }) {
    this.dialled.push(p.address);
    return null;
  }
  async listChannels(p: { pubkey?: string; only_pending?: boolean } = {}) {
    const pending = (c: Channel) => c.state.state_name !== "ChannelReady" && c.state.state_name !== "Closed";
    return this.channels.filter((c) => (!p.pubkey || c.pubkey === p.pubkey) && (p.only_pending ? pending(c) : c.state.state_name === "ChannelReady"));
  }
  async acceptChannel(p: AcceptChannelParams) {
    if (this.failAccept > 0) {
      this.failAccept--;
      throw new Error("capacity not enough");
    }
    this.accepted.push(p);
    this.channels.find((c) => c.channel_id === p.temporary_channel_id)!.state = { state_name: "CollaboratingFundingTx" };
    return {};
  }
  offer(n: number, over: Partial<Channel> = {}) {
    this.channels.push({ channel_id: id(n), pubkey: HUB, is_acceptor: true, is_public: false, is_one_way: true, funding_udt_type_script: null, state: { state_name: "NegotiatingFunding" }, local_balance: "0x0", pending_tlcs: [], ...over } as Channel);
  }
}

function setup(over: { max?: number; udt?: boolean } = {}) {
  const node = new FakeNode();
  const clock = { t: 1_000_000 };
  const script: Script = { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: `0x${"22".repeat(32)}` };
  const link = new HubLink({ rpc: node, asset: over.udt ? { kind: "udt", script, symbol: "USD", decimals: 6 } : { kind: "ckb", symbol: "CKB", decimals: 8 }, max: over.max ?? 2, log: memoryLogger(), now: () => clock.t });
  return { node, link, clock, script };
}

describe("the streamer's link to the hub", () => {
  it("does nothing until the relay has named the hub", async () => {
    const { node, link } = setup();
    node.offer(1);
    await link.tick();
    expect(node.accepted).toEqual([]);
    expect(node.dialled).toEqual([]);
  });

  it("dials the hub when it isn't a peer, not more than once every few seconds", async () => {
    const { node, link, clock } = setup();
    link.setHub(HUB, "/ip4/203.0.113.5/tcp/8228/p2p/QmHub");
    await link.tick();
    await link.tick();
    expect(node.dialled).toEqual(["/ip4/203.0.113.5/tcp/8228/p2p/QmHub"]);
    clock.t += 5000;
    await link.tick();
    expect(node.dialled).toHaveLength(2);
    node.peers.push(HUB);
    clock.t += 5000;
    await link.tick();
    expect(node.dialled).toHaveLength(2);
    expect(link.state.connected).toBe(true);
  });

  it("accepts the hub's private channel with the pinned parameters, once", async () => {
    const { node, link } = setup();
    link.setHub(HUB);
    node.peers.push(HUB);
    node.offer(1);
    await link.tick();
    expect(node.accepted).toEqual([{ temporary_channel_id: id(1), funding_amount: "0x2540be400", max_tlc_number_in_flight: "0x7d" }]);
    await link.tick();
    expect(node.accepted).toHaveLength(1);
    expect(link.state).toMatchObject({ ready: 0, opening: 1, accepted: 1 });
    node.channels[0]!.state = { state_name: "ChannelReady" };
    await link.tick();
    expect(link.state).toMatchObject({ ready: 1, opening: 0 });
  });

  it("doesn't accept again an open it accepted, once fnn has renamed it", async () => {
    const { node, link } = setup({ max: 1 });
    link.setHub(HUB);
    node.peers.push(HUB);
    node.offer(1);
    // fnn on accept: the channel gets its real id and stays in NegotiatingFunding a moment, our side sent.
    node.acceptChannel = async (p) => {
      node.accepted.push(p);
      const c = node.channels.find((x) => x.channel_id === p.temporary_channel_id)!;
      c.channel_id = id(100);
      c.state = { state_name: "NegotiatingFunding", state_flags: "INIT_SENT" };
      return {};
    };
    await link.tick();
    await link.tick();
    expect(node.accepted).toEqual([{ temporary_channel_id: id(1), funding_amount: "0x2540be400", max_tlc_number_in_flight: "0x7d" }]);
    expect(link.state).toMatchObject({ ready: 0, opening: 1, accepted: 1 });
    // It counts toward the limit: a second offer meanwhile is not accepted.
    node.offer(2);
    await link.tick();
    expect(node.accepted).toHaveLength(1);
  });

  it("accepts nobody but the hub, and no public channel", async () => {
    const { node, link } = setup();
    link.setHub(HUB);
    node.offer(1, { pubkey: OTHER });
    node.offer(2, { is_public: true });
    await link.tick();
    expect(node.accepted).toEqual([]);
  });

  it("stops at the channel limit, counting channels that are still opening", async () => {
    const { node, link } = setup({ max: 2 });
    link.setHub(HUB);
    for (let n = 1; n <= 4; n++) node.offer(n);
    await link.tick();
    expect(node.accepted).toHaveLength(2);
    await link.tick();
    expect(node.accepted).toHaveLength(2);
  });

  it("accepts only a channel in the streamer's own asset", async () => {
    const ckb = setup();
    ckb.link.setHub(HUB);
    ckb.node.offer(1, { funding_udt_type_script: ckb.script });
    await ckb.link.tick();
    expect(ckb.node.accepted).toEqual([]);

    const usd = setup({ udt: true });
    usd.link.setHub(HUB);
    usd.node.offer(1); // CKB offered to a token streamer
    usd.node.offer(2, { funding_udt_type_script: { ...usd.script, args: `0x${"33".repeat(32)}` } });
    usd.node.offer(3, { funding_udt_type_script: usd.script });
    await usd.link.tick();
    // fnn adds the token channel's 181 CKB reserve itself.
    expect(usd.node.accepted).toEqual([{ temporary_channel_id: id(3), funding_amount: "0x0", max_tlc_number_in_flight: "0x7d" }]);
  });

  it("retries a failed accept, then gives up on that offer", async () => {
    const { node, link } = setup();
    link.setHub(HUB);
    node.offer(1);
    node.failAccept = 99;
    for (let i = 0; i < 8; i++) await link.tick();
    expect(99 - node.failAccept).toBe(5);
  });
});
