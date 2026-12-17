#!/usr/bin/env bash
# Start the testnet hub and streamer nodes made by infra/testnet/init.sh. Logs and pids go to .testnet/.
set -euo pipefail
export CROWDCUE_DEVNET=.testnet CROWDCUE_ROLES="hub streamer" CROWDCUE_PORT_SHIFT=0
source "$(dirname -- "${BASH_SOURCE[0]}")/../devnet/lib.sh"
[ -f "$dev/keys.json" ] || { echo "no testnet nodes yet: run pnpm testnet:init"; exit 1; }
mkdir -p "$dev/logs"
start_nodes
# fnn answers its RPC a few seconds after it starts.
for port in 21915 21916; do
  for _ in $(seq 1 30); do port_open "$port" && break; sleep 1; done
done
