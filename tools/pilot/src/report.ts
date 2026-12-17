import { ActivityEvent } from "@crowdcue/protocol";

/**
 * The pilot report: the relay's activity record (services/relay/src/activity.ts) counted against the
 * targets in buildplan.md §8. Pure: events in, numbers out; main.ts reads the record and writes files.
 */

export type Tap = Extract<ActivityEvent, { e: "tap" }>;
export type Goal = Extract<ActivityEvent, { e: "goal" }>;

/** A letter of intent, entered by hand (a streamer's written "I would pay this fee, in this currency"). */
export interface Letter {
  from: string;
  date: string;
  fee: string;
  currency: string;
  /** The founder's own, or a team member's: shown, not counted. */
  builder?: boolean;
}

export interface Options {
  /** Streamers run by the builder (the founder, dev and test streams): shown, never counted. */
  builder?: Iterable<string>;
  /** Viewers to leave out everywhere: the team and their alt accounts, by pseudonym. */
  exclude?: Iterable<string>;
  letters?: Letter[];
  /** Windows a gap shorter than this apart are one session. */
  sessionGapMs?: number;
  /** A shorter window with no tap isn't a session (a test start, a false start). */
  minSessionMs?: number;
  /** Only events in [since, until). */
  since?: number;
  until?: number;
}

export interface Session {
  start: number;
  end: number;
  taps: number;
}

export interface StreamerRow {
  slug: string;
  builder: boolean;
  symbol: string;
  decimals: number;
  sessions: Session[];
  /** Distinct addresses (keyed hashes) that loaded the pay page. */
  opened: number;
  tappers: number;
  paidTappers: number;
  tapsFired: number;
  paidFired: number;
  freeFired: number;
  notCharged: number;
  /** In the streamer's unit's smallest denomination. */
  charged: string;
  goals: number;
  goalsHit: number;
}

export interface Ratio {
  x: number;
  y: number;
}

export interface Target {
  id: string;
  measure: string;
  target: string;
  /** How it came out: a count, or "x of y". */
  result: string;
  met: boolean | null;
  value: number | Ratio;
}

export interface ModeRow {
  mode: "refundable" | "all_pay";
  goals: number;
  hit: number;
  missed: number;
  cancelled: number;
  /** Hit of hit+missed. */
  completion: Ratio;
  pledgers: number;
  pledges: number;
}

export interface Report {
  from: number | null;
  to: number | null;
  events: number;
  streamers: StreamerRow[];
  targets: Target[];
  modes: ModeRow[];
  retention: Array<{ slug: string; first: number; returned: number }>;
  letters: Letter[];
  /** Viewers the hub accepted a channel from while the record was kept (any streamer). */
  channels: number;
  excluded: { streamers: string[]; viewers: number };
}

const MIN = 60_000;

/** Parses the record's lines. Lines that don't parse (a torn last line, a newer relay's event) are counted, not fatal. */
export function parseRecord(text: string): { events: ActivityEvent[]; skipped: number } {
  const events: ActivityEvent[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = ActivityEvent.safeParse(JSON.parse(line));
      if (r.success) events.push(r.data);
      else skipped++;
    } catch {
      skipped++;
    }
  }
  events.sort((a, b) => a.t - b.t);
  return { events, skipped };
}

/** "x of y" under 20, a percentage from there. */
export function ratioText(r: Ratio): string {
  if (r.y < 20) return `${r.x} of ${r.y}`;
  return `${((100 * r.x) / r.y).toFixed(0)}% (${r.x} of ${r.y})`;
}

/** Live windows per streamer: from a `live: true` to its `live: false`, or to the next relay start, or to the end of the record. */
function windows(events: ActivityEvent[], end: number): Map<string, Array<{ start: number; end: number }>> {
  const out = new Map<string, Array<{ start: number; end: number }>>();
  const open = new Map<string, number>();
  const close = (slug: string, at: number) => {
    const start = open.get(slug);
    if (start === undefined) return;
    open.delete(slug);
    const list = out.get(slug) ?? [];
    list.push({ start, end: Math.max(start, at) });
    out.set(slug, list);
  };
  for (const e of events) {
    if (e.e === "start") for (const slug of [...open.keys()]) close(slug, e.t);
    if (e.e !== "live") continue;
    if (e.live && !open.has(e.slug)) open.set(e.slug, e.t);
    if (!e.live) close(e.slug, e.t);
  }
  for (const slug of [...open.keys()]) close(slug, end);
  return out;
}

export function analyse(all: ActivityEvent[], opts: Options = {}): Report {
  const builder = new Set(opts.builder ?? []);
  const exclude = new Set(opts.exclude ?? []);
  const gap = opts.sessionGapMs ?? 15 * MIN;
  const minLen = opts.minSessionMs ?? 5 * MIN;
  const events = all.filter((e) => (opts.since === undefined || e.t >= opts.since) && (opts.until === undefined || e.t < opts.until)).sort((a, b) => a.t - b.t);
  const last = events.at(-1)?.t ?? 0;
  const counted = (who: string) => !exclude.has(who);

  // Each tap once: a release the relay later learned was a fire becomes the fire.
  const tapById = new Map<string, Tap>();
  for (const e of events) if (e.e === "tap" && counted(e.who)) tapById.set(`${e.slug} ${e.id}`, e);
  const taps = [...tapById.values()].sort((a, b) => a.t - b.t);
  const goals = events.filter((e): e is Goal => e.e === "goal");

  const units = new Map<string, { symbol: string; decimals: number }>();
  for (const e of events) if (e.e === "live" && e.live && e.symbol) units.set(e.slug, { symbol: e.symbol, decimals: e.decimals ?? 0 });
  const slugs = new Set<string>();
  for (const e of events) if ("slug" in e) slugs.add(e.slug);

  // Sessions: live windows, merged across short gaps; a short one counts only if someone tapped in it.
  const wins = windows(events, last);
  const sessionsOf = new Map<string, Session[]>();
  for (const slug of slugs) {
    const merged: Session[] = [];
    for (const w of (wins.get(slug) ?? []).sort((a, b) => a.start - b.start)) {
      const prev = merged.at(-1);
      if (prev && w.start - prev.end < gap) prev.end = Math.max(prev.end, w.end);
      else merged.push({ start: w.start, end: w.end, taps: 0 });
    }
    sessionsOf.set(slug, merged);
  }
  /** The session a tap belongs to: the last one that started before it (taps end a little after a stream stops). */
  const sessionIndex = (slug: string, t: number): number => {
    const list = sessionsOf.get(slug) ?? [];
    let found = -1;
    for (let i = 0; i < list.length; i++) if (list[i]!.start <= t) found = i;
    return found;
  };
  const tapSession = new Map<Tap, number>();
  for (const tap of taps) {
    const i = sessionIndex(tap.slug, tap.t);
    tapSession.set(tap, i);
    if (i >= 0) sessionsOf.get(tap.slug)![i]!.taps++;
  }
  for (const [slug, list] of sessionsOf) {
    const kept = list.filter((s) => s.end - s.start >= minLen || s.taps > 0);
    // Re-index taps onto the sessions that are kept.
    if (kept.length !== list.length) {
      for (const tap of taps) if (tap.slug === slug) tapSession.set(tap, kept.indexOf(list[tapSession.get(tap)!]!));
    }
    sessionsOf.set(slug, kept);
  }

  const streamers: StreamerRow[] = [...slugs].sort().map((slug) => {
    const mine = taps.filter((t) => t.slug === slug);
    const fired = mine.filter((t) => t.state === "fired");
    const myGoals = goals.filter((g) => g.slug === slug);
    const unit = units.get(slug) ?? { symbol: "CKB", decimals: 8 };
    return {
      slug,
      builder: builder.has(slug),
      ...unit,
      sessions: sessionsOf.get(slug) ?? [],
      opened: new Set(events.filter((e) => e.e === "visit" && e.slug === slug).map((e) => (e as Extract<ActivityEvent, { e: "visit" }>).ip)).size,
      tappers: new Set(mine.map((t) => t.who)).size,
      paidTappers: new Set(mine.filter((t) => t.paid).map((t) => t.who)).size,
      tapsFired: fired.length,
      paidFired: fired.filter((t) => t.paid).length,
      freeFired: fired.filter((t) => !t.paid).length,
      notCharged: mine.filter((t) => t.state === "released").length,
      charged: fired.filter((t) => t.paid).reduce((s, t) => s + BigInt(t.amount), 0n).toString(),
      goals: myGoals.length,
      goalsHit: myGoals.filter((g) => g.result === "hit").length,
    };
  });

  // From here on, only streamers who aren't the builder.
  const external = new Set(streamers.filter((s) => !s.builder).map((s) => s.slug));
  const extTaps = taps.filter((t) => external.has(t.slug));
  const extGoals = goals.filter((g) => external.has(g.slug));

  const twoSessions = streamers.filter((s) => !s.builder && s.sessions.length >= 2).length;
  const opened = new Set(events.filter((e): e is Extract<ActivityEvent, { e: "visit" }> => e.e === "visit" && external.has(e.slug)).map((e) => e.ip)).size;
  const tapped = new Set(extTaps.map((t) => t.who)).size;
  const channels = new Set(events.filter((e): e is Extract<ActivityEvent, { e: "channel" }> => e.e === "channel" && counted(e.who)).map((e) => e.who));
  const paidFiredBy = new Map<string, number>();
  for (const t of extTaps) if (t.paid && t.state === "fired") paidFiredBy.set(t.who, (paidFiredBy.get(t.who) ?? 0) + 1);
  // A paid tap needs a channel with money in it, so a viewer with paid taps funded one, even if the record began after they opened it.
  const funded3 = [...paidFiredBy.values()].filter((n) => n >= 3).length;

  // Return: of the viewers who made a paid tap in a streamer's first session, how many made one in a later session of theirs.
  const retention: Report["retention"] = [];
  for (const slug of external) {
    const mine = extTaps.filter((t) => t.slug === slug && t.paid);
    const first = new Set(mine.filter((t) => tapSession.get(t) === 0).map((t) => t.who));
    const later = new Set(mine.filter((t) => (tapSession.get(t) ?? -1) > 0).map((t) => t.who));
    // Nobody can have come back to a streamer who hasn't had a second session yet.
    if ((sessionsOf.get(slug)?.length ?? 0) < 2) continue;
    retention.push({ slug, first: first.size, returned: [...first].filter((w) => later.has(w)).length });
  }
  const ret: Ratio = { x: retention.reduce((s, r) => s + r.returned, 0), y: retention.reduce((s, r) => s + r.first, 0) };

  const decided = extGoals.filter((g) => g.result !== "cancelled");
  const completion: Ratio = { x: decided.filter((g) => g.result === "hit").length, y: decided.length };
  const stuck = extGoals.reduce((s, g) => s + g.unrecorded + (g.hubCount !== null && g.hubCount !== g.pledges ? Math.abs(g.hubCount - g.pledges) : 0), 0);
  const letters = opts.letters ?? [];
  const lettersCounted = letters.filter((l) => !l.builder).length;

  const count = (id: string, measure: string, value: number, min: number): Target => ({ id, measure, target: `≥ ${min}`, result: String(value), met: value >= min, value });
  const pct = (r: Ratio) => (r.y === 0 ? null : r.x / r.y);
  const targets: Target[] = [
    count("streamers", "Streamers who ran two sessions", twoSessions, 6),
    count("opened", "Viewers who opened a pay page", opened, 60),
    count("tapped", "Viewers who tapped", tapped, 40),
    count("funded", "Viewers who funded a channel and made 3+ paid taps", funded3, 25),
    { id: "returned", measure: "Session-1 paying viewers who came back in a later session", target: "≥ 30%", result: ret.y ? ratioText(ret) : "no second sessions yet", met: ret.y ? pct(ret)! >= 0.3 : null, value: ret },
    count("goals", "Goals run (hit or missed)", decided.length, 10),
    {
      id: "completion",
      measure: "Goals that hit",
      target: "30–70%",
      result: completion.y ? ratioText(completion) : "no goals yet",
      met: completion.y ? pct(completion)! >= 0.3 && pct(completion)! <= 0.7 : null,
      value: completion,
    },
    { id: "stuck", measure: "Stuck pledges", target: "0", result: String(stuck), met: extGoals.length ? stuck === 0 : null, value: stuck },
    count("letters", "Letters of intent naming fee and currency", lettersCounted, 5),
  ];

  const modes: ModeRow[] = (["refundable", "all_pay"] as const).map((mode) => {
    const g = extGoals.filter((x) => x.mode === mode && x.kind === "goal");
    const hit = g.filter((x) => x.result === "hit").length;
    const missed = g.filter((x) => x.result === "missed").length;
    return { mode, goals: g.length, hit, missed, cancelled: g.length - hit - missed, completion: { x: hit, y: hit + missed }, pledgers: g.reduce((s, x) => s + x.pledgers, 0), pledges: g.reduce((s, x) => s + x.pledges, 0) };
  });

  return {
    from: events[0]?.t ?? null,
    to: events.at(-1)?.t ?? null,
    events: events.length,
    streamers,
    targets,
    modes,
    retention,
    letters,
    channels: channels.size,
    excluded: { streamers: [...builder].filter((s) => slugs.has(s)), viewers: exclude.size },
  };
}

/** An amount in a unit: "$4.90" for dollars, "12.5 CKB" otherwise. */
export function money(amount: string, symbol: string, decimals: number): string {
  const v = BigInt(amount);
  const scale = 10n ** BigInt(decimals);
  if (symbol === "USD") {
    const cents = (v * 100n + scale / 2n) / scale;
    return `$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
  }
  const hundredths = (v * 100n + scale / 2n) / scale;
  const whole = hundredths / 100n;
  const frac = (hundredths % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} ${symbol}`;
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const yesNo = (m: boolean | null) => (m === null ? "not yet" : m ? "yes" : "no");

export function markdown(r: Report, made: number, source: string): string {
  const out: string[] = [];
  out.push("# Pilot report", "");
  const span = r.from === null ? "" : day(r.from) === day(r.to!) ? `, on ${day(r.from)}` : `, ${day(r.from)} to ${day(r.to!)}`;
  out.push(`Made ${new Date(made).toISOString().slice(0, 16).replace("T", " ")} UTC from ${r.events} events in ${source}${span}.`);
  out.push("Only streamers outside the team count. Builder streams are listed, not counted. Under 20, a share is written as \"x of y\".", "");
  out.push("## Against the build plan's targets", "", "| Measure | Target | Result | Met |", "|---|---|---|---|");
  for (const t of r.targets) out.push(`| ${t.measure} | ${t.target} | ${t.result} | ${yesNo(t.met)} |`);
  out.push("", "## Streamers", "", "| Streamer | Sessions | Opened | Tapped | Paid | Taps fired (free) | Not charged | Charged | Goals hit |", "|---|---|---|---|---|---|---|---|---|");
  for (const s of r.streamers)
    out.push(`| ${s.slug}${s.builder ? " (builder, not counted)" : ""} | ${s.sessions.length} | ${s.opened} | ${s.tappers} | ${s.paidTappers} | ${s.tapsFired} (${s.freeFired}) | ${s.notCharged} | ${money(s.charged, s.symbol, s.decimals)} | ${s.goals ? `${s.goalsHit} of ${s.goals}` : "–"} |`);
  if (!r.streamers.length) out.push("| (none yet) | | | | | | | | |");
  out.push("", "## Refundable or all-pay goals", "", "| Mode | Goals | Hit | Missed | Hit rate | Pledgers | Pledges |", "|---|---|---|---|---|---|---|");
  for (const m of r.modes) out.push(`| ${m.mode === "all_pay" ? "All-pay" : "Refundable"} | ${m.goals} | ${m.hit} | ${m.missed} | ${m.completion.y ? ratioText(m.completion) : "–"} | ${m.pledgers} | ${m.pledges} |`);
  if (r.retention.length) {
    out.push("", "## Coming back", "", "| Streamer | Paid in session 1 | Paid again later |", "|---|---|---|");
    for (const x of r.retention) out.push(`| ${x.slug} | ${x.first} | ${x.returned} |`);
  }
  out.push("", "## Letters of intent", "");
  if (!r.letters.length) out.push("None entered yet.");
  else {
    out.push("| From | Date | Fee | Currency |", "|---|---|---|---|");
    for (const l of r.letters) out.push(`| ${l.from}${l.builder ? " (builder, not counted)" : ""} | ${l.date} | ${l.fee} | ${l.currency} |`);
  }
  out.push(
    "",
    "## How it is counted",
    "",
    "- **Session:** the stream taking taps. Windows less than 15 minutes apart are one session. A window shorter than 5 minutes with no taps isn't counted.",
    "- **Opened:** distinct addresses that loaded the pay page, once a day. An address is a keyed hash, so people behind one address count once, and a phone that changes networks may count twice.",
    "- **Tapped:** distinct viewers with a tap that fired or was released, free or paid. A viewer is a keyed hash of their wallet's lock args. Before they sign in, it is their node's key, so the same person on two devices may count twice until they sign in.",
    "- **Funded:** a viewer with three or more paid taps that fired. A paid tap needs a channel with money in it, so this also counts channels opened before the record began. Free taps never count here.",
    "- **Came back:** of the viewers who made a paid tap in a streamer's first session, those who made one in a later session of the same streamer. Only streamers with a second session count. Free taps don't count. The record can't tell whether a viewer was prompted to come back.",
    "- **Goals:** goal and vote results from the streamer's signed record. Cancelled goals aren't in the hit rate.",
    "- **Stuck pledges:** pledges the hub saw paid that the record leaves without an end, plus any difference between the hub's count and the record.",
    `- **Left out:** ${r.excluded.streamers.length ? `the builder's streams (${r.excluded.streamers.join(", ")})` : "no builder streams"}, and ${r.excluded.viewers ? `${r.excluded.viewers} viewer${r.excluded.viewers === 1 ? "" : "s"} marked as the team's` : "no viewers marked as the team's"}.`,
  );
  return `${out.join("\n")}\n`;
}
