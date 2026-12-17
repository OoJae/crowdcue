#!/usr/bin/env bash
# Inside the clean container that tools/fresh/run.sh starts. As root: make a normal user who can sudo,
# as on a developer's own machine, unpack the checkout in their home, then hand over to steps.sh,
# which runs the README's commands as that user.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq sudo >/dev/null
useradd -m -s /bin/bash reader
echo 'reader ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/reader
mkdir -p /home/reader/crowdcue
tar -xzf /work/checkout.tgz -C /home/reader/crowdcue
chown -R reader: /home/reader/crowdcue /work/out
exec sudo -u reader -H env MODE="$MODE" IMAGE="$IMAGE" PLATFORM="$PLATFORM" FILES="$FILES" \
  bash /home/reader/crowdcue/tools/fresh/steps.sh
