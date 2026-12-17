#!/bin/bash
# Crowdcue watchtower: runs W's fnn and the watch proxy side by side and stops them together.
#
# - First boot: writes fnn's CKB key from CKB_SECRET_KEY (or makes one). fnn encrypts it in place
#   with FIBER_SECRET_KEY_PASSWORD. The sweep-back signs with the same key, so give it as
#   CKB_SECRET_KEY: the proxy gets it as CROWDCUE_WATCHTOWER_KEY, and fnn never sees the proxy's secret.
# - Every boot: writes fnn's config from the template, and the proxy's from the variables.
# - SIGTERM: the proxy stops first (it has written down every call it answered), then fnn.
set -euo pipefail

say() { echo "crowdcue-watchtower: $*"; }

FIBER_HOME=${FIBER_HOME:-/data/fiber}
export CROWDCUE_DATA_DIR=${CROWDCUE_DATA_DIR:-/data/watch}

missing=()
for v in FIBER_SECRET_KEY_PASSWORD CROWDCUE_WATCH_SECRET; do [ -n "${!v:-}" ] || missing+=("$v"); done
if [ ${#missing[@]} -gt 0 ]; then
  say "these variables must be set: ${missing[*]} (see infra/watchtower/README.md)"
  exit 64
fi
network=${CROWDCUE_NETWORK:-testnet}
template=${FIBER_CONFIG_TEMPLATE:-}
case "$network" in
  testnet) ckb_default=https://testnet.ckbapp.dev/ ;;
  # Real money: W trusts this node for what is on chain, so the operator names one (fnn's own mainnet config asks the same).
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
      say "first boot: wrote W's CKB key from CKB_SECRET_KEY (keep that variable: the sweep-back signs with it)"
    else
      head -c 32 /dev/urandom | od -An -tx1 -v | tr -d ' \n' > "$FIBER_HOME/ckb/key"
      say "first boot: made W's CKB key. Without CKB_SECRET_KEY there is no sweep-back"
    fi
  )
fi
sed "s#__CKB_RPC_URL__#${CKB_RPC_URL}#" "$template" > "$FIBER_HOME/config.yml"
key=${CKB_SECRET_KEY:-}
[ -z "$key" ] || key="0x${key#0x}"
CROWDCUE_WATCHTOWER_KEY="$key" node /app/watch/proxy-config.mjs

env -u CROWDCUE_WATCH_SECRET fnn -d "$FIBER_HOME" -c "$FIBER_HOME/config.yml" &
fnn_pid=$!
env -u FIBER_SECRET_KEY_PASSWORD -u CKB_SECRET_KEY CROWDCUE_WATCHTOWER_KEY="$key" node /app/watch/main.mjs "$CROWDCUE_DATA_DIR/config.json" &
proxy_pid=$!
say "started fnn (pid $fnn_pid) and the watch proxy (pid $proxy_pid)"

stopping=0
stop() {
  stopping=1
  trap - TERM INT
  say "stopping: the proxy first, then fnn"
  kill -TERM "$proxy_pid" 2>/dev/null || true
  wait "$proxy_pid" 2>/dev/null || true
  kill -TERM "$fnn_pid" 2>/dev/null || true
  wait "$fnn_pid" 2>/dev/null || true
  say "stopped"
  exit 0
}
trap stop TERM INT

set +e
wait -n "$fnn_pid" "$proxy_pid"
code=$?
[ "$stopping" = 1 ] && exit 0
if ! kill -0 "$fnn_pid" 2>/dev/null; then
  say "fnn exited ($code); stopping the proxy"
  kill -TERM "$proxy_pid" 2>/dev/null
  wait "$proxy_pid"
else
  say "the proxy exited ($code); stopping fnn"
  kill -TERM "$fnn_pid" 2>/dev/null
  wait "$fnn_pid"
fi
exit $(( code == 0 ? 1 : code ))
