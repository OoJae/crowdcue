// Spike 15: does an fnn 0.10.1 node on Railway keep its store across a restart, a redeploy of the
// same image, and a fresh build? The node runs from infra/railway/fnn (official image pinned by
// digest, a Railway volume at /fiber). RPC stays on the container's loopback, so every call goes
// through `railway ssh`.
//
// Checks after each step: same node pubkey; an invoice created before the first step is still
// there and Open; the boot counter in the volume went up by exactly 1 (more means a crash loop);
// how long from the command until the RPC answered again.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { ROOT, writeResult } from "./devnet.js";

const run = promisify(execFile);
const CWD = join(ROOT, "infra", "railway", "fnn");
const SERVICE = process.env.RAILWAY_SERVICE ?? "fnn";
const ENV = {
  ...process.env,
  RAILWAY_CALLER: "skill:use-railway@1.3.0",
  RAILWAY_AGENT_SESSION: process.env.RAILWAY_AGENT_SESSION ?? "railway-skill-spike15-1765656900",
};
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

async function railway(args: string[], timeoutMs = 180_000): Promise<string> {
  const { stdout } = await run("railway", args, { cwd: CWD, env: ENV, timeout: timeoutMs, maxBuffer: 16 << 20 });
  return stdout;
}

/** Runs a shell line in the service's container. The line is base64-wrapped so no quoting survives the hop. */
async function remote(line: string, timeoutMs = 60_000): Promise<string> {
  const b64 = Buffer.from(line).toString("base64");
  return railway(["ssh", "--service", SERVICE, "--", `sh -c "$(echo ${b64} | base64 -d)"`], timeoutMs);
}

async function rpc<T = any>(method: string, params: unknown[] = []): Promise<T> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const b64 = Buffer.from(body).toString("base64");
  const out = await remote(
    `echo ${b64} | base64 -d | curl -s -m 10 -X POST -H content-type:application/json --data-binary @- http://127.0.0.1:8227`,
  );
  const start = out.indexOf("{");
  if (start < 0) throw new Error(`no JSON from ${method}: ${out.slice(0, 200)}`);
  const json = JSON.parse(out.slice(start));
  if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
  return json.result as T;
}

interface Snapshot {
  at: string;
  pubkey: string;
  boots: number;
  invoiceStatus: string | null;
  peers: number | null;
  channels: number | null;
  volumeKb: number | null;
}

async function snapshot(paymentHash: string | null): Promise<Snapshot> {
  const info = await rpc<any>("node_info");
  const boots = Number((await remote("cat /fiber/boots")).trim().split("\n").pop());
  const du = (await remote("du -sk /fiber | cut -f1")).trim().split("\n").pop();
  let invoiceStatus: string | null = null;
  if (paymentHash) invoiceStatus = (await rpc<any>("get_invoice", [{ payment_hash: paymentHash }])).status;
  return {
    at: new Date().toISOString(),
    pubkey: info.pubkey,
    boots,
    invoiceStatus,
    peers: info.peers_count != null ? Number(info.peers_count) : null,
    channels: info.channel_count != null ? Number(info.channel_count) : null,
    volumeKb: du ? Number(du) : null,
  };
}

/** Polls until the RPC answers from a container whose boot counter is above `afterBoot`. */
async function waitBack(afterBoot: number, t0: number, limitMs = 15 * 60_000) {
  let attempts = 0;
  let lastErr = "";
  while (Date.now() - t0 < limitMs) {
    attempts++;
    try {
      const boots = Number((await remote("cat /fiber/boots", 20_000)).trim().split("\n").pop());
      if (boots > afterBoot) {
        await rpc("node_info");
        return { backMs: Date.now() - t0, attempts, lastErr };
      }
    } catch (e) {
      lastErr = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`node not back after ${limitMs} ms; last error: ${lastErr}`);
}

async function latestDeployment(): Promise<{ id: string; status: string }> {
  const raw = JSON.parse(await railway(["deployment", "list", "--service", SERVICE, "--json"]));
  const list = Array.isArray(raw) ? raw : (raw.deployments ?? []);
  return { id: list[0].id, status: list[0].status };
}

async function waitDeployment(notId: string, t0: number, limitMs = 15 * 60_000) {
  while (Date.now() - t0 < limitMs) {
    const d = await latestDeployment();
    if (d.id !== notId && ["SUCCESS", "FAILED", "CRASHED"].includes(d.status)) return { ...d, ms: Date.now() - t0 };
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error("deployment did not finish");
}

type StepName = "restart" | "redeploy" | "rebuild";

async function step(name: StepName, before: Snapshot, paymentHash: string) {
  const dep0 = await latestDeployment();
  const t0 = Date.now();
  log(`step ${name}: from deployment ${dep0.id} (boot ${before.boots})`);
  let deployment: { id: string; status: string; ms: number } | null = null;
  if (name === "restart") {
    await railway(["restart", "--service", SERVICE, "--yes", "--json"]);
  } else if (name === "redeploy") {
    await railway(["redeploy", "--service", SERVICE, "--yes", "--json"]);
    deployment = await waitDeployment(dep0.id, t0);
  } else {
    await railway(["up", "--detach", "--service", SERVICE], 600_000);
    deployment = await waitDeployment(dep0.id, t0);
  }
  if (deployment && deployment.status !== "SUCCESS") throw new Error(`${name}: deployment ${deployment.id} ${deployment.status}`);
  const back = await waitBack(before.boots, t0);
  const after = await snapshot(paymentHash);
  const result = {
    step: name,
    fromDeployment: dep0.id,
    deployment,
    backMs: back.backMs,
    pollAttempts: back.attempts,
    before,
    after,
    samePubkey: after.pubkey === before.pubkey,
    invoiceStillOpen: after.invoiceStatus === "Open",
    bootDelta: after.boots - before.boots,
  };
  log(`step ${name}:`, JSON.stringify({ ...result, before: undefined }));
  return result;
}

async function main() {
  log("initial snapshot");
  const first = await snapshot(null);
  log(JSON.stringify(first));

  const preimage = `0x${randomBytes(32).toString("hex")}`;
  const inv = await rpc<any>("new_invoice", [
    {
      amount: "0x5f5e100", // 1 CKB
      currency: "Fibt",
      description: "crowdcue spike 15",
      expiry: "0x15180", // 1 day, in seconds
      payment_preimage: preimage,
      hash_algorithm: "sha256",
    },
  ]);
  const paymentHash: string = inv.invoice.data.payment_hash;
  log("invoice", paymentHash);

  const steps = [];
  let before = await snapshot(paymentHash);
  for (const name of ["restart", "redeploy", "rebuild"] as StepName[]) {
    const r = await step(name, before, paymentHash);
    steps.push(r);
    before = r.after;
  }

  const pass = steps.every((s) => s.samePubkey && s.invoiceStillOpen && s.bootDelta === 1);
  const file = writeResult("spike-15-railway", {
    spike: 15,
    question: "Does an fnn 0.10.1 node on Railway keep its store (identity, invoices) across restart, redeploy and a fresh build?",
    setup: {
      image: "nervos/fiber:0.10.1@sha256:a808a66e9b3d0f8b31fc848e6a96b7e225add71213b266f01e1a5780abdfbbab + curl",
      files: "infra/railway/fnn (Dockerfile, railway-entrypoint.sh, config.yml)",
      volume: "/fiber (Railway volume)",
      chain: "CKB testnet via https://testnet.ckbapp.dev/",
      config: "store_sync_writes true; not announced; RPC on 127.0.0.1 only",
    },
    initial: first,
    paymentHash,
    steps,
    pass,
  });
  log(`pass=${pass} -> ${file}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
