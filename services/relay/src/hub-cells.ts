import type { Script } from "@crowdcue/fiber-rpc";

/**
 * Counts the hub's plain cells (no type script, no data) holding at least `minCapacity` shannons,
 * by asking a CKB node's indexer. Each accept funds the hub's side of a viewer's channel from one
 * such cell, and that cell stays tied up until the funding transaction confirms (spike 7), so this
 * count is how many opens the hub can have in flight at once. Stops counting at `max`.
 *
 * A cell an unconfirmed open has already spent still shows as live here. The accept loop compares
 * this count with its own count of opens in flight, so those cells are not counted twice.
 */
export function ckbCellCounter(ckbRpcUrl: string, fetchFn: typeof fetch = fetch) {
  return async (lock: Script, minCapacity: bigint, max = 200): Promise<number> => {
    let cursor: string | null = null;
    let n = 0;
    for (;;) {
      const params: unknown[] = [
        {
          script: { code_hash: lock.code_hash, hash_type: lock.hash_type, args: lock.args },
          script_type: "lock",
          filter: { script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"], output_capacity_range: [`0x${minCapacity.toString(16)}`, "0xffffffffffffffff"] },
          with_data: false,
        },
        "asc",
        "0x64",
        ...(cursor ? [cursor] : []),
      ];
      const res = await fetchFn(ckbRpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells", params }) });
      const body = (await res.json()) as { result?: { objects: unknown[]; last_cursor: string }; error?: { message: string } };
      if (body.error || !body.result) throw new Error(`get_cells: ${body.error?.message ?? `HTTP ${res.status}`}`);
      n += body.result.objects.length;
      if (n >= max || body.result.objects.length < 100) return Math.min(n, max);
      cursor = body.result.last_cursor;
    }
  };
}

/**
 * CKB in a lock's plain cells (no type script, no data), by asking a CKB node's indexer: what a
 * streamer's node can put into a channel the hub opens to it.
 */
export function ckbCapacity(ckbRpcUrl: string, fetchFn: typeof fetch = fetch) {
  return async (lock: Script): Promise<bigint> => {
    const params = [{ script: { code_hash: lock.code_hash, hash_type: lock.hash_type, args: lock.args }, script_type: "lock", script_search_mode: "exact", filter: { script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"] } }];
    const res = await fetchFn(ckbRpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_cells_capacity", params }), signal: AbortSignal.timeout(5000) });
    const body = (await res.json()) as { result?: { capacity: string } | null; error?: { message: string } };
    if (body.error) throw new Error(`get_cells_capacity: ${body.error.message}`);
    return BigInt(body.result?.capacity ?? "0x0");
  };
}
