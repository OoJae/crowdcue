import { describe, expect, it } from "vitest";
import { ccc, lockArgsFromPrivateKey, secp256k1Lock, xudtType } from "../src/index.js";

describe("keys", () => {
  it("derives the blake160 lock args of a known key", () => {
    // ckb-cli docs dev key 0xd00c06bf...: args 0xc8328aabcd9b9e8e64fbc566c4385c3bdeb219d7
    expect(lockArgsFromPrivateKey("0xd00c06bfd800d27397002dca6fb0993d5ba6399b4238b2f29ee9deb97593d2bc")).toBe("0xc8328aabcd9b9e8e64fbc566c4385c3bdeb219d7");
  });
});

describe("xudt", () => {
  it("uses the issuer lock hash as 32-byte args (no flags)", () => {
    const lock = secp256k1Lock("0xc8328aabcd9b9e8e64fbc566c4385c3bdeb219d7");
    const t = xudtType("0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95", "data2", lock);
    expect(t.args).toBe(lock.hash());
    expect(ccc.bytesFrom(t.args).length).toBe(32);
  });
});
