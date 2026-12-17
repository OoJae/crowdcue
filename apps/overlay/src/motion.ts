/**
 * Moving the model through VTube Studio's tracking parameters (InjectParameterDataRequest).
 *
 * VTube Studio forgets an injected value it hasn't heard about for a second, so every running move
 * is sent again each MOTION_TICK_MS. All moves go out together, one request per mode, because a
 * plugin's later value for a parameter replaces its earlier one: in `add` mode the moves on one
 * parameter are summed (two taps of a headbang swing twice as far), and in `set` mode the latest
 * move on a parameter wins. `set` values carry a weight that eases them in and out against face
 * tracking, so the model never jumps.
 */

export const MOTION_TICK_MS = 50;
/** How long `wave` and `hold` take to come in and to go out again. */
const EASE_MS = 150;

export interface Motion {
  moves: ReadonlyArray<{ id: string; value: number }>;
  mode: "add" | "set";
  shape: "wave" | "hold" | "fade";
  /** Swings a second, for `wave`. */
  hz: number;
  start: number;
  end: number;
}

export interface Injected {
  id: string;
  value: number;
  /** `set` mode only: 1 is the injected value, 0 is face tracking. */
  weight?: number;
}

const round = (v: number) => Math.round(v * 1000) / 1000 || 0;

/** How far in a motion is at `now`, 0 to 1: up from 0 and back down at the ends (`fade` starts at 1). */
function envelope(m: Motion, now: number): number {
  const t = now - m.start;
  const d = m.end - m.start;
  if (t < 0 || t >= d) return 0;
  if (m.shape === "fade") return 1 - t / d;
  return Math.max(0, Math.min(1, t / EASE_MS, (d - t) / EASE_MS));
}

/** The swing of a `wave` at `now`, -1 to 1; 1 for the other shapes. */
function swing(m: Motion, now: number): number {
  return m.shape === "wave" ? Math.sin((2 * Math.PI * m.hz * Math.max(0, now - m.start)) / 1000) : 1;
}

/**
 * One frame of every motion, and the motions still running. A motion that has ended is sent once
 * more at nothing (weight 0 in `set` mode), so the model is back at once, not a second later.
 */
export function motionFrame(motions: readonly Motion[], now: number): { add: Injected[]; set: Injected[]; live: Motion[] } {
  const add = new Map<string, number>();
  const set = new Map<string, Injected>();
  const live = motions.filter((m) => now < m.end);
  for (const m of motions) {
    if (now < m.end) continue;
    for (const mv of m.moves) {
      if (m.mode === "add") add.set(mv.id, add.get(mv.id) ?? 0);
      else if (!set.has(mv.id)) set.set(mv.id, { id: mv.id, value: mv.value, weight: 0 });
    }
  }
  for (const m of live) {
    const e = envelope(m, now);
    const s = swing(m, now);
    for (const mv of m.moves) {
      if (m.mode === "add") add.set(mv.id, (add.get(mv.id) ?? 0) + mv.value * s * e);
      else set.set(mv.id, { id: mv.id, value: round(mv.value * s), weight: round(e) });
    }
  }
  return { add: [...add].map(([id, value]) => ({ id, value: round(value) })), set: [...set.values()], live };
}
