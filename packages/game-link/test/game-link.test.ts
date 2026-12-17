import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { GameBusy, GameLink } from "../src/index.js";

const links: GameLink[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const l of links.splice(0)) await l.close();
});

/** A game with three actions: one that works, one that is busy every other time, one that fails. */
async function game(key: string | null = "secret-key") {
  let spawned = 0;
  let raining = false;
  const link = new GameLink({
    game: "Test Garden",
    key,
    port: 0,
    actions: {
      "spawn-slime": { name: "Spawn a slime", run: () => void spawned++ },
      rain: {
        name: "Make it rain",
        run: () => {
          if (raining) throw new GameBusy("it is already raining");
          raining = true;
        },
      },
      explode: { run: () => Promise.reject(new Error("the bomb is a dud")) },
    },
  });
  links.push(link);
  const { port } = await link.start();
  return { link, port, spawned: () => spawned };
}

/** An overlay's side of the connection: every message it receives, and a way to wait for the next of a type. */
async function overlay(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  sockets.push(ws);
  const got: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (m) => {
    got.push(JSON.parse(String(m)));
    for (const w of waiters.splice(0)) w();
  });
  let closed: number | null = null;
  ws.on("close", (code) => {
    closed = code;
    for (const w of waiters.splice(0)) w();
  });
  await new Promise((r) => ws.once("open", r));
  const next = async (type: string, from = 0): Promise<Record<string, unknown>> => {
    for (;;) {
      const m = got.slice(from).find((x) => x.type === type);
      if (m) return m;
      if (closed !== null) throw new Error(`closed ${closed} before a ${type}`);
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  return { ws, got, next, send: (m: unknown) => ws.send(JSON.stringify(m)), closed: () => closed };
}

describe("Crowdcue Game Link, the game's side", () => {
  it("welcomes an overlay with the right key and lists its actions", async () => {
    const g = await game();
    const o = await overlay(g.port);
    o.send({ type: "hello", v: 1, key: "secret-key", client: "test" });
    expect(await o.next("welcome")).toEqual({ type: "welcome", v: 1, game: "Test Garden", actions: [{ id: "spawn-slime", name: "Spawn a slime" }, { id: "rain", name: "Make it rain" }, { id: "explode" }] });
    expect(g.link.connected).toBe(1);
  });

  it("turns away a wrong key, a missing one, and an old version, and runs nothing for them", async () => {
    const g = await game();
    for (const hello of [{ key: "wrong-key!" }, {}]) {
      const o = await overlay(g.port);
      o.send({ type: "hello", v: 1, client: "test", ...hello });
      expect(await o.next("denied")).toMatchObject({ reason: "bad_key" });
      o.send({ type: "run", id: "t1", action: "spawn-slime", effect: "Slime", timeoutMs: 1000 });
      await new Promise((r) => o.ws.once("close", r));
    }
    const old = await overlay(g.port);
    old.send({ type: "hello", v: 2, client: "test", key: "secret-key" });
    expect(await old.next("denied")).toMatchObject({ reason: "version" });
    // A run before hello closes the connection.
    const rude = await overlay(g.port);
    rude.send({ type: "run", id: "t2", action: "spawn-slime", effect: "Slime", timeoutMs: 1000 });
    await new Promise((r) => rude.ws.once("close", r));
    expect(g.spawned()).toBe(0);
    expect(g.link.runs).toEqual([]);
  });

  it("runs each tap once and answers done, busy, not found or error", async () => {
    const g = await game();
    const o = await overlay(g.port);
    o.send({ type: "hello", v: 1, key: "secret-key", client: "test" });
    await o.next("welcome");
    const ask = async (id: string, action: string) => {
      const from = o.got.length;
      o.send({ type: "run", id, action, effect: "E", viewer: "ann", timeoutMs: 1000, params: { n: 1 } });
      for (;;) {
        const r = o.got.slice(from).find((x) => x.type === "result" && x.id === id);
        if (r) return r;
        await o.next("result", o.got.length);
      }
    };
    expect(await ask("a", "spawn-slime")).toEqual({ type: "result", id: "a", ok: true });
    expect(await ask("a", "spawn-slime")).toEqual({ type: "result", id: "a", ok: true }); // asked again: the same answer…
    expect(g.spawned()).toBe(1); // …and run once
    expect(await ask("b", "rain")).toMatchObject({ ok: true });
    expect(await ask("c", "rain")).toMatchObject({ ok: false, reason: "busy", detail: "it is already raining" });
    expect(await ask("d", "explode")).toMatchObject({ ok: false, reason: "error", detail: "the bomb is a dud" });
    expect(await ask("e", "fly")).toMatchObject({ ok: false, reason: "not_found" });
    expect(g.link.runs.map((r) => `${r.action}:${r.ok ? "ok" : r.reason}`)).toEqual(["spawn-slime:ok", "rain:ok", "rain:busy", "explode:error", "fly:not_found"]);
    expect(g.link.runs[0]).toMatchObject({ viewer: "ann", effect: "E", params: { n: 1 } });
  });

  it("tells overlays when an action stops or starts being on offer, and refuses it meanwhile", async () => {
    const g = await game();
    const o = await overlay(g.port);
    o.send({ type: "hello", v: 1, key: "secret-key", client: "test" });
    await o.next("welcome");
    const from = o.got.length;
    g.link.setAvailable("rain", false);
    expect((await o.next("actions", from)).actions).toEqual([{ id: "spawn-slime", name: "Spawn a slime" }, { id: "explode" }]);
    o.send({ type: "run", id: "r1", action: "rain", effect: "Rain", timeoutMs: 1000 });
    expect(await o.next("result")).toMatchObject({ id: "r1", ok: false, reason: "not_found" });
    const again = o.got.length;
    g.link.setAvailable("rain", true);
    expect((await o.next("actions", again)).actions).toHaveLength(3);
    expect(() => g.link.setAvailable("fly", true)).toThrow();
  });

  it("takes any overlay when the game has no key, and refuses action ids overlays couldn't name", async () => {
    const g = await game(null);
    const o = await overlay(g.port);
    o.send({ type: "hello", v: 1, client: "test" });
    expect(await o.next("welcome")).toMatchObject({ game: "Test Garden" });
    expect(() => new GameLink({ game: "X", actions: { "Bad Id": { run: () => undefined } } })).toThrow(/lowercase/);
    expect(GameLink.newKey()).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });
});
