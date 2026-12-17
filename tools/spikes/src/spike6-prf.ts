/**
 * Spike 6 (desktop Chromium part): passkey PRF -> viewer keys.
 *
 * Uses Chromium's CDP virtual authenticator, so it proves our code path and Chromium's PRF
 * plumbing, not any real platform authenticator. Real devices (iCloud Keychain, Google Password
 * Manager, Windows Hello, hybrid QR) still need a manual run; see docs/spikes/README.md.
 *
 *  1. create() with PRF on an authenticator that supports it: is PRF enabled, is a result returned?
 *  2. get() twice: same 32 bytes both times?
 *  3. Keys derived in the page == keys derived in Node from the same bytes.
 *  4. "Synced device": copy the credential (WebAuthn.getCredentials -> addCredential) to a second
 *     authenticator in a fresh context. Same PRF output?
 *  5. Authenticator without PRF: what the page sees (the "use your phone" detection path).
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright";
import { deriveViewerKeys, fromHex, toHex } from "@crowdcue/keys";
import { writeResult } from "./devnet.js";

const PORT = 5182;
const dir = join(import.meta.dirname, "..", "browser-prf");
await build({ entryPoints: [join(dir, "page.ts")], bundle: true, format: "esm", outfile: join(dir, "dist", "page.js"), platform: "browser", target: "es2022", logLevel: "warning" });
const server = createServer((req, res) => {
  if (req.url === "/page.js") {
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(readFileSync(join(dir, "dist", "page.js")));
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end('<!doctype html><meta charset="utf-8"><title>prf</title><body>loading<script type="module" src="/page.js"></script>');
});
await new Promise<void>((r) => server.listen(PORT, "127.0.0.1", r));

const browser = await chromium.launch({ headless: true });

async function contextWithAuthenticator(hasPrf: boolean): Promise<{ ctx: BrowserContext; page: Page; cdp: CDPSession; authenticatorId: string }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf: hasPrf,
    },
  });
  // localhost is a secure context, so WebAuthn is available without TLS.
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => (window as any).prf !== undefined);
  return { ctx, page, cdp, authenticatorId };
}

const ev = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as any).prf[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;
const err = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

const result: Record<string, unknown> = { spike: 6, part: "desktop Chromium, CDP virtual authenticator", date: new Date().toISOString(), chromium: browser.version() };

// 1-3: PRF-capable authenticator
const A = await contextWithAuthenticator(true);
result.support = await ev(A.page, "supported");
const created = await ev<{ id: string; enabled: boolean | null; firstOnCreate: string | null }>(A.page, "create");
const get1 = await ev<{ id: string; first: string | null }>(A.page, "get", created.id);
const get2 = await ev<{ id: string; first: string | null }>(A.page, "get", created.id);
const discoverable = await ev<{ id: string; first: string | null }>(A.page, "get", null).catch((e) => ({ id: "", first: null, error: err(e) }));
const salt = toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
const inPage = get1.first ? await ev<{ ckb: string; fiber: string }>(A.page, "derive", get1.first, salt) : null;
const inNode = get1.first ? await deriveViewerKeys(fromHex(get1.first), fromHex(salt)) : null;
result.prfAuthenticator = {
  createEnabled: created.enabled,
  createReturnedOutput: created.firstOnCreate !== null,
  createOutputMatchesGet: created.firstOnCreate !== null ? created.firstOnCreate === get1.first : null,
  getOutputBytes: get1.first ? (get1.first.length - 2) / 2 : 0,
  sameOutputOnRepeatGet: get1.first !== null && get1.first === get2.first,
  discoverableGetSameOutput: discoverable.first !== null && discoverable.first === get1.first,
  pageAndNodeDeriveSameKeys: inPage !== null && inNode !== null && inPage.ckb === toHex(inNode.ckbSecretKey) && inPage.fiber === toHex(inNode.fiberSecretKey),
};

// 4: the same credential on a second authenticator ("synced" to another device)
const { credentials } = await A.cdp.send("WebAuthn.getCredentials", { authenticatorId: A.authenticatorId });
const B = await contextWithAuthenticator(true);
let synced: Record<string, unknown>;
try {
  for (const c of credentials) await B.cdp.send("WebAuthn.addCredential", { authenticatorId: B.authenticatorId, credential: c });
  const g = await ev<{ id: string; first: string | null }>(B.page, "get", created.id);
  const keysB = g.first ? await deriveViewerKeys(fromHex(g.first), fromHex(toHex(globalThis.crypto.getRandomValues(new Uint8Array(32))))) : null;
  synced = {
    credentialFieldsExported: credentials[0] ? Object.keys(credentials[0]).sort() : [],
    // "No output" and "a different output" mean different things for a viewer: the first is a clear error, the second a silently different wallet.
    outputReturned: g.first !== null,
    sameOutput: g.first !== null && g.first === get1.first,
    sameCkbKey: keysB !== null && inNode !== null && toHex(keysB.ckbSecretKey) === toHex(inNode.ckbSecretKey),
  };
} catch (e) {
  synced = { error: err(e) };
}
result.copiedCredential = synced;

// 5: authenticator without PRF
const C = await contextWithAuthenticator(false);
try {
  const c = await ev<{ id: string; enabled: boolean | null; firstOnCreate: string | null }>(C.page, "create");
  const g = await ev<{ id: string; first: string | null }>(C.page, "get", c.id);
  result.noPrfAuthenticator = { createEnabled: c.enabled, getReturnedOutput: g.first !== null };
} catch (e) {
  result.noPrfAuthenticator = { error: err(e) };
}

console.log(JSON.stringify(result, null, 2));
console.log("wrote", writeResult("spike-06-prf-chromium", result));
await browser.close();
server.close();
