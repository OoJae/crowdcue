import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RelayConfig } from "../src/config.js";
import { IdleChannels } from "../src/idle.js";
import { memoryLogger } from "../src/log.js";
import { RelayStore } from "../src/store.js";
import { FakeHub, STREAMER_PUBKEY, channel, hashOf, viewerKey } from "./fakes.js";

const DAY = 86_400_000;
const config = { enabled: true, coopAfterMs: 5 * DAY, forceAfterMs: 7 * DAY, checkMs: 600_000 };
const A = viewerKey(1);
const B = viewerKey(2);

function setup(opts: { watchtower?: boolean; store?: RelayStore; now?: { t: number } } = {}) {
  const hub = new FakeHub();
  const clock = opts.now ?? { t: 1_800_000_000_000 };
  const store = opts.store ?? new RelayStore(null);
  const log = memoryLogger();
  const idle = new IdleChannels({ rpc: hub, store, config, watchtower: opts.watchtower ?? true, log, now: () => clock.t });
  const later = (ms: number) => void (clock.t += ms);
  return { hub, store, log, idle, clock, later };
}
const viewerChannel = (n: number, pubkey: string) => channel({ pubkey, channel_id: hashOf(0xa000 + n), local_balance: "0x2540be400", remote_balance: "0x6fc23ac00" });

describe("idle viewer channels", () => {
  it("closes a channel nobody paid over for 5 days, with the viewer's node, and leaves used ones and the streamer's alone", async () => {
    const { hub, idle, later } = setup();
    const a = viewerChannel(1, A);
    const b = viewerChannel(2, B);
    // H's own channel to the streamer: H opened it, so it isn't a viewer's.
    const s = channel({ pubkey: STREAMER_PUBKEY, channel_id: hashOf(0xb000), is_acceptor: false });
    hub.channels = [a, b, s];
    hub.peers = [A, B, STREAMER_PUBKEY];
    expect(await idle.tick()).toEqual({ coop: [], force: [] });

    later(4 * DAY);
    b.remote_balance = "0x6fc000000"; // B tapped
    expect(await idle.tick()).toEqual({ coop: [], force: [] });

    later(DAY + 60_000);
    expect(await idle.tick()).toEqual({ coop: [a.channel_id], force: [] });
    expect(hub.shutdowns).toEqual([{ channel_id: a.channel_id, fee_rate: "0x3fc" }]);
    expect(idle.counters).toMatchObject({ coopClosed: 1, forceClosed: 0 });

    later(4 * DAY);
    expect((await idle.tick()).coop).toEqual([b.channel_id]);
    expect(hub.shutdowns.map((x) => x.channel_id)).not.toContain(s.channel_id);
  });

  it("closes cooperatively only while the viewer's node is connected", async () => {
    const { hub, idle, later } = setup();
    const a = viewerChannel(1, A);
    hub.channels = [a];
    await idle.tick();
    later(6 * DAY);
    expect((await idle.tick()).coop).toEqual([]);
    hub.peers = [A];
    expect((await idle.tick()).coop).toEqual([a.channel_id]);
  });

  it("never closes a channel with a payment in flight, however long it has been", async () => {
    const { hub, idle, later } = setup();
    const a = viewerChannel(1, A);
    a.pending_tlcs = [{ id: "0x0", amount: "0x5f5e100", payment_hash: hashOf(1), expiry: "0x0", status: { Inbound: "Committed" } }] as never;
    hub.channels = [a];
    hub.peers = [A];
    for (let i = 0; i < 10; i++) {
      await idle.tick();
      later(DAY);
    }
    expect(hub.shutdowns).toEqual([]);
  });

  it("force-closes once the viewer hasn't been seen for 7 days, counting their page on screen as seen", async () => {
    const { hub, idle, later } = setup();
    const a = viewerChannel(1, A);
    hub.channels = [a];
    await idle.tick();
    later(6 * DAY);
    // The viewer's page was open (hidden, so its node had left the hub): seen, though nothing was paid.
    idle.seen(A);
    later(2 * DAY);
    expect(await idle.tick()).toEqual({ coop: [], force: [] });
    later(5 * DAY);
    expect(await idle.tick()).toEqual({ coop: [], force: [a.channel_id] });
    expect(hub.shutdowns).toEqual([{ channel_id: a.channel_id, force: true }]);
  });

  it("without a watchtower it doesn't force-close, and says so once", async () => {
    const { hub, idle, later, log } = setup({ watchtower: false });
    hub.channels = [viewerChannel(1, A)];
    await idle.tick();
    later(8 * DAY);
    for (let i = 0; i < 5; i++) {
      expect(await idle.tick()).toEqual({ coop: [], force: [] });
      later(config.checkMs);
    }
    expect(hub.shutdowns).toEqual([]);
    expect(log.lines.filter((l) => l.msg.includes("no watchtower"))).toHaveLength(1);
    expect(idle.counters.heldBackNoWatchtower).toBe(1);
  });

  it("keeps its clock across a relay restart, and forgets channels that closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-idle-"));
    try {
      const now = { t: 1_800_000_000_000 };
      const first = setup({ store: new RelayStore(dir), now });
      const a = viewerChannel(1, A);
      const b = viewerChannel(2, B);
      first.hub.channels = [a, b];
      await first.idle.tick();
      first.store.flush();

      now.t += 5 * DAY + 60_000;
      const second = setup({ store: new RelayStore(dir), now });
      second.hub.channels = [a];
      second.hub.peers = [A];
      // A's 5 days ran while the relay was down; B's channel closed meanwhile.
      expect((await second.idle.tick()).coop).toEqual([a.channel_id]);
      expect(second.store.idleChannelIds()).toEqual([a.channel_id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is on by default, and refuses a force-close age under the cooperative one", () => {
    const base = { hub: { rpcUrl: "http://h" }, streamers: [{ slug: "demo", token: "relay-token-0123456789" }] };
    expect(RelayConfig.parse(base).idle).toEqual({ enabled: true, coopAfterMs: 5 * DAY, forceAfterMs: 7 * DAY, checkMs: 600_000 });
    expect(() => RelayConfig.parse({ ...base, idle: { coopAfterMs: 7 * DAY, forceAfterMs: 5 * DAY } })).toThrow(/forceAfterMs/);
  });
});
