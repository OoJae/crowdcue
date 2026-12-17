#!/usr/bin/env bash
# Stop the devnet processes started by start.sh / init.sh (by pid file only).
source "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"
stop_all
