import { FiberRpcError } from "@crowdcue/fiber-rpc";
import type { ApiError, TapGrant } from "@crowdcue/protocol";
import type { Viewer } from "./auth.js";
import type { RelayConfig } from "./config.js";
import type { HubPort } from "./hub.js";
import type { Logger } from "./log.js";
import type { StreamerSession } from "./session.js";
import type { RelayStore } from "./store.js";

type Refusal = { status: number; error: ApiError };

/** A tap's payment is watched for this long after its invoice stops being payable. */
const AFTER_EXPIRY_MS = 60_000;
/** How long the agent gets to report a release before the relay says the payment never arrived. */
const OUTCOME_GRACE_MS = 1500;
/** How long the hub's node may say it has no such payment, after a send it never answered, before the tap ends. */
const MISSING_GIVE_UP_MS = 30_000;

/**
 * Free taps. A new viewer's first taps are paid by the hub's own node, so an effect can fire
 * before the viewer has a channel. Nothing else about the tap changes: the streamer's node holds
 * the payment, the overlay answers, and the payment is settled only if the effect fired.
 *
 * A free tap is used up when it fires. One that didn't fire costs the operator nothing and the
 * viewer nothing, so it isn't counted. While a free tap is in flight it is set aside, which is what
 * stops a viewer from starting ten at once with one left.
 */
export class Sponsor {
  private readonly inFlight = new Map<string, number>();
  readonly counters = { started: 0, fired: 0, notFired: 0, sendFailed: 0 };

  constructor(
    private readonly d: {
      config: RelayConfig["sponsor"];
      store: RelayStore;
      rpc: Pick<HubPort, "sendPayment" | "getPayment">;
      log: Logger;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private sleep(ms: number): Promise<void> {
    return this.d.sleep ? this.d.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  /** What the pay page tells a newcomer, or undefined when free taps are off. */
  terms(): { perViewer: number; maxPrice: string } | undefined {
    const c = this.d.config;
    return c.enabled ? { perViewer: c.tapsPerViewer, maxPrice: c.maxPrice } : undefined;
  }

  /** Free taps this viewer can still start. */
  left(args: string): number {
    if (!this.d.config.enabled) return 0;
    const fired = this.d.store.viewer(args)?.sponsoredFired ?? 0;
    return Math.max(0, this.d.config.tapsPerViewer - fired - (this.inFlight.get(args) ?? 0));
  }

  /** Why this viewer can't have a free tap at this price right now, or null. */
  refusal(viewer: Viewer, ip: string, price: bigint): Refusal | null {
    const c = this.d.config;
    if (!c.enabled) return { status: 404, error: { error: "not_found", message: "this relay doesn't pay for taps" } };
    if (price > BigInt(c.maxPrice)) return { status: 403, error: { error: "too_expensive" } };
    if (this.left(viewer.args) <= 0) return { status: 403, error: { error: "no_free_taps" } };
    const day = this.d.store.day();
    if (day.sponsored >= c.perDay || (day.ips[ip]?.s ?? 0) >= c.perIpPerDay) return { status: 429, error: { error: "sponsor_limit" } };
    return null;
  }

  /** Sets one free tap aside for `args`. Call `release` if the tap never starts. */
  reserve(args: string): void {
    this.inFlight.set(args, (this.inFlight.get(args) ?? 0) + 1);
  }

  release(args: string): void {
    const n = (this.inFlight.get(args) ?? 0) - 1;
    if (n > 0) this.inFlight.set(args, n);
    else this.inFlight.delete(args);
  }

  /**
   * Pays the invoice from the hub's node. Resolves once the payment is on its way, or once the hub
   * has kept the request waiting `answerWithinMs`: a hub waiting on the chain can take many seconds
   * to take a payment, and the viewer's page shouldn't give up on a tap that may yet fire. Either
   * way the rest happens in the background, and the tap's status says how it ended.
   *
   * Throws only when the hub said, in time, that it didn't send it. The reservation is then still
   * the caller's to release.
   */
  async pay(viewer: Viewer, ip: string, grant: TapGrant, session: StreamerSession): Promise<void> {
    const sending = this.send(grant);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((r) => {
      timer = setTimeout(() => r("late"), this.d.config.answerWithinMs);
    });
    const first = await Promise.race([sending, late]);
    clearTimeout(timer);
    if (first === "late") {
      this.d.log.warn("the hub is slow to take a free tap's payment; the viewer hears before it does", { hash: grant.hash, waitedMs: this.d.config.answerWithinMs });
      void sending.then((r) => (r.sent ? this.started(viewer, ip, grant, session) : this.unsent(viewer, grant, session, r.error)));
      return;
    }
    if (!first.sent) {
      this.counters.sendFailed++;
      throw first.error;
    }
    this.started(viewer, ip, grant, session);
  }

  /**
   * Asks the hub's node to pay. The call can fail after the payment started, so a failure is
   * checked with the node. Only a node that answered no, and has no such payment, means it wasn't
   * sent: with no answer at all, the payment may be on its way, and `follow` finds out.
   */
  private async send(grant: TapGrant): Promise<{ sent: true } | { sent: false; error: unknown }> {
    try {
      await this.d.rpc.sendPayment({ invoice: grant.invoice });
      return { sent: true };
    } catch (e) {
      const known = await this.d.rpc.getPayment(grant.hash as `0x${string}`).then(
        () => true,
        () => false,
      );
      return known || !(e instanceof FiberRpcError) ? { sent: true } : { sent: false, error: e };
    }
  }

  private started(viewer: Viewer, ip: string, grant: TapGrant, session: StreamerSession): void {
    this.counters.started++;
    void this.follow(viewer, ip, grant, session).catch((e) => this.d.log.error("following a free tap failed", { hash: grant.hash, error: e }));
  }

  /** The hub said no after the viewer was told the tap was on its way: end it, and give the free tap back. */
  private unsent(viewer: Viewer, grant: TapGrant, session: StreamerSession, error: unknown): void {
    this.counters.sendFailed++;
    session.abandon(grant.hash);
    session.onReleased(grant.hash, "sponsor_unpaid");
    this.release(viewer.args);
    this.d.log.warn("the hub couldn't pay for a free tap", { hash: grant.hash, effectId: grant.effectId, error });
  }

  private async follow(viewer: Viewer, ip: string, grant: TapGrant, session: StreamerSession): Promise<void> {
    const began = this.now();
    let missingSince: number | null = null;
    try {
      for (;;) {
        // "missing": the node answered and has no such payment. null: the node didn't answer.
        const p = await this.d.rpc.getPayment(grant.hash as `0x${string}`).catch((e: unknown) => (e instanceof FiberRpcError ? ("missing" as const) : null));
        if (p === "missing" || p === null) {
          if (session.status(grant.hash)?.state === "fired") {
            // The streamer's side says it fired, so the payment got there whatever the node says.
            this.counters.fired++;
            this.d.store.countSponsored(viewer.args, ip);
            return;
          }
          // Sent with no answer, and the node has no such payment: give it a while (a busy node may
          // not have started it yet), then end the tap. Cancelling the invoice keeps a payment that
          // starts later from firing anything.
          if (p === "missing") {
            missingSince ??= this.now();
            if (this.now() - missingSince >= MISSING_GIVE_UP_MS && session.status(grant.hash)?.state === "handed") {
              this.counters.notFired++;
              session.abandon(grant.hash);
              session.onReleased(grant.hash, "sponsor_unpaid");
              this.d.log.warn("a free tap's payment never started", { hash: grant.hash, effectId: grant.effectId });
              return;
            }
          }
        } else {
          missingSince = null;
          if (p.status === "Success") {
            this.counters.fired++;
            this.d.store.countSponsored(viewer.args, ip);
            return;
          }
          if (p.status === "Failed") {
            this.counters.notFired++;
            // Released by the streamer's side: the agent says why. If it stays silent, the payment
            // never got there (no route, the hub's channel is used up), and the viewer should hear that.
            await this.sleep(OUTCOME_GRACE_MS);
            if (session.status(grant.hash)?.state === "handed") {
              session.abandon(grant.hash);
              session.onReleased(grant.hash, "sponsor_unpaid");
              this.d.log.warn("a free tap's payment didn't reach the streamer", { hash: grant.hash, effectId: grant.effectId, error: p.failed_error ?? null });
            }
            return;
          }
        }
        const waited = this.now() - began;
        if (this.now() > grant.expiresAt + AFTER_EXPIRY_MS) {
          this.d.log.warn("a free tap's payment never ended; no longer watching it", { hash: grant.hash });
          return;
        }
        await this.sleep(waited < 3000 ? 100 : waited < 20_000 ? 250 : 1000);
      }
    } finally {
      this.release(viewer.args);
    }
  }

  stats() {
    return { enabled: this.d.config.enabled, inFlight: [...this.inFlight.values()].reduce((a, n) => a + n, 0), ...this.counters };
  }
}
