/**
 * The stage's public page and its feed:
 *   GET  /            the page (public/index.html)
 *   GET  /events      server-sent events: the state, then each thing that happens
 *   GET  /api/state   the state as JSON
 *   POST /api/refuse  the stand-in VTube Studio refuses the next hotkey (that tap ends not charged)
 *   GET  /qr.svg      a QR code of the pay page
 *   GET  /health      always 200, with whether the overlay is connected
 *   GET  /demo        the demo video's page, and GET /demo.mp4 the video (with ranges, and HEAD), when the image has one
 *   GET  /brand/<f>   the brand's fonts and marks (public/brand, copied from packages/brand by scripts/sync-brand.mjs)
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import qrcode from "qrcode-generator";
import type { Stage, StageEvent } from "./stage.ts";

export interface ServerOptions {
  stage: Stage;
  pagePath: string;
  /** The demo video (public/demo.mp4), if the image has one. */
  demoPath?: string;
  port: number;
  host?: string;
  /** The brand's fonts and marks; defaults to public/brand beside the page. */
  brandDir?: string;
  /** At most this many open feeds. */
  maxFeeds?: number;
  /** At most one refusal armed per this many ms, whoever asks. */
  refuseEveryMs?: number;
}

const SECURITY = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'",
};

const DEMO_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crowdcue: the demo</title>
<style>body{margin:0;background:#101218;color:#f3f4f6;font-family:-apple-system,"Helvetica Neue",Helvetica,Arial,sans-serif}main{max-width:1200px;margin:0 auto;padding:24px}video{width:100%;border-radius:8px;background:#000}a{color:#93c5fd}p{color:#9ca3af;line-height:1.5}</style></head>
<body><main><h1>Crowdcue: the demo</h1><video src="/demo.mp4" controls playsinline preload="metadata"></video>
<p>Recorded against this stage on CKB testnet, with test money. The stage's VTube Studio and OBS are stand-ins that speak their real APIs; the Fiber nodes, channels and payments are real. <a href="/">Try the stage yourself.</a></p></main></body></html>`;

export function startServer(o: ServerOptions): Promise<Server> {
  const feeds = new Set<ServerResponse>();
  let lastRefusal = 0;
  const send = (res: ServerResponse, e: StageEvent) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e.type === "state" ? e.state : e)}\n\n`);
  // The state goes out at most every 100 ms; the events that animate go out at once.
  let pending: ReturnType<typeof setTimeout> | null = null;
  o.stage.on((e) => {
    if (e.type === "state") {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        for (const res of feeds) send(res, { type: "state", state: o.stage.state });
      }, 100);
      return;
    }
    for (const res of feeds) send(res, e);
  });
  const heartbeat = setInterval(() => {
    for (const res of feeds) res.write(": ping\n\n");
  }, 25_000);
  heartbeat.unref?.();

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...SECURITY });
    res.end(JSON.stringify(body));
  };

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", ...SECURITY });
      return res.end(readFileSync(o.pagePath));
    }
    if (req.method === "GET" && path === "/events") {
      if (feeds.size >= (o.maxFeeds ?? 500)) return json(res, 503, { error: "busy" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no", ...SECURITY });
      res.write("retry: 3000\n\n");
      send(res, { type: "state", state: o.stage.state });
      feeds.add(res);
      req.on("close", () => feeds.delete(res));
      return;
    }
    if (req.method === "GET" && path === "/api/state") return json(res, 200, o.stage.state);
    if (req.method === "POST" && path === "/api/refuse") {
      const now = Date.now();
      if (o.stage.state.refuseNext) return json(res, 200, { armed: true, until: o.stage.state.refuseNext.until });
      if (now - lastRefusal < (o.refuseEveryMs ?? 5000)) return json(res, 429, { error: "too_soon" });
      lastRefusal = now;
      return json(res, 200, { armed: true, until: o.stage.refuseNextHotkey() });
    }
    if (req.method === "GET" && path === "/qr.svg") {
      const url = o.stage.state.payUrl;
      if (!url) return json(res, 404, { error: "no_pay_url" });
      const qr = qrcode(0, "M");
      qr.addData(url, "Byte");
      qr.make();
      res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-cache", ...SECURITY });
      return res.end(qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true }));
    }
    if ((req.method === "GET" || req.method === "HEAD") && (path === "/demo" || path === "/demo.mp4")) {
      if (!o.demoPath) return json(res, 404, { error: "not_found" });
      if (path === "/demo") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", ...SECURITY });
        return res.end(req.method === "HEAD" ? undefined : DEMO_PAGE);
      }
      const size = statSync(o.demoPath).size;
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
      if (!m || (m[1] === "" && m[2] === "")) {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": size, "accept-ranges": "bytes", "cache-control": "public, max-age=300", ...SECURITY });
        if (req.method === "HEAD") return res.end();
        return void createReadStream(o.demoPath).pipe(res);
      }
      const start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
      const end = m[1] === "" || m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
      if (start > end || start >= size) {
        res.writeHead(416, { "content-range": `bytes */${size}`, ...SECURITY });
        return res.end();
      }
      res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "cache-control": "public, max-age=300", ...SECURITY });
      if (req.method === "HEAD") return res.end();
      return void createReadStream(o.demoPath, { start, end }).pipe(res);
    }
    const brand = /^\/brand\/([a-z0-9-]+\.(woff2|svg|png))$/.exec(path ?? "");
    if ((req.method === "GET" || req.method === "HEAD") && brand) {
      const file = join(o.brandDir ?? join(dirname(o.pagePath), "brand"), brand[1]!);
      if (!existsSync(file)) return json(res, 404, { error: "not_found" });
      const type = brand[2] === "woff2" ? "font/woff2" : brand[2] === "svg" ? "image/svg+xml" : "image/png";
      res.writeHead(200, { "content-type": type, "content-length": statSync(file).size, "cache-control": "public, max-age=86400", ...SECURITY });
      if (req.method === "HEAD") return res.end();
      return void createReadStream(file).pipe(res);
    }
    if (req.method === "GET" && path === "/health") return json(res, 200, { ok: true, overlay: o.stage.state.connection, streamer: o.stage.state.streamer?.slug ?? null });
    json(res, 404, { error: "not_found" });
  };

  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: "internal" });
      console.error("request failed", e);
    }
  });
  server.on("close", () => clearInterval(heartbeat));
  return new Promise((resolve) => server.listen(o.port, o.host ?? "0.0.0.0", () => resolve(server)));
}
