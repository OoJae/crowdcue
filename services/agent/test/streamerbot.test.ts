import type { Hex } from "@crowdcue/fiber-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine, type Outcome } from "../src/engine.js";
import { memoryLogger } from "../src/log.js";
import { InvoicePool } from "../src/pool.js";
import { TapStore } from "../src/taps.js";
import { FakeFnn, FakeOverlay, SEED, effects } from "./fakes.js";

const VIEWER = `02${"77".repeat(32)}`;
const READY = { state: "ready" as const, version: "0.2.6", actions: [{ name: "VNyan: throw a cake", enabled: true }, { name: "Spare", enabled: false }] };

function setup() {
  const fnn = new FakeFnn();
  const overlay = new FakeOverlay();
  overlay.streamerbot = READY;
  const taps = new TapStore(null);
  const log = memoryLogger();
  const outcomes: Outcome[] = [];
  const config = {
    effects: effects([{ id: "cake", target: { kind: "streamerbot.action", action: "VNyan: throw a cake", args: { size: 2 } } }, { id: "wave" }]),
    limits: { ackTimeoutMs: 10_000, firesPerSecond: 4, sameHotkeyGapMs: 0, maxInFlight: 60, requireOnAir: true },
    messages: { blocked: [], maxWaiting: 20 },
    music: { maxWaiting: 10 },
    pool: { perEffect: 4, refreshAfterMs: 420_000 },
    network: "dev" as const,
    asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const },
  };
  const pool = new InvoicePool({ fnn, taps, seed: SEED, config, log, send: () => undefined });
  const engine = new Engine({ fnn, taps, seed: SEED, config, overlay, log, report: (o) => outcomes.push(o) });
  const send = async (effectId = "cake"): Promise<Hex> => {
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

describe("Streamer.bot actions: charged only once Streamer.bot takes the request", () => {
  it("sends the action and its arguments to the overlay, and charges on the overlay's ack", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.send();
    await flush();
    expect(s.overlay.fired[0]).toMatchObject({ id: hash, effectId: "cake", target: { kind: "streamerbot.action", action: "VNyan: throw a cake", args: { size: 2 } } });
    expect(s.fnn.status(hash)).toBe("Paid");
    expect(s.ended(hash)).toMatchObject({ type: "fired" });
  });

  it("releases a tap Streamer.bot refused", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.nack(m.id, "sb_error", "authentication required");
    const hash = await s.send();
    await flush();
    expect(s.fnn.status(hash)).toBe("Cancelled");
    expect(s.ended(hash)).toMatchObject({ type: "released", reason: "sb_error" });
  });

  it("greys the effect out while Streamer.bot is away, signed out, or without that action turned on, and leaves other effects alone", async () => {
    const s = setup();
    expect(s.engine.status()).toEqual({ paused: null, unavailable: [] });
    for (const [sb, why] of [
      [{ state: "disconnected" }, "sb_offline"],
      [{ state: "connecting" }, "sb_offline"],
      [{ state: "unauthenticated" }, "sb_unauthenticated"],
      [{ state: "ready", actions: [{ name: "Spare", enabled: true }] }, "sb_not_found"],
      [{ state: "ready", actions: [{ name: "VNyan: throw a cake", enabled: false }] }, "sb_not_found"],
      [null, "sb_offline"],
    ] as const) {
      s.overlay.streamerbot = sb as never;
      expect(s.engine.status(), why).toEqual({ paused: null, unavailable: ["cake"] });
      const hash = await s.send();
      await flush();
      expect(s.ended(hash)).toMatchObject({ type: "released", reason: why });
    }
    expect(s.overlay.fired).toHaveLength(0);
    s.overlay.streamerbot = READY;
    expect(s.engine.status().unavailable).toEqual([]);
  });
});
