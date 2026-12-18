/**
 * The home page: the hub's live data (streamers, the stage, which chain) and, where the device can
 * draw it, the 3D Cue Key. Without WebGL or with reduced motion the page keeps its poster and the
 * five cues stacked as cards.
 */
import type Lenis from "lenis";
import type { FrameFn } from "./main.js";

interface StreamerRow {
  slug: string;
  name?: string | null;
  online: boolean;
  paused: string | null;
}
interface Status {
  chain?: string;
  streamers?: StreamerRow[];
  stage?: { url: string; slug: string } | null;
}

// The pay page's own wording for why a streamer isn't taking taps (PAUSE_COPY in @crowdcue/protocol,
// kept short here so this page doesn't pull the protocol's validators in).
const PAUSED: Record<string, string> = {
  agent_offline: "Offline",
  no_overlay: "Overlay offline",
  off_air: "Overlay not on air",
  vts_unavailable: "Avatar app not ready",
  obs_unavailable: "OBS not ready",
  effects_unavailable: "Effects unavailable",
  draining: "Stream ending",
  ended: "Stream ended",
  starting: "Getting ready",
};
const rank = (r: StreamerRow) => (r.online && r.paused === null ? 0 : r.online && r.paused !== "ended" ? 1 : 2);
const stateOf = (r: StreamerRow) => (!r.online ? "Offline" : r.paused === null ? "Live" : (PAUSED[r.paused] ?? "Paused"));

function renderStreamers(list: HTMLElement, rows: StreamerRow[]): void {
  list.replaceChildren();
  if (!rows.length) {
    const li = document.createElement("li");
    li.className = "streamer-empty";
    li.textContent = "None yet. A streamer's own link opens their page.";
    list.append(li);
    return;
  }
  for (const r of [...rows].sort((a, b) => rank(a) - rank(b) || (a.name ?? a.slug).localeCompare(b.name ?? b.slug))) {
    const li = document.createElement("li");
    li.dataset.slug = r.slug;
    const a = document.createElement("a");
    a.href = `/s/${encodeURIComponent(r.slug)}`;
    a.textContent = r.name ?? r.slug;
    const s = document.createElement("span");
    s.className = "streamer-state";
    if (rank(r) === 0) s.dataset.live = "";
    s.textContent = stateOf(r);
    li.append(a, s);
    list.append(li);
  }
}

function applyStatus(j: Status): void {
  const list = document.querySelector<HTMLElement>("[data-list=streamers]");
  if (list && Array.isArray(j.streamers)) renderStreamers(list, j.streamers);

  const stage = j.stage && /^https:\/\//.test(j.stage.url) ? j.stage : null;
  if (stage) {
    for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("[data-stage-link]"))) a.href = stage.url;
    for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("[data-stage-pay]"))) a.href = `/s/${encodeURIComponent(stage.slug)}`;
  } else {
    // This hub has no stage (a mainnet hub, or a local one): point at its streamers instead.
    for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("[data-stage-link]"))) {
      a.href = "#try";
      if (a.closest("[data-stage-actions]")) a.hidden = true;
    }
    const pay = document.querySelector<HTMLAnchorElement>("[data-stage-pay]");
    if (pay) pay.hidden = true;
    const copy = document.querySelector<HTMLElement>("[data-stage-copy]");
    if (copy) copy.textContent = "Pick a streamer below and open their pay page. A tap is held until their stream shows the effect, and released if it doesn't.";
  }

  const chain = document.querySelector<HTMLElement>("[data-chain]");
  if (chain && j.chain) chain.textContent = j.chain === "testnet" ? "CKB testnet · test CKB has no value" : `CKB ${j.chain} · real CKB`;
}

function load(): void {
  fetch("/api/status", { cache: "no-store" })
    .then((r) => (r.ok ? (r.json() as Promise<Status>) : null))
    .then((j) => j && applyStatus(j))
    .catch(() => undefined);
}

function webgl(): boolean {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") ?? c.getContext("webgl"));
  } catch {
    return false;
  }
}

export function home({ frames, reduced }: { lenis: Lenis | null; frames: Set<FrameFn>; reduced: boolean }): void {
  load();
  let timer = setInterval(load, 15_000);
  document.addEventListener("visibilitychange", () => {
    clearInterval(timer);
    if (!document.hidden) {
      load();
      timer = setInterval(load, 15_000);
    }
  });

  const canvas = document.querySelector<HTMLCanvasElement>(".stage-canvas");
  const save = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
  if (!canvas || reduced || save || !webgl()) return;
  const start = () =>
    import("./scene.js")
      .then((m) => m.mountScene({ canvas, frames }))
      .catch((e: unknown) => console.warn("3D stage unavailable", e));
  // After first paint and the hero's entrance, so the headline never waits on three.js.
  if ("requestIdleCallback" in window) requestIdleCallback(() => void start(), { timeout: 900 });
  else setTimeout(() => void start(), 300);
}
