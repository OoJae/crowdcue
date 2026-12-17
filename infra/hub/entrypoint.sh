#!/bin/bash
# Crowdcue hub: runs H's fnn and the relay side by side and stops them together.
#
# - First boot: makes fnn's CKB key (or takes CKB_SECRET_KEY). fnn encrypts it in place with
#   FIBER_SECRET_KEY_PASSWORD, so the volume never holds it in the clear after that.
# - Every boot: writes fnn's config from the template (CKB_RPC_URL filled in), and the relay's from
#   the service's variables (relay-config.mjs). Everything that must last is under /data.
# - Each process gets only its own secrets: fnn never sees the relay's, the relay never sees fnn's.
# - SIGTERM (a redeploy, `docker stop`): the relay stops first, then fnn. If either one exits on
#   its own, the other is stopped and the container exits, so the restart policy brings both back.
set -euo pipefail

say() { echo "crowdcue-hub: $*"; }

FIBER_HOME=${FIBER_HOME:-/data/fiber}
export CROWDCUE_DATA_DIR=${CROWDCUE_DATA_DIR:-/data/relay}

if [ -z "${FIBER_SECRET_KEY_PASSWORD:-}" ]; then
  say "FIBER_SECRET_KEY_PASSWORD must be set: it encrypts the hub's key on the volume (see infra/hub/README.md)"
  exit 64
fi
network=${CROWDCUE_NETWORK:-testnet}
template=${FIBER_CONFIG_TEMPLATE:-}
case "$network" in
  testnet) ckb_default=https://testnet.ckbapp.dev/ ;;
  # Real money: the hub trusts this node for what is on chain, so the operator names one (fnn's own mainnet config asks the same).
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
      say "first boot: wrote the hub's CKB key from CKB_SECRET_KEY (you can remove that variable now)"
    else
      head -c 32 /dev/urandom | od -An -tx1 -v | tr -d ' \n' > "$FIBER_HOME/ckb/key"
      say "first boot: made the hub's CKB key. Fund its wallet: GET /api/health shows hub.walletLockArgs"
    fi
  )
fi
sed "s#__CKB_RPC_URL__#${CKB_RPC_URL}#" "$template" > "$FIBER_HOME/config.yml"
node /app/relay/relay-config.mjs

relay_secrets=(-u CROWDCUE_RELAY_SECRET -u CROWDCUE_TREASURY_KEY -u CROWDCUE_STREAMERS -u CROWDCUE_WATCH_SECRET -u CROWDCUE_KICK_CLIENT_SECRET -u CROWDCUE_RELAY_JSON -u CROWDCUE_ALERT_WEBHOOK -u CROWDCUE_PILOT_TOKEN -u CROWDCUE_INVITE_TOKEN)
env "${relay_secrets[@]}" fnn -d "$FIBER_HOME" -c "$FIBER_HOME/config.yml" &
fnn_pid=$!
# The relay waits for fnn's RPC itself (up to a minute) before it does anything.
env -u FIBER_SECRET_KEY_PASSWORD -u CKB_SECRET_KEY node /app/relay/main.mjs "$CROWDCUE_DATA_DIR/config.json" &
relay_pid=$!
say "started fnn (pid $fnn_pid) and the relay (pid $relay_pid)"

stopping=0
stop() {
  stopping=1
  trap - TERM INT
  say "stopping: the relay first, then fnn"
  kill -TERM "$relay_pid" 2>/dev/null || true
  wait "$relay_pid" 2>/dev/null || true
  kill -TERM "$fnn_pid" 2>/dev/null || true
  wait "$fnn_pid" 2>/dev/null || true
  say "stopped"
  exit 0
}
trap stop TERM INT

set +e
wait -n "$fnn_pid" "$relay_pid"
code=$?
[ "$stopping" = 1 ] && exit 0
if ! kill -0 "$fnn_pid" 2>/dev/null; then
  say "fnn exited ($code); stopping the relay"
  kill -TERM "$relay_pid" 2>/dev/null
  wait "$relay_pid"
else
  say "the relay exited ($code); stopping fnn"
  kill -TERM "$fnn_pid" 2>/dev/null
  wait "$fnn_pid"
fi
exit $(( code == 0 ? 1 : code ))
