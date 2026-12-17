import type { ActivityEvent } from "@crowdcue/protocol";
import { describe, expect, it } from "vitest";
import { analyse, markdown, money, parseRecord, ratioText } from "../src/report.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2027, 0, 10, 18, 0, 0);

/** Builds a record the way the relay writes one. */
function record() {
  const events: ActivityEvent[] = [];
  let n = 0;
  const b = {
    events,
    start: (t: number) => void events.push({ t, e: "start" }),
    live: (slug: string, t: number, live: boolean, symbol = "CKB", decimals = 8) => void events.push({ t, e: "live", slug, live, ...(live ? { symbol, decimals } : {}) }),
    /** A stream that takes taps from `t` for `ms`. */
    session: (slug: string, t: number, ms: number) => {
      b.live(slug, t, true);
      b.live(slug, t + ms, false);
    },
    visit: (slug: string, t: number, ip: string) => void events.push({ t, e: "visit", slug, ip }),
    tap: (slug: string, t: number, who: string, over: Partial<Extract<ActivityEvent, { e: "tap" }>> = {}) =>
      void events.push({ t, e: "tap", slug, who, id: (n++).toString(16).padStart(12, "0"), effect: "wave", paid: true, state: "fired", amount: "10000000", ...over }),
    goal: (slug: string, t: number, over: Partial<Extract<ActivityEvent, { e: "goal" }>> = {}) =>
      void events.push({ t, e: "goal", slug, goal: `g${n++}`, kind: "goal", mode: "refundable", result: "hit", target: "300", pledges: 4, pledgers: 3, total: "400", charged: "400", unrecorded: 0, hubCount: 4, ...over }),
  };
  return b;
}

describe("sessions", () => {
  it("joins windows less than 15 minutes apart, drops short ones nobody tapped in, and ends an open one at a relay restart", () => {
    const r = record();
    r.session("ada", T0, 30 * MIN);
    r.session("ada", T0 + 40 * MIN, 20 * MIN); // 10 min after: the same session
    r.session("ada", T0 + 2 * HOUR, 2 * MIN); // short and nobody tapped: a false start
    r.session("ada", T0 + DAY, 3 * MIN); // short, but someone tapped: counted
    r.tap("ada", T0 + DAY + MIN, "v1");
    r.live("ada", T0 + 2 * DAY, true); // the relay stopped without a word...
    r.start(T0 + 2 * DAY + HOUR); // ...and started an hour later
    r.visit("ada", T0 + 2 * DAY + 2 * HOUR, "ip");
    const ada = analyse(r.events).streamers.find((s) => s.slug === "ada")!;
    expect(ada.sessions.map((s) => [(s.start - T0) / MIN, (s.end - T0) / MIN, s.taps])).toEqual([
      [0, 60, 0],
      [DAY / MIN, DAY / MIN + 3, 1],
      [(2 * DAY) / MIN, (2 * DAY + HOUR) / MIN, 0],
    ]);
  });

  it("keeps a stream that never said it stopped open until the end of the record", () => {
    const r = record();
    r.live("ada", T0, true);
    r.tap("ada", T0 + 10 * MIN, "v1");
    r.visit("ada", T0 + 50 * MIN, "ip");
    const [s] = analyse(r.events).streamers[0]!.sessions;
    expect(s).toEqual({ start: T0, end: T0 + 50 * MIN, taps: 1 });
  });
});

describe("the targets", () => {
  /**
   * Six streamers outside the team, two sessions each a week apart, plus the builder's own stream.
   * Each streamer has ten viewers; viewer i of streamer k is `v{k}-{i}`.
   */
  function pilot() {
    const r = record();
    const slugs = ["ada", "bo", "cy", "di", "ed", "fa"];
    slugs.forEach((slug, k) => {
      const s1 = T0 + k * HOUR;
      const s2 = s1 + 7 * DAY;
      r.session(slug, s1, 45 * MIN);
      r.session(slug, s2, 45 * MIN);
      for (let i = 0; i < 10; i++) {
        const who = `v${k}-${i}`;
        r.visit(slug, s1 + MIN, `ip${k}-${i}`);
        // Everyone gets a free tap; viewers 0-5 pay for three more; viewer 6 pays for one that wasn't charged.
        r.tap(slug, s1 + 2 * MIN, who, { paid: false });
        if (i < 6) for (let j = 0; j < 3; j++) r.tap(slug, s1 + (3 + j) * MIN, who);
        if (i === 6) r.tap(slug, s1 + 10 * MIN, who, { state: "released", reason: "vts_cooldown" });
      }
      // Two of the six paying viewers of each stream pay again a week later.
      r.tap(slug, s2 + 5 * MIN, `v${k}-0`);
      r.tap(slug, s2 + 6 * MIN, `v${k}-1`);
    });
    // Goals: 12 outside the team, 6 hit; a cancelled one doesn't count.
    for (let g = 0; g < 12; g++) r.goal(slugs[g % 6]!, T0 + 7 * DAY + g * MIN, { result: g % 2 ? "hit" : "missed", mode: g < 6 ? "refundable" : "all_pay", charged: g % 2 ? "400" : "0" });
    r.goal("ada", T0 + 8 * DAY, { result: "cancelled" });
    // The builder's stream: lots of activity, none of it counted.
    r.session("founder", T0, 3 * HOUR);
    for (let i = 0; i < 50; i++) {
      r.visit("founder", T0 + MIN, `fip${i}`);
      r.tap("founder", T0 + 2 * MIN, `f${i}`);
    }
    r.goal("founder", T0 + HOUR, { unrecorded: 2 });
    return r;
  }

  it("counts only streamers outside the team, and meets every target a healthy pilot would", () => {
    const report = analyse(pilot().events, {
      builder: ["founder"],
      letters: [1, 2, 3, 4, 5].map((i) => ({ from: `streamer ${i}`, date: "2027-01-20", fee: "5%", currency: "USD" })).concat([{ from: "founder", date: "2027-01-01", fee: "5%", currency: "USD", builder: true } as never]),
    });
    const byId = Object.fromEntries(report.targets.map((t) => [t.id, t]));
    expect(byId.streamers).toMatchObject({ result: "6", met: true });
    expect(byId.opened).toMatchObject({ result: "60", met: true });
    expect(byId.tapped).toMatchObject({ result: "60", met: true });
    // Six paying viewers per streamer with three paid taps that fired: 36.
    expect(byId.funded).toMatchObject({ result: "36", met: true });
    // 36 paid in session 1 (the viewer whose paid tap wasn't charged counts too: they paid for one), 12 came back.
    expect(byId.returned).toMatchObject({ value: { x: 12, y: 42 }, result: "29% (12 of 42)", met: false });
    expect(byId.goals).toMatchObject({ result: "12", met: true });
    expect(byId.completion).toMatchObject({ result: "6 of 12", met: true });
    // The builder's two unrecorded pledges aren't the pilot's.
    expect(byId.stuck).toMatchObject({ result: "0", met: true });
    expect(byId.letters).toMatchObject({ result: "5", met: true });

    const founder = report.streamers.find((s) => s.slug === "founder")!;
    expect(founder).toMatchObject({ builder: true, tappers: 50, opened: 50 });
    const ada = report.streamers.find((s) => s.slug === "ada")!;
    expect(ada).toMatchObject({ sessions: [expect.any(Object), expect.any(Object)], opened: 10, tappers: 10, paidTappers: 7, tapsFired: 30, paidFired: 20, freeFired: 10, notCharged: 1, charged: "200000000", goals: 3, goalsHit: 0 });

    expect(report.modes).toEqual([
      // The cancelled goal is listed, but not in the hit rate.
      { mode: "refundable", goals: 7, hit: 3, missed: 3, cancelled: 1, completion: { x: 3, y: 6 }, pledgers: 21, pledges: 28 },
      { mode: "all_pay", goals: 6, hit: 3, missed: 3, cancelled: 0, completion: { x: 3, y: 6 }, pledgers: 18, pledges: 24 },
    ]);
  });

  it("leaves the team's viewers out everywhere", () => {
    const r = pilot();
    const report = analyse(r.events, { builder: ["founder"], exclude: ["v0-0", "v0-1", "v0-2"] });
    const byId = Object.fromEntries(report.targets.map((t) => [t.id, t]));
    expect(byId.tapped!.result).toBe("57");
    expect(byId.funded!.result).toBe("33");
    expect(byId.returned!.value).toEqual({ x: 10, y: 39 });
    expect(report.excluded).toEqual({ streamers: ["founder"], viewers: 3 });
  });

  it("says 'not yet' rather than 'no' before there is anything to judge, and counts stuck pledges", () => {
    const r = record();
    r.session("ada", T0, HOUR);
    r.tap("ada", T0 + MIN, "v1");
    let byId = Object.fromEntries(analyse(r.events).targets.map((t) => [t.id, t]));
    expect(byId.returned).toMatchObject({ result: "no second sessions yet", met: null });
    expect(byId.completion).toMatchObject({ result: "no goals yet", met: null });
    expect(byId.stuck).toMatchObject({ met: null });
    expect(byId.streamers).toMatchObject({ result: "0", met: false });

    r.goal("ada", T0 + 10 * MIN, { unrecorded: 1 });
    r.goal("ada", T0 + 20 * MIN, { pledges: 5, hubCount: 4 });
    r.goal("ada", T0 + 30 * MIN, { hubCount: null });
    byId = Object.fromEntries(analyse(r.events).targets.map((t) => [t.id, t]));
    expect(byId.stuck).toMatchObject({ result: "2", met: false });
  });

  it("counts a tap once, as the fire it turned out to be", () => {
    const r = record();
    r.session("ada", T0, HOUR);
    r.tap("ada", T0 + MIN, "v1", { id: "aaaaaaaaaaaa", state: "released", reason: "ack_timeout" });
    r.tap("ada", T0 + 2 * MIN, "v1", { id: "aaaaaaaaaaaa", state: "fired" });
    const [ada] = analyse(r.events).streamers;
    expect(ada).toMatchObject({ tapsFired: 1, notCharged: 0, charged: "10000000" });
  });

  it("keeps only events in the dates asked for", () => {
    const r = record();
    r.session("ada", T0, HOUR);
    r.tap("ada", T0 + MIN, "v1");
    r.session("ada", T0 + 3 * DAY, HOUR);
    r.tap("ada", T0 + 3 * DAY + MIN, "v2");
    const report = analyse(r.events, { since: T0 + DAY });
    expect(report.streamers[0]).toMatchObject({ tappers: 1, sessions: [expect.objectContaining({ start: T0 + 3 * DAY })] });
  });
});

describe("reading and writing", () => {
  it("skips lines that don't parse, and sorts by time", () => {
    const good = (t: number) => JSON.stringify({ t, e: "start" });
    const { events, skipped } = parseRecord([good(2), "{not json", JSON.stringify({ t: 1, e: "teleport" }), good(1), '{"t":3,"e":"vis'].join("\n"));
    expect(events.map((e) => e.t)).toEqual([1, 2]);
    expect(skipped).toBe(3);
  });

  it("writes shares under 20 as 'x of y', and amounts in the streamer's unit", () => {
    expect(ratioText({ x: 3, y: 7 })).toBe("3 of 7");
    expect(ratioText({ x: 12, y: 40 })).toBe("30% (12 of 40)");
    expect(money("489500", "USD", 6)).toBe("$0.49");
    expect(money("2000000000", "USD", 6)).toBe("$2000.00");
    expect(money("1250000000", "CKB", 8)).toBe("12.5 CKB");
    expect(money("100000000", "CKB", 8)).toBe("1 CKB");
  });

  it("writes a report with the targets, the streamers (the builder marked), the goal modes, and how each number is counted", () => {
    const r = record();
    r.live("ada", T0, true, "USD", 6);
    r.tap("ada", T0 + MIN, "v1", { amount: "100000" });
    r.live("ada", T0 + HOUR, false);
    r.session("founder", T0, HOUR);
    const md = markdown(analyse(r.events, { builder: ["founder"] }), T0 + 2 * HOUR, "the relay's record");
    expect(md).toContain("| Streamers who ran two sessions | ≥ 6 | 0 | no |");
    expect(md).toContain("| ada | 1 | 0 | 1 | 1 | 1 (0) | 0 | $0.10 | – |");
    expect(md).toContain("| founder (builder, not counted) |");
    expect(md).toContain("| Refundable | 0 | 0 | 0 | – | 0 | 0 |");
    expect(md).toContain("None entered yet.");
    expect(md).toContain("## How it is counted");
    for (const word of ["bet", "odds", "payout", "jackpot", " pot "]) expect(md.toLowerCase()).not.toMatch(new RegExp(`\\b${word.trim()}\\b`));
  });
});
