#!/bin/sh
# Runs before the official nervos/fiber entrypoint.
# - First boot only: writes ckb/key from CKB_SECRET_KEY. fnn then encrypts that file in place with
#   FIBER_SECRET_KEY_PASSWORD, so later boots must leave it alone.
# - Counts boots in the volume and logs how long the RPC takes to answer, with the node pubkey,
#   so restart survival shows up in the deploy logs.
set -eu

base=${FIBER_HOME:-/fiber}
mkdir -p "$base/ckb"

if [ ! -s "$base/ckb/key" ]; then
  if [ -z "${CKB_SECRET_KEY:-}" ]; then
    echo "crowdcue: CKB_SECRET_KEY must be set for the first boot (no key in $base/ckb yet)" >&2
    exit 1
  fi
  umask 077
  printf '%s' "${CKB_SECRET_KEY#0x}" > "$base/ckb/key"
  echo "crowdcue: wrote first-boot key to $base/ckb/key" >&2
fi

prev=$(cat "$base/boots" 2>/dev/null || echo 0)
boot=$((prev + 1))
echo "$boot" > "$base/boots"
echo "crowdcue-boot n=$boot at=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ) volume_files=$(find "$base" -type f | wc -l)"

(
  start=$(date +%s%3N)
  i=0
  while [ "$i" -lt 1200 ]; do
    out=$(curl -s -m 1 -X POST -H 'content-type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"node_info","params":[]}' http://127.0.0.1:8227 2>/dev/null || true)
    case "$out" in
      *'"pubkey"'*)
        pk=$(printf '%s' "$out" | sed -n 's/.*"pubkey":"\([0-9a-fx]*\)".*/\1/p')
        echo "crowdcue-ready n=$boot ms=$(( $(date +%s%3N) - start )) pubkey=$pk"
        exit 0
        ;;
    esac
    sleep 0.25
    i=$((i + 1))
  done
  echo "crowdcue-ready n=$boot TIMEOUT after 300s"
) &

exec /usr/local/bin/docker-entrypoint.sh "$@"
