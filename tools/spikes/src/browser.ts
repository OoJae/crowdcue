/**
 * Node side of the browser harness: serves tools/spikes/browser with COOP/COEP (fiber-js needs
 * SharedArrayBuffer, so the page must be cross-origin isolated), drives headless Chromium with
 * Playwright, and wraps each page's fiber-js node in the same FiberRpc client the native spikes use.
 */
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import YAML from "yaml";
import { FiberRpc, type Pubkey } from "@crowdcue/fiber-rpc";
import { DEVNET, ROOT, type DevNode } from "./devnet.js";

const HARNESS = join(ROOT, "tools/spikes/browser");

interface Deployment {
  ckbRpcUrl: string;
  spec: string;
  fiberScripts: unknown[];
  udtWhitelist: unknown[];
  nodes: Record<string, { p2p: number; rpc: number }>;
}
export const deployment = (): Deployment => JSON.parse(readFileSync(join(DEVNET, "deployment.json"), "utf8")) as Deployment;
export const devKeys = (): Record<string, { privateKey: string; args: string }> => JSON.parse(readFileSync(join(DEVNET, "keys.json"), "utf8"));

export interface Harness {
  url: string;
  browser: Browser;
  close(): Promise<void>;
}

export async function startHarness(port = 5180): Promise<Harness> {
  await build({
    entryPoints: [join(HARNESS, "page.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    outfile: join(HARNESS, "dist/page.js"),
    logLevel: "warning",
  });
  const files: Record<string, [string, string]> = { "/": ["index.html", "text/html"], "/dist/page.js": ["dist/page.js", "text/javascript"] };
  const server: Server = createServer((req, res) => {
    const f = files[(req.url ?? "/").split("?")[0] ?? "/"];
    if (!f) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "content-type": f[1],
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cache-control": "no-store",
    });
    res.end(readFileSync(join(HARNESS, f[0])));
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const browser = await chromium.launch({ headless: true });
  return {
    url: `http://127.0.0.1:${port}/`,
    browser,
    close: async () => {
      await browser.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** fiber-js config for a devnet viewer: H as WSS(ws) bootnode, W as standalone watchtower. */
export function browserConfig(hubP2pAddr: string, opts: { watchtower?: string | null; builtInWatchtower?: boolean } = {}): { config: string; spec: string } {
  const dep = deployment();
  const hubWs = hubP2pAddr.replace("/p2p/", "/ws/p2p/");
  const watchtower = opts.watchtower === undefined ? `ws://127.0.0.1:${dep.nodes.watchtower!.rpc}` : opts.watchtower;
  const config = {
    fiber: {
      listening_addr: "/ip4/0.0.0.0/tcp/8228",
      bootnode_addrs: [hubWs],
      announce_listening_addr: false,
      chain: "dev",
      scripts: dep.fiberScripts,
      ...(watchtower ? { standalone_watchtower_rpc_url: watchtower } : {}),
      disable_built_in_watchtower: !(opts.builtInWatchtower ?? false),
    },
    rpc: { listening_addr: "127.0.0.1:8227" },
    ckb: { rpc_url: dep.ckbRpcUrl, udt_whitelist: dep.udtWhitelist },
    services: ["fiber", "rpc", "ckb"],
  };
  return { config: YAML.stringify(config, { lineWidth: 0 }), spec: readFileSync(dep.spec, "utf8") };
}

export interface BrowserNode extends DevNode {
  context: BrowserContext;
  page: Page;
  /** Console lines from the page (fiber-js logs go to the console). */
  logs: string[];
}

/**
 * Open a fresh browser context (its own IndexedDB) and start a fiber-js node in it.
 * Closing the context is "tab closed and site data wiped".
 */
export async function launchBrowserNode(
  h: Harness,
  o: { name: `browser${string}`; fiberKey: string; ckbKey: string; config: string; spec: string; dbPrefix?: string; logLevel?: "trace" | "debug" | "info" | "error" },
): Promise<BrowserNode> {
  const context = await h.browser.newContext();
  const page = await context.newPage();
  const logs: string[] = [];
  page.on("console", (m) => logs.push(m.text()));
  page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
  await page.goto(h.url);
  await page.waitForFunction(() => (window as any).cc !== undefined);
  const isolated = await page.evaluate(() => (window as any).cc.isolated());
  if (!isolated) throw new Error("page is not crossOriginIsolated; fiber-js needs SharedArrayBuffer");
  await page.evaluate((args) => (window as any).cc.start(args), {
    config: o.config,
    spec: o.spec,
    fiberKey: o.fiberKey,
    ckbKey: o.ckbKey,
    dbPrefix: o.dbPrefix ?? `/${o.name}`,
    logLevel: o.logLevel ?? "info",
  });
  const rpc = new FiberRpc("browser://" + o.name, { fetch: pageFetch(page) });
  const info = await rpc.nodeInfo();
  return { role: o.name, rpc, pubkey: info.pubkey as Pubkey, p2pAddr: "", config: o.config, context, page, logs };
}

/** A fetch() that answers FiberRpc's JSON-RPC requests by calling the page's fiber-js node. */
function pageFetch(page: Page): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    try {
      const result = await page.evaluate(([m, p]) => (window as any).cc.call(m, p), [req.method, req.params] as const);
      return reply({ jsonrpc: "2.0", id: req.id, result: result ?? null });
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).replace(/^page\.evaluate: (Error: )?/, "");
      return reply({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message } });
    }
  }) as typeof fetch;
}
