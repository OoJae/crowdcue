/**
 * The proxy's log of calls, one JSON object per line in `calls.jsonl`, and how far W has them, in
 * `forwarded.json`.
 *
 * A call is answered only once its line is on disk (datasync), so a call the browser saw succeed
 * can't be lost by a proxy crash. Lines are passed on to W in order; after a restart the proxy
 * starts again from the line after the last one W confirmed. Passing a few lines twice is safe:
 * W ends in the same state, because the calls after them are passed again too, in the same order.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";

export const FORWARDED_METHODS = ["create_watch_channel", "update_revocation", "update_local_settlement", "update_pending_remote_settlement", "create_preimage", "remove_preimage"] as const;
export type ForwardedMethod = (typeof FORWARDED_METHODS)[number];

export interface Entry {
  seq: number;
  /** ms since the epoch, when the proxy took the call. */
  at: number;
  /** The node key of the viewer whose URL the call came through. */
  viewer: string;
  /**
   * The lock args (0x + 20 bytes) in that URL, which the relay vouched for: the viewer's own CKB
   * lock, where the sweep returns this channel's money if it is force-closed.
   */
  payTo: string;
  method: ForwardedMethod;
  params: Record<string, unknown>;
}

export class Journal {
  private constructor(
    private readonly dir: string,
    private readonly fh: FileHandle,
    private seq: number,
    /** The last seq W confirmed. */
    public forwarded: number,
  ) {}

  /** Opens (or makes) the log. Returns it and every line in it, oldest first. */
  static async open(dir: string): Promise<{ journal: Journal; entries: Entry[] }> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "calls.jsonl");
    const entries: Entry[] = [];
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line) as Entry);
        } catch {
          // A line cut short by a crash was never answered, so the browser didn't count on it.
        }
      }
    }
    const cursor = join(dir, "forwarded.json");
    const forwarded = existsSync(cursor) ? (JSON.parse(readFileSync(cursor, "utf8")) as { seq: number }).seq : 0;
    const fh = await open(path, "a", 0o600);
    return { journal: new Journal(dir, fh, entries.at(-1)?.seq ?? 0, forwarded), entries };
  }

  private tail: Promise<unknown> = Promise.resolve();

  /** Writes one call down. Resolves once it is on disk; calls are written in the order they were given. */
  append(e: Omit<Entry, "seq">): Promise<Entry> {
    const entry: Entry = { seq: ++this.seq, ...e };
    const done = this.tail.then(async () => {
      await this.fh.appendFile(`${JSON.stringify(entry)}\n`);
      await this.fh.datasync();
      return entry;
    });
    this.tail = done.catch(() => undefined);
    return done;
  }

  /** Records that W has every call up to `seq`. Written atomically; a crash at worst repeats a few calls. */
  saveForwarded(seq: number): void {
    if (seq <= this.forwarded) return;
    this.forwarded = seq;
    const tmp = join(this.dir, "forwarded.json.tmp");
    writeFileSync(tmp, JSON.stringify({ seq }), { mode: 0o600 });
    renameSync(tmp, join(this.dir, "forwarded.json"));
  }

  async close(): Promise<void> {
    await this.tail;
    await this.fh.close();
  }
}
