#!/usr/bin/env node
/**
 * mock-vts [--port 8001] [--deny] [--wait] [--hotkeys "Wave,Hat,Blush"]
 *
 * Then type a line and press Enter:
 *   allow | deny          answer the open "Allow plugin?" popup (with --wait)
 *   fail <errorID>        the next hotkey trigger answers with that error (200 queue full, 203 cooldown …)
 *   model off | model on  unload or load the model
 *   freeze | thaw         stop or resume answering hotkey triggers
 *   revoke                remove every plugin's access
 *   drop                  close every connection, as if VTube Studio quit
 */
import { createInterface } from "node:readline";
import { MockVts } from "./index.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? "") : undefined;
};
const names = arg("hotkeys")?.split(",").map((s) => s.trim()).filter(Boolean);
const vts = new MockVts({
  port: Number(arg("port") ?? 8001),
  popup: process.argv.includes("--deny") ? "deny" : process.argv.includes("--wait") ? "wait" : "allow",
  ...(names ? { hotkeys: names.map((name, i) => ({ hotkeyID: `mock-${i}-${name.toLowerCase()}`, name })) } : {}),
});
await vts.start();
console.log(`mock VTube Studio API on ${vts.url}   hotkeys: ${vts.hotkeys.map((h) => h.name).join(", ")}`);
vts.onTrigger = (t) => console.log(`${new Date(t.at).toISOString().slice(11, 23)}  hotkey  ${t.name}  (${t.plugin})`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const [cmd, value] = line.trim().split(/\s+/);
  if (cmd === "allow" || cmd === "deny") vts.answerPopup(cmd === "allow");
  else if (cmd === "fail" && value) vts.failNext.push(Number(value));
  else if (cmd === "model") vts.modelLoaded = value !== "off";
  else if (cmd === "freeze" || cmd === "thaw") vts.silent = cmd === "freeze";
  else if (cmd === "revoke") vts.revokeTokens();
  else if (cmd === "drop") vts.dropClients();
  else return console.log("commands: allow, deny, fail <id>, model on|off, freeze, thaw, revoke, drop");
  console.log(`ok: ${line.trim()}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void vts.stop().then(() => process.exit(0)));
