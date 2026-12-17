#!/bin/bash
# Crowdcue streamer node: runs S's fnn and the cue agent side by side and stops them together.
#
# - First boot: makes fnn's CKB key (or takes CKB_SECRET_KEY). fnn encrypts it in place with
#   FIBER_SECRET_KEY_PASSWORD, so the volume never holds it in the clear after that.
# - Every boot: writes fnn's config from the template (CKB_RPC_URL filled in), so a new image
#   brings its config with it. Everything that must last is under /data.
# - Each process gets only its own secrets: fnn never sees the agent's, the agent never sees fnn's.
# - SIGTERM (a redeploy, `docker stop`): the agent stops taking taps and finishes the ones in
#   flight (up to 25 s), then fnn stops. If either one exits on its own, the other is stopped and
#   the container exits, so the restart policy brings both back.
set -euo pipefail

say() { echo "crowdcue-streamer: $*"; }

FIBER_HOME=${FIBER_HOME:-/data/fiber}
export CROWDCUE_DATA_DIR=${CROWDCUE_DATA_DIR:-/data/agent}

need=(FIBER_SECRET_KEY_PASSWORD)
# With a config file the file names the rest; without one the environment is the agent's whole config.
[ -n "${CROWDCUE_AGENT_CONFIG:-}" ] || need+=(CROWDCUE_SLUG CROWDCUE_NAME CROWDCUE_SEED CROWDCUE_RELAY_URL CROWDCUE_RELAY_TOKEN CROWDCUE_OVERLAY_TOKEN)
missing=()
for v in "${need[@]}"; do [ -n "${!v:-}" ] || missing+=("$v"); done
if [ ${#missing[@]} -gt 0 ]; then
  say "these variables must be set: ${missing[*]} (see infra/streamer/README.md)"
  exit 64
fi

network=${CROWDCUE_NETWORK:-testnet}
template=${FIBER_CONFIG_TEMPLATE:-}
case "$network" in
  testnet) ckb_default=https://testnet.ckbapp.dev/ ;;
  # Real money: this node trusts this node for what is on chain, so the operator names one (fnn's own mainnet config asks the same).
  mainnet) ckb_default= ;;
  *)
    if [ -z "$template" ]; then
      say "CROWDCUE_NETWORK is testnet or mainnet; for ${network} set FIBER_CONFIG_TEMPLATE to your own"
      exit 64
    fi
    ckb_default=
    ;;
esac
[ -n "$template" ] || template=/usr/local/share/crowdcue/fnn-${network}.yml
export CKB_RPC_URL=${CKB_RPC_URL:-$ckb_default}
if [ -z "$CKB_RPC_URL" ]; then
  say "CROWDCUE_NETWORK=${network} needs CKB_RPC_URL: a CKB node on that chain you trust"
  exit 64
fi

mkdir -p "$FIBER_HOME/ckb" "$CROWDCUE_DATA_DIR"
if [ ! -s "$FIBER_HOME/ckb/key" ]; then
  (
    umask 077
    if [ -n "${CKB_SECRET_KEY:-}" ]; then
      printf '%s' "${CKB_SECRET_KEY#0x}" > "$FIBER_HOME/ckb/key"
      say "first boot: wrote this node's CKB key from CKB_SECRET_KEY (you can remove that variable now)"
    else
      head -c 32 /dev/urandom | od -An -tx1 -v | tr -d ' \n' > "$FIBER_HOME/ckb/key"
      say "first boot: made this node's CKB key"
    fi
  )
fi
sed "s#__CKB_RPC_URL__#${CKB_RPC_URL}#" "$template" > "$FIBER_HOME/config.yml"

# fnn: its key password, never the agent's secrets.
env -u CROWDCUE_SEED -u CROWDCUE_RELAY_TOKEN -u CROWDCUE_OVERLAY_TOKEN -u CROWDCUE_CONTROL_TOKEN -u CROWDCUE_YOUTUBE_CLIENT_SECRET \
  fnn -d "$FIBER_HOME" -c "$FIBER_HOME/config.yml" &
fnn_pid=$!
# The agent waits for fnn's RPC itself (up to a minute) before it does anything. It reads the
# node's wallet from the same CKB RPC as fnn (its own default when CKB_RPC_URL isn't set).
env -u FIBER_SECRET_KEY_PASSWORD -u CKB_SECRET_KEY CROWDCUE_CKB_RPC="${CROWDCUE_CKB_RPC:-${CKB_RPC_URL:-}}" \
  node /app/agent/main.mjs &
agent_pid=$!
say "started fnn (pid $fnn_pid) and the agent (pid $agent_pid)"

stopping=0
stop() {
  stopping=1
  trap - TERM INT
  say "stopping: the agent finishes the taps in flight, then fnn stops"
  kill -TERM "$agent_pid" 2>/dev/null || true
  wait "$agent_pid" 2>/dev/null || true
  kill -TERM "$fnn_pid" 2>/dev/null || true
  wait "$fnn_pid" 2>/dev/null || true
  say "stopped"
  exit 0
}
trap stop TERM INT

set +e
wait -n "$fnn_pid" "$agent_pid"
code=$?
[ "$stopping" = 1 ] && exit 0
if ! kill -0 "$fnn_pid" 2>/dev/null; then
  say "fnn exited ($code); stopping the agent"
  kill -TERM "$agent_pid" 2>/dev/null
  wait "$agent_pid"
else
  say "the agent exited ($code); stopping fnn"
  kill -TERM "$fnn_pid" 2>/dev/null
  wait "$fnn_pid"
fi
exit $(( code == 0 ? 1 : code ))
