import { ccc, lockArgsFromPrivateKey, secp256k1Lock } from "@crowdcue/ckb";
import { describe, expect, it, vi } from "vitest";
import { CKB_KEY, FIBER_KEY, addressOf, fromHex, l1Balance, loadDevKeys, lockOf, toHex } from "../src/wallet.js";

const memory = () => {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const KEY = `0x${"11".repeat(31)}2a` as const;

describe("the dev wallet's keys", () => {
  it("are made once and kept", () => {
    const store = memory();
    const first = loadDevKeys(store);
    expect(first.fresh).toBe(true);
    expect(first.fiberKey).toHaveLength(32);
    expect(first.ckbKey).toHaveLength(32);
    expect(toHex(first.fiberKey)).not.toBe(toHex(first.ckbKey));
    const again = loadDevKeys(store);
    expect(again.fresh).toBe(false);
    expect(toHex(again.fiberKey)).toBe(toHex(first.fiberKey));
    expect(toHex(again.ckbKey)).toBe(toHex(first.ckbKey));
  });

  it("takes an imported CKB key and keeps the Fiber key", () => {
    const store = memory();
    const before = loadDevKeys(store);
    const after = loadDevKeys(store, KEY);
    expect(toHex(after.ckbKey)).toBe(KEY);
    expect(after.fresh).toBe(false);
    expect(toHex(after.fiberKey)).toBe(toHex(before.fiberKey));
    expect(store.m.get(CKB_KEY)).toBe(KEY);
    // Not a key: ignored.
    expect(toHex(loadDevKeys(store, "0x1234").ckbKey)).toBe(KEY);
    expect(toHex(loadDevKeys(store, `0x${"00".repeat(32)}`).ckbKey)).toBe(KEY);
  });

  it("replaces a damaged stored key instead of failing", () => {
    const store = memory();
    store.setItem(FIBER_KEY, "not a key");
    store.setItem(CKB_KEY, `0x${"ff".repeat(32)}`); // above the curve order
    const keys = loadDevKeys(store);
    expect(keys.fresh).toBe(true);
    expect(store.m.get(FIBER_KEY)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(store.m.get(CKB_KEY)).not.toBe(`0x${"ff".repeat(32)}`);
  });
});

describe("the dev wallet's address", () => {
  it("is the same lock and address CCC derives", () => {
    for (const key of [KEY, `0x${"ab".repeat(32)}`, `0x${"01".repeat(32)}`] as const) {
      const lock = lockOf(fromHex(key));
      expect(lock.args).toBe(lockArgsFromPrivateKey(key));
      const script = secp256k1Lock(lock.args);
      expect(addressOf(lock, "testnet")).toBe(ccc.Address.fromScript(script, new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:1" })).toString());
      expect(addressOf(lock, "dev")).toBe(addressOf(lock, "testnet"));
      expect(addressOf(lock, "mainnet")).toBe(ccc.Address.fromScript(script, new ccc.ClientPublicMainnet({ url: "http://127.0.0.1:1" })).toString());
    }
  });
});

describe("the L1 balance", () => {
  const lock = lockOf(fromHex(KEY));
  it("asks the CKB indexer for the lock's capacity", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ result: { capacity: "0x2540be400", block_number: "0x1" } })));
    expect(await l1Balance("http://ckb.test/", lock, fetchImpl as unknown as typeof fetch)).toBe(10_000_000_000n);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    expect(body).toMatchObject({ method: "get_cells_capacity", params: [{ script: lock, script_type: "lock" }] });
  });

  it("is zero for an address nothing was sent to, and throws when the endpoint fails", async () => {
    expect(await l1Balance("http://ckb.test/", lock, (async () => new Response(JSON.stringify({ result: null }))) as typeof fetch)).toBe(0n);
    await expect(l1Balance("http://ckb.test/", lock, (async () => new Response("no", { status: 502 })) as typeof fetch)).rejects.toThrow("502");
    await expect(l1Balance("http://ckb.test/", lock, (async () => new Response(JSON.stringify({ error: { message: "Method not found" } }))) as typeof fetch)).rejects.toThrow("Method not found");
  });
});
