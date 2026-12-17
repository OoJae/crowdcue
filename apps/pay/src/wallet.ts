/**
 * The M1 dev wallet: two keys kept in localStorage.
 *
 *  - the Fiber key is the browser node's identity;
 *  - the CKB key pays for opening the channel to the hub, from CKB the viewer sent to its address.
 *
 * This is for testnet and local chains only. From M2 the keys come from a passkey and the channel
 * is funded for the viewer, so nobody has to send CKB anywhere first.
 */
import { type LockScript } from "@crowdcue/keys";
import { secp256k1 } from "@noble/curves/secp256k1.js";

// The address code is shared with the cue agent (a streamer's cash-out address).
export { type AnyScript, type LockScript, SECP256K1_CODE_HASH, addressOf, lockFromAddress, lockOf } from "@crowdcue/keys";

export const FIBER_KEY = "crowdcue.dev.fiberKey";
export const CKB_KEY = "crowdcue.dev.ckbKey";

export interface DevKeys {
  fiberKey: Uint8Array;
  ckbKey: Uint8Array;
  /** True when this page load made the CKB key, so its address has never been funded. */
  fresh: boolean;
}

type Store = Pick<Storage, "getItem" | "setItem">;

const HEX_KEY = /^(0x)?[0-9a-fA-F]{64}$/;
export const toHex = (b: Uint8Array): `0x${string}` => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
export const fromHex = (h: string): Uint8Array => Uint8Array.from((h.startsWith("0x") ? h.slice(2) : h).match(/../g) ?? [], (b) => Number.parseInt(b, 16));

function newKey(): Uint8Array {
  // Rejection sampling: almost every 32 bytes is a valid key, but not all.
  for (;;) {
    const k = crypto.getRandomValues(new Uint8Array(32));
    if (secp256k1.utils.isValidSecretKey(k)) return k;
  }
}

function readKey(store: Store, name: string): Uint8Array | null {
  const raw = store.getItem(name);
  if (!raw || !HEX_KEY.test(raw)) return null;
  const key = fromHex(raw);
  return secp256k1.utils.isValidSecretKey(key) ? key : null;
}

/**
 * The keys for this browser, made on first use.
 * `importCkbKey` (from the page's #ckbKey=… fragment) replaces the CKB key: that is how a developer
 * uses an address that already holds CKB.
 */
export function loadDevKeys(store: Store, importCkbKey?: string | null): DevKeys {
  let fiberKey = readKey(store, FIBER_KEY);
  if (!fiberKey) {
    fiberKey = newKey();
    store.setItem(FIBER_KEY, toHex(fiberKey));
  }
  let fresh = false;
  let ckbKey = readKey(store, CKB_KEY);
  if (importCkbKey && HEX_KEY.test(importCkbKey) && secp256k1.utils.isValidSecretKey(fromHex(importCkbKey))) {
    ckbKey = fromHex(importCkbKey);
    store.setItem(CKB_KEY, toHex(ckbKey));
  } else if (!ckbKey) {
    ckbKey = newKey();
    fresh = true;
    store.setItem(CKB_KEY, toHex(ckbKey));
  }
  return { fiberKey, ckbKey, fresh };
}

/** CKB held by a lock on L1, in shannons. Uses the node's built-in indexer. */
export async function l1Balance(ckbRpcUrl: string, lock: LockScript, fetchImpl: typeof fetch = fetch): Promise<bigint> {
  const res = await fetchImpl(ckbRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params: [{ script: lock, script_type: "lock", script_search_mode: "exact" }] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`CKB RPC answered ${res.status}`);
  const json = (await res.json()) as { result?: { capacity: string } | null; error?: { message: string } };
  if (json.error) throw new Error(json.error.message);
  return json.result ? BigInt(json.result.capacity) : 0n;
}

/** A token's type script, as the CKB RPC names it. */
export interface TypeScript {
  code_hash: string;
  hash_type: string;
  args: string;
}

/**
 * What a lock holds of a token on L1, in its smallest unit: the sum of the amounts in its xUDT
 * cells (the first 16 bytes of each cell's data, little-endian). Uses the node's built-in indexer.
 */
export async function l1Token(ckbRpcUrl: string, lock: LockScript, type: TypeScript, fetchImpl: typeof fetch = fetch): Promise<bigint> {
  let total = 0n;
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const searchKey = { script: lock, script_type: "lock", script_search_mode: "exact", filter: { script: type }, with_data: true };
    const res = await fetchImpl(ckbRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells", params: [searchKey, "asc", "0x64", ...(cursor ? [cursor] : [])] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`CKB RPC answered ${res.status}`);
    const json = (await res.json()) as { result?: { objects: Array<{ output_data?: string }>; last_cursor: string }; error?: { message: string } };
    if (json.error) throw new Error(json.error.message);
    const objects = json.result?.objects ?? [];
    for (const o of objects) total += udtAmount(o.output_data ?? "0x");
    if (objects.length < 100) break;
    cursor = json.result!.last_cursor;
  }
  return total;
}

/** The amount in an xUDT cell's data: its first 16 bytes, little-endian. */
export function udtAmount(data: string): bigint {
  const hex = data.replace(/^0x/, "");
  if (hex.length < 32) return 0n;
  let v = 0n;
  for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  return v;
}
