#!/usr/bin/env node
import { existsSync } from "node:fs";
import { loadConfig, startWatchProxy } from "./index.js";

const path = process.argv[2] ?? process.env.CROWDCUE_WATCH_PROXY_CONFIG ?? (existsSync("watch-proxy.config.json") ? "watch-proxy.config.json" : null);
const proxy = await startWatchProxy(loadConfig(path));

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    void proxy.close().then(() => process.exit(0));
  });
