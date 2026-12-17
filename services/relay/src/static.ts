import { createReadStream, existsSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

/** Files whose name carries a hash of their content (`node-3F2A9C1B.js`) never change, so browsers may keep them. */
const HASHED = /[-.][A-Z0-9]{8,}\.[a-z0-9]+$/;

/**
 * Serves one file from `root` for `urlPath` (already stripped of its mount prefix). Returns false if there is none.
 * A `.br` or `.gz` file next to it is sent instead when the browser accepts it: the pay page's
 * browser node is 16 MB of JavaScript before compression.
 */
export function serveStatic(root: string, urlPath: string, res: ServerResponse, headers: Record<string, string> = {}, acceptEncoding: string | string[] | undefined = ""): boolean {
  const base = resolve(root);
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  } catch {
    return false;
  }
  if (rel.endsWith("/")) rel += "index.html";
  const file = normalize(join(base, rel));
  if (file !== base && !file.startsWith(base + sep)) return false; // path traversal
  if (!existsSync(file) || !statSync(file).isFile()) return false;
  const accepts = String(acceptEncoding).toLowerCase();
  const packed = ([["br", ".br"], ["gzip", ".gz"]] as const).find(([name, ext]) => new RegExp(`(^|[,\\s])${name}($|[,;\\s])`).test(accepts) && existsSync(file + ext));
  const send = packed ? file + packed[1] : file;
  res.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "content-length": String(statSync(send).size),
    "cache-control": HASHED.test(file) ? "public, max-age=31536000, immutable" : "no-cache",
    vary: "accept-encoding",
    ...(packed ? { "content-encoding": packed[0] } : {}),
    ...headers,
  });
  createReadStream(send).pipe(res);
  return true;
}
