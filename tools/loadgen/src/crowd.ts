/**
 * The crowd: viewer nodes with channels to H, each driven by the pay page's own paying logic
 * (`@crowdcue/viewer`), and the clock every tap is timed on.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Hex } from "@crowdcue/ckb";
import { type FiberRpc, liveTlcs } from "@crowdcue/fiber-rpc";
import { RelayClient, Viewer, hubChannel, memoryStore, openHubChannel } from "@crowdcue/viewer";
import { type FleetNode, type FleetOptions, startFleet } from "./fleet.ts";
import { type StreamerTimes, type TapSample, outcomeOf } from "./stats.ts";

export interface CrowdViewer {
  i: number;
  node: FleetNode;
  viewer: Viewer;
  /** The streamer this viewer watches. */
  slug: string;
}

type StreamerInfo = Awaited<ReturnType<Viewer["streamer"]>>["info"];

/**
 * Starts the viewers' nodes and gives each a ready channel to the hub with at least `minSpend` on
 * its side. Wallets are funded by `fundWallets` only when a node has no such channel yet.
 */
export async function startCrowd(o: {
  fleet: Omit<FleetOptions, "prefix" | "count">;
  count: number;
  relayUrl: string;
  hub: { pubkey: string; address: string };
  slugs: string[];
  channel: bigint;
  minSpend: bigint;
  fundWallets(to: Array<{ args: Hex; amount: bigint }>): Promise<unknown>;
  parallelOpens?: number;
  log?: (line: string) => void;
}): Promise<{ viewers: CrowdViewer[]; nodes: FleetNode[]; opened: number; relay: RelayClient }> {
  const log = o.log ?? (() => undefined);
  const nodes = await startFleet({ ...o.fleet, prefix: "load-v", count: o.count });
  const relay = new RelayClient(o.relayUrl);
  const need: FleetNode[] = [];
  for (const n of nodes) {
    const ch = await hubChannel(n.rpc, o.hub.pubkey);
    const spend = (await n.rpc.listChannels({ pubkey: o.hub.pubkey as never })).filter((c) => c.state.state_name === "ChannelReady").reduce((a, c) => (BigInt(c.local_balance) > a ? BigInt(c.local_balance) : a), 0n);
    if (ch.state !== "ready" || spend < o.minSpend) need.push(n);
  }
  if (need.length) {
    log(`funding ${need.length} viewer wallets and opening their channels to the hub`);
    // The channel, plus the funding transaction's fee and the wallet's own cell.
    await o.fundWallets(need.map((n) => ({ args: n.args, amount: o.channel + 200n * 100_000_000n })));
    const parallel = o.parallelOpens ?? 8;
    for (let i = 0; i < need.length; i += parallel) {
      await Promise.all(
        need.slice(i, i + parallel).map(async (n) => {
          const hub = (await relay.registerViewer(n.pubkey)).hub;
          await openHubChannel(n.rpc, relay, hub, { fundingAmount: o.channel, timeoutMs: 300_000 });
        }),
      );
      log(`  ${Math.min(i + parallel, need.length)}/${need.length} channels open`);
    }
  }
  const viewers = nodes.map((node, i) => ({ i, node, slug: o.slugs[i % o.slugs.length]!, viewer: new Viewer({ rpc: node.rpc, relay, store: memoryStore(), waitMs: 90_000 }) }));
  return { viewers, nodes, opened: need.length, relay };
}

/** Times every tap against one epoch, and keeps the samples. */
export class Driver {
  readonly samples: TapSample[] = [];
  private readonly info = new Map<string, StreamerInfo>();
  constructor(
    readonly epoch: number,
    private readonly region = "local",
  ) {}

  now(): number {
    return Date.now() - this.epoch;
  }

  /** Looks up each streamer once a phase, as a page does when it loads. */
  async refresh(viewers: CrowdViewer[]): Promise<void> {
    for (const slug of new Set(viewers.map((v) => v.slug))) {
      const v = viewers.find((x) => x.slug === slug)!;
      this.info.set(slug, (await v.viewer.streamer(slug)).info);
    }
  }

  async tap(v: CrowdViewer, effectId: string, phase: string, step?: number): Promise<TapSample> {
    const sample: TapSample = { phase, ...(step !== undefined ? { step } : {}), region: this.region, viewer: v.i, streamer: v.slug, effectId, at: this.now(), outcome: "unfinished:requesting" };
    this.samples.push(sample);
    const info = this.info.get(v.slug);
    if (!info) throw new Error(`no streamer info for ${v.slug}: call refresh() first`);
    try {
      const rec = await v.viewer.tap(info, effectId, (t) => {
        if (t.phase === "paying") sample.paying ??= this.now();
        if (t.phase === "held") sample.held ??= this.now();
      });
      sample.end = this.now();
      sample.outcome = outcomeOf(rec);
      if (rec.hash) sample.hash = rec.hash;
      const w = rec.why as { message?: string; detail?: string } | undefined;
      if (w?.message ?? w?.detail) sample.detail = (w.message ?? w.detail)!.slice(0, 160);
      if (rec.attempts) sample.attempts = rec.attempts;
      if (rec.phase === "fired") {
        sample.amount = rec.amount ?? "0";
        sample.fee = rec.fee ?? "0";
      }
    } catch (e) {
      sample.end = this.now();
      sample.outcome = `error:${e instanceof Error ? e.message.slice(0, 80) : String(e)}`;
    }
    return sample;
  }

  /** Adds the streamer's side of each tap (absolute times from the agent's clock) to the samples. */
  join(times: Map<string, StreamerTimes>, offsetMs = 0): void {
    for (const x of this.samples) {
      const t = x.hash ? times.get(x.hash) : undefined;
      if (!t) continue;
      x.s = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, (v as number) - this.epoch + offsetMs])) as StreamerTimes;
    }
  }
}

/** CPU seconds a process has used so far, from `ps` (macOS and Linux). */
async function cpuSeconds(pid: number): Promise<{ cpu: number; rssMb: number } | null> {
  try {
    const { stdout } = await promisify(execFile)("ps", ["-o", "time=,rss=", "-p", String(pid)]);
    const [time, rss] = stdout.trim().split(/\s+/);
    if (!time || !rss) return null;
    // [[dd-]hh:]mm:ss.cc
    const [days, rest] = time.includes("-") ? time.split("-") : ["0", time];
    const parts = rest!.split(":").map(Number);
    const secs = parts.reduce((a, p) => a * 60 + p, 0) + Number(days) * 86400;
    return { cpu: secs, rssMb: Math.round(Number(rss) / 1024) };
  } catch {
    return null;
  }
}

export interface HubSample {
  t: number;
  /** H's CPU over the last interval, in percent of one core. */
  cpu: number | null;
  rssMb: number | null;
  /** Payments in flight through H: live TLCs on all its channels. */
  tlcs: number;
  channels: number;
}

/** Samples H every `everyMs`: its CPU and memory (when it runs on this machine) and what it has in flight. */
export function sampleHub(rpc: FiberRpc, pid: number | null, driver: Driver, everyMs = 1000) {
  const series: HubSample[] = [];
  let on = true;
  const loop = (async () => {
    let last = pid ? await cpuSeconds(pid) : null;
    let lastAt = Date.now();
    while (on) {
      await new Promise((r) => setTimeout(r, everyMs));
      const [chans, now] = await Promise.all([rpc.listChannels({}).catch(() => null), pid ? cpuSeconds(pid) : null]);
      const at = Date.now();
      const cpu = now && last ? Math.round(((now.cpu - last.cpu) / ((at - lastAt) / 1000)) * 1000) / 10 : null;
      last = now;
      lastAt = at;
      const ready = (chans ?? []).filter((c) => c.state.state_name === "ChannelReady");
      series.push({ t: driver.now(), cpu, rssMb: now?.rssMb ?? null, tlcs: ready.reduce((a, c) => a + liveTlcs(c).length, 0), channels: ready.length });
    }
  })();
  return {
    series,
    async stop() {
      on = false;
      await loop;
    },
  };
}
