/**
 * The viewer's Fiber node, running in this page (fiber-js 0.10.1, WebAssembly).
 *
 * It is wrapped in the same FiberRpc client the native nodes use, so everything above it
 * (`@crowdcue/viewer`) is the code the end-to-end tests run against fnn.
 */
import { FiberRpc } from "@crowdcue/fiber-rpc";
import type { ViewerNodeConfig } from "@crowdcue/protocol";

export type NodeProblem =
  /** The page isn't cross-origin isolated, so the browser won't give it SharedArrayBuffer. */
  | "not_isolated"
  /** Another tab of this browser already runs the node. Two would write to the same database. */
  | "other_tab"
  /** The node didn't start. */
  | "start_failed";

export class NodeError extends Error {
  constructor(
    readonly problem: NodeProblem,
    message: string,
  ) {
    super(message);
    this.name = "NodeError";
  }
}

export interface NodeHandle {
  rpc: FiberRpc;
  pubkey: string;
  /** Stops the node; this tab keeps its database (to start it again). */
  stop(): Promise<void>;
  /** Stops the node and lets go of its database, so another tab of this browser can start it. */
  handOver?(): Promise<void>;
}

/**
 * Moving the wallet between tabs of one browser. Only one tab may run the node (two would write
 * to the same database), so the tab that wants it asks, and the tab that runs it stops its node
 * and lets go of the lock.
 */
export interface TabLink {
  /** This tab runs the node: `onTake` runs when another tab asks for it. Returns how to stop listening. */
  listen(dbPrefix: string, onTake: () => void): () => void;
  /** Asks the tab that runs the node for it. Resolves true once that tab has let go, false after `timeoutMs`. */
  take(dbPrefix: string, timeoutMs?: number): Promise<boolean>;
}

const lockName = (dbPrefix: string) => `crowdcue-node:${dbPrefix}`;
const channelName = (dbPrefix: string) => `crowdcue-tab:${dbPrefix}`;

export function browserTabLink(): TabLink {
  return {
    listen(dbPrefix, onTake) {
      if (typeof BroadcastChannel === "undefined") return () => undefined;
      const ch = new BroadcastChannel(channelName(dbPrefix));
      ch.onmessage = (e: MessageEvent) => {
        if ((e.data as { type?: unknown } | null)?.type === "take") onTake();
      };
      return () => ch.close();
    },
    async take(dbPrefix, timeoutMs = 20_000) {
      if (typeof BroadcastChannel === "undefined" || !("locks" in navigator)) return false;
      const ch = new BroadcastChannel(channelName(dbPrefix));
      ch.postMessage({ type: "take" });
      ch.close();
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const { held = [] } = await navigator.locks.query();
        if (!held.some((l) => l.name === lockName(dbPrefix))) return true;
        await new Promise((r) => setTimeout(r, 250));
      }
      return false;
    },
  };
}

export interface StartNodeOptions {
  node: ViewerNodeConfig;
  fiberKey: Uint8Array;
  ckbKey: Uint8Array;
  /** Names the IndexedDB stores. One per chain, so a devnet's channels never meet testnet's. */
  dbPrefix: string;
  logLevel?: "trace" | "debug" | "info" | "error";
}

/** fiber-js may hand back Maps and BigInts; FiberRpc expects what fnn's JSON-RPC returns. */
export const plain = (v: unknown): unknown =>
  v instanceof Map
    ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]))
    : Array.isArray(v)
      ? v.map(plain)
      : v !== null && typeof v === "object" && !(v instanceof Uint8Array)
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
        : typeof v === "bigint"
          ? `0x${v.toString(16)}`
          : v;

/**
 * Holds a Web Lock for as long as this tab lives. Resolves false if another tab has it.
 * The lock is released by the browser when the tab closes or crashes, so it can't be left behind.
 */
const held = new Set<string>();
/** Lets go of a lock this tab holds (handOver), once its node has stopped. */
const releases = new Map<string, () => void>();
function holdTabLock(name: string): Promise<boolean> {
  // This tab has it already: the node is being started again (a new socket to the watchtower).
  if (held.has(name)) return Promise.resolve(true);
  if (!("locks" in navigator)) return Promise.resolve(true);
  return new Promise((resolve) => {
    void navigator.locks.request(name, { ifAvailable: true }, (lock) => {
      if (lock) held.add(name);
      resolve(lock !== null);
      // Settles only on a hand-over: otherwise the lock is held until the tab goes away.
      return lock
        ? new Promise<void>((done) =>
            releases.set(name, () => {
              held.delete(name);
              releases.delete(name);
              done();
            }),
          )
        : undefined;
    });
  });
}

export async function startNode(o: StartNodeOptions): Promise<NodeHandle> {
  if (!globalThis.crossOriginIsolated) {
    throw new NodeError("not_isolated", "This page was served without the headers a browser wallet needs (cross-origin isolation).");
  }
  if (!(await holdTabLock(lockName(o.dbPrefix)))) {
    throw new NodeError("other_tab", "Crowdcue is already open in another tab of this browser.");
  }
  try {
    // 16 MB of WebAssembly: loaded here, after the page is on screen, and cached by the browser from then on.
    const { Fiber } = await import("@nervosnetwork/fiber-js");
    const fiber = new Fiber();
    // Both keys are always passed: without them fiber-js would make up new ones at every start.
    await fiber.start(o.node.config, o.fiberKey, o.ckbKey, o.node.spec, o.logLevel ?? "info", o.dbPrefix);
    const rpc = new FiberRpc("fiber-js://local", { transport: async (method, params) => plain(await fiber.invokeCommand(method, params)) });
    const info = await rpc.nodeInfo();
    return {
      rpc,
      pubkey: info.pubkey,
      stop: () => fiber.stop(),
      handOver: async () => {
        await fiber.stop().catch(() => undefined);
        releases.get(lockName(o.dbPrefix))?.();
      },
    };
  } catch (e) {
    if (e instanceof NodeError) throw e;
    throw new NodeError("start_failed", e instanceof Error ? e.message : String(e));
  }
}
