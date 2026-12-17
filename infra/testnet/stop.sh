#!/usr/bin/env bash
# Stop the testnet hub and streamer nodes (by pid file only). Their channels stay open; start them again to use them.
export CROWDCUE_DEVNET=.testnet CROWDCUE_ROLES="hub streamer" CROWDCUE_PORT_SHIFT=0
source "$(dirname -- "${BASH_SOURCE[0]}")/../devnet/lib.sh"
stop_all
