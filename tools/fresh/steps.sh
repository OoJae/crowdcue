#!/usr/bin/env bash
# The README's commands, in its order, as a new reader runs them in a fresh checkout (run by
# tools/fresh/inside.sh, as a normal user). Each step's output goes to /work/out/<n>-<id>.log, its
# result to /work/out/steps.jsonl, and the summary to /work/out/fresh.json. The quick start stops at
# its first failure; the test steps after it run whatever happens.
set -uo pipefail
cd ~/crowdcue || exit 2
out=/work/out
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 # corepack would otherwise ask once before fetching pnpm
export CROWDCUE_DEMO_RECORD="$out/demo.json"
started_ms=$(date +%s%3N)
started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
n=0
blocked=0

# step <id> <1 if later steps need it> <command, as the README writes it>
step() {
  local id=$1 needed=$2 cmd=$3
  n=$((n + 1))
  local log
  log=$(printf '%s/%02d-%s.log' "$out" "$n" "$id")
  if [ "$blocked" = 1 ]; then
    node -e 'const [id,cmd]=process.argv.slice(1);console.log(JSON.stringify({id,command:cmd,skipped:true}))' "$id" "$cmd" >>"$out/steps.jsonl"
    echo "== $id: skipped"
    return
  fi
  echo "== $id: $cmd"
  local t0 code ms
  t0=$(date +%s%3N)
  bash -c "$cmd" >"$log" 2>&1
  code=$?
  ms=$(($(date +%s%3N) - t0))
  echo "   exit $code after $((ms / 1000)) s"
  node -e 'const [id,cmd,code,ms,log]=process.argv.slice(1);console.log(JSON.stringify({id,command:cmd,exit:Number(code),ms:Number(ms),log:log.split("/").pop()}))' \
    "$id" "$cmd" "$code" "$ms" "$log" >>"$out/steps.jsonl"
  if [ "$code" -ne 0 ]; then
    tail -n 25 "$log" | sed 's/^/   | /'
    [ "$needed" = 1 ] && blocked=1
  fi
}

# "You need macOS or Linux, Node 22 or later, pnpm 11 and Chrome." This machine has Node and nothing else.
step pnpm 1 "sudo corepack enable && pnpm --version"
# "Run it on your machine"
step install 1 "pnpm install"
step build 1 "pnpm build"
step devnet-setup 1 "pnpm devnet:setup"
step devnet-init 1 "pnpm devnet:b:init"
# "Tests": the browser that the e2e runs use (on Linux with its system libraries, as the README says),
# then the demo as a person would use it.
step browsers 1 "pnpm --filter @crowdcue/e2e exec playwright install --with-deps chromium-headless-shell"
blocked_before_tests=$blocked
step demo 0 "pnpm e2e:demo"
step test 0 "pnpm test"
step typecheck 0 "pnpm typecheck"
if [ "$MODE" = full ]; then
  for e in e2e:native e2e:browser e2e:onboarding e2e:goals e2e:studio e2e:chat drills; do
    step "${e//:/-}" 0 "pnpm $e"
  done
fi

ended_ms=$(date +%s%3N)
node - "$out" "$started_at" "$((ended_ms - started_ms))" "$blocked_before_tests" <<'EOF'
const { readFileSync, writeFileSync, existsSync } = require("node:fs");
const { execSync } = require("node:child_process");
const os = require("node:os");
const [out, startedAt, ms, blocked] = process.argv.slice(2);
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
const sh = (c) => { try { return execSync(c, { encoding: "utf8" }).trim(); } catch { return null; } };
const steps = readFileSync(`${out}/steps.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).map((s) => {
  if (s.skipped) return s;
  const text = strip(readFileSync(`${out}/${s.log}`, "utf8"));
  const lines = text.split("\n").filter((l) => l.trim());
  const r = { ...s, ok: s.exit === 0, tail: lines.slice(-12) };
  // Unit tests: one "Tests  n passed (n)" line per package.
  const passed = [...text.matchAll(/(?:^|:)\s*Tests\s+(?:(\d+) failed \| )?(\d+) passed/gm)];
  if (passed.length) r.tests = { packages: passed.length, passed: passed.reduce((a, m) => a + Number(m[2]), 0), failed: passed.reduce((a, m) => a + Number(m[1] ?? 0), 0) };
  // The e2e runs and drills end with "PASS: a/b checks …" or "FAIL: …".
  const verdicts = lines.filter((l) => /^(PASS|FAIL)\b/.test(l.trim()));
  if (verdicts.length) r.verdicts = verdicts.map((l) => l.trim());
  return r;
});
const os_release = sh(". /etc/os-release && echo \"$PRETTY_NAME\"");
const record = {
  startedAt,
  mode: process.env.MODE,
  machine: {
    image: process.env.IMAGE,
    platform: process.env.PLATFORM,
    os: os_release,
    arch: sh("uname -m"),
    cpus: os.cpus().length,
    memoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    node: process.version,
    pnpm: sh("pnpm --version"),
    user: "a normal user who can sudo",
  },
  checkout: { files: Number(process.env.FILES) },
  durationMs: Number(ms),
  steps,
  demo: existsSync(`${out}/demo.json`) ? (({ pass, checks, timings, error }) => ({ pass, checks: { passed: checks.filter((c) => c.ok).length, total: checks.length }, timings, ...(error ? { error } : {}) }))(JSON.parse(readFileSync(`${out}/demo.json`, "utf8"))) : null,
};
record.pass = blocked === "0" && steps.every((s) => s.ok);
writeFileSync(`${out}/fresh.json`, `${JSON.stringify(record, null, 2)}\n`);
console.log(`${record.pass ? "PASS" : "FAIL"}: ${steps.filter((s) => s.ok).length}/${steps.length} steps in ${(record.durationMs / 60000).toFixed(1)} min`);
process.exit(record.pass ? 0 : 1);
EOF
