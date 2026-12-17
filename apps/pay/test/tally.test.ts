import type { TapRecord } from "@crowdcue/viewer";
import { describe, expect, it } from "vitest";
import { heldFor, span, tally } from "../src/tally.js";

const tap = (over: Partial<TapRecord>): TapRecord => ({ id: Math.random().toString(36), slug: "demo", streamerKey: "02" + "a".repeat(64), effectId: "hat", effectName: "Hat", phase: "fired", startedAt: 1_000, endedAt: 1_800, hash: "0x" + "1".repeat(64), amount: "25000001", fee: "1250000", symbol: "CKB", decimals: 8, ...over });

describe("the taps' tally", () => {
  it("counts what fired and was charged, and what didn't and stayed in the wallet", () => {
    const t = tally([tap({}), tap({}), tap({ phase: "not_charged", endedAt: 1_400 })], "CKB");
    expect(t).toEqual({ fired: 2, charged: 52_500_002n, missed: 1, kept: 26_250_001n });
  });

  it("leaves out free taps, pledges, taps still in flight and taps in another unit", () => {
    const t = tally([tap({}), tap({ sponsored: true, fee: undefined }), tap({ goalId: "g1", phase: "not_charged" }), tap({ phase: "held", endedAt: undefined }), tap({ symbol: "USD", decimals: 6 })], "CKB");
    expect(t).toEqual({ fired: 1, charged: 26_250_001n, missed: 0, kept: 0n });
  });

  it("is nothing until a paid tap has ended", () => {
    expect(tally([], "CKB")).toBeNull();
    expect(tally([tap({ phase: "paying", endedAt: undefined }), tap({ sponsored: true })], "CKB")).toBeNull();
  });
});

describe("how long a tap that didn't fire held its money", () => {
  it("is the time from the tap to knowing it wasn't charged", () => {
    expect(heldFor(tap({ phase: "not_charged", startedAt: 5_000, endedAt: 5_420 }))).toBe(420);
  });

  it("is only for paid effect taps whose payment was held", () => {
    expect(heldFor(tap({ phase: "fired" }))).toBeNull();
    expect(heldFor(tap({ phase: "not_charged", hash: undefined }))).toBeNull();
    expect(heldFor(tap({ phase: "not_charged", sponsored: true }))).toBeNull();
    expect(heldFor(tap({ phase: "not_charged", goalId: "g1" }))).toBeNull();
  });

  it("reads as a short span", () => {
    expect(span(40)).toBe("0.1 s");
    expect(span(420)).toBe("0.4 s");
    expect(span(1_250)).toBe("1.3 s");
    expect(span(14_400)).toBe("14 s");
    expect(span(150_000)).toBe("3 min");
  });
});
