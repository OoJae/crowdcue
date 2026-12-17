# shellcheck shell=bash
# Shared helpers for the devnet scripts. Source, don't run.
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
bin="$root/.bin"
# A second devnet beside the first: CROWDCUE_DEVNET=.devnet-b CROWDCUE_PORT_SHIFT=100 (see tools/devnet).
export CROWDCUE_DEVNET="${CROWDCUE_DEVNET:-.devnet}" CROWDCUE_PORT_SHIFT="${CROWDCUE_PORT_SHIFT:-0}"
dev="$root/$CROWDCUE_DEVNET"
ckb_port=$((8114 + CROWDCUE_PORT_SHIFT))
# The fnn nodes to run. infra/testnet runs two of them against the public testnet, with no local chain.
ROLES="${CROWDCUE_ROLES:-viewer hub streamer watchtower}"

# Whether something listens on this local port. Bash's own /dev/tcp, so no netcat is needed
# (a fresh Debian or Ubuntu machine has none).
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

alive() { [ -f "$dev/$1.pid" ] && kill -0 "$(cat "$dev/$1.pid")" 2>/dev/null; }

start_chain() {
  mkdir -p "$dev/logs"
  if alive ckb; then echo "ckb: already running"; else
    nohup "$bin/ckb" run -C "$dev/chain" --indexer > "$dev/logs/ckb.log" 2>&1 &
    echo $! > "$dev/ckb.pid"
  fi
  for _ in $(seq 1 30); do port_open "$ckb_port" && break; sleep 1; done
  port_open "$ckb_port" || { echo "ckb did not start"; tail -20 "$dev/logs/ckb.log"; return 1; }
  # The dev chain only produces blocks on request (IntegrationTest module).
  if ! alive blocks; then
    nohup bash -c "while true; do curl -s -X POST -H 'content-type: application/json' \
      --data '{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"generate_block\",\"params\":[]}' http://127.0.0.1:$ckb_port >/dev/null; sleep ${BLOCK_INTERVAL_SECONDS:-1}; done" \
      > "$dev/logs/blocks.log" 2>&1 &
    echo $! > "$dev/blocks.pid"
  fi
}

start_nodes() {
  for role in $ROLES; do
    d="$dev/nodes/$role"
    if alive "$role"; then echo "$role: already running"; continue; fi
    FIBER_SECRET_KEY_PASSWORD="$(cat "$d/password")" RUST_LOG="${RUST_LOG:-info}" \
      nohup "$bin/fnn" -c "$d/config.yml" -d "$d" >> "$dev/logs/$role.log" 2>&1 &
    echo $! > "$dev/$role.pid"
  done
  sleep 3
  for role in $ROLES; do
    if alive "$role"; then echo "$role: running (pid $(cat "$dev/$role.pid"))"; else echo "$role: DIED"; tail -20 "$dev/logs/$role.log"; return 1; fi
  done
}

stop_all() {
  for p in $ROLES blocks ckb; do
    f="$dev/$p.pid"; [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null && echo "stopped $p"; rm -f "$f"
  done
  return 0
}
