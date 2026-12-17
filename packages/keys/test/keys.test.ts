import { describe, expect, it } from "vitest";
import { SECP256K1_N, deriveSecp256k1Key, deriveViewerKeys, fromHex, hkdfSha256, prfInput, toHex } from "../src/index.js";

const big = (b: Uint8Array) => BigInt(toHex(b));

describe("hkdfSha256", () => {
  it("matches RFC 5869 test case 1", async () => {
    const okm = await hkdfSha256(fromHex("0b".repeat(22)), fromHex("000102030405060708090a0b0c"), fromHex("f0f1f2f3f4f5f6f7f8f9"), 42);
    expect(toHex(okm)).toBe("0x3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865");
  });
});

describe("deriveViewerKeys", () => {
  const prf = fromHex("11".repeat(32));
  const deviceA = fromHex("aa".repeat(32));
  const deviceB = fromHex("bb".repeat(32));

  it("is deterministic", async () => {
    const a = await deriveViewerKeys(prf, deviceA);
    const b = await deriveViewerKeys(prf, deviceA);
    expect(toHex(a.ckbSecretKey)).toBe(toHex(b.ckbSecretKey));
    expect(toHex(a.fiberSecretKey)).toBe(toHex(b.fiberSecretKey));
  });

  it("keeps the CKB key across devices and gives each device its own fiber key", async () => {
    const a = await deriveViewerKeys(prf, deviceA);
    const b = await deriveViewerKeys(prf, deviceB);
    expect(toHex(a.ckbSecretKey)).toBe(toHex(b.ckbSecretKey));
    expect(toHex(a.fiberSecretKey)).not.toBe(toHex(b.fiberSecretKey));
    expect(toHex(a.fiberSecretKey)).not.toBe(toHex(a.ckbSecretKey));
  });

  it("depends on the PRF output", async () => {
    const a = await deriveViewerKeys(prf, deviceA);
    const c = await deriveViewerKeys(fromHex("12".repeat(32)), deviceA);
    expect(toHex(a.ckbSecretKey)).not.toBe(toHex(c.ckbSecretKey));
  });

  it("yields valid secp256k1 scalars", async () => {
    for (let i = 0; i < 20; i++) {
      const k = await deriveViewerKeys(globalThis.crypto.getRandomValues(new Uint8Array(32)), deviceA);
      for (const key of [k.ckbSecretKey, k.fiberSecretKey]) {
        expect(key.length).toBe(32);
        expect(big(key) > 0n && big(key) < SECP256K1_N).toBe(true);
      }
    }
  });

  it("rejects bad input lengths", async () => {
    await expect(deriveViewerKeys(new Uint8Array(31), deviceA)).rejects.toThrow(/32 bytes/);
    await expect(deriveViewerKeys(prf, new Uint8Array(8))).rejects.toThrow(/salt/);
  });

  it("pins the derivation (changing it would move every viewer's address)", async () => {
    const k = await deriveViewerKeys(prf, deviceA);
    expect(toHex(k.ckbSecretKey)).toBe(toHex(await deriveSecp256k1Key(prf, new TextEncoder().encode("crowdcue/v1/ckb"), new TextEncoder().encode("ckb-wallet"))));
    expect(toHex(await prfInput())).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
