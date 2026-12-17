#!/usr/bin/env bash
# Start an initialised devnet: ckb (with indexer), a block generator, and fnn viewer/hub/streamer/watchtower.
# Logs and pids go to .devnet/. Stop with infra/devnet/stop.sh. First time: infra/devnet/init.sh.
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"
[ -d "$dev/chain" ] || { echo "no devnet yet: run infra/devnet/init.sh"; exit 1; }
start_chain
start_nodes
