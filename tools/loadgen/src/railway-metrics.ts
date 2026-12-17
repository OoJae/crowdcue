/**
 * The hosted services' CPU and memory over a run, as Railway measured them: `railway metrics --raw`,
 * one sample every 30 seconds. The WAN run (wan.ts) collects them when it ends; this also fills them
 * into a run written without them:
 *
 *   pnpm railway-metrics load-wan     adds `railway` to docs/m6/load-wan.json
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PROJECT = "52d6a023-ae57-4159-bbb9-e122380f7c28";

/** One service's samples: [milliseconds since the run began, value]. CPU in vCPUs (1 = one core busy), memory in MB. */
export interface ServiceSeries {
  cpu: Array<[number, number]>;
  memoryMb: Array<[number, number]>;
}

interface Raw {
  measurements?: Record<string, Array<{ ts: string; value: number }>>;
}

/** One service's CPU and memory from `since` to `until`, on the run's clock (`epoch`: when it began). */
export function serviceSeries(service: string, since: Date, until: Date, epoch: number): ServiceSeries {
  const r = spawnSync("railway", ["metrics", "-p", PROJECT, "-e", "production", "-s", service, "--since", since.toISOString(), "--until", until.toISOString(), "--cpu", "--memory", "--raw", "--json"], { encoding: "utf8", maxBuffer: 16 * 2 ** 20 });
  if (r.status !== 0) throw new Error(`railway metrics for ${service}: ${r.stderr.slice(0, 200)}`);
  const m = (JSON.parse(r.stdout) as Raw).measurements ?? {};
  const at = (xs: Array<{ ts: string; value: number }> | undefined, k: number) => (xs ?? []).map((x) => [Date.parse(x.ts) - epoch, Math.round(x.value * k * 1e4) / 1e4] as [number, number]);
  return { cpu: at(m.CPU_USAGE, 1), memoryMb: at(m.MEMORY_USAGE_GB, 1000) };
}

/** Every service's series, a minute either side of the run. A service Railway can't answer for is left out, with why. */
export function runSeries(services: string[], startedAt: Date, finishedAt: Date): { services: Record<string, ServiceSeries>; missing: Record<string, string>; sampleSeconds: 30 } {
  const out: Record<string, ServiceSeries> = {};
  const missing: Record<string, string> = {};
  const since = new Date(startedAt.getTime() - 60_000);
  const until = new Date(finishedAt.getTime() + 60_000);
  for (const s of services) {
    try {
      out[s] = serviceSeries(s, since, until, startedAt.getTime());
    } catch (e) {
      missing[s] = (e as Error).message;
    }
  }
  return { services: out, missing, sampleSeconds: 30 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const name = process.argv[2];
  if (!name) throw new Error("usage: pnpm railway-metrics <run name, as in docs/m6/<name>.json>");
  const file = join(process.cwd(), "../../docs/m6", `${name}.json`);
  const d = JSON.parse(readFileSync(file, "utf8")) as { startedAt: string; finishedAt: string; setup: { workers?: Array<{ name: string }> }; samples: Array<{ streamer: string }>; railway?: unknown };
  const streamers = [...new Set(d.samples.map((x) => x.streamer))].sort();
  const services = ["hub", ...streamers, ...(d.setup.workers ?? []).map((w) => w.name)];
  d.railway = runSeries(services, new Date(d.startedAt), new Date(d.finishedAt));
  writeFileSync(file, `${JSON.stringify(d, null, 1)}\n`);
  const r = d.railway as ReturnType<typeof runSeries>;
  console.log(`Added Railway's CPU and memory for ${Object.keys(r.services).join(", ")} to ${file}${Object.keys(r.missing).length ? `; missing: ${JSON.stringify(r.missing)}` : ""}`);
}
