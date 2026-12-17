#!/usr/bin/env bash
# The README, from a fresh checkout, on a clean Linux machine.
#
#   pnpm e2e:fresh          the quick start, the demo with a scripted viewer, the unit tests, typecheck
#   pnpm e2e:fresh --full   also every local e2e run and the seven failure drills (about an hour more)
#
# Packs exactly the files a git clone holds (tracked files, and untracked ones not ignored) and hands
# them to a bare node:22 container, as a normal user who can sudo. Nothing else from this machine goes
# in: no node_modules, no downloaded binaries, no chain, no keys. The container runs the README's
# commands as written and times each step. Writes docs/m6/fresh.json, and docs/m6/fresh-demo.json from
# the scripted demo.
#
# Needs Docker and the internet (npm, GitHub releases). Variables:
#   CROWDCUE_FRESH_IMAGE     the clean machine (node:22-bookworm)
#   CROWDCUE_FRESH_PLATFORM  e.g. linux/amd64, to try the other architecture (slow under emulation)
#   CROWDCUE_FRESH_RECORD    the record's name (fresh), for docs/m6/<record>.json
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
image="${CROWDCUE_FRESH_IMAGE:-node:22-bookworm}"
platform="${CROWDCUE_FRESH_PLATFORM:-}"
record="${CROWDCUE_FRESH_RECORD:-fresh}"
[[ "$record" =~ ^[a-z0-9-]+$ ]] || { echo "CROWDCUE_FRESH_RECORD: a-z, 0-9 and -" >&2; exit 2; }
mode=quick
[ "${1:-}" = "--full" ] && mode=full
plat=()
[ -n "$platform" ] && plat=(--platform "$platform")

work="$(mktemp -d)"
mkdir -p "$work/out"
# What a clone holds. COPYFILE_DISABLE and --no-xattrs keep macOS metadata out of the archive.
(cd "$root" && git ls-files -co --exclude-standard -z) |
  COPYFILE_DISABLE=1 tar -C "$root" --no-xattrs --null -T - -czf "$work/checkout.tgz"
files="$(tar -tzf "$work/checkout.tgz" | grep -vc '/$')"
echo "checkout: $files files, $(du -h "$work/checkout.tgz" | cut -f1) packed"

docker pull -q ${plat[@]+"${plat[@]}"} "$image" >/dev/null
digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "$image")"
echo "clean machine: $digest ${platform:-(native)}"

name="crowdcue-fresh-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
set +e
docker run --rm --name "$name" ${plat[@]+"${plat[@]}"} --shm-size=1g \
  -e MODE="$mode" -e IMAGE="$digest" -e PLATFORM="${platform:-native}" -e FILES="$files" \
  -v "$work:/work" "$image" \
  bash -c 'mkdir -p /tmp/fresh && tar -xzf /work/checkout.tgz -C /tmp/fresh tools/fresh && exec bash /tmp/fresh/tools/fresh/inside.sh'
code=$?
set -e

if [ -f "$work/out/fresh.json" ]; then
  cp "$work/out/fresh.json" "$root/docs/m6/$record.json"
  [ -f "$work/out/demo.json" ] && cp "$work/out/demo.json" "$root/docs/m6/$record-demo.json"
  echo "wrote docs/m6/$record.json"
fi
echo "each step's full output: $work/out"
exit "$code"
