import type { Hex } from "@crowdcue/fiber-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig } from "../src/config.js";
import { Engine, type Outcome, readingCapMs } from "../src/engine.js";
import { memoryLogger } from "../src/log.js";
import { InvoicePool } from "../src/pool.js";
import { TapStore } from "../src/taps.js";
import { FakeFnn, FakeOverlay, SEED, effects } from "./fakes.js";

const VIEWER = `02${"77".repeat(32)}`;
const REVIEW_MS = 60_000;

function setup(opts: { review?: boolean; speak?: boolean; messages?: Partial<AgentConfig["messages"]>; taps?: TapStore; fnn?: FakeFnn } = {}) {
  const fnn = opts.fnn ?? new FakeFnn();
  const overlay = new FakeOverlay();
  overlay.speech = { available: true, voices: [{ name: "Samantha", lang: "en-US", default: true }] };
  const taps = opts.taps ?? new TapStore(null);
  const log = memoryLogger();
  const outcomes: Outcome[] = [];
  const config = {
    effects: effects([
      { id: "say", target: { kind: "overlay.tts", rate: 1, pitch: 1, volume: 1, speak: opts.speak ?? true }, message: { maxChars: 150, review: opts.review ?? true, reviewMs: REVIEW_MS, turnMs: 600_000 } },
      { id: "wave" },
    ]),
    limits: { ackTimeoutMs: 10_000, firesPerSecond: 4, sameHotkeyGapMs: 0, maxInFlight: 60, requireOnAir: true },
    messages: { blocked: [], maxWaiting: 20, ...opts.messages },
    pool: { perEffect: 4, refreshAfterMs: 420_000 },
    network: "dev" as const,
    asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const },
  };
  let reviewChanges = 0;
  const pool = new InvoicePool({ fnn, taps, seed: SEED, config, log, send: () => undefined });
  const engine = new Engine({ fnn, taps, seed: SEED, config, overlay, log, report: (o) => outcomes.push(o), onReview: () => reviewChanges++ });
  /** A viewer was handed an invoice for `effectId` with `message`, and paid it. */
  const send = async (message: string | null, effectId = "say"): Promise<Hex> => {
    const before = new Set([...taps.all()].map((t) => t.hash));
    await pool.need(effectId, 1);
    const hash = [...taps.all()].find((t) => !before.has(t.hash))!.hash;
    pool.handed(hash, VIEWER, undefined, message ?? undefined);
    fnn.pay(hash);
    engine.received(hash);
    return hash;
  };
  const of = (hash: Hex) => outcomes.filter((o) => o.hash === hash);
  const ended = (hash: Hex) => of(hash).find((o) => o.type !== "waiting");
  return { fnn, overlay, taps, log, outcomes, pool, engine, send, of, ended, config, reviews: () => reviewChanges };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("messages read aloud: charged only if read", () => {
  it("waits for the streamer to approve, then sends the text to the overlay and charges once speech started", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.send("hello chat");
    await flush();
    expect(s.overlay.fired).toHaveLength(0);
    expect(s.of(hash)).toEqual([{ type: "waiting", hash, effectId: "say", stage: "review", until: expect.any(Number) }]);
    expect(s.engine.reviewList()).toEqual([{ hash, effectId: "say", effectName: "say", line: "voice", message: "hello chat", receivedAt: expect.any(Number), until: expect.any(Number), viewer: VIEWER }]);
    expect(s.reviews()).toBe(1);
    expect(s.fnn.status(hash)).toBe("Received");

    expect(s.engine.approve(hash)).toBe(true);
    await flush();
    expect(s.overlay.fired).toHaveLength(1);
    expect(s.overlay.fired[0]).toMatchObject({ id: hash, effectId: "say", message: "hello chat", target: { kind: "overlay.tts" } });
    expect(s.fnn.status(hash)).toBe("Paid");
    expect(s.ended(hash)).toMatchObject({ type: "fired" });
    expect(s.engine.reviewList()).toEqual([]);
    expect(s.engine.approve(hash)).toBe(false); // once
  });

  it("releases a skipped message, and one nobody approved in time, unread and not charged", async () => {
    const s = setup();
    const a = await s.send("skip me");
    const b = await s.send("nobody looks");
    expect(s.engine.skip(a)).toBe(true);
    await flush();
    expect(s.ended(a)).toEqual({ type: "released", hash: a, effectId: "say", reason: "skipped" });
    expect(s.fnn.status(a)).toBe("Cancelled");
    await vi.advanceTimersByTimeAsync(REVIEW_MS - 1);
    expect(s.ended(b)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.ended(b)).toEqual({ type: "released", hash: b, effectId: "say", reason: "review_timeout" });
    expect(s.fnn.status(b)).toBe("Cancelled");
    expect(s.overlay.fired).toHaveLength(0);
    expect(s.engine.skip(b)).toBe(false);
  });

  it("reads one message at a time, in order, telling each how many are ahead", async () => {
    const s = setup({ review: false });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const [a, b, c] = [await s.send("one"), await s.send("two"), await s.send("three")];
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a]);
    expect(s.fnn.status(a)).toBe("Paid");
    expect(s.of(b).at(-1)).toMatchObject({ type: "waiting", stage: "queue", ahead: 1 });
    expect(s.of(c).at(-1)).toMatchObject({ type: "waiting", stage: "queue", ahead: 2 });
    // The overlay says the first has been read: the next goes.
    s.engine.ended(a);
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a, b]);
    expect(s.of(c).at(-1)).toMatchObject({ ahead: 1 });
    // No word from the overlay: the speaker is freed after as long as reading could take.
    await vi.advanceTimersByTimeAsync(readingCapMs("two") - 1);
    expect(s.overlay.fired).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a, b, c]);
    expect([a, b, c].map((h) => s.fnn.status(h))).toEqual(["Paid", "Paid", "Paid"]);
  });

  it("frees the speaker at once when a message doesn't start (a nack or no answer)", async () => {
    const s = setup({ review: false });
    const a = await s.send("one");
    const b = await s.send("two");
    const c = await s.send("three");
    await flush();
    s.engine.nack(a, "tts_failed", "no voice");
    await flush();
    expect(s.ended(a)).toMatchObject({ type: "released", reason: "tts_failed" });
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a, b]);
    await vi.advanceTimersByTimeAsync(10_000); // b never answered
    expect(s.ended(b)).toMatchObject({ type: "released", reason: "ack_timeout" });
    expect(s.overlay.fired.map((f) => f.id)).toEqual([a, b, c]);
  });

  it("releases a message with a blocked word, or with no text, before anyone reviews it", async () => {
    const s = setup({ messages: { blocked: ["badword", "two words", "a.b"] } });
    const cases: Array<[string | null, string | null]> = [
      ["you are a BADWORD!", "blocked"],
      ["two   words here", "blocked"],
      ["what a.b c", "blocked"],
      ["badwording is a different word", null],
      ["axb only", null], // the dot in "a.b" is a dot, not any character
      ["fine message", null],
      [null, "no_message"],
    ];
    for (const [text, why] of cases) {
      const hash = await s.send(text);
      await flush();
      if (why) expect(s.ended(hash), String(text)).toMatchObject({ type: "released", reason: why });
      else expect(s.engine.reviewList().some((r) => r.hash === hash), String(text)).toBe(true);
    }
    expect(s.engine.reviewList()).toHaveLength(3);
  });

  it("greys out read-aloud while the overlay can't speak; a caption-only message still runs", async () => {
    const s = setup();
    s.overlay.speech = null; // an overlay that hasn't said it can speak
    expect(s.engine.status()).toEqual({ paused: null, unavailable: ["say"] });
    const hash = await s.send("hello");
    await flush();
    expect(s.ended(hash)).toMatchObject({ type: "released", reason: "tts_unavailable" });
    s.overlay.speech = { available: true };
    expect(s.engine.status()).toEqual({ paused: null, unavailable: [] });

    const captions = setup({ speak: false });
    captions.overlay.speech = { available: false };
    expect(captions.engine.status().unavailable).toEqual([]);
    // Approved, then the overlay lost its voices before the turn came: released then, not charged.
    const t = setup();
    const h = await t.send("later");
    t.overlay.speech = { available: false };
    t.engine.approve(h);
    await flush();
    expect(t.ended(h)).toMatchObject({ type: "released", reason: "tts_unavailable" });
    expect(t.overlay.fired).toHaveLength(0);
  });

  it("holds at most maxWaiting messages at once: the next is released as busy, other effects go on", async () => {
    const s = setup({ messages: { maxWaiting: 2 } });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    await s.send("one");
    await s.send("two");
    const third = await s.send("three");
    await flush();
    expect(s.ended(third)).toMatchObject({ type: "released", reason: "busy" });
    const wave = await s.send(null, "wave");
    await flush();
    expect(s.ended(wave)).toMatchObject({ type: "fired" });
    expect(s.engine.inFlight()).toBe(2);
  });

  it("releases every waiting message when the stream ends, and after a restart", async () => {
    const s = setup();
    const reviewing = await s.send("in review");
    const read = setup({ review: false });
    const a = await read.send("being read");
    const b = await read.send("waiting");
    await flush();
    const drained = s.engine.drain();
    await flush();
    await drained;
    expect(s.ended(reviewing)).toMatchObject({ type: "released", reason: "draining" });
    expect(s.fnn.status(reviewing)).toBe("Cancelled");
    const drained2 = read.engine.drain();
    await vi.advanceTimersByTimeAsync(10_000); // the one being read gets its answer, or times out
    await drained2;
    expect(read.ended(a)).toMatchObject({ type: "released", reason: "ack_timeout" });
    expect(read.ended(b)).toMatchObject({ type: "released", reason: "draining" });

    // A crash with a message in review: the next start releases it.
    const taps = new TapStore(null);
    const fnn = new FakeFnn();
    const before = setup({ taps, fnn });
    const held = await before.send("before the crash");
    before.engine.stop();
    const after = setup({ taps, fnn });
    const r = after.engine.reconcile();
    await vi.advanceTimersByTimeAsync(0);
    await r;
    expect(after.ended(held)).toMatchObject({ type: "released", reason: "restart" });
    expect(fnn.status(held)).toBe("Cancelled");
  });
});
