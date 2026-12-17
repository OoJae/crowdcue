import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentToRelay, PROTOCOL_VERSION } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { AgentConfig, memoryLogger, startAgent } from "../src/index.js";
import { FakeFnn, effects } from "./fakes.js";

const HUB = `03${"cd".repeat(32)}`;
const CODE = "overlay-token-123456";
const ORIGIN = "https://studio.example";

class NodeFnn extends FakeFnn {
  async nodeInfo() {
    return { pubkey: `02${"ab".repeat(32)}` };
  }
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A relay that only welcomes the agent, so it fills its invoice pool. */
async function welcomingRelay() {
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer();
  server.on("upgrade", (req, socket, head) =>
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (d) => {
        const m = JSON.parse(String(d)) as AgentToRelay;
        if (m.type === "hello") ws.send(JSON.stringify({ type: "welcome", v: PROTOCOL_VERSION, hubPubkey: HUB, boot: "b1" }));
      });
    }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(
    () => new Promise((r) => server.close(r)),
    () => wss.close(),
  );
  return `ws://127.0.0.1:${(server.address() as { port: number }).port}/agent`;
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
};

describe("tap timings", () => {
  it("gives the signed-in studio when each tap reached each state, on this host's clock, which /health shows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdcue-timings-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = AgentConfig.parse({
      slug: "mira",
      name: "Mira",
      network: "testnet",
      fnn: { wsUrl: false },
      seed: "11".repeat(32),
      relay: { url: await welcomingRelay(), token: "relay-token-123456" },
      overlay: { token: CODE, host: "127.0.0.1", port: 0 },
      hub: { pubkey: HUB, accept: false },
      dataDir: dir,
      effects: effects([{ id: "wave" }]),
    });
    const fnn = new NodeFnn();
    const agent = await startAgent(config, { fnn, log: memoryLogger() });
    cleanup.push(() => agent.abort());
    const call = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
      const res = await fetch(`${agent.url}${path}`, {
        method: init.method ?? "GET",
        headers: { origin: ORIGIN, "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const owner = (await call("/studio/api/session", { method: "POST", body: { setupCode: CODE } })).body.token as string;

    await until(() => fnn.count("Open") > 0);
    const before = Date.now();
    const hash = [...fnn.invoices].find(([, i]) => i.status === "Open")![0];
    fnn.pay(hash);
    // No overlay is connected: the money arrives, is held, and is released.
    await until(() => fnn.status(hash) === "Cancelled");
    expect(fnn.status(hash)).toBe("Cancelled");

    expect((await call("/studio/api/timings")).status).toBe(401);
    const r = await call(`/studio/api/timings?since=${before}`, { token: owner });
    expect(r.status).toBe(200);
    const t = r.body.taps.find((x: { hash: string }) => x.hash === hash);
    expect(t.received).toBeGreaterThanOrEqual(before);
    expect(t.released).toBeGreaterThanOrEqual(t.received);
    expect(t.settled).toBeUndefined();
    expect(r.body.now).toBeGreaterThanOrEqual(t.released);
    // Nothing from before `since`.
    expect((await call(`/studio/api/timings?since=${Date.now() + 60_000}`, { token: owner })).body.taps).toEqual([]);
    const h = (await call("/health")).body;
    expect(Math.abs(h.now - Date.now())).toBeLessThan(1000);
  });
});
