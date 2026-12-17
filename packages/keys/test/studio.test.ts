import { describe, expect, it } from "vitest";
import { authMessage, deriveStudioKey, signAuth, signStudioAuth, studioAuthMessage, verifyAuth, verifyStudioAuth } from "../src/index.js";

const prf = (b: number) => new Uint8Array(32).fill(b);
const challenge = { slug: "mira", node: `02${"ab".repeat(32)}`, origin: "https://studio.example", nonce: "n1.abc" };

describe("the streamer's studio key", () => {
  it("is the same for the same passkey and streamer, and differs for another streamer or passkey", async () => {
    const a = await deriveStudioKey(prf(7), "mira");
    expect((await deriveStudioKey(prf(7), "mira")).publicKey).toBe(a.publicKey);
    expect((await deriveStudioKey(prf(7), "kai")).publicKey).not.toBe(a.publicKey);
    expect((await deriveStudioKey(prf(8), "mira")).publicKey).not.toBe(a.publicKey);
    expect(a.publicKey).toMatch(/^0x0[23][0-9a-f]{64}$/);
    await expect(deriveStudioKey(new Uint8Array(16), "mira")).rejects.toThrow(/32 bytes/);
  });

  it("signs a sign-in that holds only for that studio, site and nonce, and can't pass as a viewer's", async () => {
    const { secretKey, publicKey } = await deriveStudioKey(prf(7), "mira");
    const sig = signStudioAuth(secretKey, challenge);
    expect(verifyStudioAuth(publicKey, challenge, sig)).toBe(true);
    for (const other of [{ slug: "kai" }, { node: `03${"cd".repeat(32)}` }, { origin: "https://evil.example" }, { nonce: "n2.abc" }]) expect(verifyStudioAuth(publicKey, { ...challenge, ...other }, sig)).toBe(false);
    expect(verifyStudioAuth((await deriveStudioKey(prf(8), "mira")).publicKey, challenge, sig)).toBe(false);
    expect(verifyStudioAuth(publicKey, challenge, "0x1234")).toBe(false);
    // The texts differ in their first line, so neither signature passes as the other.
    const viewer = { hub: challenge.node, node: challenge.node, nonce: challenge.nonce };
    expect(new TextDecoder().decode(studioAuthMessage(challenge)).split("\n")[0]).not.toBe(new TextDecoder().decode(authMessage(viewer)).split("\n")[0]);
    expect(verifyAuth(publicKey, viewer, sig)).toBe(false);
    expect(verifyStudioAuth(publicKey, challenge, signAuth(secretKey, viewer))).toBe(false);
  });
});
