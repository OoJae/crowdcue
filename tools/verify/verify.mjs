#!/usr/bin/env node
/**
 * pnpm verify: checks the numbers the judge-facing docs claim against the records they come from.
 *
 *   pnpm verify              the claims, then every package's unit tests (a few minutes)
 *   pnpm verify --no-tests   the claims only (seconds)
 *   pnpm verify --live       also the hosted hub and stage, and the newest goal's signed record
 *
 * A claim is a figure in a doc's own words ("(1,129 taps)", "666 ms at the median") worked out
 * from the committed evidence: the load runs in docs/m6, read the way the status page reads them
 * (apps/pay/evidence.mjs). If the evidence changes, or a doc is reworded, the check says which
 * figure in which file no longer matches. The live checks are optional so a change to the hosted
 * testnet during judging can't fail the offline ones.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const args = new Set(process.argv.slice(2));
const HUB = process.env.CROWDCUE_HUB_URL ?? "https://hub-production-eded20a3.up.railway.app";
const STAGE = process.env.CROWDCUE_STAGE_URL ?? "https://stage-production-c713218c.up.railway.app";
const MAINNET_HUB = process.env.CROWDCUE_MAINNET_HUB_URL ?? "https://hub-production-4d8ee646.up.railway.app";
/** The goals of the real-CKB run (docs/m8/mainnet-proof.md): id, mode, result, whether the reward fired (null: none was due). */
const MAINNET_GOALS = [
  ["gmxs1c1sj", "refundable", "hit", true, "reached, Hype fired, the pledge charged"],
  ["gmxs1104g", "refundable", "missed", null, "missed, the pledge released"],
  ["gmxs0ybbm", "refundable", "hit", false, "reached, Hype couldn't fire, the pledge released"],
  ["gmxs0nz10", "all_pay", "missed", null, "all-pay, missed and charged anyway"],
];

const results = [];
const ok = (label, pass, detail = "") => results.push({ label, pass, detail });
const read = (f) => readFileSync(join(ROOT, f), "utf8");
const comma = (n) => n.toLocaleString("en-US");
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
/** Each phrase must appear in its file exactly as written, figures filled in. */
function claim(label, phrases) {
  for (const [file, phrase] of phrases) {
    const found = read(file).includes(phrase);
    ok(`${label}: ${file}`, found, found ? phrase : `expected "${phrase}"`);
  }
}

// ---- The load runs, as the status page reads them ---------------------------------------------
const { buildEvidence } = await import(join(ROOT, "apps/pay/evidence.mjs"));
const scratch = mkdtempSync(join(tmpdir(), "crowdcue-verify-"));
let evidence;
try {
  evidence = buildEvidence(join(ROOT, "docs"), scratch);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (!evidence) {
  console.error("No evidence in docs/m6: is this a full checkout?");
  process.exit(1);
}
const run = (name) => {
  const r = evidence.runs.find((x) => x.name === name);
  if (!r) throw new Error(`no load run ${name} in docs/m6`);
  return r;
};

// The 1,000-tap WAN run: the headline figures.
const k1 = run("load-wan-1k");
const k2 = run("load-wan-2");
ok("load-wan-1k passed every check", k1.pass, `${k1.checks?.passed} of ${k1.checks?.total}`);
const taps = comma(k1.steady.taps);
const p50 = k1.steady.toScreen.p50;
const p95s = (k1.steady.toScreen.p95 / 1000).toFixed(2);
claim("WAN 1k taps", [
  ["README.md", `(${taps} taps)`],
  ["docs/judges.md", `(${taps} taps)`],
  ["docs/m8/submission-draft.md", `(${taps} taps)`],
  ["docs/m8/nervos-talk-post.md", `(${taps} taps)`],
  ["docs/m8/ckboost-answers.md", `${taps} taps all fired`],
  ["apps/pay/llms.txt", `(${taps} taps)`],
]);
const median = `on screen in ${p50} ms at the median and within ${p95s} s for 95% of taps`;
claim("WAN 1k median and p95", [
  ["docs/judges.md", median],
  ["docs/m8/submission-draft.md", median],
  ["docs/m8/nervos-talk-post.md", median],
  ["docs/m8/ckboost-answers.md", median],
  ["apps/pay/llms.txt", median],
]);
// The README gives the range over the two runs at 2 taps a second.
claim("WAN runs at 2 a second", [
  ["README.md", `on screen in ${Math.min(k1.steady.toScreen.p50, k2.steady.toScreen.p50)} to ${Math.max(k1.steady.toScreen.p50, k2.steady.toScreen.p50)} ms at the median`],
  ["README.md", `within ${(Math.max(k1.steady.toScreen.p95, k2.steady.toScreen.p95) / 1000).toFixed(1)} s for 95% of taps`],
]);

// Every WAN run's row in the benchmarks table: on screen p50 / p95, and checks passed.
for (const r of evidence.runs.filter((x) => x.name.startsWith("load-wan"))) {
  const row = read("docs/benchmarks.md").split("\n").find((l) => l.startsWith(`| [${r.name}](`));
  const want = r.steady?.toScreen ? `${comma(r.steady.toScreen.p50)} / ${comma(r.steady.toScreen.p95)} ms` : null;
  const checks = r.checks ? `${r.checks.passed} of ${r.checks.total}` : null;
  ok(`benchmarks row ${r.name}`, !!row && (!want || row.includes(want)) && (!checks || row.includes(checks)), row ? `${want ?? ""} · ${checks ?? ""}` : "no row in docs/benchmarks.md");
}

// Money across the load runs. The quick run is a smoke test of the harness and isn't counted.
const counted = evidence.runs.filter((r) => !r.name.endsWith("-quick"));
const total = comma(counted.reduce((s, r) => s + (r.taps ?? 0), 0));
const nRuns = WORDS[counted.length] ?? String(counted.length);
claim("taps across the load runs", [
  ["docs/benchmarks.md", `Across ${total} taps in ${nRuns} runs`],
  ["docs/m8/ckboost-answers.md", `Across ${total} load-test taps in ${nRuns} runs`],
  ["docs/m8/nervos-talk-post.md", `across ${total} load-test taps`],
]);

// The latest end-to-end records the docs cite.
for (const [file, what] of [
  ["docs/m1/testnet/browser-e2e.json", "the pay page in a browser, testnet"],
  ["docs/m2/testnet/onboarding-e2e.json", "onboarding, testnet"],
  ["docs/m6/template-hosted.json", "a node from the template, hosted"],
  ["docs/m6/stage-hosted.json", "a new viewer on the hosted stage"],
  ["docs/m6/hosted-goal.json", "pledges on the hosted stage"],
]) {
  if (!existsSync(join(ROOT, file))) {
    ok(`e2e record ${file}`, false, "missing");
    continue;
  }
  const j = JSON.parse(read(file));
  const checks = Array.isArray(j.checks) ? j.checks : [];
  const passed = checks.filter((c) => c.pass ?? c.ok ?? c.passed).length;
  const pass = j.pass ?? j.ok ?? (checks.length > 0 && passed === checks.length);
  ok(`e2e record: ${what}`, !!pass, `${checks.length ? `${passed}/${checks.length}` : ""} ${file}`.trim());
}

// ---- Unit tests ---------------------------------------------------------------------------------
if (!args.has("--no-tests")) {
  process.stdout.write("Running every package's unit tests (pnpm -r --no-bail test)…\n");
  const t = spawnSync("pnpm", ["-r", "--no-bail", "test"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" } });
  const out = `${t.stdout}\n${t.stderr}`;
  const passed = [...out.matchAll(/Tests\s+(?:(\d+) failed \| )?(\d+) passed/g)];
  const failed = passed.reduce((s, m) => s + Number(m[1] ?? 0), 0);
  const count = passed.reduce((s, m) => s + Number(m[2]), 0);
  ok("unit tests pass", t.status === 0 && failed === 0, `${count} passed${failed ? `, ${failed} failed` : ""} in ${passed.length} packages`);
  claim("unit test count", [
    ["README.md", `pnpm test              # ${count} unit tests`],
    ["docs/m8/submission-draft.md", `| Unit tests | ${comma(count)} |`],
    ["docs/m8/ckboost-answers.md", `${comma(count)} unit tests`],
    ["apps/pay/llms.txt", `${comma(count)} unit tests`],
  ]);
}

// ---- The hosted testnet, live -------------------------------------------------------------------
if (args.has("--live")) {
  const get = async (url) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    return { status: r.status, type: r.headers.get("content-type") ?? "", body: r.headers.get("content-type")?.includes("json") ? await r.json() : null };
  };
  try {
    const h = await get(`${HUB}/api/health`);
    const demo = h.body?.streamers?.demo ?? h.body?.agents?.demo ?? null;
    ok("hub answers", h.status === 200, HUB);
    ok("hub's treasury has no problem", h.body?.treasury ? h.body.treasury.problem === null : true, h.body?.treasury ? `free slots ${h.body.treasury.slots?.free ?? "?"}` : "no treasury on this hub");
    ok("the demo streamer is online", JSON.stringify(h.body ?? {}).includes('"demo":{"online":true'), demo ? JSON.stringify(demo).slice(0, 60) : "");
    // The site: the home page at /, its brand kit, and the stage page with the brand's fonts.
    const home = await fetch(`${HUB}/`, { signal: AbortSignal.timeout(15_000) });
    const homeHtml = await home.text();
    // GET, like a link preview fetching the share image: the hub serves its pages and files on GET only.
    const og = await fetch(`${HUB}/brand/og.png`, { signal: AbortSignal.timeout(15_000) });
    await og.arrayBuffer();
    ok("hub serves the site", home.status === 200 && homeHtml.includes('data-page="home"') && og.status === 200 && (og.headers.get("content-type") ?? "").includes("image/png"), `${HUB}/ · /brand/og.png ${og.status}`);
    const s = await get(`${STAGE}/api/state`);
    ok("stage is live", s.status === 200 && s.body?.connection === "live", `${STAGE} · ${s.body?.connection}`);
    const v = await fetch(`${STAGE}/demo.mp4`, { headers: { range: "bytes=0-1023" }, signal: AbortSignal.timeout(15_000) });
    await v.arrayBuffer();
    ok("stage serves the demo video", (v.status === 206 || v.status === 200) && (v.headers.get("content-type") ?? "").includes("video/mp4"), `${STAGE}/demo`);
    // The newest ended goal's signed record, checked the way the proof page checks it.
    const goals = await get(`${HUB}/api/s/demo/goals`);
    const last = goals.body?.history?.[0];
    if (last) {
      const [{ checkGoalLog }, info, log] = await Promise.all([import(join(ROOT, "packages/viewer/dist/index.js")), get(`${HUB}/api/s/demo`), get(`${HUB}/api/s/demo/goals/${last.id}/log`)]);
      const r = checkGoalLog(log.body, { slug: "demo", streamerKey: info.body.nodePubkey });
      const hubOk = !log.body.count || log.body.count.hub === info.body.hub.pubkey;
      ok("newest goal's signed record holds up", r.problems.length === 0 && hubOk, `${last.id} (${last.result}): ${r.problems.length ? r.problems.join("; ") : `signed, hub count ${r.hubCount}`} · ${HUB}/s/demo/goal/${last.id}`);
    } else ok("newest goal's signed record holds up", false, "no ended goal on the hub");
  } catch (e) {
    ok("live checks", false, e instanceof Error ? e.message : String(e));
  }
  // The real-CKB run on mainnet: each goal's signed record still holds up, and says what the doc says.
  try {
    const [{ checkGoalLog }, info] = await Promise.all([import(join(ROOT, "packages/viewer/dist/index.js")), get(`${MAINNET_HUB}/api/s/oojae`)]);
    for (const [id, mode, result, fired, words] of MAINNET_GOALS) {
      const log = await get(`${MAINNET_HUB}/api/s/oojae/goals/${id}/log`);
      const r = checkGoalLog(log.body, { slug: "oojae", streamerKey: info.body.nodePubkey });
      const rec = log.body?.record;
      const hubOk = !log.body?.count || log.body.count.hub === info.body.hub.pubkey;
      const says = rec?.goal?.mode === mode && rec?.result === result && (fired === null || rec?.reward?.fired === fired);
      ok(`mainnet goal ${id}: ${words}`, r.problems.length === 0 && hubOk && says, r.problems.length ? r.problems.join("; ") : `signed, hub count ${r.hubCount}, ${rec?.goal?.mode} ${rec?.result} · ${MAINNET_HUB}/s/oojae/goal/${id}`);
    }
  } catch (e) {
    ok("mainnet goal records", false, e instanceof Error ? e.message : String(e));
  }
}

// ---- Report ---------------------------------------------------------------------------------------
const bad = results.filter((r) => !r.pass);
for (const r of results) console.log(`${r.pass ? "✓" : "✗"} ${r.label}${r.detail ? `  (${r.detail})` : ""}`);
console.log(`\n${results.length - bad.length} of ${results.length} checks passed${args.has("--no-tests") ? " (unit tests skipped)" : ""}${args.has("--live") ? "" : " (live checks skipped: --live)"}.`);
process.exit(bad.length ? 1 : 0);
