#!/usr/bin/env bash
# Build a fresh browser-capable devnet from scratch, then start it:
#   genesis (bundled cells + funded keys) -> ckb -> deploy Fiber contracts + test-USD -> fnn nodes.
# Wipes the devnet directory (.devnet, or $CROWDCUE_DEVNET). Needs infra/devnet/setup.sh to have run.
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"
stop_all
sleep 1
rm -rf "$dev"
mkdir -p "$dev/logs"
tsx="$root/tools/devnet/node_modules/.bin/tsx"
(cd "$root/tools/devnet" && "$tsx" src/devnet.ts genesis)
start_chain
sleep 2
(cd "$root/tools/devnet" && "$tsx" src/devnet.ts deploy)
start_nodes
echo "devnet ready: ckb http://127.0.0.1:$ckb_port, nodes in $dev/nodes, deployment in $dev/deployment.json"
