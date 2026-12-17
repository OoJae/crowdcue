#!/usr/bin/env node
import { existsSync } from "node:fs";
import { loadConfig, startRelay } from "./index.js";

const path = process.argv[2] ?? process.env.CROWDCUE_RELAY_CONFIG ?? (existsSync("relay.config.json") ? "relay.config.json" : null);
const relay = await startRelay(loadConfig(path));

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    void relay.close().then(() => process.exit(0));
  });
