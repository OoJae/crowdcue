#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { startAgent } from "./index.js";
import { consoleLogger } from "./log.js";

const log = consoleLogger("agent");
// A file named on the command line or in CROWDCUE_AGENT_CONFIG must exist; with neither, agent.config.json
// is used if it's there, else the environment alone is the config (the one-click node).
const named = process.argv[2] ?? process.env.CROWDCUE_AGENT_CONFIG;
const configPath = named ?? (existsSync("agent.config.json") ? "agent.config.json" : null);
// The built overlay page and studio ship next to the agent in the image; in the repo they are apps/*/dist.
const here = dirname(fileURLToPath(import.meta.url));
const pick = (...dirs: Array<string | undefined>) => dirs.find((p): p is string => !!p && existsSync(p));
const overlayDir = pick(process.env.CROWDCUE_OVERLAY_DIR, resolve(here, "../overlay"), resolve(here, "../../../apps/overlay/dist"));
const studioDir = pick(process.env.CROWDCUE_STUDIO_DIR, resolve(here, "../studio"), resolve(here, "../../../apps/studio/dist"));

try {
  const agent = await startAgent(loadConfig(configPath), { log, ...(overlayDir ? { overlayDir } : {}), ...(studioDir ? { studioDir } : {}) });
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("stopping", { signal });
    void agent.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
} catch (e) {
  log.error("agent failed to start", { error: e });
  process.exit(1);
}
