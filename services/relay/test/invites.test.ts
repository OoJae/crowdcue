import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Relay, startRelay } from "../src/index.js";
import { tokenHash } from "../src/invites.js";
import { memoryLogger } from "../src/log.js";
import { FakeHub, HUB_PUBKEY, STREAMER_PUBKEY, TOKEN, TestAgent, config, until } from "./fakes.js";

const OPERATOR = "o".repeat(32);
let relay: Relay | null = null;
const agents: TestAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await relay?.close();
  relay = null;
});

async function boot(over: Record<string, unknown> = {}) {
  const hub = new FakeHub();
  hub.route(STREAMER_PUBKEY);
  const log = memoryLogger();
  relay = await startRelay(config({ invites: { token: OPERATOR }, ...over }), { hub, log });
  const url = relay.url;
  const as = (token: string | null) => ({ ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" });
  const invite = (body: unknown, token: string | null = OPERATOR) => fetch(`${url}/api/invites`, { method: "POST", headers: as(token), body: JSON.stringify(body) });
  const list = (token: string | null = OPERATOR) => fetch(`${url}/api/invites`, { headers: as(token) });
  const revoke = (slug: string, token: string | null = OPERATOR) => fetch(`${url}/api/invites/${slug}`, { method: "DELETE", headers: as(token) });
  const agent = async (slug: string, token: string, expectWelcome = true) => {
    const a = await TestAgent.connect(url, { slug, token }, { expectWelcome });
    agents.push(a);
    return a;
  };
  return { relay, url, log, invite, list, revoke, agent };
}

describe("the operator's invites", () => {
  it("don't exist without the invite token, and refuse a wrong one", async () => {
    const { invite } = await boot({ invites: undefined });
    expect((await invite({ slug: "new-one" })).status).toBe(404);
    await relay!.close();
    const b = await boot();
    expect((await b.invite({ slug: "new-one" }, null)).status).toBe(401);
    expect((await b.invite({ slug: "new-one" }, "x".repeat(32))).status).toBe(401);
    expect((await b.list("x".repeat(32))).status).toBe(401);
  });

  it("add a streamer while the relay runs: its agent connects with the token shown once", async () => {
    const { invite, agent, url, list, log } = await boot();
    const res = await invite({ slug: "new-one", name: "New One" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { slug: string; token: string; agentUrl: string; hubPubkey: string; payUrl: string; persisted: boolean };
    expect(body).toMatchObject({ slug: "new-one", hubPubkey: HUB_PUBKEY, persisted: false });
    expect(body.token).toMatch(/^[0-9a-f]{48}$/);
    expect(body.agentUrl).toMatch(/^ws:\/\/localhost:\d+\/agent$/);
    expect(body.payUrl).toMatch(/\/s\/new-one$/);
    // A wrong token is refused; the right one gets a welcome, and the streamer's page goes live.
    const wrong = await agent("new-one", "f".repeat(48), false);
    await until(() => wrong.closed !== null);
    expect(wrong.closed!.code).toBe(4003);
    const a = await agent("new-one", body.token);
    expect(a.of("welcome")).toHaveLength(1);
    a.send({ type: "status", paused: null, unavailable: [] });
    await until(() => relay!.sessions.get("new-one")!.online);
    expect((await fetch(`${url}/api/s/new-one`)).status).toBe(200);
    const listed = (await (await list()).json()) as { configured: string[]; invited: Array<{ slug: string; name: string; online: boolean }> };
    expect(listed.configured).toEqual(["demo"]);
    expect(listed.invited).toMatchObject([{ slug: "new-one", name: "New One", online: true }]);
    // The token isn't written anywhere: not in the list, not in the log.
    expect(JSON.stringify(listed)).not.toContain(body.token);
    expect(JSON.stringify(log.lines)).not.toContain(body.token);
  });

  it("refuse a taken slug, a revoked one, and a bad one", async () => {
    const { invite, revoke } = await boot();
    expect((await invite({ slug: "demo" })).status).toBe(409);
    expect((await invite({ slug: "Not A Slug" })).status).toBe(400);
    expect((await invite({ slug: "ok-slug", extra: 1 })).status).toBe(400);
    expect((await invite({ slug: "ok-slug" })).status).toBe(201);
    expect((await invite({ slug: "ok-slug" })).status).toBe(409);
    expect((await revoke("ok-slug")).status).toBe(200);
    const again = await invite({ slug: "ok-slug" });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { message: string }).message).toMatch(/used before/);
  });

  it("revoke: the agent is dropped and can't come back; a configured streamer can't be revoked here", async () => {
    const { invite, revoke, agent } = await boot();
    const { token } = (await (await invite({ slug: "gone-soon" })).json()) as { token: string };
    const a = await agent("gone-soon", token);
    expect((await revoke("demo")).status).toBe(409);
    expect((await revoke("nobody")).status).toBe(404);
    expect((await revoke("gone-soon")).status).toBe(200);
    await until(() => a.closed !== null);
    expect(a.closed!.code).toBe(4004);
    const back = await agent("gone-soon", token, false);
    await until(() => back.closed !== null);
    expect(back.closed!.code).toBe(4003);
    expect((await revoke("gone-soon")).status).toBe(404);
  });

  it("survive a restart with a data directory, keeping only the token's hash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-invites-"));
    const first = await boot({ dataDir: dir });
    const { token, persisted } = (await (await first.invite({ slug: "stays" })).json()) as { token: string; persisted: boolean };
    expect(persisted).toBe(true);
    const { token: gone } = (await (await first.invite({ slug: "revoked" })).json()) as { token: string };
    await first.revoke("revoked");
    await relay!.close();
    relay = null;
    const state = readFileSync(join(dir, "relay-state.json"), "utf8");
    expect(state).toContain(tokenHash(token));
    expect(state).not.toContain(token);

    const second = await boot({ dataDir: dir });
    const a = await second.agent("stays", token);
    expect(a.of("welcome")).toHaveLength(1);
    const r = await second.agent("revoked", gone, false);
    await until(() => r.closed !== null);
    expect(r.closed!.code).toBe(4003);
  });

  it("leave the configured streamers' tokens as they were", async () => {
    const { agent } = await boot();
    const a = await agent("demo", TOKEN);
    expect(a.of("welcome")).toHaveLength(1);
  });
});
