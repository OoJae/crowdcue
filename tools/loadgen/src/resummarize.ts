/**
 * Recomputes a load run's summaries from its own samples with the current stats code, and writes
 * them back into the file. The samples are not touched.
 *
 *   pnpm --filter @crowdcue/loadgen resummarize docs/m6/load-devnet.json [more.json …]
 *
 * Used once on 2026-12-15: until then "held" in the summaries was the viewer's own node reporting
 * its payment in flight (the first hop), not the streamer's node holding the money. The summaries
 * now take held from the streamer's times (`s.received`), and the viewer's moment is `tapToInFlight`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Summary, type TapSample, summarize } from "./stats.ts";

const files = process.argv.slice(2);
if (!files.length) {
  console.error("usage: resummarize <run.json> [more.json …]");
  process.exit(64);
}

/** The ramp's stop rule (tools/loadgen/src/local.ts): fewer than 90% held, or p95 press → held over 2 s. */
const stops = (s: Summary) => (s.heldRate ?? 0) < 0.9 || (s.tapToHeld.p95 ?? Number.POSITIVE_INFINITY) > 2000;

for (const file of files) {
  const path = resolve(file);
  const r = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
  const samples = r.samples as TapSample[];
  if (r.phases) for (const k of Object.keys(r.phases)) r.phases[k] = summarize(samples.filter((x) => x.phase === k));
  if (r.steps) {
    r.steps = (r.steps as Array<{ rate: number }>).map((st) => ({ rate: st.rate, summary: summarize(samples.filter((x) => x.phase === "ramp" && x.step === st.rate)) }));
    const first = (r.steps as Array<{ rate: number; summary: Summary }>).find((st) => stops(st.summary));
    r.stopRule = {
      rule: "stop once fewer than 90% of a step's taps are held at the streamer's node, or their p95 press → held passes 2 s",
      stopsAt: first?.rate ?? null,
      note: "The run itself judged each step by the viewer's first hop, so it went on to the last step; every step's taps are in the samples.",
    };
  }
  if (r.overall) r.overall = summarize(samples.filter((x) => x.phase !== "warmup"));
  if (r.regions && !Array.isArray(r.regions)) for (const k of Object.keys(r.regions)) r.regions[k] = summarize(samples.filter((x) => x.region === k && x.phase === "steady"));
  r.summarized = {
    at: new Date().toISOString(),
    by: "tools/loadgen/src/resummarize.ts",
    why: "held = the streamer's node holding the money (s.received); the viewer's first hop is tapToInFlight",
  };
  writeFileSync(path, `${JSON.stringify(r, null, 1)}\n`);
  console.log(`${file}: summaries recomputed from ${samples.length} samples${r.stopRule ? `; the ramp's stop rule stops at ${r.stopRule.stopsAt ?? "no step"} taps a second` : ""}`);
}
