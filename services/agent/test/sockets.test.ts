import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { memoryLogger } from "../src/log.js";
import { RelayLink } from "../src/relay-link.js";
import { Watcher } from "../src/watcher.js";
import { FakeFnn } from "./fakes.js";

/** A port that accepts connections and never answers, so a WebSocket to it stays "connecting". */
async function mute(): Promise<{ url: string; server: Server }> {
  const server = createServer(() => undefined);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const address = server.address();
  return { url: `ws://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, server };
}

const thrown: unknown[] = [];
const onUncaught = (e: unknown) => void thrown.push(e);
let server: Server | null = null;
afterEach(() => {
  process.off("uncaughtException", onUncaught);
  thrown.length = 0;
  server?.close();
  server = null;
});

describe("stopping while a socket is still connecting", () => {
  // ws reports "closed before the connection was established" as an error event. With no listener
  // left on the socket, that event is an uncaught exception: the agent crashed when it was stopped
  // right after starting.
  it("the watcher stops cleanly", async () => {
    process.on("uncaughtException", onUncaught);
    const m = await mute();
    server = m.server;
    const watcher = new Watcher({ fnn: new FakeFnn(), wsUrl: m.url, onReceived: () => undefined, log: memoryLogger() });
    watcher.start();
    watcher.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(thrown).toEqual([]);
    expect(watcher.pushConnected).toBe(false);
  });

  it("the relay link stops cleanly", async () => {
    process.on("uncaughtException", onUncaught);
    const m = await mute();
    server = m.server;
    const link = new RelayLink({
      url: m.url,
      hello: () => ({ type: "hello", v: 1, slug: "demo", token: "t".repeat(32), nodePubkey: `02${"ab".repeat(32)}` }) as never,
      log: memoryLogger(),
      onUp: () => undefined,
      onNeed: () => undefined,
      onHanded: () => undefined,
      onAbandoned: () => undefined,
    });
    link.start();
    link.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(thrown).toEqual([]);
    expect(link.connected).toBe(false);
  });
});
