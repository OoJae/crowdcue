import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityEvent, type Asset, type GoalLog, type PauseReason } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { ActivityRecord, type LiveSource } from "../src/activity.js";
import { memoryLogger } from "../src/log.js";
import { hashOf } from "./fakes.js";

const DAY = 86_400_000;
const tag = (kind: string, value: string) => createHmac("sha256", "test secret").update(`${kind}\n${value}`).digest("hex").slice(0, 16);

function setup(opts: { dir?: string | null; owners?: Record<string, string> } = {}) {
  const dir = opts.dir === undefined ? mkdtempSync(join(tmpdir(), "activity-")) : opts.dir;
  const clock = { t: Date.UTC(2026, 11, 17, 20, 0, 0) };
  const owners = opts.owners ?? {};
  const record = new ActivityRecord({ dir, tag, ownerOf: (node) => owners[node] ?? null, log: memoryLogger(), now: () => clock.t });
  const lines = (): ActivityEvent[] => {
    const file = dir ? join(dir, "activity.jsonl") : "";
    if (!dir || !existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => ActivityEvent.parse(JSON.parse(l)));
  };
  return { record, clock, lines, dir };
}

const ckb: Asset = { kind: "ckb", symbol: "CKB", decimals: 8 };
const usd: Asset = { kind: "udt", script: { code_hash: hashOf(0x51), hash_type: "type", args: hashOf(0x52) }, symbol: "USD", decimals: 6 };
const stream = (slug: string, paused: PauseReason | null, asset: Asset = ckb): LiveSource => ({ slug, paused, hello: { asset } });

const goalLog = (pledges: Array<{ n: number; amount: string; outcome: "settled" | "released" }>, over: Partial<GoalLog["record"]> = {}, count?: number): GoalLog =>
  ({
    record: {
      v: 1,
      slug: "demo",
      streamerNode: `0x02${"a".repeat(64)}`,
      goal: { id: "hat-rain", kind: "goal", title: "Hat rain", mode: "refundable", target: "300", options: [{ id: "yes", label: "Hat rain" }], startedAt: 1, endsAt: 2 },
      closedAt: 3,
      pledges: pledges.map((p) => ({ hash: hashOf(0x900 + p.n), option: "yes", amount: p.amount, outcome: p.outcome })),
      totals: [],
      result: "hit",
      ...over,
    },
    signature: "0x00",
    outcomeKey: `0x02${"b".repeat(64)}`,
    ...(count !== undefined ? { count: { goalId: "hat-rain", count, total: "0" } } : {}),
  }) as unknown as GoalLog;

describe("the activity record", () => {
  it("writes when a stream goes live and when it stops, with the unit its prices are in, and ends live streams when the relay stops", () => {
    const { record, clock, lines } = setup();
    record.start();
    record.tick([stream("demo", "starting"), stream("other", null, usd)]);
    record.tick([stream("demo", "starting"), stream("other", null, usd)]);
    clock.t += 60_000;
    record.tick([stream("demo", null), stream("other", "off_air", usd)]);
    clock.t += 60_000;
    record.stop();
    expect(lines().map(({ t, ...e }) => e)).toEqual([
      { e: "start" },
      { e: "live", slug: "other", live: true, symbol: "USD", decimals: 6 },
      { e: "live", slug: "demo", live: true, symbol: "CKB", decimals: 8 },
      { e: "live", slug: "other", live: false },
      { e: "live", slug: "demo", live: false },
    ]);
  });

  it("counts a visit once per address, streamer and day, and a sign-in once per viewer and day", () => {
    const { record, clock, lines } = setup();
    record.visit("demo", "ip-a");
    record.visit("demo", "ip-a");
    record.visit("other", "ip-a");
    record.visit("demo", "ip-b");
    record.signin({ args: "0xaa", node: "node-1" });
    record.signin({ args: "0xaa", node: "node-2" });
    clock.t += DAY;
    record.visit("demo", "ip-a");
    record.signin({ args: "0xaa", node: "node-1" });
    const out = lines();
    expect(out.filter((e) => e.e === "visit").map((e) => e.e === "visit" && `${e.slug} ${e.ip}`)).toEqual(["demo ip-a", "other ip-a", "demo ip-b", "demo ip-a"]);
    const signins = out.filter((e) => e.e === "signin");
    expect(signins).toHaveLength(2);
    expect(new Set(signins.map((e) => e.e === "signin" && e.who)).size).toBe(1);
  });

  it("records each tap's end as paid or free, under the viewer's pseudonym from their lock args, never their keys", () => {
    const { record, lines } = setup({ owners: { "node-2": "0xaa" } });
    record.signin({ args: "0xaa", node: "node-1" });
    record.markSponsored(hashOf(1));
    record.tap("demo", { hash: hashOf(1), effectId: "wave", viewer: "node-1", amount: "1000000", state: "fired" });
    record.tap("demo", { hash: hashOf(2), effectId: "hat", viewer: "node-2", amount: "2500000", state: "released", reason: "vts_cooldown" });
    record.tap("demo", { hash: hashOf(3), effectId: "wave", viewer: "node-3", amount: "1000000", state: "fired" });
    const taps = lines().filter((e): e is Extract<ActivityEvent, { e: "tap" }> => e.e === "tap");
    expect(taps.map(({ t, who, ...e }) => e)).toEqual([
      { e: "tap", slug: "demo", id: hashOf(1).slice(2, 14), effect: "wave", paid: false, state: "fired", amount: "1000000" },
      { e: "tap", slug: "demo", id: hashOf(2).slice(2, 14), effect: "hat", paid: true, state: "released", reason: "vts_cooldown", amount: "2500000" },
      { e: "tap", slug: "demo", id: hashOf(3).slice(2, 14), effect: "wave", paid: true, state: "fired", amount: "1000000" },
    ]);
    // node-1 (signed in) and node-2 (a device the store knows) are the same viewer; node-3 is a node nobody signed in from.
    expect(taps[0]!.who).toBe(taps[1]!.who);
    expect(taps[0]!.who).toMatch(/^v/);
    expect(taps[2]!.who).toMatch(/^n/);
    const text = JSON.stringify(lines());
    for (const secret of ["0xaa", "node-1", "node-2", "node-3"]) expect(text).not.toContain(secret);
  });

  it("records each goal once: its mode, result, pledgers (one per viewer), what was charged, and pledges left out of the record", () => {
    const { record, lines } = setup({ owners: { "node-1b": "0xaa" } });
    record.signin({ args: "0xaa", node: "node-1" });
    const log = goalLog(
      [
        { n: 1, amount: "100", outcome: "settled" },
        { n: 2, amount: "150", outcome: "settled" },
        { n: 3, amount: "100", outcome: "settled" },
      ],
      {},
      3,
    );
    record.goal(log, { nodes: ["node-1", "node-1b", "node-2"], unrecorded: 0 });
    record.goal(log, { nodes: ["node-1", "node-1b", "node-2"], unrecorded: 0 });
    record.goal(goalLog([{ n: 4, amount: "100", outcome: "released" }], { goal: { ...log.record.goal, id: "boss", mode: "all_pay", target: undefined }, result: "missed" }), { nodes: ["node-3"], unrecorded: 1 });
    expect(lines().map(({ t, ...e }) => e)).toEqual([
      { e: "signin", who: expect.any(String) },
      { e: "goal", slug: "demo", goal: "hat-rain", kind: "goal", mode: "refundable", result: "hit", target: "300", pledges: 3, pledgers: 2, total: "350", charged: "350", unrecorded: 0, hubCount: 3 },
      { e: "goal", slug: "demo", goal: "boss", kind: "goal", mode: "all_pay", result: "missed", pledges: 1, pledgers: 1, total: "100", charged: "0", unrecorded: 1, hubCount: null },
    ]);
  });

  it("keeps nothing without a data directory", () => {
    const { record, lines } = setup({ dir: null });
    record.start();
    record.visit("demo", "ip-a");
    expect(record.enabled).toBe(false);
    expect(record.read()).toBeNull();
    expect(lines()).toEqual([]);
    expect(record.counters.written).toBe(0);
  });
});
