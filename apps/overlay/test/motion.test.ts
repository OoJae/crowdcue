import { describe, expect, it } from "vitest";
import { type Motion, motionFrame } from "../src/motion.js";

const motion = (m: Partial<Motion>): Motion => ({ moves: [{ id: "FaceAngleY", value: 20 }], mode: "add", shape: "wave", hz: 1, start: 0, end: 1000, ...m });

describe("a parameter move, frame by frame", () => {
  it("a wave eases in, swings both ways at its rate, and is back at nothing when it ends", () => {
    const m = motion({});
    expect(motionFrame([m], 0).add).toEqual([{ id: "FaceAngleY", value: 0 }]);
    // A quarter of a swing in, past the ease: the full value.
    expect(motionFrame([m], 250).add[0]!.value).toBe(20);
    expect(motionFrame([m], 750).add[0]!.value).toBe(-20);
    // Easing out near the end.
    expect(Math.abs(motionFrame([m], 950).add[0]!.value)).toBeLessThan(20 * (50 / 150) + 0.001);
    const over = motionFrame([m], 1000);
    expect(over).toEqual({ add: [{ id: "FaceAngleY", value: 0 }], set: [], live: [] });
  });

  it("a fade is there at once and goes down to nothing; a hold stays up between its eases", () => {
    expect(motionFrame([motion({ shape: "fade" })], 0).add[0]!.value).toBe(20);
    expect(motionFrame([motion({ shape: "fade" })], 500).add[0]!.value).toBe(10);
    expect(motionFrame([motion({ shape: "hold" })], 75).add[0]!.value).toBe(10);
    expect(motionFrame([motion({ shape: "hold" })], 500).add[0]!.value).toBe(20);
  });

  it("adds moves on the same parameter, and lets the latest set win, with its weight as the ease", () => {
    const a = motion({ shape: "hold" });
    const b = motion({ shape: "hold", moves: [{ id: "FaceAngleY", value: 5 }, { id: "FaceAngleZ", value: -4 }] });
    expect(motionFrame([a, b], 500).add).toEqual([
      { id: "FaceAngleY", value: 25 },
      { id: "FaceAngleZ", value: -4 },
    ]);
    const s1 = motion({ mode: "set", shape: "hold", moves: [{ id: "MouthOpen", value: 1 }] });
    const s2 = motion({ mode: "set", shape: "hold", moves: [{ id: "MouthOpen", value: 0.4 }], start: 100, end: 1100 });
    expect(motionFrame([s1, s2], 175).set).toEqual([{ id: "MouthOpen", value: 0.4, weight: 0.5 }]);
  });

  it("a set move that ended hands its parameter back to tracking, unless a newer one still holds it", () => {
    const old = motion({ mode: "set", shape: "hold", moves: [{ id: "MouthOpen", value: 1 }], end: 400 });
    expect(motionFrame([old], 400).set).toEqual([{ id: "MouthOpen", value: 1, weight: 0 }]);
    const newer = motion({ mode: "set", shape: "hold", moves: [{ id: "MouthOpen", value: 0.5 }], start: 100, end: 900 });
    expect(motionFrame([old, newer], 500)).toMatchObject({ set: [{ id: "MouthOpen", value: 0.5, weight: 1 }], live: [newer] });
  });
});
