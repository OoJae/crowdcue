import type { Hex } from "@crowdcue/fiber-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine, type Outcome } from "../src/engine.js";
import { memoryLogger } from "../src/log.js";
import { InvoicePool } from "../src/pool.js";
import { TapStore } from "../src/taps.js";
import { FakeFnn, FakeOverlay, SEED, effects } from "./fakes.js";

const VIEWER = `02${"77".repeat(32)}`;

function setup() {
  const fnn = new FakeFnn();
  const overlay = new FakeOverlay();
  overlay.game = { state: "ready", game: "Test Garden", actions: [{ id: "spawn-slime", name: "Spawn a slime" }, { id: "rain" }] };
  const taps = new TapStore(null);
  const log = memoryLogger();
  const outcomes: Outcome[] = [];
  const config = {
    effects: effects([{ id: "slime", target: { kind: "game.action", action: "spawn-slime", params: { count: 3 } } }, { id: "wave" }]),
    limits: { ackTimeoutMs: 10_000, firesPerSecond: 4, sameHotkeyGapMs: 0, maxInFlight: 60, requireOnAir: true },
    messages: { blocked: [], maxWaiting: 20 },
    music: { maxWaiting: 10 },
    pool: { perEffect: 4, refreshAfterMs: 420_000 },
    network: "dev" as const,
    asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const },
  };
  const pool = new InvoicePool({ fnn, taps, seed: SEED, config, log, send: () => undefined });
  const engine = new Engine({ fnn, taps, seed: SEED, config, overlay, log, report: (o) => outcomes.push(o) });
  const send = async (effectId = "slime"): Promise<Hex> => {
    await pool.need(effectId, 1);
    const hash = [...taps.all()].find((t) => t.effectId === effectId && t.state === "pooled")!.hash;
    pool.handed(hash, VIEWER);
    fnn.pay(hash);
    engine.received(hash);
    return hash;
  };
  const ended = (hash: Hex) => outcomes.find((o) => o.hash === hash && o.type !== "waiting");
  return { fnn, overlay, engine, send, ended };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("game actions: charged only if the game says it happened", () => {
  it("sends the action and its params to the overlay, and charges once the game has done it", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.send();
    await flush();
    expect(s.overlay.fired[0]).toMatchObject({ id: hash, effectId: "slime", target: { kind: "game.action", action: "spawn-slime", params: { count: 3 } } });
    expect(s.fnn.status(hash)).toBe("Paid");
    expect(s.ended(hash)).toMatchObject({ type: "fired" });
  });

  it("releases a tap the game turned down", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.nack(m.id, "game_busy", "a boss fight is on");
    const hash = await s.send();
    await flush();
    expect(s.fnn.status(hash)).toBe("Cancelled");
    expect(s.ended(hash)).toMatchObject({ type: "released", reason: "game_busy" });
  });

  it("greys a game action out while the game is away, signed out, or not offering it, and leaves other effects alone", async () => {
    const s = setup();
    expect(s.engine.status()).toEqual({ paused: null, unavailable: [] });
    for (const [game, why] of [
      [{ state: "disconnected" }, "game_offline"],
      [{ state: "connecting" }, "game_offline"],
      [{ state: "unauthenticated" }, "game_unauthenticated"],
      [{ state: "ready", game: "Test Garden", actions: [{ id: "rain" }] }, "game_not_found"],
      [null, "game_offline"],
    ] as const) {
      s.overlay.game = game as never;
      expect(s.engine.status(), why).toEqual({ paused: null, unavailable: ["slime"] });
      // A tap whose money arrives meanwhile is released at once, never fired.
      const hash = await s.send();
      await flush();
      expect(s.ended(hash)).toMatchObject({ type: "released", reason: why });
    }
    expect(s.overlay.fired).toHaveLength(0);
    s.overlay.game = { state: "ready", game: "Test Garden", actions: [{ id: "spawn-slime" }] };
    expect(s.engine.status().unavailable).toEqual([]);
  });
});
