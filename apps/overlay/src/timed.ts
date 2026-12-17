/**
 * Changes an effect makes for a while (an expression, a filter, a scene), and how to undo them.
 *
 * Each change has a key: what it changes. A second effect on the same key while the first is on
 * extends it to whichever ends later, and it is undone once.
 *
 * An undo that can't reach the app (VTube Studio or OBS is gone) is kept and run when the app is
 * back. With a store, changes that are on or waiting are also written down, so a page that is
 * reloaded, or an OBS that restarts with the browser source in it, still undoes them: OBS saves
 * a filter's or a source's state in the scene collection, so an undo that never runs leaves it on
 * for good.
 */
export interface UndoStore {
  get(): string | null;
  set(value: string | null): void;
}

/** Resolves true once the change is undone, or there is nothing left to undo; false if the app couldn't be reached. */
export type Undo = () => Promise<boolean>;

interface On<D> {
  until: number;
  timer: ReturnType<typeof setTimeout>;
  undo: Undo;
  d?: D;
}

export class TimedChanges<D = unknown> {
  private readonly on = new Map<string, On<D>>();
  private readonly later = new Map<string, { undo: Undo; d?: D }>();
  /** Left by an earlier page: what to undo, and until when it was meant to stay on. */
  private readonly restored = new Map<string, { d: D; until: number }>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private runningLate = false;

  constructor(
    private readonly o: {
      store?: UndoStore;
      /** Turns a written-down change back into its undo. */
      revive?: (d: D) => Undo;
      now?: () => number;
      /** How long to wait before trying a failed undo again (it is also tried when the app is back). */
      retryMs?: number;
    } = {},
  ) {
    const raw = this.read();
    for (const [key, v] of Object.entries(raw)) this.restored.set(key, v);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private read(): Record<string, { d: D; until: number }> {
    if (!this.o.store || !this.o.revive) return {};
    try {
      const parsed = JSON.parse(this.o.store.get() ?? "{}") as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, { d: D; until: number }>) : {};
    } catch {
      return {};
    }
  }

  private persist(): void {
    if (!this.o.store || !this.o.revive) return;
    const out: Record<string, { d: D; until: number }> = {};
    for (const [key, v] of this.restored) out[key] = v;
    for (const [key, v] of this.later) if (v.d !== undefined) out[key] = { d: v.d, until: 0 };
    for (const [key, v] of this.on) if (v.d !== undefined) out[key] = { d: v.d, until: v.until };
    try {
      this.o.store.set(Object.keys(out).length ? JSON.stringify(out) : null);
    } catch {
      // No storage: the change is still undone while this page lives.
    }
  }

  /** What was written down for a change that is on, waiting, or left by an earlier page. */
  data(key: string): D | undefined {
    return this.on.get(key)?.d ?? this.later.get(key)?.d ?? this.restored.get(key)?.d;
  }

  private retrySoon(): void {
    if (this.retryTimer || (!this.later.size && !this.restored.size)) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.runLate();
    }, this.o.retryMs ?? 5000);
  }

  /** The change is on now (an effect is holding it). */
  running(key: string): boolean {
    return this.on.has(key);
  }

  /** The change is on, or was and still waits to be undone. */
  has(key: string): boolean {
    return this.on.has(key) || this.later.has(key) || this.restored.has(key);
  }

  /** When a change that is on ends. */
  until(key: string): number | undefined {
    return this.on.get(key)?.until;
  }

  /**
   * Keeps a change on until `ms` from now (later if it already runs longer), then undoes it. `d`
   * lets a reloaded page undo it. `replace` swaps in this undo even when the running change ends
   * later (the end stays the later one): for a change whose undo depends on what was done last.
   */
  hold(key: string, ms: number, undo: Undo, d?: D, opts: { replace?: boolean } = {}): void {
    const running = this.on.get(key);
    const until = Math.max(this.now() + ms, opts.replace && running ? running.until : 0);
    if (running && running.until >= until && !opts.replace) return;
    if (running) clearTimeout(running.timer);
    this.later.delete(key);
    this.restored.delete(key);
    const timer = setTimeout(() => {
      this.on.delete(key);
      void undo().then((done) => {
        if (!done) this.later.set(key, { undo, ...(d !== undefined ? { d } : {}) });
        this.persist();
        this.retrySoon();
      });
    }, until - this.now());
    this.on.set(key, { until, timer, undo, ...(d !== undefined ? { d } : {}) });
    this.persist();
  }

  /** The app is back: run the undos that couldn't reach it, and those an earlier page left behind. */
  async runLate(): Promise<void> {
    if (this.runningLate) return;
    this.runningLate = true;
    try {
      for (const [key, r] of [...this.restored]) {
        this.restored.delete(key);
        if (this.on.has(key) || !this.o.revive) continue;
        const undo = this.o.revive(r.d);
        const left = r.until - this.now();
        if (left > 0) this.hold(key, left, undo, r.d);
        else if (!(await undo())) this.later.set(key, { undo, d: r.d });
      }
      for (const [key, v] of [...this.later]) {
        if (this.on.has(key)) continue;
        if (await v.undo()) this.later.delete(key);
      }
    } finally {
      this.runningLate = false;
    }
    this.persist();
    this.retrySoon();
  }

  /** Stops the timers (the client is stopping). What is written down stays, for the next page. */
  clear(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const v of this.on.values()) clearTimeout(v.timer);
    for (const [key, v] of this.on) if (v.d !== undefined) this.restored.set(key, { d: v.d, until: v.until });
    for (const [key, v] of this.later) if (v.d !== undefined) this.restored.set(key, { d: v.d, until: 0 });
    this.on.clear();
    this.later.clear();
    this.persist();
  }
}
