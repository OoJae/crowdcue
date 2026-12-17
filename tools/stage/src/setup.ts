/**
 * Sets a streamer's node up for the stage, once, as its owner: saves the stage's effects through
 * the studio API, and keeps the OBS dock key (which the stage uses to start goals) in the invite
 * file. Prints no secret.
 *
 *   pnpm --filter @crowdcue/stage prepare-node --agent https://… [--env .testnet/demo.env]
 *
 * The env file must hold CROWDCUE_CONTROL_TOKEN (the setup code); CROWDCUE_DOCK_KEY is written to it.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STAGE_EFFECTS } from "./effects.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const agent = arg("agent")?.replace(/\/$/, "");
if (!agent || !/^https?:\/\//.test(agent)) throw new Error("--agent https://… is required");
const envFile = resolve(ROOT, arg("env") ?? ".testnet/demo.env");
const lines = readFileSync(envFile, "utf8").split("\n");
const env = Object.fromEntries(lines.filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const code = env.CROWDCUE_CONTROL_TOKEN;
if (!code) throw new Error(`${envFile}: no CROWDCUE_CONTROL_TOKEN`);

const origin = new URL(agent).origin;
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const r = await fetch(`${agent}${path}`, {
    method,
    headers: { origin, ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as Record<string, unknown>;
};

const { token } = (await call("POST", "/studio/api/session", { setupCode: code })) as { token: string };
const saved = (await call("PUT", "/studio/api/effects", { effects: STAGE_EFFECTS }, token)) as { effects: Array<{ id: string }>; source: string };
console.log(`effects saved (${saved.source}): ${saved.effects.map((e) => e.id).join(", ")}`);
const { key } = (await call("GET", "/studio/api/dock", undefined, token)) as { key: string };
const kept = lines.filter((l) => l && !l.startsWith("CROWDCUE_DOCK_KEY="));
writeFileSync(envFile, `${[...kept, `CROWDCUE_DOCK_KEY=${key}`].join("\n")}\n`);
chmodSync(envFile, 0o600);
console.log(`the dock key (${key.length} characters) is in ${envFile}`);
