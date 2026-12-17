import { describe, expect, it } from "vitest";
import { authMessage, credentialTag, fromHex, lockArgsOf, nodeProofMessage, nodePubkeyOf, publicKeyOf, signAuth, signNodeProof, toHex, verifyAuth, verifyNodeProof } from "../src/index.js";

const key = fromHex("11".repeat(32));
const other = fromHex("22".repeat(32));
const challenge = { hub: `02${"ab".repeat(32)}`, node: `03${"cd".repeat(32)}`, nonce: "abc.def.123" };

describe("a viewer's identity", () => {
  it("derives the same lock args as CKB tooling does for a known key", () => {
    // The secret key 0x01: its compressed public key is the secp256k1 generator, whose blake160 is well known.
    const one = fromHex(`${"00".repeat(31)}01`);
    expect(toHex(publicKeyOf(one))).toBe("0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
    expect(lockArgsOf(publicKeyOf(one))).toBe("0x75178f34549c5fe9cd1a0c57aebd01e7ddf9249e");
  });

  it("names a node the way fnn does: the compressed public key, hex, no 0x", () => {
    expect(nodePubkeyOf(key)).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(`0x${nodePubkeyOf(key)}`).toBe(toHex(publicKeyOf(key)));
  });

  it("accepts a signature from the key and nothing else", () => {
    const pub = toHex(publicKeyOf(key));
    const sig = signAuth(key, challenge);
    expect(sig).toMatch(/^0x[0-9a-f]{128}$/);
    expect(verifyAuth(pub, challenge, sig)).toBe(true);
    // Another key, or the same signature over anything else, is refused.
    expect(verifyAuth(toHex(publicKeyOf(other)), challenge, sig)).toBe(false);
    expect(verifyAuth(pub, { ...challenge, nonce: "abc.def.124" }, sig)).toBe(false);
    expect(verifyAuth(pub, { ...challenge, hub: `03${"ab".repeat(32)}` }, sig)).toBe(false);
    expect(verifyAuth(pub, { ...challenge, node: `02${"cd".repeat(32)}` }, sig)).toBe(false);
  });

  it("proves a node is the viewer's with the node's own key, for this viewer and nonce only", () => {
    const viewer = toHex(publicKeyOf(other));
    const proof = { hub: challenge.hub, viewer, nonce: challenge.nonce };
    const sig = signNodeProof(key, proof);
    expect(verifyNodeProof(nodePubkeyOf(key), proof, sig)).toBe(true);
    expect(verifyNodeProof(nodePubkeyOf(other), proof, sig)).toBe(false);
    expect(verifyNodeProof(nodePubkeyOf(key), { ...proof, viewer: toHex(publicKeyOf(key)) }, sig)).toBe(false);
    expect(verifyNodeProof(nodePubkeyOf(key), { ...proof, nonce: "abc.def.124" }, sig)).toBe(false);
    // Neither stands in for the other: a sign-in signature isn't a node proof.
    expect(verifyNodeProof(nodePubkeyOf(key), proof, signAuth(key, { hub: proof.hub, node: nodePubkeyOf(key), nonce: proof.nonce }))).toBe(false);
    expect(new TextDecoder().decode(nodeProofMessage(proof)).startsWith("crowdcue viewer node v1\n")).toBe(true);
    expect(verifyNodeProof("zz", proof, "0x00")).toBe(false);
  });

  it("never throws on rubbish", () => {
    expect(verifyAuth("0x1234", challenge, "0x00")).toBe(false);
    expect(verifyAuth("not hex", challenge, "also not hex")).toBe(false);
    expect(verifyAuth(toHex(publicKeyOf(key)), challenge, `0x${"00".repeat(64)}`)).toBe(false);
  });

  it("signs text that says what it is for", () => {
    const text = new TextDecoder().decode(authMessage(challenge));
    expect(text.startsWith("crowdcue viewer sign-in v1\n")).toBe(true);
    expect(text).toContain(challenge.hub);
    expect(text).toContain(challenge.node);
    expect(text).toContain(challenge.nonce);
  });

  it("tags a credential id with its SHA-256", async () => {
    expect(await credentialTag(new TextEncoder().encode("abc"))).toBe("0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
