/**
 * The public status page (/status): the hosted hub, live, from the relay's /api/status, beside the
 * load runs and failure drills behind it (evidence/summary.json, built from docs/m6 and docs/m4).
 * Live numbers and synthetic ones are kept in separate, labelled panels.
 */
import { PAUSE_COPY, type PauseReason } from "@crowdcue/protocol";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Wordmark } from "../ui/bits.js";
import "./status.css";

const REFRESH_MS = 10_000;
/** The run as deployed (synced writes on, 2 taps a second), and the one that found the stalls. */
const FEATURED = "load-wan-2";
const STRESS = "load-wan-6";

type Phase = "opening" | "open" | "closing" | "closed";
type ClosedHow = "cooperative" | "force" | "other";

interface Status {
  generatedAt: number;
  chain: "dev" | "testnet" | "mainnet";
  explorer: string | null;
  hub: { up: boolean; version: string | null; pubkey: string | null; peers: number | null; relayUptimeS: number; feePercent: number };
  watchtower: { configured: boolean; up: boolean | null; recovered?: { returned: number; returning: number; waiting: number; returnedCkb: string } | null; log?: string | null };
  streamers: Array<{ slug: string; online: boolean; paused: PauseReason | null }>;
  channels: {
    open: { viewer: number; streamer: number };
    opening: number;
    closing: number;
    hubSideCkb: string;
    heldCkb: string;
    closed: Record<ClosedHow, number>;
    recent: Array<{ kind: "viewer" | "streamer"; openedAt: number; phase: Phase; closed: ClosedHow | null; fundingTx: string | null; closeTx: string | null }>;
  } | null;
  totals: { since: number; totals: Record<string, number>; days: Array<{ date: string; counts: Record<string, number> }> };
  goals: Array<{ slug: string; id: string; title: string; kind: "goal" | "vote"; result: "hit" | "missed" | "cancelled"; closedAt: number; charged: string }>;
}

interface Pct {
  p50: number;
  p95: number;
}
interface Run {
  name: string;
  file: string;
  chain: string | null;
  network: string;
  startedAt: string | null;
  pass: boolean;
  checks: { passed: number; total: number } | null;
  taps: number | null;
  viewers: number | null;
  streamers: number | null;
  steady: { seconds: number; offeredPerS: number; heldPerS: number | null; taps: number; fired: number; toScreen: Pct | null; toFired: Pct | null; toHeld: Pct | null } | null;
  regions: Array<{ id: string; label: string; taps: number; toHeld: Pct | null; toScreen: Pct | null; toFired: Pct | null }> | null;
  charts: string[];
}
interface Hosted {
  file: string;
  startedAt: string | null;
  chain: string | null;
  pass: boolean;
  checks: { passed: number; total: number };
  timings: Partial<Record<"pageToEffectsMs" | "firstTapToFiredMs" | "pageToFirstFireMs" | "fundedOpenMs" | "pageToFundedWalletMs" | "paidTapToFiredMs" | "withdrawClosedMs" | "withdrawOnChainMs", number>>;
  paidTap: { effect: string; charged: string; freeTapsFired?: number } | null;
  withdrawal: { channelLeft: string; arrived: string } | null;
  shots: string[];
}
interface TemplateRunRecord {
  file: string;
  startedAt: string | null;
  chain: string | null;
  code: string | null;
  image: string | null;
  pass: boolean;
  checks: { passed: number; total: number };
  timings: Partial<Record<"deploySuccessMs" | "relayConnectedMs" | "studioMs" | "fundedOnChainMs" | "hubReadyAfterFundingMs" | "hubReadyMs", number>>;
  funding: { kind?: "grant" | "manual"; ckb: string | null; link: string | null } | null;
  viewer: Hosted | null;
}
interface FreshRunRecord {
  file: string;
  demoFile: string | null;
  startedAt: string | null;
  mode: string | null;
  machine: { os: string | null; arch: string | null; node: string | null; pnpm: string | null; image: string | null } | null;
  files: number | null;
  durationMs: number | null;
  pass: boolean;
  steps: Array<{ id: string; command: string; ok: boolean; skipped: boolean; ms: number | null; tests: { packages: number; passed: number; failed: number } | null; verdict: string | null }>;
  demo: { pass: boolean; checks: { passed: number; total: number }; timings: Partial<Record<"startToLinksMs" | "pageToFirstFireMs" | "channelReadyMs" | "paidTapToFiredMs", number>> } | null;
}
interface StageGoalRun extends Omit<Hosted, "timings"> {
  timings: Partial<Record<"fundedOpenMs" | "pledgeToHeldMs" | "closeToChargedMs", number>>;
  reached: { goal: string; pledged: string; fee: string; before: string; after: string } | null;
  missed: { goal: string; pledged: string; before: string; after: string } | null;
}
interface StageRecord {
  url: string | null;
  viewer: Hosted | null;
  goal: StageGoalRun | null;
}
interface Evidence {
  hosted?: Hosted | null;
  stage?: StageRecord | null;
  template?: TemplateRunRecord | null;
  fresh?: FreshRunRecord | null;
  runs: Run[];
  drills: { file: string; chain: string | null; startedAt: string | null; pass: boolean; drills: Array<{ key: string; title: string; pass: boolean; checks: string; durationS: number; file: string | null }> } | null;
}

// ---- Formatting -----------------------------------------------------------------------------------

const n = (v: number) => v.toLocaleString("en-US");
const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${n(Math.round(v))} ms`);
const pct = (p: Pct | null) => (p ? `${ms(p.p50)} / ${ms(p.p95)}` : "–");
const short = (hash: string) => `${hash.slice(0, 8)}…${hash.slice(-6)}`;
const day = (t: number | string) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function ago(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

function span(seconds: number): string {
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} days`;
}

const CHAIN = { dev: "a local test chain", testnet: "the CKB testnet", mainnet: "CKB mainnet" } as const;
const PHASE: Record<Phase, string> = { opening: "Opening", open: "Open", closing: "Closing", closed: "Closed" };
const CLOSED: Record<ClosedHow, string> = { cooperative: "Closed together", force: "Force-closed", other: "Never funded" };
const RESULT = { hit: "Reached", missed: "Missed", cancelled: "Cancelled" } as const;

// ---- Data ---------------------------------------------------------------------------------------

function useLive(): { status: Status | null; error: boolean; fetchedAt: number } {
  const [state, setState] = useState<{ status: Status | null; error: boolean; fetchedAt: number }>({ status: null, error: false, fetchedAt: 0 });
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const res = await fetch("/api/status", { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const status = (await res.json()) as Status;
        if (!stop) setState({ status, error: false, fetchedAt: Date.now() });
      } catch {
        if (!stop) setState((s) => ({ ...s, error: true }));
      }
      if (!stop) timer = setTimeout(load, document.hidden ? REFRESH_MS * 3 : REFRESH_MS);
    };
    void load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);
  return state;
}

function useEvidence(): Evidence | null | "none" {
  const [e, setE] = useState<Evidence | null | "none">(null);
  useEffect(() => {
    fetch("/evidence/summary.json")
      .then((r) => (r.ok ? (r.json() as Promise<Evidence>) : Promise.reject(new Error(String(r.status)))))
      .then(setE, () => setE("none"));
  }, []);
  return e;
}

function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

// ---- Pieces -------------------------------------------------------------------------------------

function Dot({ state }: { state: "up" | "down" | "idle" }) {
  return <span class={`dot dot-${state}`} aria-hidden="true" />;
}

function Tile({ label, value, note, tone }: { label: string; value: preact.ComponentChildren; note?: preact.ComponentChildren; tone?: "good" | "bad" }) {
  return (
    <div class={`tile${tone ? ` tile-${tone}` : ""}`}>
      <div class="tile-label">{label}</div>
      <div class="tile-value">{value}</div>
      {note && <div class="tile-note">{note}</div>}
    </div>
  );
}

function Tx({ hash, explorer }: { hash: string | null; explorer: string | null }) {
  if (!hash) return <span class="faint">–</span>;
  return explorer ? (
    <a class="mono" href={`${explorer}${hash}`} target="_blank" rel="noopener noreferrer" title={hash}>
      {short(hash)}
    </a>
  ) : (
    <span class="mono" title={hash}>
      {short(hash)}
    </span>
  );
}

/** What W took from force-closed channels and sent back to each viewer's own address (the watch proxy's public log). */
function Returned({ r, log }: { r: NonNullable<Status["watchtower"]["recovered"]>; log: string | null }) {
  const total = r.returned + r.returning + r.waiting;
  const link = log && (
    <>
      {" · "}
      <a href={log} target="_blank" rel="noopener noreferrer">
        the log
      </a>
    </>
  );
  return total === 0 ? (
    <Tile label="Returned by the watchtower" value="None needed" tone="good" note={<>No viewer's channel has been closed by force{link}</>} />
  ) : (
    <Tile
      label="Returned by the watchtower"
      value={`${n(r.returned)} of ${n(total)}`}
      tone={r.waiting === 0 ? "good" : undefined}
      note={
        <>
          Viewers' shares of force-closed channels, back at their own address: {r.returnedCkb} CKB
          {r.returning ? ` · ${r.returning} on the way` : ""}
          {link}
        </>
      }
    />
  );
}

// ---- Live panel ---------------------------------------------------------------------------------

function Live({ s, now }: { s: Status; now: number }) {
  const live = s.streamers.filter((x) => x.online && !x.paused).length;
  const c = s.channels;
  const t = s.totals.totals;
  const watch = !s.watchtower.configured ? "idle" : s.watchtower.up ? "up" : "down";
  return (
    <>
      <section aria-labelledby="now">
        <h2 id="now">Right now</h2>
        <div class="tiles">
          <Tile
            label="Hub"
            tone={s.hub.up ? "good" : "bad"}
            value={
              <>
                <Dot state={s.hub.up ? "up" : "down"} /> {s.hub.up ? "Up" : "Not answering"}
              </>
            }
            note={`${s.hub.version ? `fnn ${s.hub.version} · ` : ""}relay up ${span(s.hub.relayUptimeS)} · ${s.hub.feePercent}% fee`}
          />
          <Tile
            label="Watchtower"
            tone={watch === "up" ? "good" : watch === "down" ? "bad" : undefined}
            value={
              <>
                <Dot state={watch} /> {watch === "up" ? "Up" : watch === "down" ? "Not answering" : "Not set up"}
              </>
            }
            note="Returns a viewer's money if their channel is ever closed by force"
          />
          <Tile label="Streamers live" value={`${live} of ${s.streamers.length}`} note={s.streamers.length ? null : "None registered"} />
          <Tile label="Open channels" value={c ? n(c.open.viewer + c.open.streamer) : "–"} note={c ? `${n(c.open.viewer)} viewers · ${n(c.open.streamer)} streamers${c.opening ? ` · ${c.opening} opening` : ""}` : "The hub's node isn't answering"} />
          <Tile label="Held in payments now" value={c ? `${c.heldCkb} CKB` : "–"} note="Locked hop by hop until the effect fires or is let go" />
        </div>
        {s.streamers.length > 0 && (
          <ul class="streamers">
            {s.streamers.map((x) => (
              <li key={x.slug}>
                <Dot state={x.online && !x.paused ? "up" : "idle"} /> <a href={`/s/${x.slug}`}>{x.slug}</a> <span class="faint">{x.online && !x.paused ? "Live · taking effects" : x.paused ? PAUSE_COPY[x.paused] : "Offline"}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="since">
        <h2 id="since">Since {day(s.totals.since)}</h2>
        <div class="tiles">
          <Tile label="Taps fired" value={n(t.tapsFired ?? 0)} note="Charged, because the overlay confirmed the effect ran" />
          <Tile label="Didn't fire" value={n(t.tapsNotFired ?? 0)} note="Not charged: the held payment was let go" />
          <Tile label="Free taps fired" value={n(t.freeTapsFired ?? 0)} note="Paid by the hub; counted in taps fired too" />
          <Tile label="Viewer channels accepted" value={n(t.viewerChannelsAccepted ?? 0)} />
        </div>
        <p class="faint small">Counted by the relay and kept across restarts.</p>
      </section>

      <section aria-labelledby="channels">
        <h2 id="channels">Channels</h2>
        {c ? (
          <>
            <div class="tiles">
              <Tile label="Force-closes" value={n(c.closed.force)} tone={c.closed.force === 0 ? "good" : undefined} note="One side closed without the other" />
              {s.watchtower.recovered && <Returned r={s.watchtower.recovered} log={s.watchtower.log ?? null} />}
              <Tile label="Closed together" value={n(c.closed.cooperative)} note="Withdrawals and cash-outs" />
              <Tile label="Hub's side of open channels" value={`${c.hubSideCkb} CKB`} />
            </div>
            <p class="faint small">Every channel the hub's node has had. Transactions open in the CKB explorer.</p>
            {c.recent.length > 0 ? (
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Opened</th>
                      <th scope="col">With</th>
                      <th scope="col">State</th>
                      <th scope="col">Funding</th>
                      <th scope="col">Closing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.recent.map((r, i) => (
                      <tr key={i}>
                        <td>{ago(r.openedAt, now)}</td>
                        <td>{r.kind === "viewer" ? "A viewer" : "A streamer"}</td>
                        <td>{r.closed ? CLOSED[r.closed] : PHASE[r.phase]}</td>
                        <td>
                          <Tx hash={r.fundingTx} explorer={s.explorer} />
                        </td>
                        <td>
                          <Tx hash={r.closeTx} explorer={s.explorer} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p class="empty">No channels yet.</p>
            )}
          </>
        ) : (
          <p class="empty">The hub's node isn't answering right now.</p>
        )}
      </section>

      <section aria-labelledby="goals">
        <h2 id="goals">Crowd goals</h2>
        {s.goals.length > 0 ? (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Ended</th>
                  <th scope="col">Streamer</th>
                  <th scope="col">Goal</th>
                  <th scope="col">Result</th>
                  <th scope="col" class="num">
                    Charged
                  </th>
                  <th scope="col">Signed record</th>
                </tr>
              </thead>
              <tbody>
                {s.goals.map((g) => (
                  <tr key={`${g.slug}:${g.id}`}>
                    <td>{ago(g.closedAt, now)}</td>
                    <td>{g.slug}</td>
                    <td>{g.title}</td>
                    <td>{RESULT[g.result]}</td>
                    <td class="num">{(Number(g.charged) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 8 })} CKB</td>
                    <td>
                      <a href={`/s/${encodeURIComponent(g.slug)}/goal/${encodeURIComponent(g.id)}`}>Check it</a> ·{" "}
                      <a href={`/api/s/${encodeURIComponent(g.slug)}/goals/${encodeURIComponent(g.id)}/log`}>JSON</a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="empty">No goal has ended on this hub yet. A goal's record holds the streamer's signed outcome and the hub's own signed count of the pledges.</p>
        )}
      </section>
    </>
  );
}

// ---- Evidence panels ----------------------------------------------------------------------------

function LoadTests({ e }: { e: Evidence }) {
  const newest = (a: Run, b: Run) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "");
  const wan = e.runs.filter((r) => r.network === "wan").sort(newest);
  const local = e.runs.filter((r) => r.network !== "wan");
  const featured = e.runs.find((r) => r.name === FEATURED);
  const stress = e.runs.find((r) => r.name === STRESS);
  const charts = [
    featured?.charts.find((c) => c.endsWith("-regions.svg")) && { src: featured.charts.find((c) => c.endsWith("-regions.svg"))!, caption: `${FEATURED}: press to on screen, by region` },
    featured?.charts.find((c) => c.endsWith("-regions-breakdown.svg")) && { src: featured.charts.find((c) => c.endsWith("-regions-breakdown.svg"))!, caption: `${FEATURED}: where the time goes, by region` },
    stress?.charts.find((c) => c.endsWith("-throughput.svg")) && { src: stress.charts.find((c) => c.endsWith("-throughput.svg"))!, caption: `${STRESS}: taps a second, with the three stalls` },
  ].filter(Boolean) as Array<{ src: string; caption: string }>;
  return (
    <section class="synthetic" aria-labelledby="load">
      <div class="badge">Synthetic</div>
      <h2 id="load">Load tests</h2>
      <p>
        Our own test viewers, not live traffic. Each run used 50 viewer nodes (fnn 0.10.1) in California, Amsterdam and Singapore, paying 5 streamer nodes through this hub's own image on Railway, on the CKB testnet. Every number is from the run's raw record, linked.
      </p>
      {wan.length > 0 && (
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Date</th>
                <th scope="col">Steady phase offered</th>
                <th scope="col" class="num">
                  Held at streamers
                </th>
                <th scope="col" class="num">
                  Press → on screen, p50 / p95
                </th>
                <th scope="col" class="num">
                  Checks
                </th>
              </tr>
            </thead>
            <tbody>
              {wan.map((r) => (
                <tr key={r.name} class={r.name === FEATURED ? "featured" : undefined}>
                  <td>
                    <a href={`/evidence/${r.file}`}>{r.name}</a>
                    {r.name === FEATURED && <span class="tag">as deployed</span>}
                  </td>
                  <td>{r.startedAt ? day(r.startedAt) : "–"}</td>
                  <td>{r.steady ? `${r.steady.offeredPerS} a second for ${span(r.steady.seconds)}` : "–"}</td>
                  <td class="num">{r.steady?.heldPerS != null ? `${r.steady.heldPerS} a second` : "–"}</td>
                  <td class="num">{pct(r.steady?.toScreen ?? null)}</td>
                  <td class="num">{r.checks ? `${r.checks.passed} of ${r.checks.total}` : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {featured?.regions && (
        <>
          <h3>By region, {FEATURED}</h3>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Viewers in</th>
                  <th scope="col" class="num">
                    Taps
                  </th>
                  <th scope="col" class="num">
                    Press → held at the streamer
                  </th>
                  <th scope="col" class="num">
                    Press → on screen
                  </th>
                  <th scope="col" class="num">
                    Press → "Fired" on the page
                  </th>
                </tr>
              </thead>
              <tbody>
                {featured.regions.map((g) => (
                  <tr key={g.id}>
                    <td>{g.label}</td>
                    <td class="num">{n(g.taps)}</td>
                    <td class="num">{pct(g.toHeld)}</td>
                    <td class="num">{pct(g.toScreen)}</td>
                    <td class="num">{pct(g.toFired)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p class="faint small">p50 / p95, over the whole run.</p>
        </>
      )}
      {charts.length > 0 && (
        <div class="charts">
          {charts.map((c) => (
            <figure key={c.src}>
              <a href={`/evidence/${c.src}`}>
                <img src={`/evidence/${c.src}`} alt={c.caption} loading="lazy" />
              </a>
              <figcaption>{c.caption}</figcaption>
            </figure>
          ))}
        </div>
      )}
      <details>
        <summary>Every run's raw record and charts</summary>
        <ul class="files">
          {e.runs.map((r) => (
            <li key={r.name}>
              <a href={`/evidence/${r.file}`}>{r.name}.json</a> <span class="faint">{r.network === "wan" ? "testnet, three regions" : "local chain, one machine"}</span>
              {r.charts.length > 0 && (
                <span class="faint">
                  {" · "}
                  {r.charts.map((c, i) => (
                    <span key={c}>
                      {i > 0 && ", "}
                      <a href={`/evidence/${c}`}>{c.replace(`charts/${r.name}-`, "").replace(".svg", "")}</a>
                    </span>
                  ))}
                </span>
              )}
            </li>
          ))}
        </ul>
        {local.length > 0 && <p class="faint small">The local-chain runs measure the software alone, with every node on one machine.</p>}
      </details>
    </section>
  );
}

const SHOT_CAPTIONS: Record<string, string> = {
  "pay-arrive": "The pay page, as a new viewer first sees it",
  "pay-first-tap": "The first tap: a passkey, and the effect fired, free",
  "overlay-alert": "The streamer's overlay, showing the alert",
  "pay-paid-tap": "A paid tap, with the limit's meter",
  "pay-withdrawn": "After the withdrawal",
};
const ckbOf = (shannons: string) => `${(Number(BigInt(shannons)) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 8 })} CKB`;

function HostedRun({ h }: { h: Hosted }) {
  const t = h.timings;
  const rows: Array<[string, number | undefined, string?]> = [
    ["Open the pay page until the effects show", t.pageToEffectsMs],
    ["First tap until it fired, free (the passkey is made in between)", t.firstTapToFiredMs, t.pageToFirstFireMs !== undefined ? `${ms(t.pageToFirstFireMs)} from opening the page` : undefined],
    ["Until the treasury-funded wallet is ready (testnet blocks)", t.fundedOpenMs, t.pageToFundedWalletMs !== undefined ? `${ms(t.pageToFundedWalletMs)} from opening the page` : undefined],
    ["A paid tap until it fired", t.paidTapToFiredMs, h.paidTap ? `charged ${ckbOf(h.paidTap.charged)}: the price plus the hub's 5%` : undefined],
    ["Withdraw until the money is on chain", t.withdrawOnChainMs, h.withdrawal ? `${ckbOf(h.withdrawal.arrived)} arrived at the address given` : undefined],
  ];
  return (
    <section class="synthetic" aria-labelledby="hosted">
      <div class="badge">Scripted</div>
      <h2 id="hosted">A new viewer, on these services</h2>
      <p>
        A script plays a viewer on a phone that has never seen the page, with Chromium's stand-in passkey; everything it talks to is the real thing: this hub, the streamer node <code>oojae</code> and the CKB testnet. Run {h.startedAt ? `on ${day(h.startedAt)}` : ""}, {h.checks.passed} of {h.checks.total} checks passed.{" "}
        <a href={`/evidence/${h.file}`}>Raw record</a>
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col" class="num">
                Took
              </th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, v, note]) => (
              <tr key={label}>
                <td>{label}</td>
                <td class="num">{v === undefined ? "–" : ms(v)}</td>
                <td class="faint">{note ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {h.shots.length > 0 && (
        <div class="shots">
          {h.shots.map((src) => {
            const key = src.replace(/^.*\//, "").replace(/\.png$/, "");
            return (
              <figure key={src} class={key.startsWith("overlay") ? "shot-wide" : undefined}>
                <a href={`/evidence/${src}`}>
                  <img src={`/evidence/${src}`} alt={SHOT_CAPTIONS[key] ?? key} loading="lazy" />
                </a>
                <figcaption>{SHOT_CAPTIONS[key] ?? key}</figcaption>
              </figure>
            );
          })}
        </div>
      )}
    </section>
  );
}

const STAGE_SHOTS: Record<string, string> = {
  "overlay-alert": "The stage, after a new viewer's tap",
  "stage-goal-reached": "The goal reached: Boss mode on the stage",
  "pay-goal-charged": "The pledge charged, and the signed record checked",
  "pay-goal-released": "The next goal missed: the pledge released, not charged",
};

function StageRun({ r }: { r: StageRecord }) {
  const url = r.url ?? "https://stage-production-c713218c.up.railway.app";
  const v = r.viewer;
  const g = r.goal;
  const keyOf = (src: string) => src.replace(/^.*\//, "").replace(/\.png$/, "");
  const wide = (key: string) => key.startsWith("overlay") || key.startsWith("stage");
  // The stage's wide shots on one row, then the phone's.
  const all = [...(v?.shots ?? []), ...(g?.shots ?? [])].filter((src) => STAGE_SHOTS[keyOf(src)]);
  const shots = [...all.filter((src) => wide(keyOf(src))), ...all.filter((src) => !wide(keyOf(src)))];
  const rows: Array<[string, number | undefined, string?]> = g
    ? [
        ["A new viewer pledges a goal's whole target, until it is held in their own channel", g.timings.pledgeToHeldMs, g.reached ? `${ckbOf(g.reached.pledged)}, plus ${ckbOf(g.reached.fee)} held for the hub's 5%` : undefined],
        ["The streamer closes the goal, until the pledge is charged", g.timings.closeToChargedMs, g.reached ? `reached: Boss mode fired on the stage; the wallet paid ${ckbOf((BigInt(g.reached.before) - BigInt(g.reached.after)).toString())}` : undefined],
        ["A pledge to the next goal, which closes short of its target", undefined, g.missed ? `missed: ${ckbOf(g.missed.pledged)} released; the balance came back to ${g.missed.after === g.missed.before ? "the shannon" : "within " + ckbOf((BigInt(g.missed.before) - BigInt(g.missed.after)).toString())}` : undefined],
      ]
    : [];
  return (
    <section class="synthetic" aria-labelledby="stage">
      <div class="badge">Scripted</div>
      <h2 id="stage">The always-on stage</h2>
      <p>
        The <a href={url}>stage</a> is a stand-in streamer that is live all the time, so anyone can tap and watch the effect happen. Its page is the overlay of a real streamer node, deployed from the template above and funded by the hub's grant. The overlay code is the real one; the VTube Studio and OBS it drives are the tests' stand-ins, and the page draws the avatar from what they were asked to do. The payments are real, on the CKB testnet, and each is settled only after the stage ran the effect. It keeps a refundable crowd goal open too.
      </p>
      {v && (
        <p>
          A new viewer's taps through it{v.startedAt ? `, on ${day(v.startedAt)}` : ""}: {v.checks.passed} of {v.checks.total} checks passed
          {v.timings.firstTapToFiredMs !== undefined ? `; the first tap fired, free, in ${ms(v.timings.firstTapToFiredMs)}` : ""}
          {v.timings.paidTapToFiredMs !== undefined ? `, a paid one in ${ms(v.timings.paidTapToFiredMs)}` : ""}
          {v.paidTap ? `, charged ${ckbOf(v.paidTap.charged)}` : ""}. <a href={`/evidence/${v.file}`}>Raw record</a>
        </p>
      )}
      {g && (
        <>
          <p>
            A viewer's pledges to its goals{g.startedAt ? `, on ${day(g.startedAt)}` : ""}: {g.checks.passed} of {g.checks.total} checks passed. <a href={`/evidence/${g.file}`}>Raw record</a>
          </p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Step</th>
                  <th scope="col" class="num">
                    Took
                  </th>
                  <th scope="col">Result</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(([label, t, note]) => (
                  <tr key={label}>
                    <td class="wrap">{label}</td>
                    <td class="num">{t === undefined ? "–" : ms(t)}</td>
                    <td class="wrap faint">{note ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {shots.length > 0 && (
        <div class="shots">
          {shots.map((src) => {
            const key = src.replace(/^.*\//, "").replace(/\.png$/, "");
            return (
              <figure key={src} class={key.startsWith("overlay") || key.startsWith("stage") ? "shot-wide" : undefined}>
                <a href={`/evidence/${src}`}>
                  <img src={`/evidence/${src}`} alt={STAGE_SHOTS[key]} loading="lazy" />
                </a>
                <figcaption>{STAGE_SHOTS[key]}</figcaption>
              </figure>
            );
          })}
        </div>
      )}
    </section>
  );
}

function TemplateRun({ r }: { r: TemplateRunRecord }) {
  const t = r.timings;
  const v = r.viewer?.timings ?? {};
  const deploy = r.code ? `https://railway.com/deploy/${r.code}` : null;
  const grant = r.funding?.kind === "grant";
  const rows: Array<[string, number | undefined, preact.ComponentChildren?]> = [
    ["Deploy requested, until Railway's deploy passed its healthcheck", t.deploySuccessMs],
    ["… until the node reached the relay", t.relayConnectedMs],
    [grant ? "… until the studio signed in with the generated setup code and showed the node's wallet" : "… until the studio signed in with the generated setup code and showed the empty wallet", t.studioMs],
    grant
      ? [`… until the hub's start-up grant of ${r.funding?.ckb ?? "–"} CKB was in the wallet, with nobody touching the node`, t.fundedOnChainMs, r.funding?.link ? <a href={r.funding.link}>The grant's transaction</a> : undefined]
      : [
          `${r.funding?.ckb ?? "–"} CKB sent to the node's wallet, until committed`,
          t.fundedOnChainMs,
          r.funding?.link ? <><a href={r.funding.link}>Transaction</a>: in place of a start-up grant</> : undefined,
        ],
    ["… until the hub's channel to the node was ready (testnet blocks)", t.hubReadyAfterFundingMs, t.hubReadyMs !== undefined ? `${ms(t.hubReadyMs)} from the deploy request` : undefined],
    ["A new viewer opens its pay page, until the first tap fired, free", v.pageToFirstFireMs],
    ["A paid tap, until it fired", v.paidTapToFiredMs, r.viewer?.paidTap ? `charged ${ckbOf(r.viewer.paidTap.charged)}` : undefined],
    ["Withdraw, until the money was on chain", v.withdrawOnChainMs, r.viewer?.withdrawal ? `${ckbOf(r.viewer.withdrawal.arrived)} arrived` : undefined],
  ];
  return (
    <section class="synthetic" aria-labelledby="template">
      <div class="badge">Scripted</div>
      <h2 id="template">A new streamer, from the Railway template</h2>
      <p>
        A script deploys the public template, with the image {r.image ? <code>{r.image}</code> : ""}, into a new Railway project with an invite's three values, as a streamer would from its deploy page. {grant ? "The hub sends the new node its start-up grant by itself; the script only watches the wallet, then" : "It funds the node's wallet, and"} waits for the hub's channel. Then the viewer above does it all again on the new node. Run {r.startedAt ? `on ${day(r.startedAt)}` : ""}, {r.checks.passed} of {r.checks.total} checks passed
        {r.viewer ? `, and ${r.viewer.checks.passed} of ${r.viewer.checks.total} for the viewer` : ""}.{" "}
        {deploy && (
          <>
            <a href={deploy}>The template</a> ·{" "}
          </>
        )}
        <a href={`/evidence/${r.file}`}>Raw record</a>
        {r.viewer && (
          <>
            {" "}
            · <a href={`/evidence/${r.viewer.file}`}>The viewer's record</a>
          </>
        )}
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col" class="num">
                Took
              </th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, val, note]) => (
              <tr key={label}>
                <td>{label}</td>
                <td class="num">{val === undefined ? "–" : ms(val)}</td>
                <td class="faint">{note ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function FreshRun({ r }: { r: FreshRunRecord }) {
  const m = r.machine;
  const result = (s: FreshRunRecord["steps"][number]): preact.ComponentChildren => {
    if (s.skipped) return "Skipped: an earlier step failed";
    if (!s.ok) return "Failed";
    if (s.tests) return `${n(s.tests.passed)} tests passed, in ${s.tests.packages} packages`;
    if (s.id === "demo" && r.demo) {
      const t = r.demo.timings;
      return `${r.demo.checks.passed} of ${r.demo.checks.total} checks${t.pageToFirstFireMs !== undefined ? `: first tap fired, free, ${ms(t.pageToFirstFireMs)} after the page opened` : ""}${t.paidTapToFiredMs !== undefined ? `; a paid tap in ${ms(t.paidTapToFiredMs)}` : ""}`;
    }
    if (s.verdict) return s.verdict.replace(/\. Wrote .*$/, "");
    return "Done";
  };
  const passed = r.steps.filter((s) => s.ok).length;
  return (
    <section class="synthetic" aria-labelledby="fresh">
      <div class="badge">Scripted</div>
      <h2 id="fresh">The README, from a fresh checkout</h2>
      <p>
        A script packs the {r.files ? `${n(r.files)} ` : ""}files a clone of the repository holds, and runs the README's commands as written, as a normal user on a clean machine
        {m?.os ? ` (${m.os}${m.arch ? `, ${m.arch}` : ""}${m.node ? `, Node ${m.node.replace(/^v/, "")}` : ""})` : ""} with nothing else installed. The demo is used as the README describes, by a script with a headless browser. Run {r.startedAt ? `on ${day(r.startedAt)}` : ""}, {passed} of {r.steps.length} steps passed
        {r.durationMs !== null ? `, in ${Math.round(r.durationMs / 60_000)} minutes` : ""}. <a href={`/evidence/${r.file}`}>Raw record</a>
        {r.demoFile && (
          <>
            {" "}
            · <a href={`/evidence/${r.demoFile}`}>The demo's record</a>
          </>
        )}
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Command</th>
              <th scope="col" class="num">
                Took
              </th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {r.steps.map((s) => (
              <tr key={s.id}>
                <td class="wrap">
                  <code>{s.command}</code>
                </td>
                <td class="num">{s.ms === null ? "–" : `${(s.ms / 1000).toFixed(1)} s`}</td>
                <td class={s.ok ? "wrap" : "wrap faint"}>{result(s)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Drills({ d }: { d: NonNullable<Evidence["drills"]> }) {
  return (
    <section class="synthetic" aria-labelledby="drills">
      <div class="badge">Synthetic</div>
      <h2 id="drills">Failure drills</h2>
      <p>
        Each drill breaks one thing on purpose, mid-stream, and checks that no payment was stuck or charged twice. Run {d.startedAt ? `on ${day(d.startedAt)} ` : ""}on {d.chain === "devnet" ? "a local chain" : (d.chain ?? "a test chain")} with the same images.{" "}
        <a href={`/evidence/${d.file}`}>Summary JSON</a>
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Drill</th>
              <th scope="col" class="num">
                Checks passed
              </th>
              <th scope="col" class="num">
                Took
              </th>
              <th scope="col">Result</th>
              <th scope="col">Raw record</th>
            </tr>
          </thead>
          <tbody>
            {d.drills.map((x) => (
              <tr key={x.key}>
                <td>{x.title}</td>
                <td class="num">{x.checks.replace("/", " of ")}</td>
                <td class="num">{x.durationS} s</td>
                <td>{x.pass ? "Passed" : "Failed"}</td>
                <td>{x.file ? <a href={`/evidence/${x.file}`}>JSON</a> : <span class="faint">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---- Page ---------------------------------------------------------------------------------------

function StatusPage() {
  const { status, error, fetchedAt } = useLive();
  const evidence = useEvidence();
  const now = useNow(5_000);
  return (
    <div class="page">
      <header class="top">
        <a href="/" class="home">
          <Wordmark />
        </a>
        <span class="tagline">Status</span>
      </header>
      <main>
        <h1>The hosted hub, live</h1>
        <p class="lede">
          Read from the hub's own Fiber node and relay {status ? `on ${CHAIN[status.chain]}` : ""} each time this page refreshes.{" "}
          {status?.chain !== "mainnet" && <strong>Test money only: testnet CKB has no value.</strong>}
        </p>
        <p class="faint small" role="status">
          {error ? (
            <>
              <Dot state="down" /> Can't reach the hub right now. Trying again…
            </>
          ) : fetchedAt ? (
            `Updated ${ago(fetchedAt, now)}`
          ) : (
            "Loading…"
          )}
        </p>
        {status && <Live s={status} now={now} />}
        {evidence && evidence !== "none" && (
          <>
            {evidence.hosted && <HostedRun h={evidence.hosted} />}
            {evidence.template && <TemplateRun r={evidence.template} />}
            {evidence.stage && <StageRun r={evidence.stage} />}
            {evidence.fresh && <FreshRun r={evidence.fresh} />}
            <LoadTests e={evidence} />
            {evidence.drills && <Drills d={evidence.drills} />}
          </>
        )}
      </main>
      <footer class="foot">
        <a href="/api/status">Live numbers as JSON</a> · <a href="/privacy">Privacy</a>
      </footer>
    </div>
  );
}

render(<StatusPage />, document.getElementById("app")!);
