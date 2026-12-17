/**
 * Reads what a streamer's OBS has in its live scene, for the demo to make effects from: filters
 * that are off, sources that are hidden, and media sources that are shown.
 */
import { obsAuthentication } from "@crowdcue/overlay/obs";
import WebSocket from "ws";

export interface ObsSetup {
  version: string;
  scene: string;
  /** Filters that are off, on the live scene's sources or on the scene itself. */
  filters: Array<{ sourceName: string; filterName: string }>;
  /** Sources in the live scene that are hidden. */
  hidden: string[];
  /** Media sources (ffmpeg_source, vlc_source) shown in the live scene. */
  media: string[];
}

const MEDIA_KINDS = new Set(["ffmpeg_source", "vlc_source"]);

export async function readObsSetup(url: string, password: string | undefined, timeoutMs = 8000): Promise<ObsSetup> {
  const ws = new WebSocket(url);
  const pending = new Map<string, (r: { code: number; data: any }) => void>();
  let n = 0;
  let version = "";
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`OBS didn't answer on ${url} within ${timeoutMs / 1000} s. In OBS: Tools > WebSocket Server Settings > Enable WebSocket server.`)), timeoutMs);
    ws.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`Can't reach OBS on ${url} (${e.message}). In OBS: Tools > WebSocket Server Settings > Enable WebSocket server.`));
    });
    ws.on("close", (code) => {
      clearTimeout(timer);
      if (code === 4009) reject(new Error(password ? "OBS refused the password. Copy it from Tools > WebSocket Server Settings > Show Connect Info." : "OBS wants a password: pass --obs-password, or set OBS_PASSWORD, with the one in Tools > WebSocket Server Settings > Show Connect Info."));
      else reject(new Error(`OBS closed the connection (${code}).`));
    });
    ws.on("message", async (raw) => {
      const m = JSON.parse(String(raw)) as { op: number; d: any };
      if (m.op === 0) {
        version = String(m.d.obsStudioVersion ?? "");
        const a = m.d.authentication;
        const authentication = a && password ? await obsAuthentication(password, a.salt, a.challenge) : undefined;
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: 0, ...(authentication ? { authentication } : {}) } }));
      } else if (m.op === 2) {
        clearTimeout(timer);
        resolve();
      } else if (m.op === 7) pending.get(m.d.requestId)?.({ code: Number(m.d.requestStatus?.code ?? 0), data: m.d.responseData ?? {} });
    });
  });
  const request = (requestType: string, requestData?: unknown) =>
    new Promise<{ code: number; data: any }>((resolve) => {
      const requestId = `setup${++n}`;
      pending.set(requestId, resolve);
      ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } }));
    });
  try {
    await ready;
    const cur = await request("GetCurrentProgramScene");
    const scene = String(cur.data.sceneName ?? cur.data.currentProgramSceneName ?? "");
    const items = ((await request("GetSceneItemList", { sceneName: scene })).data.sceneItems ?? []) as Array<{ sourceName: string; sceneItemEnabled: boolean; inputKind?: string | null }>;
    const filters: ObsSetup["filters"] = [];
    for (const sourceName of [scene, ...new Set(items.map((i) => i.sourceName))]) {
      const r = await request("GetSourceFilterList", { sourceName });
      for (const f of (r.data.filters ?? []) as Array<{ filterName: string; filterEnabled: boolean }>) if (!f.filterEnabled) filters.push({ sourceName, filterName: f.filterName });
    }
    return {
      version,
      scene,
      filters,
      hidden: items.filter((i) => !i.sceneItemEnabled).map((i) => i.sourceName),
      media: items.filter((i) => i.sceneItemEnabled && MEDIA_KINDS.has(String(i.inputKind ?? ""))).map((i) => i.sourceName),
    };
  } finally {
    ws.removeAllListeners("close");
    ws.close();
  }
}
