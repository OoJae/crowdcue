import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentToRelay } from "@crowdcue/protocol";
import { memoryLogger } from "../src/log.js";
import { InvoicePool } from "../src/pool.js";
import { effectPreimage, sha256Hash } from "../src/preimage.js";
import { TapStore } from "../src/taps.js";
import { FakeFnn, SEED, effects } from "./fakes.js";

function setup(perEffect = 3) {
  const fnn = new FakeFnn();
  const taps = new TapStore(null);
  const sent: AgentToRelay[] = [];
  const config = { effects: effects([{ id: "wave" }, { id: "hat", price: "25000000" }]), pool: { perEffect, refreshAfterMs: 420_000 }, network: "dev" as const, asset: { kind: "ckb" as const, symbol: "CKB" as const, decimals: 8 as const } };
  const pool = new InvoicePool({ fnn, taps, seed: SEED, config, log: memoryLogger(), send: (m) => sent.push(m) });
  const invoices = (effectId?: string) => sent.flatMap((m) => (m.type === "invoices" && (!effectId || m.effectId === effectId) ? m.items : []));
  return { fnn, taps, sent, pool, invoices };
}

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

describe("InvoicePool", () => {
  it("fills each effect to its target with hold invoices whose hash comes from the seed", async () => {
    const s = setup();
    await s.pool.fill();
    expect(s.invoices("wave")).toHaveLength(3);
    expect(s.invoices("hat")).toHaveLength(3);
    for (const item of s.invoices()) {
      const tap = s.taps.get(item.hash as `0x${string}`)!;
      expect(sha256Hash(effectPreimage(SEED, tap.id))).toBe(item.hash);
      expect(item.expiresAt).toBe(Date.now() + 600_000);
      expect(s.fnn.status(tap.hash)).toBe("Open");
    }
    expect(s.fnn.invoices.get(s.invoices("hat")[0]!.hash as `0x${string}`)?.amount).toBe("0x17d7840");
    await s.pool.fill();
    expect(s.invoices()).toHaveLength(6); // already full: nothing new
  });

  it("replaces an invoice once the relay hands it out", async () => {
    const s = setup();
    await s.pool.fill();
    const first = s.invoices("wave")[0]!;
    s.pool.handed(first.hash as `0x${string}`, "02".padEnd(66, "a"), "kit", undefined, undefined, "youtube");
    await s.pool.idle();
    expect(s.taps.get(first.hash as `0x${string}`)).toMatchObject({ state: "handed", viewerName: "kit", viewerPlatform: "youtube" });
    expect(s.invoices("wave")).toHaveLength(4);
    expect(s.taps.inState("pooled").filter((t) => t.effectId === "wave")).toHaveLength(3);
  });

  it("answers the relay's request for more", async () => {
    const s = setup();
    await s.pool.need("hat", 5);
    expect(s.invoices("hat")).toHaveLength(5);
    await s.pool.need("nope", 5);
    expect(s.invoices()).toHaveLength(5);
  });

  it("replaces pooled invoices before they get close to expiry, and forgets unpaid handed ones", async () => {
    const s = setup(2);
    await s.pool.fill();
    const old = s.invoices("wave").map((i) => i.hash as `0x${string}`);
    s.pool.handed(old[0]!, "02".padEnd(66, "a"));
    await s.pool.idle();
    await vi.advanceTimersByTimeAsync(421_000);
    await s.pool.rotate();
    // The one still pooled from the first batch is revoked and cancelled; the top-up issued after the hand-out too.
    const revoked = s.sent.flatMap((m) => (m.type === "revoke" ? m.hashes : []));
    expect(revoked).toContain(old[1]);
    expect(revoked).not.toContain(old[0]);
    expect(s.fnn.status(old[1]!)).toBe("Cancelled");
    expect(s.taps.get(old[1]!)?.state).toBe("dropped");
    expect(s.taps.get(old[0]!)?.state).toBe("handed"); // still payable for another 3 minutes
    expect(s.taps.inState("pooled").filter((t) => t.effectId === "wave")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(210_000);
    await s.pool.rotate();
    expect(s.taps.get(old[0]!)?.state).toBe("dropped");
  });

  it("cancels the old pool at start and keeps handed invoices", async () => {
    const s = setup(2);
    await s.pool.fill();
    const handed = s.invoices("wave")[0]!.hash as `0x${string}`;
    s.pool.handed(handed, "02".padEnd(66, "a"));
    await s.pool.idle();
    await s.pool.flushPooled();
    expect(s.taps.inState("pooled")).toHaveLength(0);
    expect(s.fnn.status(handed)).toBe("Open");
    expect(s.fnn.count("Open")).toBe(1);
  });

  it("re-sends what is pooled when the relay link comes back", async () => {
    const s = setup(2);
    await s.pool.fill();
    const before = s.invoices().map((i) => i.hash).sort();
    s.sent.length = 0;
    await s.pool.relayConnected();
    expect(s.invoices().map((i) => i.hash).sort()).toEqual(before);
    expect(s.invoices()[0]!.invoice).toMatch(/^fibd1/);
  });

  it("stops issuing when too many unpaid invoices are out for one effect", async () => {
    const s = setup(1);
    await s.pool.need("wave", 100);
    await s.pool.need("wave", 100);
    await s.pool.need("wave", 100);
    expect(s.invoices("wave")).toHaveLength(200);
  });

  it("survives new_invoice failing", async () => {
    const s = setup(2);
    const real = s.fnn.newInvoice.bind(s.fnn);
    let n = 0;
    s.fnn.newInvoice = async (p) => {
      if (n++ === 0) throw new Error("new_invoice: HTTP 503");
      return real(p);
    };
    await s.pool.fill();
    expect(s.invoices("wave")).toHaveLength(1);
    await s.pool.fill();
    expect(s.invoices("wave")).toHaveLength(2);
  });

  it("cancels an invoice the viewer abandoned, and leaves a paid one to the engine", async () => {
    const s = setup(2);
    await s.pool.fill();
    const [a, b] = s.invoices("wave") as unknown as [{ hash: `0x${string}` }, { hash: `0x${string}` }];
    s.pool.handed(a.hash, "02".padEnd(66, "a"));
    await s.pool.abandoned(a.hash);
    expect(s.taps.get(a.hash)!.state).toBe("dropped");
    expect(s.fnn.status(a.hash)).toBe("Cancelled");
    expect(s.taps.inState("pooled").filter((t) => t.effectId === "wave")).toHaveLength(2); // still topped up

    // Money already arrived for this one: abandoning must not touch it.
    s.pool.handed(b.hash, "02".padEnd(66, "b"));
    s.fnn.pay(b.hash);
    s.taps.move(b.hash, "received");
    await s.pool.abandoned(b.hash);
    expect(s.taps.get(b.hash)!.state).toBe("received");
    expect(s.fnn.status(b.hash)).toBe("Received");
    await s.pool.abandoned(`0x${"77".repeat(32)}`); // unknown: nothing happens
  });

  it("after a relay restart, cancels what it had pooled instead of offering it again", async () => {
    const s = setup(2);
    await s.pool.fill();
    const before = s.invoices().map((i) => i.hash as `0x${string}`);
    s.sent.length = 0;
    await s.pool.relayConnected(true);
    await s.pool.idle();
    // The relay may have handed any of these out before it restarted; none may be payable now.
    for (const hash of before) {
      expect(s.fnn.status(hash)).toBe("Cancelled");
      expect(s.taps.get(hash)!.state).toBe("dropped");
    }
    const fresh = s.invoices().map((i) => i.hash);
    expect(fresh).toHaveLength(4);
    expect(fresh.some((h) => before.includes(h as `0x${string}`))).toBe(false);

    // The same relay reconnecting gets the same invoices again, not new ones.
    s.sent.length = 0;
    await s.pool.relayConnected(false);
    await s.pool.idle();
    expect(s.invoices().map((i) => i.hash).sort()).toEqual([...fresh].sort());
  });
});

describe("effects changed live", () => {
  it("cancels the pool of an effect repriced, renamed or removed, and refills it at the new price", async () => {
    const s = setup(2);
    await s.pool.fill();
    const oldWave = s.invoices("wave").map((i) => i.hash);
    const oldHat = s.invoices("hat").map((i) => i.hash);
    const handed = oldHat[0]! as `0x${string}`;
    s.pool.handed(handed, "02".padEnd(66, "a"));
    await s.pool.idle();
    s.sent.length = 0;
    // wave costs more now; hat is gone.
    await s.pool.setEffects(effects([{ id: "wave", price: "3000000" }]));
    await s.pool.idle();
    const revoked = s.sent.flatMap((m) => (m.type === "revoke" ? m.hashes : []));
    expect(new Set(revoked)).toEqual(new Set([...oldWave, ...s.taps.inState("dropped").filter((t) => t.effectId === "hat").map((t) => t.hash)]));
    for (const h of oldWave) {
      expect(s.taps.get(h as `0x${string}`)?.state).toBe("dropped");
      expect(s.fnn.status(h as `0x${string}`)).toBe("Cancelled");
    }
    // A handed invoice stays: its viewer may be paying it, at the price their page showed.
    expect(s.taps.get(handed)?.state).toBe("handed");
    expect(s.fnn.status(handed)).toBe("Open");
    const fresh = s.invoices("wave");
    expect(fresh).toHaveLength(2);
    for (const i of fresh) {
      expect(s.fnn.invoices.get(i.hash as `0x${string}`)?.amount).toBe("0x2dc6c0");
      expect(s.taps.get(i.hash as `0x${string}`)?.price).toBe("3000000");
      expect(i.amount).toBe("3000000");
    }
    expect(s.invoices("hat")).toEqual([]);
  });

  it("leaves the pool of an effect whose price and name didn't change", async () => {
    const s = setup(2);
    await s.pool.fill();
    s.sent.length = 0;
    await s.pool.setEffects(effects([{ id: "wave", cooldownMs: 5000 }, { id: "hat", price: "25000000" }]));
    await s.pool.idle();
    expect(s.sent).toEqual([]);
    expect(s.taps.inState("dropped")).toEqual([]);
  });
});
