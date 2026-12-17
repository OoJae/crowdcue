import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "./log.js";

/** Days of daily totals kept. */
const KEEP_DAYS = 30;

export interface TallyDay {
  /** UTC date, YYYY-MM-DD. */
  date: string;
  counts: Record<string, number>;
}

export interface TallyView {
  /** When counting began (the first start with this file). */
  since: number;
  totals: Record<string, number>;
  /** Oldest first, at most KEEP_DAYS. */
  days: TallyDay[];
}

interface TallyFile {
  since: number;
  totals: Record<string, number>;
  days: TallyDay[];
}

/**
 * Running totals that outlive a restart, for the public status page. The relay's own counters
 * (taps fired, free taps, channels accepted…) start from zero at each start. `sample` is handed
 * their current values every so often and adds what each grew by since the last sample. A value
 * lower than last time means the counter started again from zero, so all of it is new.
 *
 * At most one interval's growth is lost if the process dies between a sample and the write.
 */
export class Tally {
  private data: TallyFile;
  private last: Record<string, number> = {};
  private dirty = false;

  constructor(
    private readonly file: string | null,
    private readonly now: () => number = Date.now,
    private readonly log?: Logger,
  ) {
    this.data = this.load() ?? { since: now(), totals: {}, days: [] };
  }

  private load(): TallyFile | null {
    if (!this.file || !existsSync(this.file)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<TallyFile>;
      if (typeof raw.since !== "number" || typeof raw.totals !== "object" || !Array.isArray(raw.days)) throw new Error("not a tally file");
      return { since: raw.since, totals: { ...raw.totals }, days: raw.days.filter((d) => typeof d?.date === "string" && typeof d.counts === "object") };
    } catch (e) {
      this.log?.error("couldn't read the totals file; starting it again", { file: this.file, error: e });
      return null;
    }
  }

  /** Adds what each counter grew by since the last call. */
  sample(current: Record<string, number>): void {
    const date = new Date(this.now()).toISOString().slice(0, 10);
    for (const [key, value] of Object.entries(current)) {
      if (!Number.isFinite(value) || value < 0) continue;
      const before = this.last[key] ?? 0;
      const grew = value >= before ? value - before : value;
      this.last[key] = value;
      if (grew === 0) continue;
      this.data.totals[key] = (this.data.totals[key] ?? 0) + grew;
      let day = this.data.days.at(-1);
      if (day?.date !== date) {
        day = { date, counts: {} };
        this.data.days.push(day);
        if (this.data.days.length > KEEP_DAYS) this.data.days.splice(0, this.data.days.length - KEEP_DAYS);
      }
      day.counts[key] = (day.counts[key] ?? 0) + grew;
      this.dirty = true;
    }
    if (this.dirty) this.flush();
  }

  view(): TallyView {
    return { since: this.data.since, totals: { ...this.data.totals }, days: this.data.days.map((d) => ({ date: d.date, counts: { ...d.counts } })) };
  }

  /** Writes if anything changed since the last write. */
  flush(): void {
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeSync(fd, JSON.stringify(this.data));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file);
    } catch (e) {
      this.dirty = true;
      this.log?.error("couldn't write the totals file", { file: this.file, error: e });
    }
  }
}
