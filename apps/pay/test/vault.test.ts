import { credentialTag, deriveViewerKeys, nodePubkeyOf } from "@crowdcue/keys";
import { memoryStore } from "@crowdcue/viewer";
import { describe, expect, it } from "vitest";
import { chromeIntent, detectEnvironment } from "../src/env.js";
import { KeyVault, VaultError, type WebAuthnPort, passkeyHost } from "../src/vault.js";
import { CKB_KEY, addressOf, fromHex, lockFromAddress, lockOf } from "../src/wallet.js";

const PRF = fromHex("a7".repeat(32));
const ID = fromHex("0102030405060708");

/** An authenticator with one passkey slot. `prfOnCreate`: some give the PRF output when the passkey is made. */
function authenticator(o: { prf?: boolean; prfOnCreate?: boolean; refuse?: string } = {}) {
  const calls: Array<{ op: string; allow?: string[] }> = [];
  const result = (first: boolean) => ({ rawId: ID, prf: { enabled: o.prf !== false, first: first && o.prf !== false ? PRF : null } });
  const port: WebAuthnPort = {
    prfSupport: async () => o.prf !== false,
    create: async (x) => {
      calls.push({ op: "create" });
      expect(x.prfInput).toHaveLength(32);
      if (o.refuse) throw Object.assign(new Error("refused"), { name: o.refuse });
      return { rawId: ID, prf: { enabled: o.prf !== false, first: o.prfOnCreate ? PRF : null } };
    },
    get: async (x) => {
      calls.push({ op: "get", allow: x.allow.map((a) => Buffer.from(a).toString("hex")) });
      if (o.refuse) throw Object.assign(new Error("refused"), { name: o.refuse });
      return result(true);
    },
  };
  return { port, calls };
}

describe("keys from a passkey", () => {
  it("makes a passkey, uses it once for the PRF output, and derives the wallet from it", async () => {
    const store = memoryStore();
    const a = authenticator();
    const v = new KeyVault({ store, webauthn: a.port, rpId: "pay.example" });
    expect(v.hasPasskey()).toBe(false);
    const keys = await v.unlockPasskey("create");
    // Most authenticators give PRF only when the passkey is used, so it is used straight away.
    expect(a.calls).toEqual([{ op: "create" }, { op: "get", allow: ["0102030405060708"] }]);
    const tag = await credentialTag(ID);
    const salt = fromHex(store.getItem(`crowdcue.deviceSalt.${tag}`)!);
    const expected = await deriveViewerKeys(PRF, salt);
    expect(keys).toEqual({ fiberKey: expected.fiberSecretKey, ckbKey: expected.ckbSecretKey, fresh: true, source: "passkey", credential: tag });
    expect(v.hasPasskey()).toBe(true);
    // Nothing secret was kept: no keys in storage.
    expect(store.getItem(CKB_KEY)).toBeNull();
  });

  it("skips the second prompt when the authenticator gives PRF on creation", async () => {
    const a = authenticator({ prfOnCreate: true });
    await new KeyVault({ store: memoryStore(), webauthn: a.port, rpId: "pay.example" }).unlockPasskey("create");
    expect(a.calls.map((c) => c.op)).toEqual(["create"]);
  });

  it("gives the same address on every device, and a node of its own on each", async () => {
    const phone = await new KeyVault({ store: memoryStore(), webauthn: authenticator().port, rpId: "pay.example" }).unlockPasskey("existing");
    const laptop = await new KeyVault({ store: memoryStore(), webauthn: authenticator().port, rpId: "pay.example" }).unlockPasskey("existing");
    expect(lockOf(phone.ckbKey)).toEqual(lockOf(laptop.ckbKey));
    expect(nodePubkeyOf(phone.fiberKey)).not.toBe(nodePubkeyOf(laptop.fiberKey));
  });

  it("gives the same keys on every unlock in one browser, going straight to the known passkey", async () => {
    const store = memoryStore();
    const a = authenticator();
    const v = new KeyVault({ store, webauthn: a.port, rpId: "pay.example" });
    const first = await v.unlockPasskey("existing");
    expect(a.calls[0]).toEqual({ op: "get", allow: [] }); // the browser's own passkey picker
    const again = await v.unlockPasskey("existing");
    expect(a.calls[1]).toEqual({ op: "get", allow: ["0102030405060708"] });
    expect(again).toEqual({ ...first, fresh: false });
  });

  it("forgets the known passkey on request: the next unlock lets the viewer choose, and the same one is the same node", async () => {
    const store = memoryStore();
    const a = authenticator();
    const v = new KeyVault({ store, webauthn: a.port, rpId: "pay.example" });
    const first = await v.unlockPasskey("existing");
    v.forgetPasskey();
    expect(v.hasPasskey()).toBe(false);
    const again = await v.unlockPasskey("existing");
    expect(a.calls[1]).toEqual({ op: "get", allow: [] });
    // The device salt stayed: chosen again, it is the same wallet and the same node.
    expect(again).toEqual(first);
  });

  it("says why when no wallet can come from the passkey", async () => {
    const noPrf = new KeyVault({ store: memoryStore(), webauthn: authenticator({ prf: false }).port, rpId: "pay.example" });
    await expect(noPrf.unlockPasskey("create")).rejects.toMatchObject({ problem: "no_prf" });
    await expect(noPrf.unlockPasskey("existing")).rejects.toMatchObject({ problem: "no_prf" });
    const closed = new KeyVault({ store: memoryStore(), webauthn: authenticator({ refuse: "NotAllowedError" }).port, rpId: "pay.example" });
    await expect(closed.unlockPasskey("existing")).rejects.toMatchObject({ problem: "cancelled" });
    const ip = new KeyVault({ store: memoryStore(), webauthn: authenticator().port, rpId: "127.0.0.1" });
    expect(ip.canUsePasskeys()).toBe(false);
    expect(await ip.prfSupport()).toBe(false);
    await expect(ip.unlockPasskey("create")).rejects.toBeInstanceOf(VaultError);
    expect(new KeyVault({ store: memoryStore(), webauthn: null, rpId: "pay.example" }).canUsePasskeys()).toBe(false);
  });

  it("knows which addresses can hold passkeys", () => {
    expect(["localhost", "pay.crowdcue.app", "a.b"].map(passkeyHost)).toEqual([true, true, true]);
    expect(["127.0.0.1", "10.0.0.7", "::1", "intranet"].map(passkeyHost)).toEqual([false, false, false, false]);
  });
});

describe("a wallet kept in the browser", () => {
  it("is used when the browser already has one or the link brings a key, and made only when asked", () => {
    const empty = new KeyVault({ store: memoryStore(), webauthn: null, rpId: "x.example" });
    expect(empty.stored()).toBeNull();
    const made = empty.makeDeviceWallet();
    expect(made.source).toBe("device");
    expect(empty.stored()).toMatchObject({ ckbKey: made.ckbKey, source: "device" });
    const linked = new KeyVault({ store: memoryStore(), webauthn: null, rpId: "x.example", importCkbKey: `0x${"44".repeat(32)}` });
    expect(linked.stored()?.ckbKey).toEqual(fromHex("44".repeat(32)));
  });
});

describe("the browser the page is in", () => {
  const UA = {
    instagram: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0",
    tiktokAndroid: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0 Mobile Safari/537.36 musical_ly_2023",
    webview: "Mozilla/5.0 (Linux; Android 13; SM-G991B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36",
    chromeAndroid: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    safariMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
    chromeMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    chromeIos: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1",
  };

  it("recognises apps' built-in browsers and Android WebViews", () => {
    expect(detectEnvironment(UA.instagram)).toMatchObject({ inApp: "Instagram", ios: true, webkit: true });
    expect(detectEnvironment(UA.tiktokAndroid)).toMatchObject({ inApp: "TikTok", android: true });
    expect(detectEnvironment(UA.webview)).toMatchObject({ inApp: "an app", android: true });
    expect(detectEnvironment(UA.chromeAndroid).inApp).toBeNull();
  });

  it("knows which browsers delete a site's data after 7 idle days", () => {
    expect(detectEnvironment(UA.safariMac).webkit).toBe(true);
    expect(detectEnvironment(UA.chromeIos).webkit).toBe(true);
    expect(detectEnvironment(UA.chromeMac).webkit).toBe(false);
    expect(detectEnvironment(UA.chromeAndroid).webkit).toBe(false);
  });

  it("makes a link that opens the page in Chrome on Android", () => {
    expect(chromeIntent("https://pay.example/s/demo?x=1")).toBe("intent://pay.example/s/demo?x=1#Intent;scheme=https;package=com.android.chrome;end");
  });
});

describe("reading an address to withdraw to", () => {
  const lock = lockOf(fromHex("55".repeat(32)));

  it("reads the full format on both networks", () => {
    expect(lockFromAddress(addressOf(lock, "testnet"))).toEqual({ lock, network: "testnet" });
    expect(lockFromAddress(addressOf(lock, "mainnet"))).toEqual({ lock, network: "mainnet" });
  });

  it("reads the old short format for a single-key lock", () => {
    // ckt1qyq… : the short format (0x01, index 0x00), as older wallets still show it.
    const { bech32 } = require("bech32") as typeof import("bech32");
    const short = bech32.encode("ckt", bech32.toWords([0x01, 0x00, ...fromHex(lock.args)]), 1023);
    expect(short.startsWith("ckt1qyq")).toBe(true);
    expect(lockFromAddress(short)).toEqual({ lock, network: "testnet" });
  });

  it("refuses anything else with words for the viewer", () => {
    expect(() => lockFromAddress("ckt1qqqqqq")).toThrow(/isn't a CKB address/);
    expect(() => lockFromAddress("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq")).toThrow(/isn't a CKB address/);
    expect(() => lockFromAddress("")).toThrow();
  });
});
