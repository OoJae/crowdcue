import { afterEach, describe, expect, it } from "vitest";
import { type Relay, startRelay } from "../src/index.js";
import { memoryLogger } from "../src/log.js";
import { Presence } from "../src/presence.js";
import { FakeHub, STREAMER_PUBKEY, config, person, signIn, until } from "./fakes.js";

const A = `02${"a1".repeat(32)}`;
const B = `03${"b2".repeat(32)}`;
const C = `02${"c3".repeat(32)}`;

describe("presence", () => {
  it("drops from the hub the nodes of pages that are hidden or went quiet, once, and none it knows nothing of", async () => {
    const hub = new FakeHub();
    hub.peers = [A, B, C];
    let now = 1_000_000;
    const p = new Presence({ rpc: hub, log: memoryLogger(), staleMs: 30_000, now: () => now });
    p.beat(A, true);
    p.beat(B, false);
    expect([p.state(A), p.state(B), p.state(C)]).toEqual(["here", "away", "unknown"]);
    expect(await p.dropAway()).toEqual([B]);
    expect(hub.peers).toEqual([A, C]);

    now += 30_001; // A's page froze without a word
    expect(p.state(A)).toBe("away");
    expect(await p.dropAway()).toEqual([A]);
    expect(await p.dropAway()).toEqual([]);
    expect(hub.disconnected).toEqual([B, A]);

    // Back on screen: its node dials the hub again, and stays.
    p.beat(A, true);
    hub.peers.push(A);
    expect(await p.dropAway()).toEqual([]);
    expect(hub.peers).toContain(A);
  });

  it("drops only the nodes asked about, when given some", async () => {
    const hub = new FakeHub();
    hub.peers = [A, B];
    const p = new Presence({ rpc: hub, log: memoryLogger(), staleMs: 30_000 });
    p.beat(A, false);
    p.beat(B, false);
    expect(await p.dropAway([B])).toEqual([B]);
    expect(hub.peers).toEqual([A]);
  });
});

describe("POST /api/viewers/presence", () => {
  let relay: Relay | null = null;
  afterEach(async () => {
    await relay?.close();
    relay = null;
  });

  it("takes a signed-in page's word, and the hub leaves a hidden page's node within a check", async () => {
    const hub = new FakeHub();
    hub.route(STREAMER_PUBKEY);
    relay = await startRelay(config({ presence: { staleMs: 30_000, checkMs: 500 } }), { hub, log: memoryLogger() });
    const who = person(1);
    hub.peers.push(who.node);
    const post = (body: unknown, auth: Record<string, string> = {}) => fetch(`${relay!.url}/api/viewers/presence`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(body) });
    expect((await post({ visible: false })).status).toBe(401);
    const s = await signIn(relay.url, who);
    expect((await post({ visible: "no" }, s.auth)).status).toBe(400);
    expect(await (await post({ visible: true }, s.auth)).json()).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 700));
    expect(hub.disconnected).toEqual([]);
    await post({ visible: false }, s.auth);
    await until(() => hub.disconnected.includes(who.node));
    expect(hub.peers).not.toContain(who.node);
  });
});
