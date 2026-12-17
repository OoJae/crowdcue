/**
 * The evidence the status page shows beside the live numbers: the load runs (docs/m6) and the
 * failure drills (docs/m4), copied into dist/evidence/ as they are, with a summary the page reads.
 *
 *   evidence/summary.json         what the page shows: one entry per run and per drill
 *   evidence/data/<run>.json      each run's raw record, as committed
 *   evidence/data/m4/<drill>.json each drill's raw record
 *   evidence/charts/<chart>.svg   the charts `pnpm charts` drew from the runs
 *
 * Missing docs (a build from a partial checkout) leave the page without that panel, not broken.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The charts each run may have, in the order the page shows them. */
const CHARTS = ["regions", "regions-breakdown", "throughput", "latency", "breakdown", "hub-cpu", "fired"];
const REGIONS = { "us-west2": "US West (California)", "europe-west4": "EU West (Amsterdam)", "asia-southeast1": "Southeast Asia (Singapore)" };
/** drills.json names each drill by a short key; the raw records are named for what they do. */
const DRILL_FILES = { hide: "drill-hide-tab", agent: "drill-kill-agent", hub: "drill-restart-hub", cut: "drill-cut-streamer", wipe: "drill-wipe-storage", wdown: "drill-watchtower-down", overflow: "drill-overflow" };
/** The records use the design's node letters (H, S, W); the page says what each one is. */
const DRILL_TITLES = {
  hide: "Hide a viewer's tab mid-goal",
  agent: "Kill the streamer's agent",
  hub: "Restart the hub mid-goal",
  cut: "Cut the hub-to-streamer link for 20 s",
  wipe: "Wipe a viewer's browser storage; the watchtower recovers the money",
  wdown: "Watchtower down when a viewer starts",
  overflow: "Flood one streamer with taps past the relay's cap",
};

const pct = (d) => (d && typeof d.p50 === "number" ? { p50: d.p50, p95: d.p95 } : null);

/** The steady phase as offered: its taps over the span of their presses (the phase's own duration runs on until the last tap ends). */
function offered(j) {
  const at = (j.samples ?? []).filter((s) => s.phase === "steady" && typeof s.at === "number").map((s) => s.at);
  if (at.length < 2) return null;
  const seconds = (Math.max(...at) - Math.min(...at)) / 1000;
  return seconds > 0 ? { seconds: Math.round(seconds), perS: Math.round((at.length / seconds) * 10) / 10 } : null;
}

function runSummary(name, j, charts) {
  const steady = j.phases?.steady;
  const offer = offered(j);
  return {
    name,
    file: `data/${name}.json`,
    chain: j.chain ?? null,
    network: j.network ?? "local",
    startedAt: j.startedAt ?? null,
    pass: j.pass === true,
    checks: Array.isArray(j.checks) ? { passed: j.checks.filter((c) => c.ok).length, total: j.checks.length } : null,
    taps: Array.isArray(j.samples) ? j.samples.length : (j.overall?.taps ?? null),
    viewers: j.setup?.viewers ?? null,
    streamers: j.setup?.streamers ?? null,
    steady:
      steady && offer
        ? { seconds: offer.seconds, offeredPerS: offer.perS, heldPerS: steady.heldPerSecond ?? null, taps: steady.taps, fired: steady.fired, toScreen: pct(steady.tapToScreen), toFired: pct(steady.tapToFired), toHeld: pct(steady.tapToHeld) }
        : null,
    regions: j.regions
      ? Object.entries(j.regions).map(([id, r]) => ({ id, label: REGIONS[id] ?? id, taps: r.taps, toHeld: pct(r.tapToHeld), toScreen: pct(r.tapToScreen), toFired: pct(r.tapToFired) }))
      : null,
    notes: Array.isArray(j.notes) ? j.notes.slice(0, 4) : [],
    charts,
  };
}

/** A record from tools/e2e/src/hosted.ts: copied, summed up, and with its screenshots if asked. */
function viewerRun(m6, outDir, name, { shots: withShots }) {
  const file = join(m6, `${name}.json`);
  const h = JSON.parse(readFileSync(file, "utf8"));
  copyFileSync(file, join(outDir, "data", `${name}.json`));
  let shots = [];
  if (withShots) {
    const shotDir = join(m6, name);
    const order = ["pay-arrive", "pay-first-tap", "overlay-alert", "pay-paid-tap", "pay-withdrawn", "pay-goal-held", "stage-goal-full", "stage-goal-reached", "pay-goal-charged", "pay-goal-released", "stage-goal-missed"];
    const rank = (f) => { const i = order.indexOf(f.replace(/\.png$/, "")); return i < 0 ? order.length : i; };
    shots = existsSync(shotDir) ? readdirSync(shotDir).filter((f) => f.endsWith(".png")).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)) : [];
    if (shots.length) mkdirSync(join(outDir, name), { recursive: true });
    for (const f of shots) copyFileSync(join(shotDir, f), join(outDir, name, f));
  }
  const checks = Array.isArray(h.checks) ? h.checks : [];
  return {
    file: `data/${name}.json`,
    startedAt: h.startedAt ?? null,
    chain: h.chain ?? null,
    pass: h.pass === true,
    checks: { passed: checks.filter((c) => c.ok).length, total: checks.length },
    timings: h.timings ?? {},
    paidTap: h.paidTap ?? null,
    withdrawal: h.withdrawal ?? null,
    shots: shots.map((f) => `${name}/${f}`),
  };
}

export function buildEvidence(docsDir, outDir) {
  const m6 = join(docsDir, "m6");
  const m4 = join(docsDir, "m4");
  const summary = { runs: [], drills: null, hosted: null, template: null, fresh: null, stage: null };
  if (!existsSync(m6) && !existsSync(m4)) return null;
  mkdirSync(join(outDir, "data", "m4"), { recursive: true });
  mkdirSync(join(outDir, "charts"), { recursive: true });

  const chartDir = join(m6, "charts");
  const chartFiles = existsSync(chartDir) ? new Set(readdirSync(chartDir).filter((f) => f.endsWith(".svg"))) : new Set();
  for (const f of chartFiles) copyFileSync(join(chartDir, f), join(outDir, "charts", f));

  if (existsSync(m6)) {
    for (const f of readdirSync(m6).filter((f) => /^load-[a-z0-9-]+\.json$/.test(f)).sort()) {
      const name = f.slice(0, -5);
      const j = JSON.parse(readFileSync(join(m6, f), "utf8"));
      copyFileSync(join(m6, f), join(outDir, "data", f));
      const charts = CHARTS.map((c) => `${name}-${c}.svg`).filter((c) => chartFiles.has(c)).map((c) => `charts/${c}`);
      summary.runs.push(runSummary(name, j, charts));
    }
  }

  if (existsSync(join(m4, "drills.json"))) {
    for (const f of readdirSync(m4).filter((f) => /^drills?(-[a-z0-9-]+)?\.json$/.test(f))) copyFileSync(join(m4, f), join(outDir, "data", "m4", f));
    const d = JSON.parse(readFileSync(join(m4, "drills.json"), "utf8"));
    summary.drills = {
      file: "data/m4/drills.json",
      chain: d.chain ?? null,
      startedAt: d.startedAt ?? null,
      pass: d.pass === true,
      drills: (d.drills ?? []).map((x) => {
        const file = DRILL_FILES[x.drill];
        return { key: x.drill, title: DRILL_TITLES[x.drill] ?? x.title, pass: x.pass === true, checks: x.checks, durationS: x.durationS, file: file && existsSync(join(m4, `${file}.json`)) ? `data/m4/${file}.json` : null };
      }),
    };
  }

  // A new viewer's path on these hosted services (tools/e2e/src/hosted.ts), with its screenshots.
  if (existsSync(join(m6, "hosted.json"))) summary.hosted = viewerRun(m6, outDir, "hosted", { shots: true });

  // A streamer node deployed from the public Railway template (tools/e2e/src/template.ts), and a
  // new viewer on it. The viewer run's screenshots match the ones above, so only its record is copied.
  // The run funded by the hub's start-up grant (template-grant) is shown when there is one: it is
  // the path a new streamer takes now. The earlier run, funded by hand, stays in docs/m6.
  const templateName = existsSync(join(m6, "template-grant.json")) ? "template-grant" : "template";
  const template = join(m6, `${templateName}.json`);
  if (existsSync(template)) {
    const t = JSON.parse(readFileSync(template, "utf8"));
    copyFileSync(template, join(outDir, "data", `${templateName}.json`));
    const checks = Array.isArray(t.checks) ? t.checks : [];
    summary.template = {
      file: `data/${templateName}.json`,
      startedAt: t.startedAt ?? null,
      chain: t.chain ?? null,
      code: typeof t.template === "string" ? t.template : null,
      image: t.image ?? null,
      pass: t.pass === true,
      checks: { passed: checks.filter((c) => c.ok).length, total: checks.length },
      timings: t.timings ?? {},
      funding: t.funding ? { kind: t.funding.kind === "grant" ? "grant" : "manual", ckb: t.funding.ckb ?? null, link: t.funding.link ?? null } : null,
      viewer: existsSync(join(m6, `${templateName}-hosted.json`)) ? viewerRun(m6, outDir, `${templateName}-hosted`, { shots: false }) : null,
    };
  }

  // The always-on stage (tools/stage): a new viewer's taps through it (hosted.ts with
  // CROWDCUE_STAGE_URL), and a viewer's pledges to the goals it keeps open (hosted-goal.ts).
  const stageViewer = existsSync(join(m6, "stage-hosted.json")) ? viewerRun(m6, outDir, "stage-hosted", { shots: true }) : null;
  let stageGoal = null;
  if (existsSync(join(m6, "hosted-goal.json"))) {
    const g = JSON.parse(readFileSync(join(m6, "hosted-goal.json"), "utf8"));
    const run = viewerRun(m6, outDir, "hosted-goal", { shots: true });
    stageGoal = { ...run, reached: g.reached ?? null, missed: g.missed ?? null };
    if (!stageGoal.stage && typeof g.stage === "string") stageGoal.stage = g.stage;
  }
  if (stageViewer || stageGoal) summary.stage = { url: stageGoal?.stage ?? null, viewer: stageViewer, goal: stageGoal };

  // The README's commands run from a fresh checkout on a clean machine (tools/fresh), with the
  // scripted demo's own record beside it.
  const fresh = join(m6, "fresh.json");
  if (existsSync(fresh)) {
    const f = JSON.parse(readFileSync(fresh, "utf8"));
    copyFileSync(fresh, join(outDir, "data", "fresh.json"));
    const demo = join(m6, "fresh-demo.json");
    if (existsSync(demo)) copyFileSync(demo, join(outDir, "data", "fresh-demo.json"));
    const steps = Array.isArray(f.steps) ? f.steps : [];
    summary.fresh = {
      file: "data/fresh.json",
      demoFile: existsSync(demo) ? "data/fresh-demo.json" : null,
      startedAt: f.startedAt ?? null,
      mode: f.mode ?? null,
      machine: f.machine ? { os: f.machine.os ?? null, arch: f.machine.arch ?? null, node: f.machine.node ?? null, pnpm: f.machine.pnpm ?? null, image: f.machine.image ?? null } : null,
      files: f.checkout?.files ?? null,
      durationMs: f.durationMs ?? null,
      pass: f.pass === true,
      steps: steps.map((s) => ({ id: s.id, command: s.command, ok: s.ok === true, skipped: s.skipped === true, ms: s.ms ?? null, tests: s.tests ?? null, verdict: Array.isArray(s.verdicts) ? (s.verdicts.at(-1) ?? null) : null })),
      demo: f.demo ?? null,
    };
  }

  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary));
  return summary;
}
