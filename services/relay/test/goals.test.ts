import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labelledKey, signStatement, statementDigest, verifyStatement } from "@crowdcue/keys";
import { ApiError, type GoalRecord, type GoalView, GoalLog, PledgeGrant, PledgeStatus, StreamerInfo, canonicalJson } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Relay, startRelay } from "../src/index.js";
import { memoryLogger } from "../src/log.js";
import { FakeHub, STREAMER_PUBKEY, TestAgent, config, person, signIn, until, viewerKey } from "./fakes.js";

const S_KEY = labelledKey(new Uint8Array(32).fill(3), "crowdcue/outcome-key/v1");
const OTHER_KEY = labelledKey(new Uint8Array(32).fill(4), "crowdcue/outcome-key/v1");
const CKB = 100_000_000n;

let relay: Relay | null = null;
const agents: TestAgent[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await relay?.close();
  relay = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function boot(over: Record<string, unknown> = {}, hub = new FakeHub()) {
  const log = memoryLogger();
  hub.route(STREAMER_PUBKEY);
  relay = await startRelay(config({ limits: { requireChannel: false }, ...over }), { hub, log });
  const url = relay.url;
  const get = (path: string) => fetch(url + path);
  const post = (path: string, body: unknown) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const agent = async (outcomeKey: string = S_KEY.publicKey) => {
    const a = await TestAgent.connect(url, { outcomeKey });
    agents.push(a);
    await until(() => relay!.sessions.get("demo")!.routeReady);
    a.send({ type: "status", paused: null, unavailable: [] });
    return a;
  };
  return { relay, url, hub, log, get, post, agent };
}

const view = (over: Partial<GoalView> = {}): GoalView => ({
  id: "hats",
  kind: "goal",
  title: "Hat rain",
  mode: "refundable",
  target: (3n * CKB).toString(),
  options: [{ id: "main", label: "Hat rain", total: "0", pledges: 0 }],
  startedAt: Date.now(),
  endsAt: Date.now() + 60_000,
  minPledge: "1000",
  maxPledge: (10n * CKB).toString(),
  suggested: [CKB.toString()],
  phase: "open",
  ...over,
});

const answered = new WeakMap<TestAgent, Set<string>>();
/** The oldest pledge request this test hasn't answered yet. */
async function nextRequest(a: TestAgent) {
  const done = answered.get(a) ?? new Set<string>();
  answered.set(a, done);
  await until(() => a.of("pledge_request").some((r) => !done.has(r.reqId)));
  const req = a.of("pledge_request").find((r) => !done.has(r.reqId))!;
  done.add(req.reqId);
  return req;
}
/** The agent's side of a pledge request: answer the next one with an invoice for `hash`. */
async function grantNext(a: TestAgent, hash: string) {
  const req = await nextRequest(a);
  a.send({ type: "pledge_grant", reqId: req.reqId, hash, invoice: `fibd1${"p".repeat(40)}`, expiresAt: Date.now() + 180_000 });
  return req;
}

const hashOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

describe("the agent's welcome", () => {
  it("carries the operator's CKB price when there is one, for the studio's dollar figures", async () => {
    const price = { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) };
    const { agent } = await boot({ ckbPrice: price });
    const a = await agent();
    expect(a.of("welcome")[0]!.ckbPrice).toEqual(price);
  });
  it("has no price when the operator set none", async () => {
    const { agent } = await boot();
    const a = await agent();
    expect(a.of("welcome")[0]!.ckbPrice).toBeUndefined();
  });
});

describe("pledges", () => {
  it("go from a viewer's request to H's signed count and S's signed record, in the public log", async () => {
    const { get, post, agent, hub, relay } = await boot();
    const a = await agent();
    a.send({ type: "goal", goal: view() });
    await until(() => relay.sessions.get("demo")!.goals!.list().length === 1);
    const info = StreamerInfo.parse(await (await get("/api/s/demo")).json());
    expect(info.goals.map((g) => g.id)).toEqual(["hats"]);

    // Two pledges.
    const hashes = [hashOf(0xa1), hashOf(0xa2)];
    const grants: PledgeGrant[] = [];
    for (const [i, hash] of hashes.entries()) {
      const pending = post("/api/s/demo/goals/hats/pledges", { optionId: "main", amount: (2n * CKB).toString(), viewer: viewerKey(i + 1) });
      const req = await grantNext(a, hash);
      expect(req).toMatchObject({ goalId: "hats", optionId: "main", amount: (2n * CKB).toString(), viewer: viewerKey(i + 1) });
      const r = await pending;
      expect(r.status).toBe(200);
      grants.push(PledgeGrant.parse(await r.json()));
    }
    expect(grants[0]).toMatchObject({ hash: hashes[0], amount: (2n * CKB).toString(), fee: "10000000", goalId: "hats" });
    expect(PledgeStatus.parse(await (await get(`/api/pledges/${hashes[0]}`)).json())).toEqual({ state: "handed", goalId: "hats" });

    // The money arrives on S; H's channel to S carries both TLCs, plus one for a hash it never handed out.
    for (const h of hashes) a.send({ type: "pledge", hash: h, goalId: "hats", state: "held" });
    await until(() => relay.sessions.get("demo")!.goals!.status(hashes[1]!)?.state === "held");
    const toS = hub.channels.find((c) => c.pubkey === STREAMER_PUBKEY)!;
    toS.pending_tlcs = [
      ...hashes.map((h, i) => ({ id: `0x${i}`, amount: `0x${(2n * CKB).toString(16)}`, payment_hash: h, expiry: "0x0", status: { Outbound: "Committed" } })),
      { id: "0x9", amount: "0x1", payment_hash: hashOf(0xff), expiry: "0x0", status: { Outbound: "Committed" } },
    ] as never;

    // Time's up: the agent asks for H's count.
    a.send({ type: "goal_close", goalId: "hats" });
    const counted = await a.next("goal_count");
    const countKey = a.of("welcome")[0]!.countKey!;
    expect(verifyStatement(countKey, "hub count", canonicalJson(counted.count), counted.signature)).toBe(true);
    expect(counted.count).toMatchObject({ goalId: "hats", count: 2, total: (4n * CKB).toString(), streamerNode: STREAMER_PUBKEY });
    expect(counted.count.held.map((x) => x.hash)).toEqual(hashes);

    // S settles both and signs.
    const record: GoalRecord = {
      v: 1,
      slug: "demo",
      streamerNode: STREAMER_PUBKEY,
      goal: { id: "hats", kind: "goal", title: "Hat rain", mode: "refundable", target: (3n * CKB).toString(), options: [{ id: "main", label: "Hat rain" }], startedAt: 1, endsAt: 2 },
      closedAt: 3,
      pledges: hashes.map((hash) => ({ hash, option: "main", amount: (2n * CKB).toString(), outcome: "settled" as const })),
      totals: [{ option: "main", total: (4n * CKB).toString(), pledges: 2 }],
      result: "hit",
      hubCount: { count: 2, total: (4n * CKB).toString(), digest: statementDigest(canonicalJson(counted.count)) },
    };
    a.send({ type: "goal_outcome", record, signature: signStatement(S_KEY.secretKey, "goal outcome", canonicalJson(record)) });
    await until(() => relay.sessions.get("demo")!.goals!.log("hats") !== null);
    const log = GoalLog.parse(await (await get("/api/s/demo/goals/hats/log")).json());
    expect(log.outcomeKey).toBe(S_KEY.publicKey);
    expect(verifyStatement(log.outcomeKey, "goal outcome", canonicalJson(log.record), log.signature)).toBe(true);
    expect(verifyStatement(log.countKey!, "hub count", canonicalJson(log.count), log.countSignature!)).toBe(true);
    expect(statementDigest(canonicalJson(log.count))).toBe(log.record.hubCount!.digest);
    // Every pledge has its end, even without a "pledge settled" message.
    expect(PledgeStatus.parse(await (await get(`/api/pledges/${hashes[0]}`)).json())).toEqual({ state: "settled", goalId: "hats" });
    const goals = (await (await get("/api/s/demo/goals")).json()) as { history: Array<{ id: string; result: string; charged: string }> };
    expect(goals.history).toEqual([expect.objectContaining({ id: "hats", result: "hit", charged: (4n * CKB).toString() })]);
  });

  it("before H counts a goal, it leaves the nodes of pledgers whose pages went quiet, so the outcome waits for them (fnn #1791)", async () => {
    // Only the count drops anyone here: the regular check is far off.
    const { post, agent, hub, relay } = await boot({ presence: { staleMs: 30_000, checkMs: 600_000 } });
    const a = await agent();
    a.send({ type: "goal", goal: view() });
    await until(() => relay.sessions.get("demo")!.goals!.list().length === 1);
    const away = person(1);
    const here = person(2);
    hub.peers.push(away.node, here.node, viewerKey(9));
    for (const [i, who] of [away, here].entries()) {
      const pending = post("/api/s/demo/goals/hats/pledges", { optionId: "main", amount: CKB.toString(), viewer: who.node });
      await grantNext(a, hashOf(0xb1 + i));
      expect((await pending).status).toBe(200);
      a.send({ type: "pledge", hash: hashOf(0xb1 + i), goalId: "hats", state: "held" });
    }
    await until(() => relay.sessions.get("demo")!.goals!.status(hashOf(0xb2))?.state === "held");
    const say = async (who: ReturnType<typeof person>, visible: boolean) => {
      const s = await signIn(relay.url, who);
      await fetch(`${relay.url}/api/viewers/presence`, { method: "POST", headers: { "content-type": "application/json", ...s.auth }, body: JSON.stringify({ visible }) });
    };
    await say(away, false);
    await say(here, true);
    a.send({ type: "goal_close", goalId: "hats" });
    await a.next("goal_count");
    // The hidden page's node is gone from the hub; the visible one and a node that never said anything stay.
    expect(hub.disconnected).toEqual([away.node]);
    expect(hub.peers.filter((p) => p !== STREAMER_PUBKEY)).toEqual([here.node, viewerKey(9)]);
  });

  it("under real-money caps are held against the wallet's day: a released pledge gives its share back, a settled one is spent", async () => {
    // 3.15 CKB a day: one 1 CKB pledge (1.05 with the fee) and another, but not a third while both are held.
    const { post, agent, relay } = await boot({ limits: { requireChannel: false, tapBurst: 20 }, realMoney: { perViewerPerDay: "315000000", maxPrice: (2n * CKB).toString() } });
    const a = await agent();
    a.send({ type: "goal", goal: view() });
    await until(() => relay.sessions.get("demo")!.goals!.list().length === 1);
    const pledge = (amount: bigint) => post("/api/s/demo/goals/hats/pledges", { optionId: "main", amount: amount.toString(), viewer: viewerKey(1) });
    // Above the cap on one payment: refused before the streamer's node is asked.
    const big = await pledge(3n * CKB);
    expect(big.status).toBe(400);
    expect(ApiError.parse(await big.json())).toEqual({ error: "bad_amount", message: "Above this hub's limit of 2 CKB a tap" });
    for (const n of [0xd1, 0xd2]) {
      const p = pledge(CKB);
      await grantNext(a, hashOf(n));
      expect((await p).status).toBe(200);
      a.send({ type: "pledge", hash: hashOf(n), goalId: "hats", state: "held" });
    }
    await until(() => relay.sessions.get("demo")!.goals!.status(hashOf(0xd2))?.state === "held");
    const third = await pledge(CKB + CKB / 10n);
    expect(third.status).toBe(429);
    expect(ApiError.parse(await third.json())).toMatchObject({ error: "spend_cap", cap: "viewer" });
    expect(a.of("pledge_request")).toHaveLength(2);
    // One released (its share is back), one settled (spent): 1.05 spent, 2.1 left.
    a.send({ type: "pledge", hash: hashOf(0xd1), goalId: "hats", state: "released", reason: "missed" });
    a.send({ type: "pledge", hash: hashOf(0xd2), goalId: "hats", state: "settled" });
    const caps = relay.sessions.get("demo")!.caps!;
    await until(() => caps.viewerToday(viewerKey(1)).spent === 105_000_000n);
    expect(caps.viewerToday(viewerKey(1)).held).toBe(0n);
    const fourth = pledge(2n * CKB);
    await grantNext(a, hashOf(0xd3));
    expect((await fourth).status).toBe(200);
  });

  it("are capped per streamer across all viewers, refused as busy before the agent is asked", async () => {
    const { post, agent, relay } = await boot({ limits: { requireChannel: false, streamerPledgesPerSecond: 0.1, streamerPledgeBurst: 2 } });
    const a = await agent();
    a.send({ type: "goal", goal: view() });
    await until(() => relay.sessions.get("demo")!.goals!.list().length === 1);
    const pledge = (viewer: number) => post("/api/s/demo/goals/hats/pledges", { optionId: "main", amount: CKB.toString(), viewer: viewerKey(viewer) });
    const first = pledge(1);
    await grantNext(a, hashOf(0xc1));
    const second = pledge(2);
    await grantNext(a, hashOf(0xc2));
    expect([(await first).status, (await second).status]).toEqual([200, 200]);
    const third = await pledge(3);
    expect(third.status).toBe(429);
    expect(ApiError.parse(await third.json())).toMatchObject({ error: "busy" });
    // The agent was asked twice, not three times.
    expect(a.of("pledge_request")).toHaveLength(2);
  });

  it("are refused when the goal can't take them", async () => {
    // (Taps' rate limits apply to pledges too; this test makes many requests on purpose.)
    const { post, agent, relay } = await boot({ goals: { pledgeWaitMs: 500, maxUnpaidPerViewer: 1 }, limits: { requireChannel: false, tapsPerSecond: 100, tapBurst: 100 } });
    const a = await agent();
    a.send({ type: "goal", goal: view() });
    a.send({ type: "goal", goal: view({ id: "over", phase: "closing" }) });
    await until(() => relay.sessions.get("demo")!.goals!.list().length === 2);
    const pledge = (body: Record<string, unknown>, goal = "hats") => post(`/api/s/demo/goals/${goal}/pledges`, { optionId: "main", amount: CKB.toString(), viewer: viewerKey(1), ...body });
    const err = async (r: Response) => ({ status: r.status, ...ApiError.parse(await r.json()) });

    expect(await err(await pledge({}, "nope"))).toMatchObject({ status: 404, error: "unknown_goal" });
    expect(await err(await pledge({}, "over"))).toMatchObject({ status: 409, error: "goal_closed" });
    expect(await err(await pledge({ amount: "1" }))).toMatchObject({ status: 400, error: "bad_amount" });
    expect(await err(await pledge({ optionId: "other" }))).toMatchObject({ status: 400, error: "bad_request" });

    // The agent says the goal is full.
    const full = pledge({});
    const req = await nextRequest(a);
    a.send({ type: "pledge_refused", reqId: req.reqId, reason: "full" });
    expect(await err(await full)).toMatchObject({ status: 409, error: "goal_full" });

    // The agent doesn't answer in time.
    const late = pledge({});
    await nextRequest(a); // seen, never answered
    expect(await err(await late)).toMatchObject({ status: 503, error: "busy" });

    // One unpaid pledge at a time for this viewer (the limit in this test).
    const first = pledge({});
    await grantNext(a, hashOf(0xb1));
    expect((await first).status).toBe(200);
    expect(await err(await pledge({}))).toMatchObject({ status: 429, error: "too_many_open" });
  });

  it("can be abandoned before they're paid: the agent is told", async () => {
    const { post, get, agent, relay } = await boot();
    const a = await agent();
    a.send({ type: "goal", goal: view() });
    await until(() => relay.sessions.get("demo")!.goals!.list().length === 1);
    const pending = post("/api/s/demo/goals/hats/pledges", { optionId: "main", amount: CKB.toString(), viewer: viewerKey(1) });
    await grantNext(a, hashOf(0xc1));
    await pending;
    await post(`/api/pledges/${hashOf(0xc1)}/abandon`, {});
    const abandoned = await a.next("abandoned");
    expect(abandoned.hash).toBe(hashOf(0xc1));
    expect(PledgeStatus.parse(await (await get(`/api/pledges/${hashOf(0xc1)}`)).json())).toMatchObject({ state: "released", reason: "cancelled" });
  });
});

describe("the public log", () => {
  const record = (goalId = "hats"): GoalRecord => ({
    v: 1,
    slug: "demo",
    streamerNode: STREAMER_PUBKEY,
    goal: { id: goalId, kind: "goal", title: "Hat rain", mode: "refundable", target: "1", options: [{ id: "main", label: "Hat rain" }], startedAt: 1, endsAt: 2 },
    closedAt: 3,
    pledges: [],
    totals: [{ option: "main", total: "0", pledges: 0 }],
    result: "missed",
  });

  it("publishes only records signed by the streamer's first outcome key", async () => {
    const { get, agent, relay, log } = await boot();
    const a = await agent();
    a.send({ type: "goal_outcome", record: record("forged"), signature: signStatement(OTHER_KEY.secretKey, "goal outcome", canonicalJson(record("forged"))) });
    a.send({ type: "goal_outcome", record: record("real"), signature: signStatement(S_KEY.secretKey, "goal outcome", canonicalJson(record("real"))) });
    await until(() => relay.sessions.get("demo")!.goals!.log("real") !== null);
    expect((await get("/api/s/demo/goals/forged/log")).status).toBe(404);
    expect(log.lines.filter((l) => l.level === "anomaly").map((l) => l.msg)).toEqual(["goal_outcome_rejected"]);

    // A later agent with another key is noticed, and can't publish under it.
    await a.close();
    const b = await agent(OTHER_KEY.publicKey);
    expect(log.lines.some((l) => l.msg.includes("different outcome key"))).toBe(true);
    b.send({ type: "goal_outcome", record: record("later"), signature: signStatement(OTHER_KEY.secretKey, "goal outcome", canonicalJson(record("later"))) });
    await until(() => log.lines.filter((l) => l.level === "anomaly").length === 2);
    expect(relay.sessions.get("demo")!.goals!.log("later")).toBeNull();
  });

  it("survives a relay restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-goals-"));
    dirs.push(dir);
    const first = await boot({ dataDir: dir });
    const a = await first.agent();
    a.send({ type: "goal_outcome", record: record(), signature: signStatement(S_KEY.secretKey, "goal outcome", canonicalJson(record())) });
    await until(() => first.relay.sessions.get("demo")!.goals!.log("hats") !== null);
    for (const x of agents.splice(0)) await x.close();
    await relay!.close();

    const second = await boot({ dataDir: dir });
    expect(GoalLog.parse(await (await second.get("/api/s/demo/goals/hats/log")).json()).record.result).toBe("missed");
  });

  it("keeps a counted log as it was when the agent sends its record again after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-goals-"));
    dirs.push(dir);
    const first = await boot({ dataDir: dir });
    const a = await first.agent();
    a.send({ type: "goal", goal: view() });
    await until(() => first.relay.sessions.get("demo")!.goals!.list().length === 1);
    a.send({ type: "goal_close", goalId: "hats" });
    const counted = await a.next("goal_count");
    const signed: GoalRecord = { ...record(), hubCount: { count: counted.count.count, total: counted.count.total, digest: statementDigest(canonicalJson(counted.count)) } };
    const signature = signStatement(S_KEY.secretKey, "goal outcome", canonicalJson(signed));
    a.send({ type: "goal_outcome", record: signed, signature });
    await until(() => first.relay.sessions.get("demo")!.goals!.log("hats") !== null);
    expect(first.relay.sessions.get("demo")!.goals!.log("hats")!.count).toEqual(counted.count);
    for (const x of agents.splice(0)) await x.close();
    await relay!.close();

    const second = await boot({ dataDir: dir });
    expect(second.relay.sessions.get("demo")!.goals!.log("hats")?.count).toEqual(counted.count);
    const b = await second.agent();
    b.send({ type: "goal_outcome", record: signed, signature });
    await new Promise((r) => setTimeout(r, 200));
    const log = GoalLog.parse(await (await second.get("/api/s/demo/goals/hats/log")).json());
    expect(log.count).toEqual(counted.count);
  });

  it("keeps H's count across a restart that comes between the count and S's record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-goals-"));
    dirs.push(dir);
    const first = await boot({ dataDir: dir });
    const a = await first.agent();
    a.send({ type: "goal", goal: view() });
    await until(() => first.relay.sessions.get("demo")!.goals!.list().length === 1);
    a.send({ type: "goal_close", goalId: "hats" });
    const counted = await a.next("goal_count");
    for (const x of agents.splice(0)) await x.close();
    await relay!.close();

    // The record reaches the restarted relay, the way an agent sends it again after reconnecting.
    const second = await boot({ dataDir: dir });
    const b = await second.agent();
    const signed: GoalRecord = { ...record(), hubCount: { count: counted.count.count, total: counted.count.total, digest: statementDigest(canonicalJson(counted.count)) } };
    b.send({ type: "goal_outcome", record: signed, signature: signStatement(S_KEY.secretKey, "goal outcome", canonicalJson(signed)) });
    await until(() => second.relay.sessions.get("demo")!.goals!.log("hats") !== null);
    const log = GoalLog.parse(await (await second.get("/api/s/demo/goals/hats/log")).json());
    expect(log.count).toEqual(counted.count);
    expect(verifyStatement(log.countKey!, "hub count", canonicalJson(log.count), log.countSignature!)).toBe(true);
  });
});
