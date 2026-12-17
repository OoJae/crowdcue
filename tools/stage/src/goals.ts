/**
 * Keeps a goal running on the stage: when none is open and the last one ended `gapMs` ago, it starts
 * the next, through the agent's goal controls. It holds the OBS dock's key, which can start, close
 * and cancel goals but can't cash out, change effects or read the overlay's token.
 */
import type { GoalView } from "@crowdcue/protocol";

export interface GoalLoopOptions {
  agentUrl: string;
  /** The dock key (or the control token). */
  key: string;
  spec: Record<string, unknown>;
  gapMs: number;
  everyMs?: number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  fetch?: typeof fetch;
}

export function goalLoop(o: GoalLoopOptions): { tick: () => Promise<"open" | "waiting" | "started" | "refused" | "failed">; stop: () => void } {
  const now = o.now ?? Date.now;
  const f = o.fetch ?? fetch;
  const base = o.agentUrl.replace(/\/$/, "");
  const log = o.log ?? (() => undefined);
  let lastEnded = 0;
  let lastRefusal = "";
  const tick = async () => {
    try {
      const goals = (await (await f(`${base}/goals`)).json()) as GoalView[];
      if (goals.some((g) => g.phase !== "ended")) return "open" as const;
      for (const g of goals) lastEnded = Math.max(lastEnded, g.closedAt ?? g.endsAt);
      if (now() - lastEnded < o.gapMs) return "waiting" as const;
      const r = await f(`${base}/goals`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${o.key}` }, body: JSON.stringify(o.spec) });
      if (r.status === 201) {
        const g = (await r.json()) as GoalView;
        lastRefusal = "";
        log("goal started", { id: g.id, title: g.title, endsAt: new Date(g.endsAt).toISOString() });
        return "started" as const;
      }
      const why = `${r.status} ${await r.text()}`;
      // Say it once, not every tick (the stream may stay ended for hours).
      if (why !== lastRefusal) log("goal refused", { why });
      lastRefusal = why;
      return "refused" as const;
    } catch (e) {
      log("goal check failed", { error: e instanceof Error ? e.message : String(e) });
      return "failed" as const;
    }
  };
  const timer = setInterval(() => void tick(), o.everyMs ?? 30_000);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
