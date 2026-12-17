import { describe, expect, it } from "vitest";
import { WalletWatch, defaultCkbRpc, neededToAccept, spendableCkb } from "../src/wallet.js";

const CKB = 100_000_000n;
const LOCK = { code_hash: `0x${"9b".repeat(32)}`, hash_type: "type", args: `0x${"11".repeat(20)}` } as const;

/** A CKB RPC that answers each call from `replies` in turn (a number is a capacity, a string an error). */
function rpc(replies: Array<bigint | string>) {
  const calls: unknown[] = [];
  const fetchFn = (async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body));
    const r = replies.shift() ?? 0n;
    return new Response(JSON.stringify(typeof r === "string" ? { jsonrpc: "2.0", id: 1, error: { code: -1, message: r } } : { jsonrpc: "2.0", id: 1, result: { capacity: `0x${r.toString(16)}` } }));
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe("the node's wallet", () => {
  it("needs what accepting the hub's channel puts in, one change cell and a coin for the fee", () => {
    expect(neededToAccept({ kind: "ckb", symbol: "CKB", decimals: 8 })).toBe(162n * CKB);
    expect(neededToAccept({ kind: "udt", symbol: "tUSD", decimals: 6, script: { code_hash: `0x${"cd".repeat(32)}`, hash_type: "type", args: "0x" } })).toBe(243n * CKB);
    expect([defaultCkbRpc("testnet"), defaultCkbRpc("mainnet"), defaultCkbRpc("dev")]).toEqual(["https://testnet.ckbapp.dev/", "https://mainnet.ckbapp.dev/", null]);
  });

  it("counts only plain cells under the node's own lock", async () => {
    const r = rpc([261n * CKB]);
    expect(await spendableCkb("http://ckb", LOCK, r.fetchFn)).toBe(261n * CKB);
    expect(r.calls[0]).toMatchObject({ method: "get_cells_capacity", params: [{ script: LOCK, script_type: "lock", script_search_mode: "exact", filter: { script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"] } }] });
    await expect(spendableCkb("http://ckb", LOCK, rpc(["no indexer"]).fetchFn)).rejects.toThrow("no indexer");
  });

  it("reads in the background, once per window, and keeps the last balance through a failed read", async () => {
    let now = 0;
    const r = rpc([100n * CKB, "timed out", 300n * CKB]);
    const w = new WalletWatch({ rpcUrl: "http://ckb", lock: async () => LOCK, fetchFn: r.fetchFn, now: () => now, maxAgeMs: 15_000 });
    expect(w.read()).toBeNull();
    await w.refresh();
    expect(w.read()).toBe(100n * CKB);
    now = 10_000;
    expect(w.read()).toBe(100n * CKB);
    await new Promise((r) => setTimeout(r, 10));
    expect(r.calls).toHaveLength(1);
    now = 15_000;
    w.read();
    await w.refresh();
    expect(w.lastError).toBe("timed out");
    expect(w.read()).toBe(100n * CKB);
    now = 20_000;
    w.read();
    await new Promise((r) => setTimeout(r, 10));
    // Failed 5 s ago: not asked again until the window has passed.
    expect(r.calls).toHaveLength(2);
    now = 30_000;
    w.read();
    await w.refresh();
    expect(w.read()).toBe(300n * CKB);
    expect(w.lastError).toBeNull();
  });

  it("reads nothing with no CKB RPC (a devnet with none named)", async () => {
    const w = new WalletWatch({ rpcUrl: null, lock: async () => LOCK });
    expect(w.read()).toBeNull();
    await w.refresh();
    expect(w.read()).toBeNull();
  });
});
