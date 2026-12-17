import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { Hex } from "@crowdcue/fiber-rpc";
import type { ChatPlatform, ReleaseReason } from "@crowdcue/protocol";

/**
 * A tap is one hold invoice, from issue to its end.
 *
 *   pooled -> handed -> received -> firing -> acked -> settled
 *      \         \          \          \
 *       +---------+-> dropped  +--------+-> released
 *
 * pooled    issued and waiting at the relay; nobody has it yet
 * handed    the relay gave it to a viewer
 * received  the money arrived and is held on S; the agent is deciding or the fire is queued
 * firing    `fire` was sent to the overlay; waiting for its answer
 * acked     the overlay says the effect fired; settle_invoice is owed
 * settled   charged. Terminal.
 * released  cancelled after money arrived: the viewer was not charged. Terminal.
 * dropped   cancelled or expired before any money arrived. Terminal.
 */
export type TapState = "pooled" | "handed" | "received" | "firing" | "acked" | "settled" | "released" | "dropped";

export const TERMINAL: ReadonlySet<TapState> = new Set(["settled", "released", "dropped"]);

export interface Tap {
  hash: Hex;
  /** Preimage derivation id (see preimage.ts). */
  id: string;
  effectId: string;
  /** The invoice's amount: the effect's price when it was issued (the streamer may change it later). */
  price?: string;
  issuedAt: number;
  expiresAt: number;
  state: TapState;
  /** When the state last changed. */
  at: number;
  viewer?: string;
  viewerName?: string;
  /** Where the viewer linked `viewerName`, when the relay said. */
  viewerPlatform?: ChatPlatform;
  /** overlay.tts: the viewer's message, as the relay cleaned it. Not kept once the tap has ended. */
  message?: string;
  /** overlay.track: the song the viewer picked. */
  trackId?: string;
  reason?: ReleaseReason;
}

type Record_ =
  | { k: "i"; h: Hex; id: string; e: string; t: number; x: number; p?: string }
  | { k: "s"; h: Hex; s: TapState; t: number; r?: ReleaseReason; v?: string; n?: string; np?: ChatPlatform; m?: string; tr?: string };

/** Which transitions are allowed. Anything else is a bug and throws. */
const NEXT: Record<TapState, readonly TapState[]> = {
  pooled: ["handed", "received", "dropped"],
  handed: ["received", "dropped"],
  received: ["firing", "released"],
  firing: ["acked", "released"],
  acked: ["settled", "released"],
  settled: [],
  released: [],
  dropped: [],
};

/** Terminal taps are kept this long so late lookups and duplicate events still find them. */
const KEEP_TERMINAL_MS = 24 * 3600_000;

/**
 * Every tap the agent knows, backed by an append-only journal (one JSON object per line).
 * The records that decide money (firing, acked, settled, released) are fsynced before the call
 * returns: after a crash the agent must know which effects fired.
 */
export class TapStore {
  private readonly taps = new Map<Hex, Tap>();
  private fd: number | null = null;
  /** Told of every state change, after it is journalled. For a live feed; what it throws is ignored. */
  onMove: ((tap: Readonly<Tap>) => void) | null = null;

  /** `path` null keeps everything in memory (tests). */
  constructor(
    private readonly path: string | null,
    private readonly now: () => number = Date.now,
  ) {
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) this.replay(readFileSync(path, "utf8"));
    this.compact();
    this.fd = openSync(path, "a");
  }

  private replay(text: string): void {
    for (const line of text.split("\n")) {
      if (!line) continue;
      let r: Record_;
      try {
        r = JSON.parse(line) as Record_;
      } catch {
        continue; // a torn last line after a crash
      }
      if (r.k === "i") this.taps.set(r.h, { hash: r.h, id: r.id, effectId: r.e, ...(r.p ? { price: r.p } : {}), issuedAt: r.t, expiresAt: r.x, state: "pooled", at: r.t });
      else {
        const tap = this.taps.get(r.h);
        if (!tap) continue;
        tap.state = r.s;
        tap.at = r.t;
        if (r.r) tap.reason = r.r;
        if (r.v) tap.viewer = r.v;
        if (r.n) tap.viewerName = r.n;
        if (r.np) tap.viewerPlatform = r.np;
        if (r.m) tap.message = r.m;
        if (r.tr) tap.trackId = r.tr;
        if (TERMINAL.has(tap.state)) delete tap.message;
      }
    }
  }

  /** Rewrites the journal without old terminal taps. Runs once at start, before the file is opened for append. */
  private compact(): void {
    if (!this.path) return;
    const cutoff = this.now() - KEEP_TERMINAL_MS;
    const lines: string[] = [];
    for (const [hash, tap] of this.taps) {
      if (TERMINAL.has(tap.state) && tap.at < cutoff) {
        this.taps.delete(hash);
        continue;
      }
      lines.push(JSON.stringify({ k: "i", h: tap.hash, id: tap.id, e: tap.effectId, t: tap.issuedAt, x: tap.expiresAt, ...(tap.price ? { p: tap.price } : {}) } satisfies Record_));
      if (tap.state !== "pooled")
        lines.push(
          JSON.stringify({
            k: "s",
            h: tap.hash,
            s: tap.state,
            t: tap.at,
            ...(tap.reason ? { r: tap.reason } : {}),
            ...(tap.viewer ? { v: tap.viewer } : {}),
            ...(tap.viewerName ? { n: tap.viewerName } : {}),
            ...(tap.viewerPlatform ? { np: tap.viewerPlatform } : {}),
            // A viewer's message is kept only while it may still be read.
            ...(tap.message && !TERMINAL.has(tap.state) ? { m: tap.message } : {}),
            ...(tap.trackId ? { tr: tap.trackId } : {}),
          } satisfies Record_),
        );
    }
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, "w");
    writeSync(fd, lines.length ? `${lines.join("\n")}\n` : "");
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.path);
  }

  private append(r: Record_, sync: boolean): void {
    if (this.fd === null) return;
    writeSync(this.fd, `${JSON.stringify(r)}\n`);
    if (sync) fsyncSync(this.fd);
  }

  get(hash: Hex): Tap | undefined {
    return this.taps.get(hash);
  }

  all(): IterableIterator<Tap> {
    return this.taps.values();
  }

  inState(...states: TapState[]): Tap[] {
    const want = new Set(states);
    return [...this.taps.values()].filter((t) => want.has(t.state));
  }

  issue(t: { hash: Hex; id: string; effectId: string; expiresAt: number; price?: string }): Tap {
    if (this.taps.has(t.hash)) throw new Error(`tap ${t.hash} already exists`);
    const now = this.now();
    const tap: Tap = { ...t, issuedAt: now, state: "pooled", at: now };
    this.taps.set(t.hash, tap);
    this.append({ k: "i", h: t.hash, id: t.id, e: t.effectId, t: now, x: t.expiresAt, ...(t.price ? { p: t.price } : {}) }, false);
    return tap;
  }

  /** Moves a tap to `state`. Throws on a transition the lifecycle doesn't allow. */
  move(hash: Hex, state: TapState, extra: { reason?: ReleaseReason; viewer?: string; viewerName?: string; viewerPlatform?: ChatPlatform; message?: string; trackId?: string } = {}): Tap {
    const tap = this.taps.get(hash);
    if (!tap) throw new Error(`unknown tap ${hash}`);
    if (!NEXT[tap.state].includes(state)) throw new Error(`tap ${hash}: ${tap.state} -> ${state} is not allowed`);
    tap.state = state;
    tap.at = this.now();
    if (extra.reason) tap.reason = extra.reason;
    if (extra.viewer) tap.viewer = extra.viewer;
    if (extra.viewerName) tap.viewerName = extra.viewerName;
    if (extra.viewerPlatform) tap.viewerPlatform = extra.viewerPlatform;
    if (extra.message) tap.message = extra.message;
    if (extra.trackId) tap.trackId = extra.trackId;
    if (TERMINAL.has(state)) delete tap.message;
    this.append(
      { k: "s", h: hash, s: state, t: tap.at, ...(extra.reason ? { r: extra.reason } : {}), ...(extra.viewer ? { v: extra.viewer } : {}), ...(extra.viewerName ? { n: extra.viewerName } : {}), ...(extra.viewerPlatform ? { np: extra.viewerPlatform } : {}), ...(extra.message ? { m: extra.message } : {}), ...(extra.trackId ? { tr: extra.trackId } : {}) },
      state === "firing" || state === "acked" || state === "settled" || state === "released",
    );
    try {
      this.onMove?.(tap);
    } catch {
      // A listener never gets in the way of a tap.
    }
    return tap;
  }

  /** Can this tap still move to `state`? */
  can(hash: Hex, state: TapState): boolean {
    const tap = this.taps.get(hash);
    return !!tap && NEXT[tap.state].includes(state);
  }

  close(): void {
    if (this.fd !== null) {
      fsyncSync(this.fd);
      closeSync(this.fd);
      this.fd = null;
    }
  }
}
