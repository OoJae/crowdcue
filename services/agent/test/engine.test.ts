import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hex } from "@crowdcue/fiber-rpc";
import type { ChatPlatform } from "@crowdcue/protocol";
import { AgentConfig } from "../src/config.js";
import { Engine, type Outcome, TEST_MESSAGE } from "../src/engine.js";
import { memoryLogger } from "../src/log.js";
import { InvoicePool } from "../src/pool.js";
import { TapStore } from "../src/taps.js";
import { FakeFnn, FakeOverlay, SEED, effects } from "./fakes.js";

function setup(opts: { effects?: ReturnType<typeof effects>; limits?: Partial<AgentConfig["limits"]>; taps?: TapStore; fnn?: FakeFnn; nameOnStream?: (platform: ChatPlatform | undefined) => boolean } = {}) {
  const fnn = opts.fnn ?? new FakeFnn();
  const overlay = new FakeOverlay();
  const taps = opts.taps ?? new TapStore(null);
  const log = memoryLogger();
  const outcomes: Outcome[] = [];
  const config = {
    effects: opts.effects ?? effects(),
    // No same-hotkey gap unless a test asks for one, so the other tests see only the limit they are about.
    limits: { ackTimeoutMs: 10_000, firesPerSecond: 4, sameHotkeyGapMs: 0, maxInFlight: 60, requireOnAir: true, ...opts.limits },
    pool: { perEffect: 4, refreshAfterMs: 420_000 },
    network: "dev" as const,
    asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const },
  };
  const sent: unknown[] = [];
  const pool = new InvoicePool({ fnn, taps, seed: SEED, config, log, send: (m) => sent.push(m) });
  const engine = new Engine({ fnn, taps, seed: SEED, config, overlay, log, report: (o) => outcomes.push(o), ...(opts.nameOnStream ? { nameOnStream: opts.nameOnStream } : {}) });
  /** Issues one invoice for `effectId` and returns its hash. */
  const invoice = async (effectId = config.effects[0]!.id): Promise<Hex> => {
    const before = new Set([...taps.all()].map((t) => t.hash));
    await pool.need(effectId, 1);
    return [...taps.all()].find((t) => !before.has(t.hash))!.hash;
  };
  /** A viewer pays `hash`; the watcher tells the engine. */
  const pay = (hash: Hex) => {
    fnn.pay(hash);
    engine.received(hash);
  };
  const anomalies = () => log.lines.filter((l) => l.level === "anomaly");
  return { fnn, overlay, taps, log, outcomes, pool, engine, invoice, pay, anomalies, config };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("names on stream", () => {
  it("shows a viewer's linked name, and on a simulcast to Twitch only names linked from Twitch", async () => {
    const named = async (s: ReturnType<typeof setup>, platform?: ChatPlatform) => {
      s.overlay.onFire = (m) => s.engine.ack(m.id);
      const hash = await s.invoice();
      s.taps.move(hash, "handed", { viewer: "02ab", viewerName: "Ann", ...(platform ? { viewerPlatform: platform } : {}) });
      s.pay(hash);
      await flush();
      await vi.advanceTimersByTimeAsync(1000);
      return s.overlay.fired.at(-1)?.viewerName ?? null;
    };
    // Not a simulcast (no rule given): every linked name shows.
    expect(await named(setup(), "youtube")).toBe("Ann");
    const simulcast = setup({ nameOnStream: (p) => p === "twitch" });
    expect(await named(simulcast, "twitch")).toBe("Ann");
    expect(await named(simulcast, "youtube")).toBeNull();
    expect(await named(simulcast, "kick")).toBeNull();
    // A relay that didn't say where the name was linked: not shown on a simulcast.
    expect(await named(simulcast)).toBeNull();
    // The name is still kept with the tap, for the studio and the fired log.
    expect([...simulcast.taps.all()].filter((t) => t.viewerName === "Ann")).toHaveLength(4);
    expect(simulcast.anomalies()).toEqual([]);
  });
});

describe("charged only if it fired", () => {
  it("settles when the overlay acks, with a preimage fnn accepts", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.invoice();
    s.pay(hash);
    await flush();
    expect(s.overlay.fired).toHaveLength(1);
    expect(s.overlay.fired[0]).toMatchObject({ id: hash, effectId: "wave", target: { kind: "vts.hotkey", hotkeyName: "wave" } });
    expect(s.fnn.status(hash)).toBe("Paid");
    expect(s.taps.get(hash)?.state).toBe("settled");
    expect(s.outcomes).toEqual([{ type: "fired", hash, effectId: "wave", at: expect.any(Number) }]);
    expect(s.anomalies()).toEqual([]);
  });

  it("releases when the overlay refuses", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.nack(m.id, "vts_queue_full", "HotkeyQueueFull");
    const hash = await s.invoice();
    s.pay(hash);
    await flush();
    expect(s.fnn.status(hash)).toBe("Cancelled");
    expect(s.taps.get(hash)).toMatchObject({ state: "released", reason: "vts_queue_full" });
    expect(s.outcomes).toEqual([{ type: "released", hash, effectId: "wave", reason: "vts_queue_full" }]);
  });

  it("releases when the overlay doesn't answer within the ack timeout", async () => {
    const s = setup();
    const hash = await s.invoice();
    s.pay(hash);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(s.fnn.status(hash)).toBe("Received");
    await vi.advanceTimersByTimeAsync(2);
    expect(s.fnn.status(hash)).toBe("Cancelled");
    expect(s.outcomes[0]).toMatchObject({ type: "released", reason: "ack_timeout" });
  });

  it("does not settle on an ack that arrives after the release", async () => {
    const s = setup();
    const hash = await s.invoice();
    s.pay(hash);
    await vi.advanceTimersByTimeAsync(10_001);
    s.engine.ack(hash);
    await flush();
    expect(s.fnn.status(hash)).toBe("Cancelled");
    expect(s.fnn.calls.filter((c) => c === "settle_invoice")).toHaveLength(0);
    expect(s.log.lines.some((l) => l.msg.startsWith("late ack"))).toBe(true);
  });

  it("fires once however many times the payment is reported", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.invoice();
    s.fnn.pay(hash);
    for (let i = 0; i < 5; i++) s.engine.received(hash);
    await flush();
    for (let i = 0; i < 5; i++) s.engine.received(hash);
    s.engine.ack(hash);
    await flush();
    expect(s.overlay.fired).toHaveLength(1);
    expect(s.fnn.calls.filter((c) => c === "settle_invoice")).toHaveLength(1);
    expect(s.outcomes).toHaveLength(1);
  });
});

describe("checks before firing", () => {
  it.each([
    ["no overlay", (o: FakeOverlay): void => void (o.connected = false), "no_overlay"],
    ["overlay off air", (o: FakeOverlay): void => void (o.onAir = false), "off_air"],
    ["overlay in a hidden browser tab", (o: FakeOverlay): void => void ((o.onAir = null), (o.hidden = true)), "off_air"],
    ["VTube Studio disconnected", (o: FakeOverlay): void => void (o.vts = { state: "disconnected" }), "vts_offline"],
    ["VTube Studio not yet reported", (o: FakeOverlay): void => void (o.vts = null), "vts_offline"],
    ["VTube Studio not allowed", (o: FakeOverlay): void => void (o.vts = { state: "unauthenticated" }), "vts_unauthenticated"],
    ["no model loaded", (o: FakeOverlay): void => void (o.vts = { state: "ready", modelLoaded: false }), "vts_no_model"],
    ["the loaded model has no such hotkey", (o: FakeOverlay): void => void (o.vts = { state: "ready", modelLoaded: true, hotkeys: [{ id: "h9", name: "Blush" }] }), "vts_hotkey_not_found"],
  ] as const)("releases without firing: %s", async (_name, arrange, reason) => {
    const s = setup();
    arrange(s.overlay);
    const hash = await s.invoice();
    s.pay(hash);
    await flush();
    expect(s.overlay.fired).toHaveLength(0);
    expect(s.fnn.status(hash)).toBe("Cancelled");
    expect(s.outcomes).toEqual([{ type: "released", hash, effectId: "wave", reason }]);
  });

  it("finds the effect's hotkey in the model by id, or by name whatever its case", async () => {
    const s = setup();
    s.overlay.vts = { state: "ready", modelLoaded: true, hotkeys: [{ id: "h1", name: "WAVE" }] };
    expect(s.engine.status()).toEqual({ paused: null, unavailable: [] });
    s.overlay.vts = { state: "ready", modelLoaded: true, hotkeys: [{ id: "h1", name: "Blush" }] };
    expect(s.engine.status()).toEqual({ paused: "vts_unavailable", unavailable: [] });
  });

  it("fires when on-air is unknown (a browser tab, not OBS)", async () => {
    const s = setup();
    s.overlay.onAir = null;
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    s.pay(await s.invoice());
    await flush();
    expect(s.overlay.fired).toHaveLength(1);
  });

  it("still fires alert-only effects while VTube Studio is down", async () => {
    const s = setup({ effects: effects([{ id: "wave" }, { id: "cheer", target: { kind: "overlay.alert" } }]) });
    s.overlay.vts = { state: "disconnected" };
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    expect(s.engine.status()).toEqual({ paused: null, unavailable: ["wave"] });
    const cheer = await s.invoice("cheer");
    s.pay(cheer);
    await flush();
    expect(s.fnn.status(cheer)).toBe("Paid");
  });

  it("greys out an expression, item, preset or parameter VTube Studio doesn't list, and a combo only when no step could run", () => {
    const s = setup({
      effects: effects([
        { id: "smile", target: { kind: "vts.expression", expressionFile: "Smile.exp3.json" } as never },
        { id: "tomato", target: { kind: "vts.item", fileName: "tomato.png" } as never },
        { id: "boss", target: { kind: "vts.postprocessing", preset: "Boss" } as never },
        { id: "red", target: { kind: "vts.tint", color: "#ff0000" } as never },
        { id: "nod", target: { kind: "vts.parameter", moves: [{ id: "FaceAngleY", value: 15 }] } as never },
        { id: "wag", target: { kind: "vts.parameter", moves: [{ id: "FaceAngleY", value: 15 }, { id: "TailWag", value: 1 }] } as never },
        { id: "combo", target: { kind: "combo", steps: [{ kind: "vts.item", fileName: "anvil.png" }, { kind: "vts.tint", color: "#ff0000" }] } as never },
        { id: "nothing", target: { kind: "combo", steps: [{ kind: "vts.item", fileName: "anvil.png" }, { kind: "vts.expression", expressionFile: "Cry.exp3.json" }] } as never },
      ]),
    });
    // Lists not read yet: nothing to hold against them.
    s.overlay.vts = { state: "ready", modelLoaded: true };
    expect(s.engine.status()).toEqual({ paused: null, unavailable: [] });
    s.overlay.vts = { state: "ready", modelLoaded: true, expressions: ["smile.EXP3.json"], items: ["heart.png"], presets: ["Glow"], parameters: ["FaceAngleY", "MouthOpen"] };
    expect(s.engine.status()).toEqual({ paused: null, unavailable: ["tomato", "boss", "wag", "nothing"] });
  });

  it("greys out OBS steps the overlay can't run, and names the app when nothing can run", () => {
    const shake = { kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 5000 } as const;
    const s = setup({
      effects: effects([
        { id: "shake", target: shake as never },
        { id: "jump", target: { kind: "obs.scene", sceneName: "Jumpscare", durationMs: 8000 } as never },
        { id: "boss", target: { kind: "combo", steps: [{ kind: "vts.tint", color: "#ff0000" }, shake] } as never },
      ]),
    });
    // An overlay that doesn't report OBS can't run OBS steps; the combo's tint still can.
    expect(s.engine.status()).toEqual({ paused: null, unavailable: ["shake", "jump"] });
    s.overlay.obs = { state: "ready", missing: ['["scene","Jumpscare"]'] };
    expect(s.engine.status()).toEqual({ paused: null, unavailable: ["jump"] });
    s.overlay.obs = { state: "unauthenticated" };
    s.overlay.vts = { state: "disconnected" };
    expect(s.engine.status()).toEqual({ paused: "effects_unavailable", unavailable: [] });
    s.overlay.vts = { state: "ready", modelLoaded: true };
    expect(s.engine.status()).toEqual({ paused: null, unavailable: ["shake", "jump"] });
  });

  it("pauses with the one app that is the reason nothing can run", () => {
    const s = setup({ effects: effects([{ id: "shake", target: { kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 5000 } as never }]) });
    expect(s.engine.status()).toEqual({ paused: "obs_unavailable", unavailable: [] });
    s.overlay.obs = { state: "ready", missing: [] };
    expect(s.engine.status()).toEqual({ paused: null, unavailable: [] });
  });

  it("releases an OBS effect whose filter OBS doesn't have, without firing", async () => {
    const s = setup({ effects: effects([{ id: "shake", target: { kind: "obs.filter", sourceName: "Webcam", filterName: "Shake", durationMs: 5000 } as never }, { id: "wave" }]) });
    s.overlay.obs = { state: "ready", missing: ['["filter","Webcam","Shake"]'] };
    const hash = await s.invoice("shake");
    s.pay(hash);
    await flush();
    expect(s.overlay.fired).toHaveLength(0);
    expect(s.outcomes).toEqual([{ type: "released", hash, effectId: "shake", reason: "obs_not_found" }]);
  });

  it("releases a tap whose item isn't in VTube Studio's Items folder, without firing", async () => {
    const s = setup({ effects: effects([{ id: "tomato", target: { kind: "vts.item", fileName: "tomato.png" } as never }, { id: "wave" }]) });
    s.overlay.vts = { state: "ready", modelLoaded: true, items: ["heart.png"] };
    const hash = await s.invoice("tomato");
    s.pay(hash);
    await flush();
    expect(s.overlay.fired).toHaveLength(0);
    expect(s.outcomes).toEqual([{ type: "released", hash, effectId: "tomato", reason: "vts_not_found" }]);
  });

  it("reports why the whole stream is paused", () => {
    const s = setup();
    expect(s.engine.status()).toEqual({ paused: null, unavailable: [] });
    s.overlay.vts = { state: "unauthenticated" };
    expect(s.engine.status().paused).toBe("vts_unavailable");
    s.overlay.onAir = false;
    expect(s.engine.status().paused).toBe("off_air");
    s.overlay.onAir = null;
    s.overlay.vts = { state: "ready", modelLoaded: true };
    s.overlay.hidden = true;
    expect(s.engine.status().paused).toBe("off_air");
    s.overlay.hidden = false;
    expect(s.engine.status().paused).toBeNull();
    s.overlay.connected = false;
    expect(s.engine.status().paused).toBe("no_overlay");
  });

  it("releases a second tap during the effect's cooldown, and lets the next one through after it", async () => {
    const s = setup({ effects: effects([{ id: "wave", cooldownMs: 5000 }]) });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const [a, b, c] = [await s.invoice(), await s.invoice(), await s.invoice()];
    s.pay(a);
    s.pay(b);
    await flush();
    expect(s.fnn.status(a)).toBe("Paid");
    expect(s.taps.get(b)).toMatchObject({ state: "released", reason: "cooldown" });
    await vi.advanceTimersByTimeAsync(5001);
    s.pay(c);
    await flush();
    expect(s.fnn.status(c)).toBe("Paid");
  });

  it("clears the cooldown when the tap that started it didn't fire", async () => {
    const s = setup({ effects: effects([{ id: "wave", cooldownMs: 60_000 }]) });
    let n = 0;
    s.overlay.onFire = (m) => (n++ === 0 ? s.engine.nack(m.id, "vts_cooldown") : s.engine.ack(m.id));
    const [a, b] = [await s.invoice(), await s.invoice()];
    s.pay(a);
    await flush();
    s.pay(b);
    await flush();
    expect(s.fnn.status(a)).toBe("Cancelled");
    expect(s.fnn.status(b)).toBe("Paid");
  });

  it("spaces fires at the per-second limit and releases taps that would wait too long", async () => {
    const s = setup({ limits: { firesPerSecond: 2, ackTimeoutMs: 4000 } });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hashes: Hex[] = [];
    for (let i = 0; i < 10; i++) hashes.push(await s.invoice());
    for (const h of hashes) s.pay(h);
    await flush();
    expect(s.overlay.fired).toHaveLength(2); // the burst allowance
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.overlay.fired).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(10_000);
    // 2 at once, then 2 a second for the 2 s a tap may wait: 6 fire, the other 4 are released as busy.
    const fired = s.outcomes.filter((o) => o.type === "fired");
    const busy = s.outcomes.filter((o) => o.type === "released" && o.reason === "busy");
    expect(fired.length + busy.length).toBe(10);
    expect(fired.length).toBeGreaterThanOrEqual(6);
    expect(fired.length).toBeLessThanOrEqual(7);
    expect(s.fnn.count("Received")).toBe(0);
    expect(s.fnn.count("Paid")).toBe(fired.length);
  });

  it("never sends the same hotkey twice within the gap, and doesn't make other effects wait for it", async () => {
    const s = setup({
      effects: effects([{ id: "wave" }, { id: "hat" }, { id: "cheer", target: { kind: "overlay.alert" } }]),
      limits: { firesPerSecond: 20, sameHotkeyGapMs: 250 },
    });
    const sentAt: Array<[string, number]> = [];
    s.overlay.onFire = (m) => {
      sentAt.push([m.effectId, Date.now()]);
      s.engine.ack(m.id);
    };
    const t0 = Date.now();
    // Three waves first in the queue, then a hat and two alerts.
    for (const id of ["wave", "wave", "wave", "hat", "cheer", "cheer"]) s.pay(await s.invoice(id));
    await flush();
    // At once: one wave, the hat, and both alerts (alerts have no gap).
    expect(sentAt.map(([id]) => id).sort()).toEqual(["cheer", "cheer", "hat", "wave"]);
    await vi.advanceTimersByTimeAsync(249);
    expect(sentAt).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(10);
    expect(sentAt).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(260);
    const waves = sentAt.filter(([id]) => id === "wave").map(([, at]) => at - t0);
    expect(waves).toHaveLength(3);
    expect(waves[1]! - waves[0]!).toBeGreaterThanOrEqual(250);
    expect(waves[2]! - waves[1]!).toBeGreaterThanOrEqual(250);
    await vi.advanceTimersByTimeAsync(100);
    expect(s.outcomes.filter((o) => o.type === "fired")).toHaveLength(6);
  });

  it("treats a hotkey named in a different case as the same hotkey", async () => {
    const s = setup({
      effects: effects([{ id: "a", target: { kind: "vts.hotkey", hotkeyName: "Wave" } }, { id: "b", target: { kind: "vts.hotkey", hotkeyName: "WAVE" } }]),
      limits: { firesPerSecond: 20, sameHotkeyGapMs: 250 },
    });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    s.pay(await s.invoice("a"));
    s.pay(await s.invoice("b"));
    await flush();
    expect(s.overlay.fired).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(260);
    expect(s.overlay.fired).toHaveLength(2);
  });

  it("releases a tap as busy when its hotkey's gap keeps it waiting too long", async () => {
    const s = setup({ limits: { firesPerSecond: 20, sameHotkeyGapMs: 1000, ackTimeoutMs: 4000 } });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    for (let i = 0; i < 6; i++) s.pay(await s.invoice());
    await vi.advanceTimersByTimeAsync(10_000);
    const fired = s.outcomes.filter((o) => o.type === "fired").length;
    const busy = s.outcomes.filter((o) => o.type === "released" && o.reason === "busy").length;
    // One a second for the 2 s a tap may wait: three fire (0 s, 1 s, 2 s), the rest are released.
    expect([fired, busy]).toEqual([3, 3]);
    expect(s.fnn.count("Received")).toBe(0);
  });

  it("releases taps above the in-flight limit", async () => {
    const s = setup({ limits: { maxInFlight: 3, firesPerSecond: 20 } });
    const hashes: Hex[] = [];
    for (let i = 0; i < 5; i++) hashes.push(await s.invoice());
    for (const h of hashes) s.pay(h); // nothing acks, so the first 3 stay in flight
    await flush();
    expect(s.overlay.fired).toHaveLength(3);
    expect(s.outcomes.filter((o) => o.type === "released" && o.reason === "busy")).toHaveLength(2);
  });

  it("tries once to release money that arrived for an invoice it doesn't know", async () => {
    const s = setup();
    const stray = `0x${"77".repeat(32)}` as Hex;
    s.engine.received(stray);
    s.engine.received(stray);
    await flush();
    expect(s.fnn.calls.filter((c) => c === "cancel_invoice")).toHaveLength(1);
    expect(s.outcomes).toEqual([]);
  });
});

describe("fnn failures", () => {
  it("retries settle until fnn answers, and fires only once", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    s.fnn.failNext = [
      { method: "settle", error: new Error("settle_invoice: HTTP 0: fetch failed") },
      { method: "settle", error: new Error("settle_invoice: HTTP 429: too many") },
    ];
    const hash = await s.invoice();
    s.pay(hash);
    await flush();
    expect(s.fnn.status(hash)).toBe("Received");
    expect(s.engine.inFlight()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.fnn.status(hash)).toBe("Paid");
    expect(s.overlay.fired).toHaveLength(1);
    expect(s.outcomes).toHaveLength(1);
  });

  it("treats 'already paid' on settle as done", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    s.fnn.failNext = [{ method: "settle", error: new Error("settle_invoice: Invoice is already paid") }];
    const hash = await s.invoice();
    s.pay(hash);
    await flush();
    expect(s.taps.get(hash)?.state).toBe("settled");
    expect(s.anomalies()).toEqual([]);
  });

  it("flags fired-but-not-charged when the held money is already gone at settle time", async () => {
    const s = setup();
    const hash = await s.invoice();
    s.pay(hash);
    await flush();
    s.fnn.invoices.get(hash)!.status = "Cancelled"; // e.g. S's own expiry backstop
    s.engine.ack(hash);
    await flush();
    expect(s.taps.get(hash)).toMatchObject({ state: "released", reason: "settle_failed" });
    expect(s.anomalies().map((a) => a.msg)).toEqual(["fired_not_charged"]);
    expect(s.outcomes).toEqual([{ type: "released", hash, effectId: "wave", reason: "settle_failed" }]);
  });

  it("retries cancel, and flags charged-but-not-fired if fnn says the invoice was paid", async () => {
    const s = setup();
    s.overlay.connected = false;
    s.fnn.failNext = [{ method: "cancel", error: new Error("cancel_invoice: HTTP 503: busy") }];
    const a = await s.invoice();
    s.pay(a);
    await flush();
    expect(s.fnn.status(a)).toBe("Received");
    await vi.advanceTimersByTimeAsync(300);
    expect(s.fnn.status(a)).toBe("Cancelled");
    expect(s.anomalies()).toEqual([]);

    s.fnn.failNext = [{ method: "cancel", error: new Error("cancel_invoice: invoice can not be canceled, current status: Paid") }];
    const b = await s.invoice();
    s.pay(b);
    await flush();
    expect(s.anomalies().map((x) => x.msg)).toEqual(["charged_not_fired"]);
  });
});

describe("restart", () => {
  it("settles acked taps, releases everything else that holds money", async () => {
    const fnn = new FakeFnn();
    const taps = new TapStore(null);
    const before = setup({ fnn, taps });
    const [acked, firing, paidWhileDown, untouched] = [await before.invoice(), await before.invoice(), await before.invoice(), await before.invoice()];
    // acked: the overlay answered, then the agent died before settle_invoice went out.
    fnn.pay(acked);
    taps.move(acked, "received");
    taps.move(acked, "firing");
    taps.move(acked, "acked");
    // firing: fire was sent, no answer recorded.
    fnn.pay(firing);
    taps.move(firing, "received");
    taps.move(firing, "firing");
    // paid while the agent was down; the journal still says pooled.
    fnn.pay(paidWhileDown);
    before.engine.stop();

    const after = setup({ fnn, taps });
    const r = await after.engine.reconcile();
    expect(r).toEqual({ liveTlcs: 3, settled: 1, released: 2, unknown: 0 });
    expect(fnn.status(acked)).toBe("Paid");
    expect(fnn.status(firing)).toBe("Cancelled");
    expect(fnn.status(paidWhileDown)).toBe("Cancelled");
    expect(fnn.status(untouched)).toBe("Open");
    expect(taps.get(firing)).toMatchObject({ state: "released", reason: "restart" });
    expect(after.overlay.fired).toHaveLength(0); // nothing fires twice
    expect(after.outcomes.map((o) => o.type).sort()).toEqual(["fired", "released", "released"]);
    expect(after.anomalies()).toEqual([]);
  });

  /** An acked tap: the overlay answered, then the agent stopped before settle_invoice went out. */
  async function ackedBeforeStop(fnn: FakeFnn, taps: TapStore): Promise<Hex> {
    const before = setup({ fnn, taps });
    const hash = await before.invoice();
    fnn.pay(hash);
    taps.move(hash, "received");
    taps.move(hash, "firing");
    taps.move(hash, "acked");
    before.engine.stop();
    return hash;
  }

  it("doesn't charge for an acked tap whose TLC went back to the viewer while the agent was down", async () => {
    const fnn = new FakeFnn();
    const taps = new TapStore(null);
    const hash = await ackedBeforeStop(fnn, taps);
    fnn.tlcs.set(hash, "gone"); // fnn failed it back near expiry; the invoice still says Received
    const after = setup({ fnn, taps });
    const r = await after.engine.reconcile();
    expect(r).toEqual({ liveTlcs: 0, settled: 0, released: 1, unknown: 0 });
    expect(fnn.calls).not.toContain("settle_invoice"); // fnn would have accepted it and recorded a charge S never got
    expect(fnn.status(hash)).toBe("Cancelled");
    expect(taps.get(hash)).toMatchObject({ state: "released", reason: "settle_failed" });
    expect(after.outcomes).toEqual([{ type: "released", hash, effectId: "wave", reason: "settle_failed" }]);
    expect(after.anomalies().map((a) => a.msg)).toEqual(["fired_not_charged"]);
  });

  it("records a settle that went through before the stop without settling again", async () => {
    const fnn = new FakeFnn();
    const taps = new TapStore(null);
    const hash = await ackedBeforeStop(fnn, taps);
    fnn.invoices.get(hash)!.status = "Paid"; // settle_invoice reached fnn; the journal didn't get the result
    const after = setup({ fnn, taps });
    const r = await after.engine.reconcile();
    expect(r).toEqual({ liveTlcs: 0, settled: 1, released: 0, unknown: 0 });
    expect(fnn.calls).not.toContain("settle_invoice");
    expect(taps.get(hash)?.state).toBe("settled");
    expect(after.outcomes).toEqual([{ type: "fired", hash, effectId: "wave", at: expect.any(Number) }]);
    expect(after.anomalies()).toEqual([]);
  });

  it("settles an acked tap on a force-closed channel while it can still be claimed on chain", async () => {
    const fnn = new FakeFnn();
    const taps = new TapStore(null);
    const claimable = await ackedBeforeStop(fnn, taps);
    const expired = await ackedBeforeStop(fnn, taps);
    fnn.tlcs.set(claimable, { closedUntil: Date.now() + 3600_000 });
    fnn.tlcs.set(expired, { closedUntil: Date.now() - 1000 });
    const after = setup({ fnn, taps });
    const r = await after.engine.reconcile();
    expect(r).toEqual({ liveTlcs: 0, settled: 1, released: 1, unknown: 0 });
    // The preimage reaches fnn, whose watchtower claims the TLC on chain.
    expect(fnn.preimages.has(claimable)).toBe(true);
    expect(taps.get(claimable)?.state).toBe("settled");
    expect(fnn.preimages.has(expired)).toBe(false);
    expect(fnn.status(expired)).toBe("Cancelled");
    expect(taps.get(expired)).toMatchObject({ state: "released", reason: "settle_failed" });
  });

  it("cancels a handed invoice that was paid and failed back while the agent was down", async () => {
    const fnn = new FakeFnn();
    const taps = new TapStore(null);
    const before = setup({ fnn, taps });
    const [paid, unpaid] = [await before.invoice(), await before.invoice()];
    taps.move(paid, "handed");
    taps.move(unpaid, "handed");
    fnn.pay(paid);
    fnn.tlcs.set(paid, "gone");
    before.engine.stop();
    const after = setup({ fnn, taps });
    const r = await after.engine.reconcile();
    expect(r).toEqual({ liveTlcs: 0, settled: 0, released: 1, unknown: 0 });
    expect(fnn.status(paid)).toBe("Cancelled");
    expect(taps.get(paid)).toMatchObject({ state: "released", reason: "restart" });
    expect(fnn.status(unpaid)).toBe("Open"); // a viewer may still pay this one
    expect(taps.get(unpaid)?.state).toBe("handed");
    expect(after.overlay.fired).toHaveLength(0);
  });

  it("re-sends a cancel whose decision was recorded but never reached fnn", async () => {
    const fnn = new FakeFnn();
    const taps = new TapStore(null);
    const before = setup({ fnn, taps });
    const hash = await before.invoice();
    fnn.pay(hash);
    taps.move(hash, "received");
    taps.move(hash, "released", { reason: "no_overlay" });
    const after = setup({ fnn, taps });
    await after.engine.reconcile();
    expect(fnn.status(hash)).toBe("Cancelled");
  });
});

describe("ending the stream", () => {
  it("releases queued taps, lets firing ones finish, then refuses new ones", async () => {
    const s = setup({ limits: { firesPerSecond: 1 } });
    const [a, b, c] = [await s.invoice(), await s.invoice(), await s.invoice()];
    s.pay(a); // fires at once
    s.pay(b); // queued behind the rate limit
    await flush();
    const done = s.engine.drain();
    await flush();
    expect(s.taps.get(b)).toMatchObject({ state: "released", reason: "draining" });
    expect(s.engine.status().paused).toBe("draining");
    s.engine.ack(a);
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(s.fnn.status(a)).toBe("Paid");
    s.pay(c);
    await flush();
    expect(s.taps.get(c)).toMatchObject({ state: "released", reason: "draining" });
    expect(s.fnn.count("Received")).toBe(0);
  });

  it("the streamer's End stream: ending while a tap fires, ended after, and live again on Go live", async () => {
    const s = setup({ limits: { firesPerSecond: 1 } });
    const [a, b, c, d] = [await s.invoice(), await s.invoice(), await s.invoice(), await s.invoice()];
    s.pay(a);
    s.pay(b);
    await flush();
    expect(s.engine.phase()).toBe("live");
    const done = s.engine.end();
    await flush();
    expect(s.engine.phase()).toBe("ending");
    expect(s.engine.status().paused).toBe("draining");
    expect(s.taps.get(b)).toMatchObject({ state: "released", reason: "draining" });
    s.engine.ack(a);
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(s.fnn.status(a)).toBe("Paid");
    expect(s.engine.phase()).toBe("ended");
    expect(s.engine.status()).toEqual({ paused: "ended", unavailable: [] });
    // Paid on a page that hadn't heard yet: released, never fired.
    s.pay(c);
    await flush();
    expect(s.taps.get(c)).toMatchObject({ state: "released", reason: "draining" });
    // A fire test still runs while ended: the streamer sets up before going live.
    s.overlay.onFire = (m) => void queueMicrotask(() => s.engine.ack(m.id));
    expect(await s.engine.testFire("wave")).toMatchObject({ ok: true });
    s.engine.goLive();
    expect(s.engine.phase()).toBe("live");
    expect(s.engine.status().paused).toBeNull();
    s.pay(d);
    await vi.advanceTimersByTimeAsync(1100); // (one fire a second in this test)
    expect(s.overlay.fired.map((f) => f.id)).toContain(d);
    await flush();
    expect(s.fnn.status(d)).toBe("Paid");
    expect(s.fnn.count("Received")).toBe(0);
  });
});

describe("randomised run", () => {
  it("never charges without an in-time ack, never leaves money held, across 400 taps", async () => {
    let seed = 20261213;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const s = setup({ effects: effects([{ id: "a" }, { id: "b", cooldownMs: 700 }, { id: "c", target: { kind: "overlay.alert" } }]), limits: { firesPerSecond: 6, maxInFlight: 12 } });
    const acked = new Set<Hex>();
    s.overlay.onFire = (m) => {
      const r = rnd();
      const delay = Math.floor(rnd() * 400);
      if (r < 0.6)
        setTimeout((): void => {
          // Only an ack that lands while the tap is still firing counts.
          if (s.taps.get(m.id)?.state === "firing") acked.add(m.id);
          s.engine.ack(m.id);
          if (rnd() < 0.2) s.engine.ack(m.id); // duplicate ack
        }, delay);
      else if (r < 0.85) setTimeout(() => s.engine.nack(m.id, "vts_cooldown"), delay);
      else if (r < 0.9) setTimeout(() => s.engine.ack(m.id), 10_500); // too late
      // else: silence
    };
    const all: Hex[] = [];
    for (let i = 0; i < 400; i++) {
      const hash = await s.invoice(["a", "b", "c"][Math.floor(rnd() * 3)]);
      all.push(hash);
      if (rnd() < 0.05) s.overlay.connected = !s.overlay.connected;
      if (rnd() < 0.03) s.overlay.vts = { state: rnd() < 0.5 ? "ready" : "disconnected" };
      s.pay(hash);
      if (rnd() < 0.3) s.engine.received(hash); // the sweep reports it again
      await vi.advanceTimersByTimeAsync(Math.floor(rnd() * 250));
    }
    await vi.advanceTimersByTimeAsync(30_000);

    expect(s.fnn.count("Received")).toBe(0);
    expect(s.anomalies()).toEqual([]);
    for (const hash of all) {
      const paid = s.fnn.status(hash) === "Paid";
      expect(paid, `${hash} paid=${paid} acked=${acked.has(hash)}`).toBe(acked.has(hash));
      expect(s.taps.get(hash)?.state).toBe(paid ? "settled" : "released");
    }
    // Every paid tap was reported exactly once, and the overlay never saw an id twice.
    expect(s.outcomes).toHaveLength(400);
    expect(new Set(s.outcomes.map((o) => o.hash)).size).toBe(400);
    expect(new Set(s.overlay.fired.map((f) => f.id)).size).toBe(s.overlay.fired.length);
    expect(acked.size).toBeGreaterThan(50);
  });
});

describe("the studio's fire test", () => {
  it("fires on the overlay with no invoice and no tap, and says how long the overlay took", async () => {
    const s = setup();
    s.overlay.onFire = (m) => void setTimeout(() => s.engine.ack(m.id), 120);
    const r = s.engine.testFire("wave");
    await vi.advanceTimersByTimeAsync(200);
    expect(await r).toEqual({ ok: true, ms: 120 });
    expect(s.overlay.fired).toHaveLength(1);
    expect(s.overlay.fired[0]).toMatchObject({ effectId: "wave", viewerName: "Studio test", target: { kind: "vts.hotkey", hotkeyName: "wave" } });
    expect(s.overlay.fired[0]!.id).toMatch(/^0x[0-9a-f]{64}$/);
    expect([...s.taps.all()]).toEqual([]);
    expect(s.fnn.calls.filter((c) => c === "settle_invoice" || c === "cancel_invoice")).toEqual([]);
    expect(s.outcomes).toEqual([]);
  });

  it("reports the overlay's refusal, or that it didn't answer", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.nack(m.id, "vts_hotkey_not_found", "no hotkey wave");
    expect(await s.engine.testFire("wave")).toEqual({ ok: false, reason: "vts_hotkey_not_found", detail: "no hotkey wave" });
    s.overlay.onFire = () => undefined;
    const r = s.engine.testFire("wave");
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await r).toEqual({ ok: false, reason: "ack_timeout" });
    // A late ack after the timeout is just ignored.
    s.engine.ack(s.overlay.fired.at(-1)!.id);
    expect(s.anomalies()).toEqual([]);
  });

  it("doesn't fire what couldn't run, and runs one test at a time", async () => {
    const s = setup({ effects: effects([{ id: "wave" }, { id: "spin" }]) });
    expect(await s.engine.testFire("gone")).toEqual({ ok: false, reason: "effect_removed" });
    s.overlay.vts = { state: "unauthenticated" };
    expect(await s.engine.testFire("wave")).toEqual({ ok: false, reason: "vts_unauthenticated" });
    s.overlay.vts = { state: "ready", modelLoaded: true };
    s.overlay.connected = false;
    expect(await s.engine.testFire("wave")).toEqual({ ok: false, reason: "no_overlay" });
    s.overlay.connected = true;
    expect(s.overlay.fired).toEqual([]);
    const first = s.engine.testFire("wave");
    expect(await s.engine.testFire("spin")).toEqual({ ok: false, reason: "busy" });
    s.engine.ack(s.overlay.fired[0]!.id);
    expect(await first).toMatchObject({ ok: true });
  });

  it("takes the voice line while a read-aloud test runs, so a paid message waits its turn", async () => {
    const s = setup({ effects: effects([{ id: "say", target: { kind: "overlay.tts", rate: 1, pitch: 1, volume: 1, speak: true }, message: { maxChars: 150, review: false, reviewMs: 120_000, turnMs: 600_000 } }]) });
    s.overlay.speech = { available: true };
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    expect(await s.engine.testFire("say")).toMatchObject({ ok: true });
    const test = s.overlay.fired[0]!;
    expect(test.message).toBe(TEST_MESSAGE);
    expect(s.engine.stats().speaking).toBe(true);
    // A viewer's message paid meanwhile waits for the test to be read out.
    s.overlay.fired.length = 0;
    const hash = await s.invoice("say");
    s.pool.handed(hash, "02ab", undefined, "hi chat");
    s.pay(hash);
    await flush();
    expect(s.overlay.fired).toEqual([]);
    expect(await s.engine.testFire("say")).toEqual({ ok: false, reason: "busy" });
    s.engine.ended(test.id);
    await flush();
    expect(s.overlay.fired.map((f) => f.id)).toEqual([hash]);
  });

  it("ends a running test when the agent stops", async () => {
    const s = setup();
    const r = s.engine.testFire("wave");
    s.engine.stop();
    expect(await r).toEqual({ ok: false, reason: "draining" });
  });
});

describe("effects changed live", () => {
  it("releases a paid tap whose effect was removed, without firing it", async () => {
    const s = setup({ effects: effects([{ id: "wave" }, { id: "spin" }]) });
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.invoice("spin");
    s.engine.setEffects(effects([{ id: "wave" }]));
    s.pay(hash);
    await flush();
    expect(s.overlay.fired).toEqual([]);
    expect(s.fnn.status(hash)).toBe("Cancelled");
    expect(s.taps.get(hash)).toMatchObject({ state: "released", reason: "effect_removed" });
    expect(s.engine.status().unavailable).toEqual([]);
  });

  it("fires a tap paid at the old price after a price change: the viewer paid what their page showed", async () => {
    const s = setup();
    s.overlay.onFire = (m) => s.engine.ack(m.id);
    const hash = await s.invoice("wave");
    s.engine.setEffects(effects([{ id: "wave", price: "3000000" }]));
    s.pay(hash);
    await flush();
    expect(s.taps.get(hash)).toMatchObject({ state: "settled", price: "1000000" });
  });
});
