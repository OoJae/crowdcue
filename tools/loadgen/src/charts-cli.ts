/**
 * Draws the charts for every load run in docs/m6 (load-*.json) into docs/m6/charts.
 *
 *   pnpm charts
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cdf, lineChart, segmentedBar, stackedBars } from "./charts.ts";
import type { HubSample } from "./crowd.ts";
import { type Summary, type TapSample, perSecond } from "./stats.ts";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const DIR = join(ROOT, "docs/m6");
const OUT = join(DIR, "charts");
mkdirSync(OUT, { recursive: true });

interface Run {
  profile: "real" | "ramp";
  chain: string;
  setup: { viewers: number; streamers: number; workers?: Array<{ name: string; region: string; viewers: number }>; overlays?: { region: string } };
  phases?: Record<string, Summary>;
  steps?: Array<{ rate: number; summary: Summary }>;
  hub: HubSample[];
  perSecond: Array<{ s: number; pressed: number; fired: number; capped: number; other: number }>;
  samples: TapSample[];
  /** A WAN run: the steady phase's summary for each region the viewers ran in. */
  regions?: Record<string, Summary>;
  /** A WAN run: each hosted service's CPU (vCPUs) and memory, Railway's 30-second samples, ms since the run began. */
  railway?: { services: Record<string, { cpu: Array<[number, number]>; memoryMb: Array<[number, number]> }> };
}

const PHASE_NAMES: Record<string, string> = { steady: "Steady", "burst-1": "1 tap each at once", "burst-3": "3 taps each at once" };
const PART_NAMES: Record<string, string> = { invoice: "Invoice", toStreamer: "Viewer → hub → streamer", queue: "Waiting to fire", overlay: "Overlay", settle: "Settle", receipt: "Receipt to viewer" };
/** Railway's regions, by the names its dashboard gives them. */
const REGION_NAMES: Record<string, string> = { "us-west2": "US West (California)", "us-east4": "US East (Virginia)", "europe-west4": "EU West (Amsterdam)", "asia-southeast1": "Southeast Asia (Singapore)" };
const regionName = (g: string) => REGION_NAMES[g] ?? g;
const PART_KEYS = ["invoice", "toStreamer", "queue", "overlay", "settle", "receipt"] as const;
const where = (r: Run) => (r.chain === "devnet" ? "devnet, every node on one machine" : "CKB testnet, over the public internet");
const written: string[] = [];
const write = (file: string, svg: string) => {
  writeFileSync(join(OUT, file), `${svg}\n`);
  written.push(`docs/m6/charts/${file}`);
};

for (const file of readdirSync(DIR).filter((f) => /^load-.*\.json$/.test(f) && !f.includes("quick") && !f.includes("smoke"))) {
  const r = JSON.parse(readFileSync(join(DIR, file), "utf8")) as Run;
  const base = file.replace(/\.json$/, "");
  const who = `${r.setup.viewers} viewers, ${r.setup.streamers} streamers, one hub`;

  if (r.profile === "real" && r.phases) {
    const phases = ["steady", "burst-1", "burst-3"].filter((p) => r.phases![p]);
    const series = phases.map((p) => ({ name: PHASE_NAMES[p]!, points: cdf(r.samples.filter((x) => x.phase === p && x.outcome === "fired" && x.end !== undefined).map((x) => x.end! - x.at)) }));
    const p99 = Math.max(...phases.map((p) => r.phases![p]!.tapToFired.p99 ?? 0));
    write(`${base}-latency.svg`, lineChart({ title: "Press to “Fired”, with every limit as deployed", subtitle: `Share of fired taps at or below each time · ${who} · ${where(r)}`, xLabel: "milliseconds from the press", yLabel: "% of fired taps", series, xMax: Math.max(2500, Math.ceil((p99 * 1.1) / 500) * 500), yMax: 100, refs: [{ axis: "x", value: 2000, label: "target p95: 2,000 ms" }], xUnit: " ms", yUnit: "%" }));

    const st = r.phases.steady;
    if (st) {
      const parts = Object.entries(st.parts).filter(([, v]) => v.p50 !== null).map(([k, v]) => ({ name: PART_NAMES[k] ?? k, value: v.p50! }));
      write(`${base}-breakdown.svg`, segmentedBar({ title: "Where a tap's time goes", subtitle: `Median of each part, steady phase · ${who} · ${where(r)}`, parts, unit: "ms", note: `Medians of each part; they need not add up to the median press → “Fired” (${(st.tapToFired.p50 ?? 0).toLocaleString("en-US")} ms).` }));
    }

    if (!r.regions) {
      const ps = perSecond(r.samples);
      write(`${base}-throughput.svg`, lineChart({ title: "Taps a second through the hub", subtitle: `Pressed and fired, each second of the run · ${who} · ${where(r)}`, xLabel: "seconds since the run began", yLabel: "taps a second", series: [{ name: "Pressed", points: ps.map((x) => [x.s, x.pressed]) }, { name: "Fired", points: ps.map((x) => [x.s, x.fired]) }], xUnit: " s", yUnit: "/s" }));
    }
  }

  // A WAN run: each region's taps on their own, and the hosted hub's CPU as Railway measured it.
  if (r.regions && r.setup.workers?.length) {
    const regions = r.setup.workers.map((w) => w.region).filter((g) => r.regions![g]);
    const layout = `hub and streamers in ${regionName("us-east4")}, overlays in ${regionName(r.setup.overlays?.region ?? "europe-west4")}`;
    const screen = r.samples.filter((x) => x.phase === "steady" && x.outcome === "fired" && x.s?.acked !== undefined);
    const p99 = Math.max(...regions.map((g) => r.regions![g]!.tapToScreen.p99 ?? 0));
    write(
      `${base}-regions.svg`,
      lineChart({
        title: "Press to on screen, from each region",
        subtitle: `Share of fired taps on screen at or below each time, steady phase · ${layout} · ${who} · ${where(r)}`,
        xLabel: "milliseconds from the press to the overlay firing",
        yLabel: "% of fired taps",
        series: regions.map((g) => ({ name: regionName(g), points: cdf(screen.filter((x) => x.region === g).map((x) => x.s!.acked! - x.at)) })),
        xMax: Math.max(2500, Math.ceil((p99 * 1.1) / 500) * 500),
        yMax: 100,
        refs: [
          { axis: "x", value: 800, label: "target p50: 800 ms" },
          { axis: "x", value: 2000, label: "target p95: 2,000 ms" },
        ],
        xUnit: " ms",
        yUnit: "%",
      }),
    );
    // Offered against carried, at steady load: taps a second in 5-second windows.
    const steady = r.samples.filter((x) => x.phase === "steady");
    const t0 = Math.min(...steady.map((x) => x.at));
    const t1 = Math.max(...steady.map((x) => x.end ?? x.at));
    const WIN = 5000;
    const windows = Math.ceil((t1 - t0) / WIN);
    const rate = (times: number[]): Array<[number, number]> => {
      const c = new Array<number>(windows).fill(0);
      for (const t of times) {
        const k = Math.floor((t - t0) / WIN);
        if (k >= 0 && k < windows) c[k]!++;
      }
      return c.map((v, k) => [k * 5 + 2.5, v / 5]);
    };
    const offered = steady.length / ((Math.max(...steady.map((x) => x.at)) - t0) / 1000);
    write(
      `${base}-throughput.svg`,
      lineChart({
        title: "What the hub carried at steady load",
        subtitle: `Taps a second in 5-second windows, steady phase: pressed, held at the streamers' nodes, and fired on the viewers' pages · ${who} · ${where(r)}`,
        xLabel: "seconds since the steady phase began",
        yLabel: "taps a second",
        series: [
          { name: "Pressed", points: rate(steady.map((x) => x.at)) },
          { name: "Held at the streamers", points: rate(steady.flatMap((x) => (x.s?.received !== undefined ? [x.s.received] : []))) },
          { name: "Fired", points: rate(steady.flatMap((x) => (x.outcome === "fired" && x.end !== undefined ? [x.end] : []))) },
        ],
        refs: [{ axis: "y", value: Math.round(offered * 10) / 10, label: `offered: ${(Math.round(offered * 10) / 10).toLocaleString("en-US")} a second` }],
        markers: true,
        xUnit: " s",
        yUnit: "/s",
      }),
    );
    write(
      `${base}-regions-breakdown.svg`,
      stackedBars({
        title: "Where a tap's time goes, from each region",
        subtitle: `Median of each part of a fired tap, steady phase · ${layout} · ${who}`,
        parts: PART_KEYS.map((k) => PART_NAMES[k]!),
        rows: regions.map((g) => ({ name: regionName(g), values: PART_KEYS.map((k) => r.regions![g]!.parts[k]?.p50 ?? 0) })),
        unit: "ms",
        xLabel: "milliseconds, medians of each part",
        note: `Medians of each part; they need not add up to a region's median press → “Fired” (${regions.map((g) => `${regionName(g)} ${(r.regions![g]!.tapToFired.p50 ?? 0).toLocaleString("en-US")} ms`).join(", ")}).`,
      }),
    );
  }
  // Railway reports a missing sample as exactly 0 (a running hub's idle floor is 2–5% of a core), so those are left out.
  const hubCpu = r.railway?.services.hub?.cpu.filter(([t, v]) => t >= 0 && v !== 0);
  if (hubCpu?.length) {
    const taps = r.samples.filter((x) => x.phase !== "warmup");
    const first = Math.min(...taps.map((x) => x.at));
    const last = Math.max(...taps.map((x) => x.end ?? x.at));
    write(
      `${base}-hub-cpu.svg`,
      lineChart({
        title: "The hosted hub's CPU over the run",
        subtitle: `fnn and the relay in one Railway service, % of one core, Railway's 30-second averages (samples Railway reported as exactly 0 are gaps, left out) · ${who} · ${where(r)}`,
        xLabel: "minutes since the run began",
        yLabel: "% of one core",
        series: [{ name: "Hub CPU", points: hubCpu.map(([t, v]) => [Math.round(t / 600) / 100, Math.round(v * 1000) / 10]) }],
        refs: [
          { axis: "x", value: Math.round(first / 600) / 100, label: "taps begin" },
          { axis: "x", value: Math.round(last / 600) / 100, label: "taps end" },
        ],
        markers: true,
        xUnit: " min",
        yUnit: "%",
      }),
    );
  }

  if (r.profile === "ramp" && r.steps?.length) {
    const st = r.steps;
    const setup = "Per-streamer limits raised; the stand-in VTube Studio runs hotkeys at the real one's pace, 12 a second per streamer";
    write(
      `${base}-latency.svg`,
      lineChart({
        title: "Press to held, on screen and “Fired”, as the rate goes up",
        subtitle: `${setup} · ${who} · ${where(r)}`,
        xLabel: "taps a second offered, across the hub",
        yLabel: "milliseconds",
        series: [
          { name: "Held at the streamer, p95", points: st.map((x) => [x.rate, x.summary.tapToHeld?.p95 ?? 0]) },
          { name: "On screen, p95", points: st.map((x) => [x.rate, x.summary.tapToScreen?.p95 ?? 0]) },
          { name: "“Fired” on the page, p95", points: st.map((x) => [x.rate, x.summary.tapToFired.p95 ?? 0]) },
        ],
        refs: [{ axis: "y", value: 2000, label: "target 2,000 ms" }],
        markers: true,
        xUnit: "/s offered",
        yUnit: " ms",
      }),
    );
    write(
      `${base}-fired.svg`,
      lineChart({
        title: "What the hub carried, and what fired",
        subtitle: `Taps a second, against taps offered · ${setup} · ${who} · ${where(r)}`,
        xLabel: "taps a second offered, across the hub",
        yLabel: "taps a second",
        series: [
          { name: "Offered", points: st.map((x) => [x.rate, x.rate]) },
          { name: "Held at the streamer", points: st.map((x) => [x.rate, x.summary.heldPerSecond ?? 0]) },
          { name: "Fired", points: st.map((x) => [x.rate, x.summary.firedPerSecond ?? 0]) },
        ],
        refs: [{ axis: "y", value: 12 * r.setup.streamers, label: `VTube Studio's pace: ${12 * r.setup.streamers}/s` }],
        markers: true,
        xUnit: "/s offered",
        yUnit: "/s",
      }),
    );
  }

  const cpu = (r.hub ?? []).filter((h) => h.cpu !== null);
  if (cpu.length) write(`${base}-hub-cpu.svg`, lineChart({ title: "The hub's CPU", subtitle: `fnn on the hub, % of one core, each second · ${who} · ${where(r)}`, xLabel: "seconds since the run began", yLabel: "% of one core", series: [{ name: "Hub CPU", points: cpu.map((h) => [Math.round(h.t / 1000), h.cpu!]) }], xUnit: " s", yUnit: "%" }));
}

console.log(written.length ? `Wrote ${written.length} charts:\n  ${written.join("\n  ")}` : "No load runs in docs/m6 yet: run pnpm load first.");
