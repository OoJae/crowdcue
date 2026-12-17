import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Channel, Script, ShutdownChannelParams } from "@crowdcue/fiber-rpc";
import { addressOf, fromHex, lockOf } from "@crowdcue/keys";
import { GoalSpec } from "@crowdcue/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Agent, AgentConfig, memoryLogger, startAgent } from "../src/index.js";
import { FakeFnn, effects } from "./fakes.js";

const CKB = 100_000_000n;
const HUB = `03${"cd".repeat(32)}`;
const OWN = lockOf(fromHex("33".repeat(32)));
const ELSEWHERE = lockOf(fromHex("44".repeat(32)));
const CODE = "overlay-token-123456";
const ORIGIN = "https://studio.example";

/** S's node, with the channels the hub opened to it, and the calls cash-out makes. */
class NodeFnn extends FakeFnn {
  channels: Channel[] = [];
  readonly shutdowns: ShutdownChannelParams[] = [];
  failShutdown: string | null = null;
  async nodeInfo() {
    return { pubkey: `02${"ab".repeat(32)}`, default_funding_lock_script: OWN as Script };
  }
  override async listChannels(p: { include_closed?: boolean } = {}): Promise<Channel[]> {
    return this.channels.filter((c) => p.include_closed || c.state.state_name !== "Closed");
  }
  async shutdownChannel(p: ShutdownChannelParams): Promise<null> {
    if (this.failShutdown) throw new Error(this.failShutdown);
    this.shutdowns.push(p);
    const c = this.channels.find((x) => x.channel_id === p.channel_id)!;
    c.state = { state_name: "ShuttingDown" } as Channel["state"];
    c.shutdown_transaction_hash = `0x${"99".repeat(32)}`;
    return null;
  }
}

const channel = (n: number, received: bigint, over: Partial<Channel> = {}): Channel =>
  ({
    channel_id: `0x${n.toString(16).padStart(2, "0").repeat(32)}`,
    is_acceptor: true,
    pubkey: HUB,
    state: { state_name: "ChannelReady" },
    local_balance: `0x${received.toString(16)}`,
    pending_tlcs: [],
    shutdown_transaction_hash: null,
    ...over,
  }) as unknown as Channel;

/** The CKB RPC the agent reads its node's wallet from: answers get_cells_capacity with `capacity`. */
const ckb = { url: "", capacity: 0n, calls: [] as Array<{ method: string; params: unknown[] }>, server: null as Server | null };
beforeAll(async () => {
  ckb.server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const call = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      ckb.calls.push(call);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { capacity: `0x${ckb.capacity.toString(16)}`, block_hash: `0x${"00".repeat(32)}`, block_number: "0x1" } }));
    });
  });
  await new Promise<void>((r) => ckb.server!.listen(0, "127.0.0.1", r));
  ckb.url = `http://127.0.0.1:${(ckb.server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => ckb.server!.close(() => r())));

const running: Array<{ agent: Agent; dir: string }> = [];
afterEach(async () => {
  for (const r of running.splice(0)) {
    await r.agent.abort();
    rmSync(r.dir, { recursive: true, force: true });
  }
});

async function start(fnn = new NodeFnn(), dir = mkdtempSync(join(tmpdir(), "crowdcue-stream-"))) {
  const config = AgentConfig.parse({
    slug: "mira",
    name: "Mira",
    network: "testnet",
    fnn: { wsUrl: false },
    seed: "11".repeat(32),
    // Nothing listens here: the relay link keeps retrying, which these tests don't need.
    relay: { url: "ws://127.0.0.1:9/agent", token: "relay-token-123456" },
    overlay: { token: CODE, host: "127.0.0.1", port: 0 },
    hub: { pubkey: HUB },
    ckbRpcUrl: ckb.url,
    dataDir: dir,
    // No relay here to count a goal: don't wait long for its count.
    goals: { countWaitMs: 100 },
    effects: effects([{ id: "wave" }, { id: "boss" }]),
  });
  const agent = await startAgent(config, { fnn, log: memoryLogger() });
  running.push({ agent, dir });
  const call = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
    const res = await fetch(`${agent.url}${path}`, {
      method: init.method ?? "GET",
      headers: { origin: ORIGIN, "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      // CSV
    }
    return { status: res.status, body };
  };
  const owner = (await call("/studio/api/session", { method: "POST", body: { setupCode: CODE } })).body.token as string;
  const dock = (await call("/studio/api/dock", { token: owner })).body.key as string;
  return { agent, fnn, dir, call, owner, dock };
}

const goal = () => GoalSpec.parse({ kind: "goal", title: "Hat rain", target: (3n * CKB).toString(), options: [{ id: "main", label: "Hat rain" }], durationMs: 120_000, minPledge: "1000", maxPledge: (10n * CKB).toString(), rewardEffectId: "boss" });

describe("the node's wallet", () => {
  it("shows its address, what it can spend (plain cells under its own lock), and what accepting the hub's channel needs", async () => {
    ckb.capacity = 60n * CKB;
    const s = await start();
    const first = await s.call("/studio/api/live", { token: s.owner });
    // The first look starts a read; the studio's next poll has it.
    expect(first.body.wallet).toMatchObject({ address: addressOf(OWN, "testnet"), needed: (162n * CKB).toString() });
    await new Promise((r) => setTimeout(r, 100));
    const live = await s.call("/studio/api/live", { token: s.owner });
    expect(live.body.wallet).toEqual({ address: addressOf(OWN, "testnet"), spendable: (60n * CKB).toString(), needed: (162n * CKB).toString(), grant: null });
    const reads = ckb.calls.filter((c) => c.method === "get_cells_capacity");
    expect(reads[0]!.params[0]).toEqual({
      script: OWN,
      script_type: "lock",
      script_search_mode: "exact",
      filter: { script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"] },
    });
    // Polled every few seconds, the RPC is asked once per 15 s.
    for (let i = 0; i < 3; i++) await s.call("/studio/api/live", { token: s.owner });
    expect(ckb.calls.filter((c) => c.method === "get_cells_capacity")).toHaveLength(reads.length);
  });
});

describe("the overlay's OBS link", () => {
  it("gives the overlay's token to the owner, never to the dock or a stranger", async () => {
    const s = await start();
    const own = await s.call("/studio/api/overlay", { token: s.owner });
    // This test agent serves no overlay page (no overlayDir), so the studio shows no link.
    expect(own).toEqual({ status: 200, body: { token: CODE, served: false } });
    expect((await s.call("/studio/api/overlay", { token: s.dock })).status).toBe(403);
    expect((await s.call("/studio/api/overlay")).status).toBe(401);
  });
});

describe("End stream and Go live", () => {
  it("is refused while a goal is open, then ends, starts no goal, and stays ended across a restart", async () => {
    const s = await start();
    const g = s.agent.goals.start(goal());
    const refused = await s.call("/studio/api/stream/end", { method: "POST", token: s.owner });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: "goal_open" });
    expect(refused.body.message).toContain("“Hat rain” is still open");
    expect(s.agent.engine.phase()).toBe("live");

    await s.agent.goals.cancelGoal(g.id);
    // The OBS dock can end the stream too.
    const ended = await s.call("/studio/api/stream/end", { method: "POST", token: s.dock });
    expect(ended.status).toBe(200);
    expect(ended.body).toMatchObject({ phase: "ended", fired: 0, notCharged: 0, earned: "0" });
    expect(ended.body.endedAt).toBeGreaterThanOrEqual(ended.body.startedAt);
    expect(s.agent.engine.status().paused).toBe("ended");
    expect((await s.call("/health")).body.stream).toBe("ended");
    const live = await s.call("/studio/api/live", { token: s.owner });
    expect(live.body.stream).toMatchObject({ phase: "ended" });
    expect(live.body.status.paused).toBe("ended");

    const noGoal = await s.call("/goals", { method: "POST", token: s.owner, body: goal() });
    expect(noGoal.status).toBe(409);
    expect(noGoal.body.message).toBe("The stream has ended: go live first.");
    expect(JSON.parse(readFileSync(join(s.dir, "stream.json"), "utf8"))).toMatchObject({ v: 1, live: false });

    // A restart doesn't go live by itself.
    await s.agent.abort();
    const again = await start(s.fnn, s.dir);
    expect(again.agent.engine.phase()).toBe("ended");
    expect(again.agent.engine.status().paused).toBe("ended");

    const back = await again.call("/studio/api/stream/live", { method: "POST", token: again.dock });
    expect(back.status).toBe(200);
    expect(back.body.phase).toBe("live");
    expect(back.body.endedAt).toBeUndefined();
    expect(again.agent.engine.phase()).toBe("live");
    expect(again.agent.engine.status().paused).toBe("no_overlay");
  });
});

describe("cash-out", () => {
  it("closes every channel from the hub to the node's own address, only once the stream has ended", async () => {
    const fnn = new NodeFnn();
    fnn.channels = [
      channel(1, 5n * CKB),
      channel(2, 0n),
      // Not the hub's, or not one the hub opened: not touched.
      channel(3, 7n * CKB, { pubkey: `03${"ee".repeat(32)}` } as Partial<Channel>),
      channel(4, 1n * CKB, { is_acceptor: false } as Partial<Channel>),
    ];
    const s = await start(fnn);
    const own = addressOf(OWN, "testnet");

    const before = await s.call("/studio/api/cashout", { token: s.owner });
    expect(before.body).toMatchObject({ network: "testnet", ownAddress: own, open: { channels: 2, amount: (5n * CKB).toString(), inFlight: 0 }, last: null });
    expect((await s.call("/studio/api/cashout", { method: "POST", token: s.owner, body: {} })).body).toMatchObject({ error: "live" });
    // The dock can't see or move the money.
    expect((await s.call("/studio/api/cashout", { token: s.dock })).status).toBe(403);
    expect((await s.call("/studio/api/cashout", { method: "POST", token: s.dock, body: {} })).status).toBe(403);

    await s.call("/studio/api/stream/end", { method: "POST", token: s.owner });
    const done = await s.call("/studio/api/cashout", { method: "POST", token: s.owner, body: { to: "  " } });
    expect(done.status).toBe(202);
    expect(fnn.shutdowns.map((x) => x.channel_id)).toEqual([fnn.channels[0]!.channel_id, fnn.channels[1]!.channel_id]);
    for (const x of fnn.shutdowns) expect(x).toMatchObject({ close_script: OWN, fee_rate: "0x3fc" });
    expect(fnn.shutdowns.some((x) => "force" in x)).toBe(false);
    expect(done.body.last).toMatchObject({ to: own, own: true });
    expect(done.body.last.channels).toEqual([
      { id: fnn.channels[0]!.channel_id, amount: (5n * CKB).toString(), state: "closing", tx: `0x${"99".repeat(32)}`, link: `https://testnet.explorer.nervos.org/transaction/0x${"99".repeat(32)}` },
      expect.objectContaining({ id: fnn.channels[1]!.channel_id, amount: "0", state: "closing" }),
    ]);
    expect(done.body.open.channels).toBe(0);

    // On chain: the view says so; and there's nothing left to cash out.
    for (const c of fnn.channels.slice(0, 2)) c.state = { state_name: "Closed" } as Channel["state"];
    const after = await s.call("/studio/api/cashout", { token: s.owner });
    expect(after.body.last.channels.map((c: { state: string }) => c.state)).toEqual(["closed", "closed"]);
    expect((await s.call("/studio/api/cashout", { method: "POST", token: s.owner, body: {} })).body).toMatchObject({ error: "nothing" });

    // Kept across Go live and a restart, so its transactions can still be looked up.
    await s.call("/studio/api/stream/live", { method: "POST", token: s.owner });
    expect((await s.call("/studio/api/cashout", { token: s.owner })).body.last).toMatchObject({ to: own, own: true });
  });

  it("sends to another address on the same network, and refuses a wrong one or a payment in flight", async () => {
    const fnn = new NodeFnn();
    fnn.channels = [channel(1, 2n * CKB, { pending_tlcs: [{ id: "0x0", amount: "0x1", payment_hash: `0x${"aa".repeat(32)}`, expiry: "0x0", status: { Inbound: "Committed" } }] } as Partial<Channel>)];
    const s = await start(fnn);
    await s.call("/studio/api/stream/end", { method: "POST", token: s.owner });
    const post = (to: string) => s.call("/studio/api/cashout", { method: "POST", token: s.owner, body: { to } });

    expect((await post("not an address")).body).toMatchObject({ error: "bad_address", message: "That isn't a CKB address." });
    expect((await post(addressOf(ELSEWHERE, "mainnet"))).body).toMatchObject({ error: "bad_address", message: "That's a mainnet address, and this node is on a test network." });
    expect((await post(addressOf(ELSEWHERE, "testnet"))).body).toMatchObject({ error: "in_flight" });
    expect(fnn.shutdowns).toEqual([]);

    fnn.channels[0]!.pending_tlcs = [];
    fnn.failShutdown = "Channel is not in a state that can be shut down";
    const failed = await post(addressOf(ELSEWHERE, "testnet"));
    expect(failed.status).toBe(202);
    expect(failed.body.last.channels).toEqual([expect.objectContaining({ state: "failed", error: "Channel is not in a state that can be shut down" })]);

    fnn.failShutdown = null;
    const sent = await post(` ${addressOf(ELSEWHERE, "testnet")} `);
    expect(sent.body.last).toMatchObject({ to: addressOf(ELSEWHERE, "testnet"), own: false });
    expect(fnn.shutdowns).toEqual([{ channel_id: fnn.channels[0]!.channel_id, close_script: ELSEWHERE, fee_rate: "0x3fc" }]);
    expect(existsSync(join(s.dir, "stream.json"))).toBe(true);
  });
});
