/**
 * Slime Garden: a small game made for the demo, to show Crowdcue Game Link with a game that has
 * its own rules. A gardener (arrow keys or WASD) picks the flowers that grow on the lawn. Viewers'
 * taps drop slimes that hop over and eat the flowers, start a rain that makes flowers grow faster,
 * bring on the night, or drop a gift worth 5 points.
 *
 * The game decides whether each action can happen. It answers "busy" while it is already raining,
 * when the lawn is full of slimes, or while the game is paused (P), and the viewer isn't charged.
 * While paused it stops offering its actions, so viewers see those effects greyed out.
 *
 * The game runs here in Node (20 ticks a second) and a page draws it: open `url` in a browser, or
 * add it to OBS as a Browser source. The page sends the gardener's keys back.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { GameBusy, GameLink } from "@crowdcue/game-link";
import { WebSocketServer, type WebSocket } from "ws";

export const W = 960;
export const H = 540;
const TICK_MS = 50;
const MAX_SLIMES = 12;
const MAX_GIFTS = 4;
const MAX_FLOWERS = 14;
const SLIME_LIFE_MS = 25_000;

export interface Slime {
  id: number;
  x: number;
  y: number;
  tx: number;
  ty: number;
  hue: number;
  born: number;
  hopAt: number;
  from: string;
}
export interface Flower {
  id: number;
  x: number;
  y: number;
  grow: number;
  hue: number;
}
export interface Gift {
  id: number;
  x: number;
  y: number;
  landY: number;
}
export interface GardenState {
  t: number;
  score: number;
  paused: boolean;
  player: { x: number; y: number; face: 1 | -1 };
  flowers: Flower[];
  slimes: Slime[];
  gifts: Gift[];
  rainUntil: number;
  nightUntil: number;
  banner: { text: string; until: number } | null;
  /** Overlays signed in through Game Link. */
  overlays: number;
  /** How many slimes, rains, nights and gifts viewers have sent. */
  sent: { slimes: number; rains: number; nights: number; gifts: number };
}

export interface Garden {
  /** The game's page: open it in a browser, or add it to OBS as a Browser source. */
  url: string;
  /** Where the overlay finds the game (its `game` URL parameter). */
  linkUrl: string;
  key: string;
  link: GameLink;
  state(): GardenState;
  pause(on: boolean): void;
  /** Closes Game Link only, as a game that quit would; the page stays. `openLink` brings it back on the same port. */
  closeLink(): Promise<void>;
  openLink(): Promise<void>;
  stop(): Promise<void>;
}

export const GARDEN_ACTIONS = {
  "spawn-slime": "Drop slimes",
  rain: "Make it rain",
  night: "Bring on the night",
  gift: "Drop a gift",
} as const;

export async function startGarden(o: { port?: number; gamePort?: number; key?: string; log?: (msg: string) => void } = {}): Promise<Garden> {
  const key = o.key ?? GameLink.newKey();
  const now = () => Date.now();
  let seq = 0;
  const rnd = (a: number, b: number) => a + Math.random() * (b - a);
  const s: GardenState = {
    t: now(),
    score: 0,
    paused: false,
    player: { x: W / 2, y: H / 2 + 60, face: 1 },
    flowers: [],
    slimes: [],
    gifts: [],
    rainUntil: 0,
    nightUntil: 0,
    banner: null,
    overlays: 0,
    sent: { slimes: 0, rains: 0, nights: 0, gifts: 0 },
  };
  const keys = { left: false, right: false, up: false, down: false };
  const say = (text: string) => void (s.banner = { text, until: now() + 3500 });
  const who = (viewer?: string) => viewer ?? "a viewer";
  const open = () => {
    if (s.paused) throw new GameBusy("the game is paused");
  };

  const actions = {
    "spawn-slime": {
      name: GARDEN_ACTIONS["spawn-slime"],
      run: (params: Record<string, unknown>, tap: { viewer?: string }) => {
        open();
        const n = Math.max(1, Math.min(5, Math.round(Number(params.count ?? 3)) || 3));
        if (s.slimes.length + n > MAX_SLIMES) throw new GameBusy("the lawn is full of slimes");
        for (let i = 0; i < n; i++) {
          const x = rnd(60, W - 60);
          s.slimes.push({ id: ++seq, x, y: -20 - i * 30, tx: x, ty: rnd(140, H - 50), hue: [130, 200, 280, 330, 40][i % 5]!, born: now(), hopAt: now() + i * 120, from: who(tap.viewer) });
        }
        s.sent.slimes += n;
        say(`🟢 ${n} slime${n === 1 ? "" : "s"} from ${who(tap.viewer)}!`);
      },
    },
    rain: {
      name: GARDEN_ACTIONS.rain,
      run: (params: Record<string, unknown>, tap: { viewer?: string }) => {
        open();
        if (s.rainUntil > now()) throw new GameBusy("it is already raining");
        const secs = Math.max(5, Math.min(30, Number(params.seconds ?? 12) || 12));
        s.rainUntil = now() + secs * 1000;
        s.sent.rains++;
        say(`🌧️ Rain from ${who(tap.viewer)}: the flowers grow faster`);
      },
    },
    night: {
      name: GARDEN_ACTIONS.night,
      run: (params: Record<string, unknown>, tap: { viewer?: string }) => {
        open();
        if (s.nightUntil > now()) throw new GameBusy("it is already night");
        const secs = Math.max(5, Math.min(30, Number(params.seconds ?? 15) || 15));
        s.nightUntil = now() + secs * 1000;
        s.sent.nights++;
        say(`🌙 ${who(tap.viewer)} brought on the night`);
      },
    },
    gift: {
      name: GARDEN_ACTIONS.gift,
      run: (_params: Record<string, unknown>, tap: { viewer?: string }) => {
        open();
        if (s.gifts.length >= MAX_GIFTS) throw new GameBusy("there are gifts left to pick up");
        s.gifts.push({ id: ++seq, x: rnd(80, W - 80), y: -30, landY: rnd(160, H - 60) });
        s.sent.gifts++;
        say(`🎁 A gift from ${who(tap.viewer)}: grab it for 5 points`);
      },
    },
  };

  let gamePort = o.gamePort ?? 0;
  let link = new GameLink({ game: "Slime Garden", key, port: gamePort, actions, ...(o.log ? { log: o.log } : {}) });
  gamePort = (await link.start()).port;

  // ---- The game loop --------------------------------------------------------------------------
  let flowerAt = 0;
  const tick = () => {
    const t = now();
    s.t = t;
    s.overlays = link.connected;
    if (s.banner && s.banner.until < t) s.banner = null;
    if (s.paused) return;
    const raining = s.rainUntil > t;
    // The gardener.
    const speed = 9;
    const dx = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
    const dy = (keys.down ? 1 : 0) - (keys.up ? 1 : 0);
    if (dx) s.player.face = dx > 0 ? 1 : -1;
    s.player.x = Math.max(20, Math.min(W - 20, s.player.x + dx * speed));
    s.player.y = Math.max(120, Math.min(H - 20, s.player.y + dy * speed));
    // Flowers grow, faster in the rain.
    if (t >= flowerAt && s.flowers.length < MAX_FLOWERS) {
      s.flowers.push({ id: ++seq, x: rnd(40, W - 40), y: rnd(150, H - 30), grow: 0, hue: [0, 45, 300, 200, 20][seq % 5]! });
      flowerAt = t + (raining ? 700 : 2200);
    }
    for (const f of s.flowers) f.grow = Math.min(1, f.grow + (raining ? 0.03 : 0.01));
    // The gardener picks grown flowers and gifts.
    s.flowers = s.flowers.filter((f) => {
      if (f.grow < 1 || Math.hypot(f.x - s.player.x, f.y - s.player.y) > 30) return true;
      s.score += 1;
      return false;
    });
    s.gifts = s.gifts.filter((g) => {
      g.y = Math.min(g.landY, g.y + 12);
      if (g.y < g.landY || Math.hypot(g.x - s.player.x, g.y - s.player.y) > 34) return true;
      s.score += 5;
      say("🎁 +5!");
      return false;
    });
    // Slimes fall in, then hop to the nearest flower and eat it; after a while they wander off.
    s.slimes = s.slimes.filter((m) => t - m.born < SLIME_LIFE_MS);
    for (const m of s.slimes) {
      if (t < m.hopAt) continue;
      const food = s.flowers.reduce<Flower | null>((best, f) => (!best || Math.hypot(f.x - m.x, f.y - m.y) < Math.hypot(best.x - m.x, best.y - m.y) ? f : best), null);
      if (m.y >= m.ty - 1 && food) {
        m.tx = food.x;
        m.ty = food.y;
      }
      const d = Math.hypot(m.tx - m.x, m.ty - m.y);
      const step = Math.min(d, m.y < 120 ? 14 : 5);
      if (d > 0.5) {
        m.x += ((m.tx - m.x) / d) * step;
        m.y += ((m.ty - m.y) / d) * step;
      }
      s.flowers = s.flowers.filter((f) => Math.hypot(f.x - m.x, f.y - m.y) > 14);
    }
    broadcast();
  };
  const loop = setInterval(tick, TICK_MS);

  // ---- The page ------------------------------------------------------------------------------
  const pages = new Set<WebSocket>();
  const broadcast = () => {
    if (!pages.size) return;
    const msg = JSON.stringify({ type: "state", state: s });
    for (const ws of pages) if (ws.readyState === ws.OPEN) ws.send(msg);
  };
  const server = createServer((req, res) => {
    if (req.url === "/" || req.url?.startsWith("/?")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(PAGE);
    } else {
      res.writeHead(404).end();
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/play") return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      pages.add(ws);
      ws.on("close", () => pages.delete(ws));
      ws.on("message", (raw) => {
        let m: { type?: string; left?: boolean; right?: boolean; up?: boolean; down?: boolean };
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (m.type === "keys") Object.assign(keys, { left: !!m.left, right: !!m.right, up: !!m.up, down: !!m.down });
        if (m.type === "pause") pause(!s.paused);
      });
      ws.send(JSON.stringify({ type: "state", state: s }));
    });
  });
  await new Promise<void>((resolve) => server.listen(o.port ?? 0, "127.0.0.1", resolve));
  const httpPort = (server.address() as AddressInfo).port;

  const pause = (on: boolean) => {
    s.paused = on;
    // Paused, the game offers nothing: viewers see its effects greyed out instead of paying in vain.
    for (const id of Object.keys(actions)) link.setAvailable(id, !on);
    say(on ? "⏸ Paused" : "▶ Back in the garden");
    broadcast();
  };

  let linkOpen = true;
  return {
    url: `http://127.0.0.1:${httpPort}/`,
    linkUrl: `ws://127.0.0.1:${gamePort}`,
    key,
    get link() {
      return link;
    },
    state: () => structuredClone(s),
    pause,
    async closeLink() {
      linkOpen = false;
      await link.close();
    },
    async openLink() {
      if (linkOpen) return;
      linkOpen = true;
      link = new GameLink({ game: "Slime Garden", key, port: gamePort, actions, ...(o.log ? { log: o.log } : {}) });
      await link.start().catch((e: unknown) => {
        linkOpen = false;
        throw e;
      });
      if (s.paused) for (const id of Object.keys(actions)) link.setAvailable(id, false);
    },
    async stop() {
      clearInterval(loop);
      for (const ws of pages) ws.terminate();
      await link.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The game's page: draws what the game sends, and sends the gardener's keys. */
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Slime Garden</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; height: 100%; background: #10140f; overflow: hidden; }
  canvas { display: block; width: 100vw; height: 100vh; object-fit: contain; }
</style>
</head>
<body>
<canvas id="c" width="${W}" height="${H}"></canvas>
<script>
const W = ${W}, H = ${H};
const c = document.getElementById("c");
const g = c.getContext("2d");
let state = null;
window.__garden = () => state;
let ws;
function connect() {
  ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/play");
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "state") state = m.state; };
  ws.onclose = () => setTimeout(connect, 1000);
}
connect();
const keys = { left: false, right: false, up: false, down: false };
const map = { ArrowLeft: "left", KeyA: "left", ArrowRight: "right", KeyD: "right", ArrowUp: "up", KeyW: "up", ArrowDown: "down", KeyS: "down" };
function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }
addEventListener("keydown", (e) => {
  if (e.code === "KeyP") return send({ type: "pause" });
  const k = map[e.code]; if (!k) return; e.preventDefault(); if (!keys[k]) { keys[k] = true; send({ type: "keys", ...keys }); }
});
addEventListener("keyup", (e) => { const k = map[e.code]; if (!k) return; keys[k] = false; send({ type: "keys", ...keys }); });

const drops = Array.from({ length: 140 }, () => ({ x: Math.random() * W, y: Math.random() * H, s: 10 + Math.random() * 8 }));
const flies = Array.from({ length: 24 }, (_, i) => ({ x: Math.random() * W, y: 140 + Math.random() * (H - 160), p: i }));

function flower(f) {
  const r = 4 + f.grow * 9;
  g.strokeStyle = "#3d7a32"; g.lineWidth = 3;
  g.beginPath(); g.moveTo(f.x, f.y + 14); g.lineTo(f.x, f.y); g.stroke();
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    g.fillStyle = "hsl(" + f.hue + ",80%," + (f.grow >= 1 ? 66 : 80) + "%)";
    g.beginPath(); g.arc(f.x + Math.cos(a) * r * 0.8, f.y + Math.sin(a) * r * 0.8, r * 0.55, 0, Math.PI * 2); g.fill();
  }
  g.fillStyle = "#ffd84a"; g.beginPath(); g.arc(f.x, f.y, r * 0.4, 0, Math.PI * 2); g.fill();
  if (f.grow >= 1) { g.strokeStyle = "rgba(255,255,255,.55)"; g.lineWidth = 2; g.beginPath(); g.arc(f.x, f.y, r + 4, 0, Math.PI * 2); g.stroke(); }
}
function slime(m, t) {
  const hop = Math.abs(Math.sin((t - m.born) / 160));
  const w = 26 + (1 - hop) * 6, h = 20 + hop * 6, y = m.y - hop * 10;
  g.fillStyle = "rgba(0,0,0,.18)"; g.beginPath(); g.ellipse(m.x, m.y + 10, 18, 5, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = "hsl(" + m.hue + ",70%,55%)";
  g.beginPath(); g.ellipse(m.x, y, w / 2 + 6, h / 2 + 6, 0, Math.PI, 0); g.lineTo(m.x + w / 2 + 6, y + 8); g.lineTo(m.x - w / 2 - 6, y + 8); g.closePath(); g.fill();
  g.fillStyle = "rgba(255,255,255,.35)"; g.beginPath(); g.ellipse(m.x - 7, y - 8, 5, 3, -0.4, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#fff"; g.beginPath(); g.arc(m.x - 6, y - 2, 4, 0, Math.PI * 2); g.arc(m.x + 6, y - 2, 4, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#1b1b1b"; g.beginPath(); g.arc(m.x - 5, y - 1, 2, 0, Math.PI * 2); g.arc(m.x + 7, y - 1, 2, 0, Math.PI * 2); g.fill();
}
function gift(b) {
  g.fillStyle = "#e0465a"; g.fillRect(b.x - 16, b.y - 16, 32, 28);
  g.fillStyle = "#ffd84a"; g.fillRect(b.x - 3, b.y - 16, 6, 28); g.fillRect(b.x - 16, b.y - 4, 32, 6);
  g.beginPath(); g.ellipse(b.x - 7, b.y - 19, 7, 4, 0.5, 0, Math.PI * 2); g.ellipse(b.x + 7, b.y - 19, 7, 4, -0.5, 0, Math.PI * 2); g.fill();
}
function gardener(p) {
  g.fillStyle = "rgba(0,0,0,.2)"; g.beginPath(); g.ellipse(p.x, p.y + 18, 16, 5, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#3b6fd1"; g.fillRect(p.x - 10, p.y - 4, 20, 22);
  g.fillStyle = "#f2c9a0"; g.beginPath(); g.arc(p.x, p.y - 14, 11, 0, Math.PI * 2); g.fill();
  g.fillStyle = "#d9b25c"; g.beginPath(); g.ellipse(p.x, p.y - 22, 18, 5, 0, 0, Math.PI * 2); g.fill(); g.fillRect(p.x - 9, p.y - 32, 18, 10);
  g.fillStyle = "#1b1b1b"; g.beginPath(); g.arc(p.x + p.face * 4, p.y - 14, 1.8, 0, Math.PI * 2); g.fill();
}
function draw() {
  requestAnimationFrame(draw);
  g.clearRect(0, 0, W, H);
  const grad = g.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, "#9fd8ff"); grad.addColorStop(0.2, "#bfe8ff"); grad.addColorStop(0.21, "#7cc46a"); grad.addColorStop(1, "#4f9a45");
  g.fillStyle = grad; g.fillRect(0, 0, W, H);
  if (!state) { g.fillStyle = "#fff"; g.font = "bold 28px system-ui"; g.fillText("Connecting to the garden…", 40, 60); return; }
  const t = state.t + (performance.now() % 50);
  const now = Date.now();
  for (const f of state.flowers) flower(f);
  for (const b of state.gifts) gift(b);
  const things = [...state.slimes.map((m) => ({ y: m.y, d: () => slime(m, t) })), { y: state.player.y, d: () => gardener(state.player) }];
  things.sort((a, b) => a.y - b.y).forEach((x) => x.d());
  if (state.rainUntil > now) {
    g.fillStyle = "rgba(40,60,90,.18)"; g.fillRect(0, 0, W, H);
    g.strokeStyle = "rgba(220,235,255,.65)"; g.lineWidth = 1.5; g.beginPath();
    for (const d of drops) { d.y = (d.y + d.s) % H; d.x = (d.x + 1.5) % W; g.moveTo(d.x, d.y); g.lineTo(d.x - 3, d.y - 12); }
    g.stroke();
  }
  if (state.nightUntil > now) {
    g.fillStyle = "rgba(8,12,40,.6)"; g.fillRect(0, 0, W, H);
    for (const f of flies) { const a = 0.4 + 0.6 * Math.abs(Math.sin(now / 400 + f.p)); g.fillStyle = "rgba(255,240,120," + a + ")"; g.beginPath(); g.arc(f.x + Math.sin(now / 900 + f.p) * 20, f.y + Math.cos(now / 700 + f.p) * 12, 3, 0, Math.PI * 2); g.fill(); }
  }
  const score = "🌼 " + state.score, link = state.overlays ? "Crowdcue connected" : "Waiting for Crowdcue…";
  g.font = "bold 24px system-ui"; const sw = g.measureText(score).width;
  g.font = "14px system-ui"; const lw = g.measureText(link).width;
  g.fillStyle = "rgba(16,20,15,.7)"; g.fillRect(16, 14, 14 + sw + 18 + lw + 16, 44);
  g.fillStyle = "#fff"; g.font = "bold 24px system-ui"; g.fillText(score, 30, 45);
  g.font = "14px system-ui"; g.fillStyle = "#cfe8c8"; g.fillText(link, 30 + sw + 18, 42);
  if (state.banner) {
    g.font = "bold 26px system-ui"; const w = g.measureText(state.banner.text).width + 40;
    g.fillStyle = "rgba(16,20,15,.78)"; g.fillRect(W / 2 - w / 2, 70, w, 46);
    g.fillStyle = "#fff"; g.textAlign = "center"; g.fillText(state.banner.text, W / 2, 102); g.textAlign = "left";
  }
  if (state.paused) { g.fillStyle = "rgba(0,0,0,.45)"; g.fillRect(0, 0, W, H); g.fillStyle = "#fff"; g.font = "bold 40px system-ui"; g.textAlign = "center"; g.fillText("Paused · press P", W / 2, H / 2); g.textAlign = "left"; }
}
draw();
</script>
</body>
</html>
`;
