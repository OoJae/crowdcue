import { GameBusy, GameLink } from "@crowdcue/game-link";
import type { GameStatus } from "@crowdcue/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { GameClient } from "../src/game.js";
import type { SocketFactory, SocketLike } from "../src/socket.js";

const socket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A game with a slime to spawn, a rain that can't start twice, and an action that hangs. */
async function game(key: string | null = "k3y-for-tests", port = 0) {
  let raining = false;
  const link = new GameLink({
    game: "Test Garden",
    key,
    port,
    actions: {
      "spawn-slime": { name: "Spawn a slime", run: () => undefined },
      rain: {
        run: () => {
          if (raining) throw new GameBusy("it is already raining");
          raining = true;
        },
      },
      hang: { run: () => new Promise(() => undefined) },
    },
  });
  const started = await link.start();
  cleanup.push(() => link.close());
  return { link, port: started.port };
}

function client(port: number, key?: string) {
  const seen: GameStatus[] = [];
  const c = new GameClient({ url: `ws://127.0.0.1:${port}`, ...(key ? { key } : {}), socket, onStatus: (s) => void seen.push(s) });
  cleanup.push(() => c.stop());
  return { c, seen };
}

describe("the overlay's Game Link client", () => {
  it("connects only once an effect uses a game, and reports the game and its actions", async () => {
    const g = await game();
    const { c, seen } = client(g.port, "k3y-for-tests");
    c.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(g.link.connected).toBe(0);
    c.need(true);
    await until(() => c.status().state === "ready");
    expect(c.status()).toEqual({ state: "ready", game: "Test Garden", actions: [{ id: "spawn-slime", name: "Spawn a slime" }, { id: "rain" }, { id: "hang" }] });
    expect(seen.map((s) => s.state)).toEqual(["connecting", "ready"]);
    // The game stops offering an action: the overlay knows at once.
    g.link.setAvailable("rain", false);
    await until(() => c.status().actions?.length === 2);
    c.need(false);
    expect(c.status().state).toBe("disconnected");
    await until(() => g.link.connected === 0);
  });

  it("runs an action and answers by what the game says: done, busy, not offered, or too slow", async () => {
    const g = await game();
    const { c } = client(g.port, "k3y-for-tests");
    c.start();
    c.need(true);
    await until(() => c.status().state === "ready");
    const tap = { effect: "Slime", viewer: "ann" };
    expect(await c.run("0x01", "spawn-slime", { n: 2 }, tap, 1000)).toEqual({ ok: true });
    expect(g.link.runs.at(-1)).toMatchObject({ id: "0x01", action: "spawn-slime", params: { n: 2 }, effect: "Slime", viewer: "ann", ok: true });
    expect(await c.run("0x02", "rain", undefined, tap, 1000)).toEqual({ ok: true });
    expect(await c.run("0x03", "rain", undefined, tap, 1000)).toEqual({ ok: false, reason: "game_busy", detail: "it is already raining" });
    // Not on offer: refused here, without asking the game.
    expect(await c.run("0x04", "fly", undefined, tap, 1000)).toMatchObject({ ok: false, reason: "game_not_found" });
    expect(g.link.runs.some((r) => r.action === "fly")).toBe(false);
    expect(await c.run("0x05", "hang", undefined, tap, 150)).toMatchObject({ ok: false, reason: "game_error", detail: "the game didn't answer within 0.2 s" });
  });

  it("says why it can't sign in: no key, or a wrong one, and runs nothing", async () => {
    const g = await game();
    const none = client(g.port);
    none.c.start();
    none.c.need(true);
    await until(() => none.c.status().state === "unauthenticated");
    expect(none.c.hint).toBe("key_needed");
    expect(await none.c.run("0x01", "spawn-slime", undefined, { effect: "S" }, 500)).toMatchObject({ ok: false, reason: "game_unauthenticated" });
    const wrong = client(g.port, "not-the-key");
    wrong.c.start();
    wrong.c.need(true);
    await until(() => wrong.c.status().state === "unauthenticated");
    expect(wrong.c.hint).toBe("wrong_key");
    expect(g.link.runs).toEqual([]);
  });

  it("is offline while the game is closed, fails a run in flight when the game quits, and reconnects when it is back", async () => {
    const first = await game();
    const port = first.port;
    const { c } = client(port, "k3y-for-tests");
    c.start();
    c.need(true);
    await until(() => c.status().state === "ready");
    const inFlight = c.run("0x09", "hang", undefined, { effect: "Hang" }, 5000);
    await until(() => first.link.runs.length === 0 && first.link.connected === 1);
    await first.link.close();
    expect(await inFlight).toMatchObject({ ok: false, reason: "game_offline" });
    await until(() => c.status().state !== "ready");
    expect(await c.run("0x0a", "spawn-slime", undefined, { effect: "S" }, 500)).toMatchObject({ ok: false, reason: "game_offline" });
    await game("k3y-for-tests", port);
    await until(() => c.status().state === "ready", 8000);
    expect(await c.run("0x0b", "spawn-slime", undefined, { effect: "S" }, 1000)).toEqual({ ok: true });
  }, 15_000);
});
