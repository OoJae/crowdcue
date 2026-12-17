import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Letter, analyse, markdown, parseRecord } from "./report.js";

/**
 * pnpm pilot:report [--from <activity.jsonl | relay URL>] [--builder slug,slug] [--exclude who,who]
 *                   [--letters <file.json>] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--out <dir>]
 *
 * --from a relay URL reads GET /api/pilot/activity with the token in CROWDCUE_PILOT_TOKEN (never on
 * the command line, where it would land in shell history). Writes pilot-report.md and .json.
 */
const args = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const list = (name: string) => (arg(name) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const date = (name: string) => {
  const v = arg(name);
  if (!v) return undefined;
  const t = Date.parse(v.length === 10 ? `${v}T00:00:00Z` : v);
  if (!Number.isFinite(t)) throw new Error(`--${name}: not a date: ${v}`);
  return t;
};

const root = resolve(import.meta.dirname, "../../..");
/** Paths given on the command line are from where pnpm was run, not this package's folder. */
const here = process.env.INIT_CWD ?? process.cwd();
const given = arg("from");
if (!given) {
  console.error("usage: pnpm pilot:report --from <activity.jsonl | relay URL> [--builder slug,slug] [--exclude who,who] [--letters file.json] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--out dir]");
  process.exit(2);
}
const isUrl = /^https?:\/\//.test(given);
const from = isUrl ? given : resolve(here, given);
const out = arg("out") ? resolve(here, arg("out")!) : join(root, "docs/m7");

async function read(source: string): Promise<string> {
  if (!isUrl) return readFileSync(source, "utf8");
  const token = process.env.CROWDCUE_PILOT_TOKEN;
  if (!token) throw new Error("set CROWDCUE_PILOT_TOKEN to the relay's pilot.token to read its record");
  const res = await fetch(`${source.replace(/\/+$/, "")}/api/pilot/activity`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`the relay answered ${res.status} for its activity record`);
  return res.text();
}

const text = await read(from);
const { events, skipped } = parseRecord(text);
const lettersFile = arg("letters");
const letters: Letter[] = lettersFile ? JSON.parse(readFileSync(resolve(here, lettersFile), "utf8")) : [];
const since = date("since");
const until = date("until");
const report = analyse(events, { builder: list("builder"), exclude: list("exclude"), letters, ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}) });
const made = Date.now();
const source = isUrl ? new URL(from).host : "the relay's record";
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "pilot-report.md"), markdown(report, made, source));
writeFileSync(join(out, "pilot-report.json"), `${JSON.stringify({ made, source, skipped, ...report }, null, 2)}\n`);
console.log(`${report.events} events (${skipped} lines skipped), ${report.streamers.length} streamers; wrote ${join(out, "pilot-report.md")} and .json`);
for (const t of report.targets) console.log(`  ${t.met === null ? "·" : t.met ? "✓" : "✗"} ${t.measure}: ${t.result} (target ${t.target})`);
