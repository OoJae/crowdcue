#!/usr/bin/env bash
# A hub and a streamer's node on the public CKB testnet, on this machine: writes their keys and
# configs into .testnet/ (keeping any that exist) and starts them. Needs infra/devnet/setup.sh to
# have fetched fnn. The nodes then need test CKB: `pnpm testnet:status` says where to send it.
set -euo pipefail
export CROWDCUE_DEVNET=.testnet CROWDCUE_ROLES="hub streamer" CROWDCUE_PORT_SHIFT=0
source "$(dirname -- "${BASH_SOURCE[0]}")/../devnet/lib.sh"
[ -x "$bin/fnn" ] || { echo "fnn is missing: run pnpm devnet:setup first"; exit 1; }
tsx="$root/tools/devnet/node_modules/.bin/tsx"
(cd "$root/tools/devnet" && "$tsx" src/testnet.ts init)
mkdir -p "$dev/logs"
start_nodes
# fnn answers its RPC a few seconds after it starts.
for port in 21915 21916; do
  for _ in $(seq 1 30); do port_open "$port" && break; sleep 1; done
done
(cd "$root/tools/devnet" && "$tsx" src/testnet.ts status)
