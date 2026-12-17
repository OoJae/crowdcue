#!/bin/sh
# Prints a new .env for a Crowdcue streamer node: fresh secrets, and blanks for what your invite
# gives you. Run it once and keep the result; running it again makes different secrets.
#   ./new-env.sh > .env
set -eu
hex() { head -c "$1" /dev/urandom | od -An -tx1 -v | tr -d ' \n'; }

cat <<EOF
# Crowdcue streamer node. Made by new-env.sh on $(date -u +%Y-%m-%d).
# Keep this file private, and keep a copy somewhere safe: CROWDCUE_SEED and FIBER_SECRET_KEY_PASSWORD
# exist only here, and without them the node's key and its taps in flight can't be used.

# ---- From your Crowdcue invite ----
# Your name in the pay page's address (lowercase letters, digits, dashes) and on screen.
CROWDCUE_SLUG=
CROWDCUE_NAME=
CROWDCUE_RELAY_URL=
CROWDCUE_RELAY_TOKEN=
# The hub your node takes payments through: it accepts channels from this one only.
CROWDCUE_HUB_PUBKEY=

# ---- Made for you ----
# Every effect's payment secret comes from this.
CROWDCUE_SEED=$(hex 32)
# The secret in your OBS overlay's address.
CROWDCUE_OVERLAY_TOKEN=$(hex 24)
# The studio's setup code: sign in with it once, then add a passkey.
CROWDCUE_CONTROL_TOKEN=$(hex 24)
# fnn encrypts its key with this.
FIBER_SECRET_KEY_PASSWORD=$(hex 24)

# ---- Optional ----
# CKB testnet RPC, with the indexer (default: https://testnet.ckbapp.dev/).
# CKB_RPC_URL=
# For the https profile: the domain pointing at this server.
# DOMAIN=
EOF
