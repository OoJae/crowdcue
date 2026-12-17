import { describe, expect, it } from "vitest";
import { labelledKey, signStatement, statementDigest, verifyStatement, watchToken } from "../src/index.js";

describe("signed statements", () => {
  const secret = new Uint8Array(32).fill(7);
  const json = '{"a":1}';

  it("derives a stable key per label, different across labels", () => {
    const a = labelledKey(secret, "crowdcue/outcome-key/v1");
    expect(labelledKey(secret, "crowdcue/outcome-key/v1").publicKey).toBe(a.publicKey);
    expect(labelledKey(secret, "crowdcue/hub-count-key/v1").publicKey).not.toBe(a.publicKey);
    expect(a.publicKey).toMatch(/^0x0[23][0-9a-f]{64}$/);
  });

  it("verifies a statement only with its kind, its text and its key", () => {
    const k = labelledKey(secret, "x");
    const sig = signStatement(k.secretKey, "goal outcome", json);
    expect(verifyStatement(k.publicKey, "goal outcome", json, sig)).toBe(true);
    expect(verifyStatement(k.publicKey, "hub count", json, sig)).toBe(false);
    expect(verifyStatement(k.publicKey, "goal outcome", '{"a":2}', sig)).toBe(false);
    expect(verifyStatement(labelledKey(secret, "y").publicKey, "goal outcome", json, sig)).toBe(false);
    expect(verifyStatement(k.publicKey, "goal outcome", json, "0xnope")).toBe(false);
  });

  it("digests canonical JSON as sha256", () => {
    expect(statementDigest("")).toBe("0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("watchToken", () => {
  const pk = "02" + "ab".repeat(32);
  const to = "0x" + "cd".repeat(20);
  const x = "x".repeat(32);
  it("is HMAC-SHA256 over the node key and the pay-to lock args, 20 bytes as hex", () => {
    // Checked against Node's crypto: createHmac("sha256", x).update(`crowdcue/watch/v2|${pk}|${to}`).
    expect(watchToken(x, pk, to)).toBe("25369c24a8a327f13574aca5a4bac21871057a45");
  });
  it("ignores case but not the secret, the key or the lock", () => {
    expect(watchToken(x, pk.toUpperCase(), to.toUpperCase().replace("0X", "0x"))).toBe(watchToken(x, pk, to));
    expect(watchToken("y".repeat(32), pk, to)).not.toBe(watchToken(x, pk, to));
    expect(watchToken(x, "03" + "ab".repeat(32), to)).not.toBe(watchToken(x, pk, to));
    expect(watchToken(x, pk, "0x" + "ce".repeat(20))).not.toBe(watchToken(x, pk, to));
  });
});
