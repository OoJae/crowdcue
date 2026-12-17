import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TapStore } from "../src/taps.js";

const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
const file = () => join(mkdtempSync(join(tmpdir(), "cc-taps-")), "taps.jsonl");

describe("TapStore", () => {
  it("allows the lifecycle and refuses anything else", () => {
    const s = new TapStore(null);
    s.issue({ hash: h(1), id: "a", effectId: "wave", expiresAt: 10 });
    s.move(h(1), "handed", { viewer: "02ab" });
    s.move(h(1), "received");
    s.move(h(1), "firing");
    s.move(h(1), "acked");
    s.move(h(1), "settled");
    expect(() => s.move(h(1), "released")).toThrow(/not allowed/);
    s.issue({ hash: h(2), id: "b", effectId: "wave", expiresAt: 10 });
    expect(() => s.move(h(2), "acked")).toThrow(/pooled -> acked/);
    expect(() => s.move(h(2), "settled")).toThrow();
    // A payment can arrive before the relay reports the hand-out.
    s.move(h(2), "received");
    s.move(h(2), "released", { reason: "cooldown" });
    expect(s.get(h(2))?.reason).toBe("cooldown");
    expect(() => s.issue({ hash: h(2), id: "c", effectId: "wave", expiresAt: 10 })).toThrow(/already exists/);
  });

  it("tells a listener of each change, and a listener that throws changes nothing", () => {
    const s = new TapStore(null);
    const seen: string[] = [];
    s.onMove = (t) => {
      seen.push(`${t.effectId}:${t.state}${t.reason ? `:${t.reason}` : ""}`);
      throw new Error("a broken dashboard");
    };
    s.issue({ hash: h(1), id: "a", effectId: "wave", expiresAt: 10 });
    s.move(h(1), "received");
    s.move(h(1), "released", { reason: "busy" });
    expect(seen).toEqual(["wave:received", "wave:released:busy"]);
    expect(s.get(h(1))?.state).toBe("released");
  });

  it("replays the journal after a restart, including a torn last line", () => {
    const path = file();
    const a = new TapStore(path);
    a.issue({ hash: h(1), id: "a", effectId: "wave", expiresAt: 99 });
    a.move(h(1), "handed", { viewer: "02ab", viewerName: "kit", viewerPlatform: "kick" });
    a.move(h(1), "received");
    a.move(h(1), "firing");
    a.move(h(1), "acked");
    a.issue({ hash: h(2), id: "b", effectId: "hat", expiresAt: 99 });
    a.close();
    appendFileSync(path, '{"k":"s","h":"0x00'); // crash mid-write

    const b = new TapStore(path);
    expect(b.get(h(1))).toMatchObject({ state: "acked", id: "a", effectId: "wave", viewer: "02ab", viewerName: "kit", viewerPlatform: "kick", expiresAt: 99 });
    expect(b.get(h(2))).toMatchObject({ state: "pooled", id: "b" });
    expect(b.inState("acked").map((t) => t.hash)).toEqual([h(1)]);
    b.move(h(1), "settled");
    b.close();
    expect(new TapStore(path).get(h(1))?.state).toBe("settled");
  });

  it("drops terminal taps older than a day when it compacts, and keeps the rest", () => {
    const path = file();
    let now = 1_000_000;
    const a = new TapStore(path, () => now);
    a.issue({ hash: h(1), id: "a", effectId: "wave", expiresAt: 1 });
    a.move(h(1), "dropped");
    a.issue({ hash: h(2), id: "b", effectId: "wave", expiresAt: 1 });
    a.move(h(2), "received");
    a.close();
    now += 25 * 3600_000;
    const b = new TapStore(path, () => now);
    expect(b.get(h(1))).toBeUndefined();
    expect(b.get(h(2))?.state).toBe("received"); // never forgotten while it may hold money
    b.close();
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("keeps the price each invoice was issued at, across a restart and a compaction", () => {
    const path = file();
    let now = 1_000_000;
    const a = new TapStore(path, () => now);
    a.issue({ hash: h(1), id: "a", effectId: "wave", expiresAt: 1, price: "2500000" });
    a.issue({ hash: h(2), id: "b", effectId: "wave", expiresAt: 1 });
    a.move(h(1), "received");
    a.close();
    now += 25 * 3600_000;
    const b = new TapStore(path, () => now);
    expect(b.get(h(1))?.price).toBe("2500000");
    expect(b.get(h(2))?.price).toBeUndefined();
    b.close();
    expect(new TapStore(path, () => now).get(h(1))?.price).toBe("2500000");
  });

  it("ignores state lines for taps it never saw issued", () => {
    const path = file();
    writeFileSync(path, `${JSON.stringify({ k: "s", h: h(9), s: "received", t: 1 })}\n`);
    expect([...new TapStore(path).all()]).toHaveLength(0);
  });

  it("keeps a viewer's message while it may still be read, and forgets it once the tap has ended", () => {
    const path = file();
    const a = new TapStore(path);
    a.issue({ hash: h(1), id: "a", effectId: "say", expiresAt: 99 });
    a.move(h(1), "handed", { viewer: "02ab", message: "hello chat" });
    a.issue({ hash: h(2), id: "b", effectId: "say", expiresAt: 99 });
    a.move(h(2), "handed", { viewer: "02ab", message: "secret words" });
    a.move(h(2), "received");
    a.move(h(2), "released", { reason: "skipped" });
    expect(a.get(h(1))?.message).toBe("hello chat");
    expect(a.get(h(2))?.message).toBeUndefined();
    a.close();
    // After a restart: the live one still has its text; the ended one doesn't, and compaction wrote it out of the file.
    const b = new TapStore(path);
    expect(b.get(h(1))).toMatchObject({ state: "handed", message: "hello chat" });
    expect(b.get(h(2))).toMatchObject({ state: "released", reason: "skipped" });
    expect(b.get(h(2))?.message).toBeUndefined();
    b.close();
    const text = readFileSync(path, "utf8");
    expect(text).toContain("hello chat");
    expect(text).not.toContain("secret words");
  });
});
