/**
 * Browser side of the spike harness: hosts one fiber-js 0.10.1 node and exposes it to Playwright
 * as window.cc. All calls go through Fiber.invokeCommand, i.e. the same JSON-RPC methods and
 * [params] envelope as a native fnn node.
 */
import { Fiber } from "@nervosnetwork/fiber-js";

const hexToBytes = (h: string) => Uint8Array.from((h.startsWith("0x") ? h.slice(2) : h).match(/../g)!.map((b) => parseInt(b, 16)));
const log = (m: string) => {
  const el = document.getElementById("log");
  if (el) el.textContent = `${el.textContent}\n${m}`;
};

/** fiber-js may hand back Maps (serde-wasm-bindgen); return plain JSON-shaped values. */
const plain = (v: unknown): unknown =>
  v instanceof Map
    ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]))
    : Array.isArray(v)
      ? v.map(plain)
      : v !== null && typeof v === "object" && !(v instanceof Uint8Array)
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
        : typeof v === "bigint"
          ? `0x${v.toString(16)}`
          : v;

let fiber: Fiber | null = null;
const cc = {
  isolated: () => crossOriginIsolated,
  async start(o: { config: string; spec: string; fiberKey: string; ckbKey: string; dbPrefix: string; logLevel?: "trace" | "debug" | "info" | "error" }) {
    fiber = new Fiber();
    await fiber.start(o.config, hexToBytes(o.fiberKey), hexToBytes(o.ckbKey), o.spec, o.logLevel ?? "info", o.dbPrefix);
    log("started");
    return true;
  },
  async call(method: string, params: unknown[]) {
    if (!fiber) throw new Error("fiber not started");
    return plain(await fiber.invokeCommand(method, params));
  },
  async stop() {
    await fiber?.stop();
    fiber = null;
    log("stopped");
    return true;
  },
};
(window as unknown as { cc: typeof cc }).cc = cc;
log("ready");
