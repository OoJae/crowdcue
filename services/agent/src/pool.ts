import { CROWDCUE, invoiceExpiresAt, invoiceTerminal, toHex, type Hex } from "@crowdcue/fiber-rpc";
import type { AgentToRelay, ChatPlatform, Effect, PooledInvoice } from "@crowdcue/protocol";
import type { AgentConfig } from "./config.js";
import { currencyFor } from "./config.js";
import type { Logger } from "./log.js";
import type { FnnPort } from "./ports.js";
import { effectPreimage, newInvoiceId, sha256Hash } from "./preimage.js";
import type { TapStore } from "./taps.js";

/** Unpaid invoices one effect may have out at once (pooled + handed). A flood of taps that never pay stops here. */
const MAX_OUTSTANDING_PER_EFFECT = 200;
/** A handed invoice is forgotten this long after fnn stops accepting it. */
const EXPIRY_GRACE_MS = 30_000;

/**
 * Keeps a few unused hold invoices per effect waiting at the relay, so a tap gets its invoice
 * without a round trip to the streamer's node.
 *
 * An invoice is payable for 600 s. Pooled ones are replaced at `refreshAfterMs` so a viewer always
 * gets one with minutes left.
 */
export class InvoicePool {
  private effects: Map<string, Effect>;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly d: {
      fnn: FnnPort;
      taps: TapStore;
      seed: Uint8Array;
      config: Pick<AgentConfig, "effects" | "pool" | "network" | "asset">;
      log: Logger;
      /** Sends to the relay; a no-op while the link is down (everything is re-sent on reconnect). */
      send: (m: AgentToRelay) => void;
      now?: () => number;
    },
  ) {
    this.effects = new Map(d.config.effects.map((e) => [e.id, e]));
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** Runs pool work one step at a time, so two triggers never issue the same top-up twice. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private fresh(effectId: string) {
    const cutoff = this.now() - this.d.config.pool.refreshAfterMs;
    return this.d.taps.inState("pooled").filter((t) => t.effectId === effectId && t.issuedAt > cutoff);
  }

  private outstanding(effectId: string): number {
    const now = this.now();
    return this.d.taps.inState("pooled", "handed").filter((t) => t.effectId === effectId && t.expiresAt > now).length;
  }

  private async issue(effect: Effect, count: number): Promise<PooledInvoice[]> {
    const room = MAX_OUTSTANDING_PER_EFFECT - this.outstanding(effect.id);
    const n = Math.min(count, room);
    if (n <= 0) {
      this.d.log.warn("pool: too many unpaid invoices out, not issuing", { effectId: effect.id, wanted: count });
      return [];
    }
    const asset = this.d.config.asset;
    const made = await Promise.all(
      Array.from({ length: n }, async (): Promise<PooledInvoice | null> => {
        const id = newInvoiceId();
        const hash = sha256Hash(effectPreimage(this.d.seed, id));
        try {
          const r = await this.d.fnn.newInvoice({
            amount: toHex(BigInt(effect.price)),
            currency: currencyFor(this.d.config.network),
            description: `Crowdcue: ${effect.name}`,
            payment_hash: hash,
            hash_algorithm: "sha256",
            expiry: CROWDCUE.EFFECT_INVOICE_EXPIRY_S,
            final_expiry_delta: CROWDCUE.EFFECT_FINAL_EXPIRY_DELTA,
            allow_trampoline_routing: true,
            ...(asset.kind === "udt" ? { udt_type_script: asset.script as never } : {}),
          });
          const expiresAt = invoiceExpiresAt(r.invoice);
          this.d.taps.issue({ hash, id, effectId: effect.id, expiresAt, price: effect.price });
          return { hash, invoice: r.invoice_address, expiresAt, amount: effect.price };
        } catch (e) {
          this.d.log.error("pool: new_invoice failed", { effectId: effect.id, error: e });
          return null;
        }
      }),
    );
    return made.filter((x): x is PooledInvoice => x !== null);
  }

  private revoke(hashes: Hex[]): void {
    for (let i = 0; i < hashes.length; i += 500) this.d.send({ type: "revoke", hashes: hashes.slice(i, i + 500) });
  }

  private async cancelQuietly(hash: Hex): Promise<void> {
    try {
      await this.d.fnn.cancelInvoice(hash);
    } catch (e) {
      if (!invoiceTerminal(e)) this.d.log.warn("pool: cancel_invoice failed", { hash, error: e });
    }
  }

  /** Tops every effect up to `perEffect` fresh pooled invoices and sends the new ones. */
  fill(): Promise<void> {
    return this.serial(async () => {
      for (const effect of this.effects.values()) {
        const missing = this.d.config.pool.perEffect - this.fresh(effect.id).length;
        if (missing <= 0) continue;
        const items = await this.issue(effect, missing);
        if (items.length) this.d.send({ type: "invoices", effectId: effect.id, items });
      }
    });
  }

  /** The relay ran out for one effect. */
  need(effectId: string, count: number): Promise<void> {
    return this.serial(async () => {
      const effect = this.effects.get(effectId);
      if (!effect) return;
      const items = await this.issue(effect, count);
      if (items.length) this.d.send({ type: "invoices", effectId, items });
    });
  }

  /** The relay gave an invoice to a viewer (with their message or song, for an effect that takes one). Replace it. */
  handed(hash: Hex, viewer: string, viewerName?: string, message?: string, trackId?: string, namePlatform?: ChatPlatform): void {
    if (this.d.taps.get(hash)?.state === "pooled") this.d.taps.move(hash, "handed", { viewer, ...(viewerName ? { viewerName, ...(namePlatform ? { viewerPlatform: namePlatform } : {}) } : {}), ...(message ? { message } : {}), ...(trackId ? { trackId } : {}) });
    void this.fill();
  }

  /** The viewer gave up before paying. Cancel the invoice so a late payment can't fire anything. */
  abandoned(hash: Hex): Promise<void> {
    return this.serial(async () => {
      const state = this.d.taps.get(hash)?.state;
      if (state !== "pooled" && state !== "handed") return; // paid already: the engine owns it
      this.d.taps.move(hash, "dropped");
      await this.cancelQuietly(hash);
    }).then(() => this.fill());
  }

  /**
   * The relay link came up: it has nothing of ours, so send every fresh pooled invoice again, then
   * top up. After a relay restart the relay may have handed out invoices we still count as pooled
   * (its `handed` message can be lost), so those are cancelled instead of sent again.
   */
  relayConnected(relayRestarted = false): Promise<void> {
    if (relayRestarted) return this.flushPooled().then(() => this.fill());
    void this.serial(async () => {
      for (const effect of this.effects.values()) {
        const fresh = this.fresh(effect.id);
        if (!fresh.length) continue;
        // The encoded invoice isn't kept, only its hash; ask fnn for it again.
        const items: PooledInvoice[] = [];
        for (const t of fresh) {
          try {
            const r = await this.d.fnn.getInvoice(t.hash);
            if (r.status === "Open") items.push({ hash: t.hash, invoice: r.invoice_address, expiresAt: t.expiresAt, amount: t.price ?? effect.price });
          } catch (e) {
            this.d.log.warn("pool: get_invoice failed for a pooled invoice", { hash: t.hash, error: e });
          }
        }
        if (items.length) this.d.send({ type: "invoices", effectId: effect.id, items });
      }
    });
    return this.fill();
  }

  /**
   * Housekeeping, every 30 s:
   *  - pooled invoices past `refreshAfterMs` are revoked at the relay, cancelled and replaced;
   *  - handed invoices nobody paid are forgotten once fnn has stopped accepting them.
   */
  rotate(): Promise<void> {
    void this.serial(async () => {
      const now = this.now();
      const stale = this.d.taps.inState("pooled").filter((t) => t.issuedAt <= now - this.d.config.pool.refreshAfterMs);
      if (stale.length) {
        this.revoke(stale.map((t) => t.hash));
        for (const t of stale) {
          // Another step may have moved it (a payment can arrive for a pooled invoice).
          if (this.d.taps.get(t.hash)?.state !== "pooled") continue;
          this.d.taps.move(t.hash, "dropped");
          await this.cancelQuietly(t.hash);
        }
      }
      for (const t of this.d.taps.inState("handed")) if (t.expiresAt + EXPIRY_GRACE_MS < now) this.d.taps.move(t.hash, "dropped");
    });
    return this.fill();
  }

  /**
   * At start: the relay's copy of the old pool is gone or untrusted, so cancel every invoice that
   * was pooled and never handed out. Handed ones stay valid; a viewer may be about to pay.
   */
  flushPooled(): Promise<void> {
    return this.serial(async () => {
      const pooled = this.d.taps.inState("pooled");
      this.revoke(pooled.map((t) => t.hash));
      for (const t of pooled) {
        this.d.taps.move(t.hash, "dropped");
        await this.cancelQuietly(t.hash);
      }
    });
  }

  /**
   * The streamer edited their effects. Pooled invoices for an effect that is gone, renamed or
   * repriced are revoked at the relay and cancelled; handed ones stay payable, at the price the
   * viewer was shown. Then every effect is topped up. Tell the relay the new list first.
   */
  setEffects(effects: Effect[]): Promise<void> {
    const before = this.effects;
    this.effects = new Map(effects.map((e) => [e.id, e]));
    const stale = new Set(
      [...before.values()]
        .filter((e) => {
          const now = this.effects.get(e.id);
          return !now || now.price !== e.price || now.name !== e.name;
        })
        .map((e) => e.id),
    );
    return this.serial(async () => {
      const pooled = this.d.taps.inState("pooled").filter((t) => stale.has(t.effectId));
      this.revoke(pooled.map((t) => t.hash));
      for (const t of pooled) {
        if (this.d.taps.get(t.hash)?.state !== "pooled") continue;
        this.d.taps.move(t.hash, "dropped");
        await this.cancelQuietly(t.hash);
      }
    }).then(() => this.fill());
  }

  /** Resolves when queued pool work is done (tests, shutdown). */
  idle(): Promise<void> {
    return this.serial(async () => undefined);
  }
}
