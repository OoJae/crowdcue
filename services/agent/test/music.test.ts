import type { Hex } from "@crowdcue/fiber-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine, type Outcome, playingCapMs } from "../src/engine.js";
import { memoryLogger } from "../src/log.js";
import { InvoicePool } from "../src/pool.js";
import { TapStore } from "../src/taps.js";
import { FakeFnn, FakeOverlay, SEED, effects } from "./fakes.js";

const VIEWER = `02${"77".repeat(32)}`;
const TRACKS = [
  { id: "rain", title: "Rain", artist: "Me", durationMs: 90_000, file: "rain.ogg" },
  { id: "intro", title: "Intro", durationMs: 30_000, file: "intro.mp3" },
];

function setup(opts: { review?: boolean; turnMs?: number; maxWaiting?: number } = {}) {
  const fnn = new FakeFnn();
  const overlay = new FakeOverlay();
  overlay.music = { available: true };
  overlay.speech = { available: true };
  const taps = new TapStore(null);
  const log = memoryLogger();
  const outcomes: Outcome[] = [];
  const config = {
    effects: effects([
      { id: "song", target: { kind: "overlay.track", volume: 0.8 }, request: { review: opts.review ?? false, reviewMs: 60_000, turnMs: opts.turnMs ?? 1_800_000, tracks: TRACKS } },
      { id: "say", target: { kind: "overlay.tts", rate: 1, pitch: 1, volume: 1, speak: true }, message: { maxChars: 150, review: false, reviewMs: 60_000, turnMs: 600_000 } },
      { id: "wave" },
    ]),
    limits: { ackTimeoutMs: 10_000, firesPerSecond: 4, sameHotkeyGapMs: 0, maxInFlight: 60, requireOnAir: true },
    messages: { blocked: [], maxWaiting: 20 },
    music: { dir: "/music", maxWaiting: opts.maxWaiting ?? 10 },
    pool: { perEffect: 4, refreshAfterMs: 420_000 },
    network: "dev" as const,
    asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const },
  };
  let reviewChanges = 0;
  const pool = new InvoicePool({ fnn, taps, seed: SEED, config, log, send: () => undefined });
  const engine = new Engine({ fnn, taps, seed: SEED, config, overlay, log, report: (o) => outcomes.push(o), onReview: () => reviewChanges++ });
  /** A viewer was handed an invoice for `effectId` naming `trackId` (or with `message`), and paid it. */
  const send = async (trackId: string | null, effectId = "song", message?: string): Promise<Hex> => {
    await pool.need(effectId, 1);
    const hash = [...taps.all()].find((t) => t.effectId === effectId && t.state === "pooled")!.hash;
    pool.handed(hash, VIEWER, undefined, message, trackId ?? undefined);
    fnn.pay(hash);
    engine.received(hash);
    return hash;
  };
  const of = (hash: Hex) => outcomes.filter((o) => o.hash === hash);
  const ended = (hash: Hex) => of(hash).find((o) => o.type !== "waiting");
  return { fnn, overlay, taps, log, outcomes, pool, engine, send, of, ended, reviews: () => reviewChanges };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("song requests: charged only if played", () => {
  it("sends the picked song (never its file) to the overlay and charges once it is playing", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.send("rain");
    await flush();
    expect(s.overlay.fired).toHaveLength(1);
    expect(s.overlay.fired[0]).toMatchObject({ id: hash, effectId: "song", target: { kind: "overlay.track" }, track: { id: "rain", title: "Rain", artist: "Me", durationMs: 90_000 } });
    expect(JSON.stringify(s.overlay.fired[0])).not.toContain("rain.ogg");
    expect(s.fnn.status(hash)).toBe("Paid");
    expect(s.ended(hash)).toMatchObject({ type: "fired" });
    expect(s.taps.get(hash)?.trackId).toBe("rain");
  });

  it("releases a request for a song the list doesn't have, or for none", async () => {
    const s = setup();
    const a = await s.send("nope");
    const b = await s.send(null);
    await flush();
    expect(s.overlay.fired).toHaveLength(0);
    for (const h of [a, b]) {
      expect(s.ended(h)).toMatchObject({ type: "released", reason: "unknown_track" });
      expect(s.fnn.status(h)).toBe("Cancelled");
    }
  });

  it("plays one song at a time, in order; the next goes when the overlay says the last one ended", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const a = await s.send("rain");
    const b = await s.send("intro");
    const c = await s.send("rain");
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a]);
    expect(s.of(b).at(-1)).toMatchObject({ type: "waiting", stage: "queue", ahead: 1 });
    expect(s.of(c).at(-1)).toMatchObject({ type: "waiting", stage: "queue", ahead: 2 });
    expect([s.fnn.status(b), s.fnn.status(c)]).toEqual(["Received", "Received"]);
    s.engine.ended(a);
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a, b]);
    expect(s.of(c).at(-1)).toMatchObject({ stage: "queue", ahead: 1 });
    s.engine.ended(b);
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a, b, c]);
    expect([a, b, c].map((h) => s.fnn.status(h))).toEqual(["Paid", "Paid", "Paid"]);
  });

  it("frees the player after the song's length if the overlay never says it ended", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const a = await s.send("intro");
    const b = await s.send("rain");
    await flush();
    await vi.advanceTimersByTimeAsync(playingCapMs({ durationMs: 30_000 }) - 100);
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a]);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a, b]);
    expect(playingCapMs(undefined)).toBe(615_000);
  });

  it("releases a request that waits longer than turnMs for its turn, and never one that started", async () => {
    const s = setup({ turnMs: 30_000 });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const a = await s.send("rain"); // plays for 90 s, longer than the 30 s the next may wait
    const b = await s.send("intro");
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.ended(b)).toMatchObject({ type: "released", reason: "turn_timeout" });
    expect(s.fnn.status(b)).toBe("Cancelled");
    expect(s.ended(a)).toMatchObject({ type: "fired" });
    expect(s.engine.stats()).toMatchObject({ toPlay: 0, playing: true });
  });

  it("with review on: waits for approve, skip releases, and the review list names the song", async () => {
    const s = setup({ review: true });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const a = await s.send("rain");
    const b = await s.send("intro");
    await flush();
    expect(s.overlay.fired).toHaveLength(0);
    expect(s.engine.reviewList()).toEqual([
      { hash: a, effectId: "song", effectName: "song", line: "music", track: { id: "rain", title: "Rain", artist: "Me", durationMs: 90_000 }, receivedAt: expect.any(Number), until: expect.any(Number), viewer: VIEWER },
      { hash: b, effectId: "song", effectName: "song", line: "music", track: { id: "intro", title: "Intro", durationMs: 30_000 }, receivedAt: expect.any(Number), until: expect.any(Number), viewer: VIEWER },
    ]);
    expect(s.engine.skip(b)).toBe(true);
    expect(s.engine.approve(a)).toBe(true);
    await flush();
    expect(s.ended(b)).toMatchObject({ type: "released", reason: "skipped" });
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a]);
    expect(s.fnn.status(a)).toBe("Paid");
  });

  it("greys out requests while the overlay can't play, and releases one that arrives then", async () => {
    const s = setup();
    s.overlay.music = { available: false };
    expect(s.engine.status().unavailable).toContain("song");
    const a = await s.send("rain");
    await flush();
    expect(s.ended(a)).toMatchObject({ type: "released", reason: "player_unavailable" });
    s.overlay.music = null; // an overlay that hasn't said
    expect(s.engine.status().unavailable).toContain("song");
    s.overlay.music = { available: true };
    expect(s.engine.status().unavailable).not.toContain("song");
  });

  it("keeps songs and messages in separate lines: a message is read while a song plays", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const song = await s.send("rain");
    const msg = await s.send(null, "say", "hello while the song plays");
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([song, msg]);
    expect(s.engine.stats()).toMatchObject({ speaking: true, playing: true });
    // The message ending doesn't move the song line, nor the other way round.
    const next = await s.send("intro");
    s.engine.ended(msg);
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([song, msg]);
    s.engine.ended(song);
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([song, msg, next]);
  });

  it("holds at most music.maxWaiting requests: the next is released as busy", async () => {
    const s = setup({ maxWaiting: 2 });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const a = await s.send("rain");
    const b = await s.send("intro");
    const c = await s.send("rain");
    await flush();
    expect(s.ended(c)).toMatchObject({ type: "released", reason: "busy" });
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a]);
    expect(s.fnn.status(b)).toBe("Received");
  });
});
