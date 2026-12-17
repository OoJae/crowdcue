import { describe, expect, it } from "vitest";
import { ago, amount, approxUsd, csv, dollars, figure, money, percent, priceText, shortHash, wait } from "../src/format.js";

describe("amounts", () => {
  it("writes the smallest unit as an exact decimal, without trailing zeros", () => {
    expect(amount("10000000", 8)).toBe("0.1");
    expect(amount("10500000", 8)).toBe("0.105");
    expect(amount(1n, 8)).toBe("0.00000001");
    expect(amount(0n, 8)).toBe("0");
    expect(amount(123_456_789_000n, 8)).toBe("1,234.56789");
    expect(amount("5000000", 6)).toBe("5");
    expect(amount(7n, 0)).toBe("7");
  });

  it("cuts a balance to a few decimals, rounding down, and marks a negative", () => {
    expect(amount(87_548_250_000n, 8, 3)).toBe("875.482");
    expect(amount(99_999_999n, 8, 2)).toBe("0.99");
    expect(amount(100_000_000n, 8, 2)).toBe("1");
    expect(amount(-10_500_000n, 8)).toBe("−0.105");
  });

  it("is exact beyond what a JavaScript number holds", () => {
    expect(amount("123456789012345678901234567890", 18)).toBe("123,456,789,012.34567890123456789");
  });
});

describe("money in its unit", () => {
  const USD = { symbol: "USD", decimals: 6 };
  const CKB = { symbol: "CKB", decimals: 8 };

  it("writes test dollars with a sign and always with cents, and keeps a price's half cent", () => {
    expect(money(100_000n, USD)).toBe("$0.10");
    expect(money(105_000n, USD)).toBe("$0.105");
    expect(money(20_000_000n, USD)).toBe("$20.00");
    expect(money(1_000_000_000_000n, USD, 2)).toBe("$1,000,000.00");
    expect(money(19_894_999n, USD, 2)).toBe("$19.89");
    expect(figure(-105_000n, USD)).toBe("−$0.105");
  });

  it("writes CKB as a number with its name after it", () => {
    expect(money(10_000_000n, CKB)).toBe("0.1 CKB");
    expect(figure(10_000_000n, CKB)).toBe("0.1");
  });
});

describe("other formats", () => {
  it("shortens hashes, and leaves short ones alone", () => {
    expect(shortHash(`0x${"ab".repeat(32)}`)).toBe("0xabab…abab");
    expect(shortHash("0x1234")).toBe("0x1234");
  });

  it("writes waits to the second while they are short", () => {
    expect(wait(0)).toBe("0s");
    expect(wait(2400)).toBe("3s");
    expect(wait(65_000)).toBe("1m 05s");
    expect(wait(12 * 60_000)).toBe("12m");
    expect(wait(-5)).toBe("0s");
  });

  it("says how long ago", () => {
    const now = 1_800_000_000_000;
    expect(ago(now - 1000, now)).toBe("just now");
    expect(ago(now - 12_000, now)).toBe("12s ago");
    expect(ago(now - 190_000, now)).toBe("3m ago");
  });

  it("writes the hub's fee as a percentage", () => {
    expect(percent(50_000)).toBe("5%");
    expect(percent(12_500)).toBe("1.25%");
    expect(percent(0)).toBe("0%");
  });

  it("quotes CSV cells that need it", () => {
    expect(csv([])).toBe("");
    expect(csv([{ a: 1, b: 'say "hi"', c: "x,y" }, { a: 2, b: undefined, c: "line\nbreak" }])).toBe('a,b,c\n1,"say ""hi""","x,y"\n2,,"line\nbreak"\n');
  });
});

describe("a claim code's time left", () => {
  it("counts down in minutes and seconds, rounded down, never below zero", async () => {
    const { left } = await import("../src/ui/chatname.js");
    expect(left(600_400)).toBe("10:00");
    expect(left(599_999)).toBe("9:59");
    expect(left(61_000)).toBe("1:01");
    expect(left(-5)).toBe("0:00");
  });
});

describe("approximate dollars", () => {
  const price = { usd: 0.00124, at: Date.UTC(2026, 11, 17, 14) };
  const CKB = { symbol: "CKB", decimals: 8 };
  it("writes micro-payments in cents, to two figures, and dollars from a dollar up", () => {
    expect(dollars(0.000_31)).toBe("0.031¢");
    expect(dollars(0.025)).toBe("2.5¢");
    expect(dollars(0.996)).toBe("$1.00");
    expect(dollars(2_356.4)).toBe("$2,356.40");
    expect(dollars(0)).toBe("0¢");
    expect(dollars(0.000_000_1)).toBe("under 0.001¢");
  });
  it("turns a CKB amount into dollars at the hub's price, and nothing else", () => {
    expect(approxUsd(25_000_001n, CKB, price)).toBe("≈ 0.031¢");
    expect(approxUsd("2000000000", CKB, price)).toBe("≈ 2.5¢");
    expect(approxUsd(190_000_000_000n, CKB, price)).toBe("≈ $2.36");
    expect(approxUsd(100n, { symbol: "USD", decimals: 6 }, price)).toBeNull();
    expect(approxUsd(100n, CKB, undefined)).toBeNull();
  });
  it("names the price and its day", () => {
    expect(priceText(price)).toBe("1 CKB ≈ $0.00124 on 17 Dec");
  });
});
