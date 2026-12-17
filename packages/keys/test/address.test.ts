import { describe, expect, it } from "vitest";
import { type AnyScript, SECP256K1_CODE_HASH, addressOf, fromHex, lockFromAddress, lockOf, sameLock } from "../src/index.js";

describe("CKB addresses", () => {
  const lock = lockOf(fromHex("11".repeat(32)));

  it("reads back what it writes, for each network", () => {
    expect(lock.code_hash).toBe(SECP256K1_CODE_HASH);
    expect(lockFromAddress(addressOf(lock, "testnet"))).toEqual({ lock, network: "testnet" });
    expect(lockFromAddress(addressOf(lock, "dev"))).toEqual({ lock, network: "testnet" });
    expect(lockFromAddress(`  ${addressOf(lock, "mainnet")}\n`)).toEqual({ lock, network: "mainnet" });
  });

  it("keeps the hash type of any lock", () => {
    for (const hash_type of ["data", "type", "data1", "data2"] as const) {
      const other: AnyScript = { code_hash: `0x${"ab".repeat(32)}`, hash_type, args: "0x0102" };
      expect(lockFromAddress(addressOf(other, "testnet")).lock).toEqual(other);
    }
  });

  it("refuses what isn't a CKB address", () => {
    expect(() => lockFromAddress("ckt1qqqqqq")).toThrow(/isn't a CKB address/);
    expect(() => lockFromAddress("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq")).toThrow(/isn't a CKB address/);
    expect(() => lockFromAddress("")).toThrow(/isn't a CKB address/);
  });

  it("compares locks whatever the case of their hex", () => {
    const upper: AnyScript = { ...lock, args: lock.args.toUpperCase().replace("0X", "0x") as `0x${string}` };
    expect(sameLock(lock, upper)).toBe(true);
    expect(sameLock(lock, { ...lock, hash_type: "data" })).toBe(false);
    expect(sameLock(lock, lockOf(fromHex("22".repeat(32))))).toBe(false);
  });
});
