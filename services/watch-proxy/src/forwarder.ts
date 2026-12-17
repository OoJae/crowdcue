/**
 * Passes logged calls on to W, one at a time and in order.
 *
 * W down (connection refused, a timeout, an HTTP error): the same call is tried again, waiting
 * `retryMs`, then twice as long each time up to `maxRetryMs`. Nothing behind it goes first, so W
 * never sees an older settlement after a newer one.
 *
 * W answers with a JSON-RPC error: W has looked at the call and refused it (a malformed key, a
 * wrong preimage). Trying again would get the same answer and hold up everyone behind it, so the
 * call is logged and passed over.
 */
import type { Logger } from "./log.js";
import type { Entry } from "./journal.js";

export class Refused extends Error {}

export interface ForwarderDeps {
  rpcUrl: string;
  retryMs: number;
  maxRetryMs: number;
  log: Logger;
  /** W has every call up to and including this one (or refused it). */
  onDone: (seq: number) => void;
  fetch?: typeof fetch;
}

export class Forwarder {
  private queue: Entry[] = [];
  private running = false;
  private stopped = false;
  private wake: (() => void) | null = null;
  upstream: "unknown" | "up" | "down" = "unknown";
  lastError: string | null = null;
  refused = 0;
  forwarded = 0;

  constructor(private readonly d: ForwarderDeps) {}

  get queued(): number {
    return this.queue.length;
  }

  push(...entries: Entry[]): void {
    this.queue.push(...entries);
    if (!this.running) void this.run();
  }

  /** Stops after the call in flight; what is left stays in the log for the next start. */
  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  private async run(): Promise<void> {
    this.running = true;
    let wait = this.d.retryMs;
    while (!this.stopped && this.queue.length) {
      const e = this.queue[0]!;
      try {
        await this.call(e);
        this.forwarded++;
        this.upstream = "up";
        this.lastError = null;
        wait = this.d.retryMs;
        this.queue.shift();
        this.d.onDone(e.seq);
      } catch (err) {
        if (err instanceof Refused) {
          this.refused++;
          this.upstream = "up";
          this.d.log.error("W refused a call; passing over it", { seq: e.seq, method: e.method, viewer: e.viewer, error: err.message });
          this.queue.shift();
          this.d.onDone(e.seq);
          continue;
        }
        const was = this.upstream;
        this.upstream = "down";
        this.lastError = err instanceof Error ? err.message : String(err);
        if (was !== "down") this.d.log.warn("W isn't answering; holding calls until it does", { seq: e.seq, queued: this.queue.length, error: this.lastError });
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, wait);
          this.wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        this.wake = null;
        wait = Math.min(wait * 2, this.d.maxRetryMs);
      }
    }
    this.running = false;
  }

  private async call(e: Entry): Promise<void> {
    const res = await (this.d.fetch ?? fetch)(this.d.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: e.seq, method: e.method, params: [e.params] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`W answered HTTP ${res.status}`);
    const body = (await res.json()) as { error?: { code?: number; message?: string } };
    if (body.error) {
      // fnn without the watchtower module says "Method not found": that is W set up wrong, not a bad call.
      if (body.error.code === -32601) throw new Error(`W has no ${e.method} (is the watchtower RPC module on?)`);
      throw new Refused(body.error.message ?? JSON.stringify(body.error));
    }
  }
}
