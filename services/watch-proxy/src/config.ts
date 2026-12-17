import { readFileSync } from "node:fs";
import { z } from "zod";

export const WatchProxyConfig = z.object({
  host: z.string().default("0.0.0.0"),
  port: z.number().int().min(0).max(65535).default(8229),
  /**
   * W's own fnn JSON-RPC, with the `watchtower` module on. Loopback only: the proxy is W's one
   * client, and keeps viewers apart itself (each channel and preimage belongs to the viewer that
   * registered it).
   */
  watchtowerRpcUrl: z.string().url().default("http://127.0.0.1:8227"),
  /** Shared with the relay (its `watchtower.secret`): a viewer's URL carries watchToken(secret, its node key). */
  secret: z.string().min(32),
  /**
   * Where the log of calls lives. It holds the viewers' settlement keys, which W needs to settle a
   * force-closed channel: keep it as private as W's own store.
   */
  dataDir: z.string().min(1),
  /** First wait before calling W again after a failure; it doubles up to `maxRetryMs`. */
  retryMs: z.number().int().min(10).default(250),
  maxRetryMs: z.number().int().min(10).default(10_000),
  /** A viewer's socket that doesn't answer a ping within this long is closed. */
  pingMs: z.number().int().min(500).default(20_000),
  /**
   * Sweep-back (sweep.ts): returns what W settles from a force-closed viewer channel to the viewer's
   * own lock. Left out, W keeps it and the operator has to return it by hand.
   */
  sweep: z
    .object({
      chain: z.enum(["dev", "testnet", "mainnet"]).default("testnet"),
      /** A CKB node's RPC, with the indexer on. */
      ckbRpcUrl: z.string().url(),
      secp256k1DepGroupTxHash: z.string().regex(/^0x[0-9a-f]{64}$/).optional(),
      /** W's CKB key, the one its fnn settles with (`ckb/key` in W's base dir). Better given as CROWDCUE_WATCHTOWER_KEY. */
      privateKey: z.string().regex(/^0x[0-9a-f]{64}$/),
      /** fnn's contracts on this chain: how a commitment cell and a funding cell are recognised. */
      commitmentLockCodeHash: z.string().regex(/^0x[0-9a-f]{64}$/),
      fundingLockCodeHash: z.string().regex(/^0x[0-9a-f]{64}$/),
      pollMs: z.number().int().min(100).default(3000),
      /** Where to start looking at W's transactions the first time: the block W was set up in. */
      fromBlock: z.number().int().min(0).default(0),
      /** W's float comes back in cells of about this size, so W has many cells to pay fees from (spike 3c). */
      floatCellCkb: z.number().int().min(62).default(1000),
      /** A share too small for its own cell is rounded up by W if nothing more comes for the viewer within this long. */
      dustAfterMs: z.number().int().min(0).default(24 * 3600_000),
      feeRate: z.number().int().min(1000).default(1000),
      /** Dev chains only: the xUDT script and its code cell, so a channel in a token is returned too. Testnet and mainnet know theirs. */
      xudt: z
        .object({
          codeHash: z.string().regex(/^0x[0-9a-f]{64}$/),
          hashType: z.enum(["type", "data", "data1", "data2"]),
          outPoint: z.object({ txHash: z.string().regex(/^0x[0-9a-f]{64}$/), index: z.number().int().min(0) }),
        })
        .optional(),
    })
    .optional(),
});
export type WatchProxyConfig = z.infer<typeof WatchProxyConfig>;

export function loadConfig(path: string | null, env: NodeJS.ProcessEnv = process.env): WatchProxyConfig {
  const raw = (path ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, unknown>;
  if (env.CROWDCUE_WATCHTOWER_RPC) raw.watchtowerRpcUrl = env.CROWDCUE_WATCHTOWER_RPC;
  // Kept out of the config file on a deployment.
  if (env.CROWDCUE_WATCH_SECRET) raw.secret = env.CROWDCUE_WATCH_SECRET;
  if (env.CROWDCUE_WATCHTOWER_KEY && raw.sweep && typeof raw.sweep === "object") (raw.sweep as Record<string, unknown>).privateKey = env.CROWDCUE_WATCHTOWER_KEY;
  if (env.CROWDCUE_DATA_DIR) raw.dataDir = env.CROWDCUE_DATA_DIR;
  if (env.PORT) raw.port = Number(env.PORT);
  const parsed = WatchProxyConfig.safeParse(raw);
  if (!parsed.success) throw new Error(`bad watch-proxy config:\n${parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`);
  return parsed.data;
}
