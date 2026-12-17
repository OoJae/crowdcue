#!/usr/bin/env node
/**
 * mock-obs [--port 4455] [--password secret]
 *
 * A stand-in for OBS's obs-websocket server with a small setup: scenes Main, Jumpscare and
 * "Be right back"; filters Shake and Red on Webcam and Blur on Main; media sources Confetti
 * (hidden) and Horn. Then type a line and press Enter:
 *
 *   scene <name>                 switch scenes, as the streamer would
 *   filter <source> <filter> on|off
 *   notready | ready             answer every request with 207 (OBS loading), or not
 *   freeze | thaw                stop or resume answering requests
 *   drop                         close every connection, as if OBS quit
 *   state                        what is on
 */
import { createInterface } from "node:readline";
import { MockObs } from "./index.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? "") : undefined;
};
const obs = new MockObs({ port: Number(arg("port") ?? 4455), password: arg("password") ?? null });
await obs.start();
console.log(`mock obs-websocket on ${obs.url}   ${obs.password === null ? "no password" : "password set"}   scenes: ${obs.scenes.map((s) => s.name).join(", ")}`);
obs.onAction = (a) => {
  const t = new Date(a.at).toISOString().slice(11, 23);
  if (a.type === "filter") console.log(`${t}  filter  ${a.source} / ${a.filter} ${a.enabled ? "on" : "off"}`);
  else if (a.type === "item") console.log(`${t}  source  ${a.source} in ${a.scene} ${a.enabled ? "shown" : "hidden"}`);
  else if (a.type === "scene") console.log(`${t}  scene   ${a.scene}`);
  else console.log(`${t}  media   ${a.input} ${a.action.replace("OBS_WEBSOCKET_MEDIA_INPUT_ACTION_", "").toLowerCase()}`);
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  try {
    if (cmd === "scene" && rest.length) obs.setScene(rest.join(" "));
    else if (cmd === "filter" && rest.length >= 3) obs.setFilter(rest[0]!, rest.slice(1, -1).join(" "), rest.at(-1) === "on");
    else if (cmd === "notready" || cmd === "ready") obs.notReady = cmd === "notready";
    else if (cmd === "freeze" || cmd === "thaw") obs.silent = cmd === "freeze";
    else if (cmd === "drop") obs.dropClients();
    else if (cmd === "state") {
      console.log(`live scene: ${obs.program}; clients: ${obs.clients}`);
      for (const [source, list] of Object.entries(obs.filters)) console.log(`  ${source}: ${list.map((f) => `${f.name} ${f.enabled ? "on" : "off"}`).join(", ")}`);
      return;
    } else return console.log("commands: scene <name>, filter <source> <filter> on|off, notready, ready, freeze, thaw, drop, state");
    console.log(`ok: ${line.trim()}`);
  } catch (e) {
    console.log(e instanceof Error ? e.message : String(e));
  }
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void obs.stop().then(() => process.exit(0)));
