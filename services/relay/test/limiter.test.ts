import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/limiter.js";

describe("rate limiter", () => {
  it("allows a burst, then one per interval, and says how long to wait", () => {
    const clock = { t: 0 };
    const l = new RateLimiter(2, 3, () => clock.t);
    expect([l.take("a"), l.take("a"), l.take("a")]).toEqual([0, 0, 0]);
    expect(l.take("a")).toBe(500);
    expect(l.take("b")).toBe(0);
    clock.t += 500;
    expect(l.take("a")).toBe(0);
    expect(l.take("a")).toBe(500);
  });

  it("forgets keys that have fully refilled", () => {
    const clock = { t: 0 };
    const l = new RateLimiter(1, 2, () => clock.t);
    l.take("a");
    l.take("b");
    l.sweep();
    expect(l.size).toBe(2);
    clock.t += 1000;
    l.sweep();
    expect(l.size).toBe(0);
  });
});
