import { heldTlcs, type Hex } from "@crowdcue/fiber-rpc";
import WebSocket from "ws";
import type { Logger } from "./log.js";
import type { FnnPort } from "./ports.js";
import { discard } from "./sockets.js";

/**
 * Tells the engine when money for a hold invoice is held on S. Two sources (spike 10):
 *
 *  push   `subscribe_store_changes` on fnn's RPC WebSocket. About 15 ms, but fnn replays nothing:
 *         events during a reconnect are lost (36 of 200 in the spike).
 *  sweep  every 2 s, one `list_channels`: every inbound TLC that is fully committed is checked
 *         with `get_invoice`. This is the guarantee. It also runs right after each (re)subscribe.
 *
 * Both call `onReceived`; the engine ignores repeats.
 */
export class Watcher {
  private ws: WebSocket | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = true;
  private sweeping = false;
  /** Hashes already reported, so a held tap isn't re-checked every sweep while it fires. */
  private reported = new Set<Hex>();
  readonly stats = { pushEvents: 0, sweeps: 0, foundBySweep: 0, subscribes: 0, sweepErrors: 0 };

  constructor(
    private readonly d: {
      fnn: FnnPort;
      /** fnn's RPC WebSocket, or false for sweep only. */
      wsUrl: string | false;
      onReceived: (hash: Hex) => void;
      log: Logger;
      sweepMs?: number;
    },
  ) {}

  start(): void {
    this.stopped = false;
    this.sweepTimer = setInterval(() => void this.sweep(), this.d.sweepMs ?? 2000);
    if (this.d.wsUrl) this.subscribe();
    void this.sweep();
  }

  stop(): void {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    discard(this.ws, "terminate");
    this.ws = null;
  }

  get pushConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private subscribe(): void {
    if (this.stopped || !this.d.wsUrl) return;
    const ws = new WebSocket(this.d.wsUrl);
    this.ws = ws;
    ws.on("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "subscribe_store_changes", params: [] })));
    ws.on("message", (data) => {
      let msg: any;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error) {
          this.d.log.warn("watcher: subscribe_store_changes refused; running on the sweep alone", { error: msg.error?.message });
          return;
        }
        this.attempt = 0;
        this.stats.subscribes++;
        // Anything that became Received while we weren't subscribed was not replayed.
        void this.sweep();
        return;
      }
      const put = msg.params?.result?.PutCkbInvoiceStatus;
      if (put?.invoice_status === "Received" && typeof put.payment_hash === "string") {
        this.stats.pushEvents++;
        this.report(put.payment_hash as Hex);
      }
    });
    ws.on("error", () => undefined); // "close" follows
    ws.on("close", () => {
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      const waitMs = Math.min(5000, 250 * 2 ** Math.min(this.attempt++, 5));
      this.reconnectTimer = setTimeout(() => this.subscribe(), waitMs);
    });
  }

  private report(hash: Hex): void {
    this.reported.add(hash);
    this.d.onReceived(hash);
  }

  /** One pass over S's channels. Safe to call at any time; overlapping calls are skipped. */
  async sweep(): Promise<void> {
    if (this.sweeping || this.stopped) return;
    this.sweeping = true;
    try {
      const held = new Set<Hex>();
      for (const c of await this.d.fnn.listChannels()) for (const t of heldTlcs(c)) if ("Inbound" in t.status) held.add(t.payment_hash);
      this.stats.sweeps++;
      for (const hash of held) {
        if (this.reported.has(hash)) continue;
        try {
          const inv = await this.d.fnn.getInvoice(hash);
          if (inv.status !== "Received") continue; // TLC committed, invoice not yet marked: next sweep
          this.stats.foundBySweep++;
          this.report(hash);
        } catch {
          this.reported.add(hash); // a TLC for no invoice of ours; fnn fails it by itself
        }
      }
      // Forget hashes whose TLC is gone, so the set stays the size of what's in flight.
      for (const hash of this.reported) if (!held.has(hash)) this.reported.delete(hash);
    } catch (e) {
      this.stats.sweepErrors++;
      this.d.log.warn("watcher: sweep failed", { error: e });
    } finally {
      this.sweeping = false;
    }
  }
}
