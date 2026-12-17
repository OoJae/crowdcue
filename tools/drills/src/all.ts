/**
 * Every M4 drill, one after another, on devnet B.
 *
 *   pnpm drills                  (devnet B running, `pnpm -r build` done)
 *   pnpm drills hide cut         (only these)
 *
 * Each drill runs in its own process, as `pnpm drill:<name>` would, and writes its own
 * docs/m4/drill-<name>.json. This writes docs/m4/drills.json: one line per drill, pass or fail.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OUT } from "./lib.ts";

/** In the order the plan lists them. `report` is the name each drill writes its JSON under. */
const DRILLS = [
  { key: "hide", file: "hide-tab.ts", report: "hide-tab", title: "Hide a tab mid-goal" },
  { key: "agent", file: "kill-agent.ts", report: "kill-agent", title: "Kill the agent" },
  { key: "hub", file: "restart-hub.ts", report: "restart-hub", title: "Restart H mid-goal" },
  { key: "cut", file: "cut-streamer.ts", report: "cut-streamer", title: "Cut the S link for 20 s" },
  { key: "wipe", file: "wipe-storage.ts", report: "wipe-storage", title: "Wipe IndexedDB and recover through W" },
  { key: "wdown", file: "watchtower-down.ts", report: "watchtower-down", title: "W down at start" },
  { key: "overflow", file: "overflow.ts", report: "overflow", title: "Force an admission overflow" },
];

const only = process.argv.slice(2).filter((a) => !a.startsWith("-"));
/** Passed on to each drill. (A drill's --control is its own run: `pnpm drill:<name> --control`.) */
const pass = process.argv.slice(2).filter((a) => a === "--verbose" || a === "--headed");
const unknown = only.filter((k) => !DRILLS.some((d) => d.key === k));
if (unknown.length) {
  console.error(`no such drill: ${unknown.join(", ")}. Drills: ${DRILLS.map((d) => d.key).join(", ")}`);
  process.exit(2);
}
const run = DRILLS.filter((d) => !only.length || only.includes(d.key));

const startedAt = new Date().toISOString();
const results: Array<{ drill: string; title: string; pass: boolean; checks: string; durationS: number; exit: number | null }> = [];
for (const d of run) {
  console.log(`\n==== ${d.title} (${d.key}) ====`);
  const t0 = Date.now();
  const p = spawnSync(join(import.meta.dirname, "../node_modules/.bin/tsx"), [join(import.meta.dirname, d.file), ...pass], { stdio: "inherit", env: process.env });
  const file = join(OUT, `drill-${d.report}.json`);
  // A report older than this run belongs to an earlier one: the drill died before writing its own.
  const report = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { startedAt: string; pass: boolean; checks: Array<{ ok: boolean }> }) : null;
  const fresh = report && Date.parse(report.startedAt) >= t0 - 1000 ? report : null;
  results.push({
    drill: d.key,
    title: d.title,
    pass: p.status === 0 && !!fresh?.pass,
    checks: fresh ? `${fresh.checks.filter((c) => c.ok).length}/${fresh.checks.length}` : "no report",
    durationS: Math.round((Date.now() - t0) / 100) / 10,
    exit: p.status,
  });
}

const allPass = results.length > 0 && results.every((x) => x.pass);
writeFileSync(join(OUT, "drills.json"), `${JSON.stringify({ startedAt, chain: "devnet", pass: allPass, drills: results }, null, 2)}\n`);
console.log("\n==== Drills ====");
for (const x of results) console.log(`${x.pass ? "PASS" : "FAIL"}  ${x.title.padEnd(40)} ${x.checks.padStart(9)}  ${x.durationS}s`);
console.log(`\n${allPass ? "PASS" : "FAIL"}: ${results.filter((x) => x.pass).length}/${results.length} drills. Wrote docs/m4/drills.json`);
process.exit(allPass ? 0 : 1);
