import { createHash } from "node:crypto";
import type { Channel, GetInvoiceResult, Hex, Htlc, InvoiceResult, NewInvoiceParams } from "@crowdcue/fiber-rpc";
import { Effect, type FireMessage, type GameStatus, type StreamerbotStatus, type GoalView, type MusicStatus, type ObsStatus, type SpeechStatus, type VtsStatus } from "@crowdcue/protocol";
import type { FnnPort, OverlayPort, OverlayState } from "../src/ports.js";

type Status = "Open" | "Received" | "Paid" | "Cancelled" | "Expired";

/**
 * An in-memory stand-in for S's fnn node with fnn 0.10.1's error strings. `pay` plays the part of
 * a viewer's payment arriving: the invoice becomes Received and an inbound TLC appears.
 */
export class FakeFnn implements FnnPort {
  readonly invoices = new Map<Hex, { status: Status; amount: string; address: string; timestamp: number; expiryS: number }>();
  readonly calls: string[] = [];
  /** Throw this (once per entry) from the next settle or cancel calls, to exercise retries. */
  failNext: Array<{ method: "settle" | "cancel"; error: Error }> = [];
  now = () => Date.now();
  /**
   * Where a Received invoice's TLC is, when it isn't held on an open channel: "gone" (fnn failed it
   * back near expiry while the agent was down; the invoice stays Received, as in spike 11c), or on a
   * force-closed channel until `expiry` (claimable on chain once fnn has the preimage).
   */
  readonly tlcs = new Map<Hex, "gone" | { closedUntil: number }>();
  readonly preimages = new Set<Hex>();
  /** When each held TLC on an open channel expires (ms). Pledges check it; ten hours out by default. */
  tlcExpiry = (_hash: Hex): number => this.now() + 10 * 3600_000;
  /** Throw this from the next list_channels calls. */
  failListChannels = 0;

  async newInvoice(p: NewInvoiceParams): Promise<InvoiceResult> {
    this.calls.push("new_invoice");
    const hash = p.payment_hash!;
    if (this.invoices.has(hash)) throw new Error("new_invoice: invoice already exists");
    const inv = { status: "Open" as Status, amount: p.amount, address: `fibd1${hash.slice(2, 40)}`, timestamp: this.now(), expiryS: Number(BigInt(p.expiry ?? "0xe10")) };
    this.invoices.set(hash, inv);
    return this.result(hash);
  }

  private result(hash: Hex): GetInvoiceResult {
    const inv = this.invoices.get(hash);
    if (!inv) throw new Error("get_invoice: invoice not found");
    return {
      status: inv.status,
      invoice_address: inv.address,
      invoice: {
        currency: "Fibd",
        amount: inv.amount as Hex,
        signature: null,
        data: { timestamp: `0x${inv.timestamp.toString(16)}`, payment_hash: hash, attrs: [{ expiry_time: `0x${inv.expiryS.toString(16)}` }] },
      },
    };
  }

  async getInvoice(hash: Hex): Promise<GetInvoiceResult> {
    this.calls.push("get_invoice");
    return this.result(hash);
  }

  async settleInvoice(hash: Hex, preimage: Hex): Promise<null> {
    this.calls.push("settle_invoice");
    const fail = this.failNext.findIndex((f) => f.method === "settle");
    if (fail >= 0) throw this.failNext.splice(fail, 1)[0]!.error;
    const inv = this.invoices.get(hash);
    if (!inv) throw new Error("settle_invoice: invoice not found");
    if (`0x${createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}` !== hash) throw new Error("settle_invoice: Hash mismatch");
    if (inv.status === "Open") throw new Error("settle_invoice: Invoice is still open");
    if (inv.status === "Paid") throw new Error("settle_invoice: Invoice is already paid");
    if (inv.status === "Cancelled") throw new Error("settle_invoice: Invoice is already cancelled");
    if (inv.status === "Expired") throw new Error("settle_invoice: Invoice is already expired");
    this.preimages.add(hash);
    // As fnn does: the preimage is stored, but only a held TLC turns the invoice Paid.
    if (!this.tlcs.has(hash)) inv.status = "Paid";
    return null;
  }

  async cancelInvoice(hash: Hex): Promise<GetInvoiceResult> {
    this.calls.push("cancel_invoice");
    const fail = this.failNext.findIndex((f) => f.method === "cancel");
    if (fail >= 0) throw this.failNext.splice(fail, 1)[0]!.error;
    const inv = this.invoices.get(hash);
    if (!inv) throw new Error("cancel_invoice: invoice not found");
    if (inv.status === "Paid" || inv.status === "Cancelled") throw new Error(`cancel_invoice: invoice can not be canceled, current status: ${inv.status}`);
    if (inv.status === "Received" && this.preimages.has(hash)) throw new Error("cancel_invoice: invoice can not be canceled because payment preimage already exists");
    inv.status = "Cancelled";
    return this.result(hash);
  }

  async listChannels(p: { include_closed?: boolean } = {}): Promise<Channel[]> {
    this.calls.push("list_channels");
    if (this.failListChannels > 0) {
      this.failListChannels--;
      throw new Error("list_channels: HTTP 503");
    }
    const tlc = (hash: Hex, amount: string, n: number, expiry = this.tlcExpiry(hash)): Htlc => ({ id: `0x${n.toString(16)}`, amount: amount as Hex, payment_hash: hash, expiry: `0x${expiry.toString(16)}`, status: { Inbound: "Committed" } });
    const received = [...this.invoices].filter(([, i]) => i.status === "Received");
    const open = received.filter(([h]) => !this.tlcs.has(h)).map(([h, i], n) => tlc(h, i.amount, n));
    const channels = [{ channel_id: `0x${"11".repeat(32)}`, pending_tlcs: open, state: { state_name: "ChannelReady" } } as unknown as Channel];
    if (p.include_closed) {
      const onChain = received.flatMap(([h, i], n) => {
        const where = this.tlcs.get(h);
        return where && where !== "gone" ? [tlc(h, i.amount, n, where.closedUntil)] : [];
      });
      channels.push({ channel_id: `0x${"22".repeat(32)}`, pending_tlcs: onChain, state: { state_name: "Closed", state_flags: "UNCOOPERATIVE_REMOTE" } } as unknown as Channel);
    }
    return channels;
  }

  /** A viewer's payment arrives and is held. */
  pay(hash: Hex): void {
    const inv = this.invoices.get(hash);
    if (!inv) throw new Error(`no invoice ${hash}`);
    if (inv.status !== "Open") throw new Error(`invoice ${hash} is ${inv.status}`);
    inv.status = "Received";
  }

  status(hash: Hex): Status | undefined {
    return this.invoices.get(hash)?.status;
  }
  count(status: Status): number {
    return [...this.invoices.values()].filter((i) => i.status === status).length;
  }
}

/** A fire message whose id is typed as the payment hash it is. */
export type Fire = FireMessage & { id: Hex };

export class FakeOverlay implements OverlayPort {
  connected = true;
  onAir: boolean | null = true;
  hidden = false;
  vts: VtsStatus | null = { state: "ready", modelLoaded: true };
  obs: ObsStatus | null = null;
  speech: SpeechStatus | null = null;
  music: MusicStatus | null = null;
  game: GameStatus | null = null;
  streamerbot: StreamerbotStatus | null = null;
  readonly fired: Fire[] = [];
  /** Called for every fire; the test acks or nacks from here, or does nothing to let it time out. */
  onFire: (m: Fire) => void = () => undefined;

  state(): OverlayState {
    return { connected: this.connected, onAir: this.onAir, hidden: this.hidden, vts: this.vts, obs: this.obs, speech: this.speech, music: this.music, game: this.game, streamerbot: this.streamerbot };
  }
  fire(m: FireMessage): boolean {
    if (!this.connected) return false;
    this.fired.push(m as Fire);
    this.onFire(m as Fire);
    return true;
  }
  /** Goal views as the overlay received them, oldest first. */
  readonly goals: GoalView[] = [];
  goal(view: GoalView): void {
    this.goals.push(view);
  }
}

export const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

export const effects = (over: Array<Partial<Effect> & { id: string }> = [{ id: "wave" }]) =>
  over.map((e) => Effect.parse({ name: e.id, price: "1000000", target: { kind: "vts.hotkey", hotkeyName: e.id }, ...e }));
