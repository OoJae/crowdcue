import { describe, expect, it } from "vitest";
import { approxUsd, dollars, priceText } from "../src/format.js";

const CKB = { symbol: "CKB", decimals: 8 };
const PRICE = { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) };

describe("approximate dollars in the studio", () => {
  it("shows a CKB amount at the hub's price", () => {
    expect(approxUsd("810000000", CKB, PRICE)).toBe("≈ 1¢");
    expect(approxUsd(100_000n * 100_000_000n, CKB, PRICE)).toBe("≈ $124.00");
  });
  it("shows nothing without a price, or for another unit", () => {
    expect(approxUsd("810000000", CKB, null)).toBeNull();
    expect(approxUsd("810000000", CKB, undefined)).toBeNull();
    expect(approxUsd("1000000", { symbol: "USD", decimals: 6 }, PRICE)).toBeNull();
  });
  it("writes small amounts in cents, to two figures", () => {
    expect(dollars(0.0004)).toBe("0.04¢");
    expect(dollars(1.234)).toBe("$1.23");
  });
  it("names the price and its day", () => {
    expect(priceText(PRICE)).toBe("1 CKB ≈ $0.00124 on 17 Dec");
  });
});
