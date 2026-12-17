#!/usr/bin/env bash
# Builds the streamer image for amd64 and arm64 and pushes it with its own labels (the base image's
# would otherwise name fnn's repository, licence and revision).
#
#   infra/streamer/publish.sh 0.1.0            # ghcr.io/oojae/crowdcue-streamer:0.1.0 and :latest
#   IMAGE=ghcr.io/you/crowdcue-streamer infra/streamer/publish.sh 0.1.0
#
# Needs docker buildx and crane, both signed in to the registry. The build is exported to a folder
# and pushed with crane, which waits for the registry to confirm each layer: over a slow uplink,
# `buildx --push` gave up on GHCR's slow replies to large layers.
set -euo pipefail
cd "$(dirname "$0")/../.."
VER=${1:?usage: publish.sh <version>}
IMAGE=${IMAGE:-ghcr.io/oojae/crowdcue-streamer}
URL=${IMAGE_URL:-https://hub-production-eded20a3.up.railway.app/status}
DESC="Crowdcue streamer node: fnn 0.10.1 and the cue agent, the OBS overlay and the studio, in one container. CKB testnet."
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

args=()
for k in title description version created url source revision licenses; do
  case $k in
    title) v=crowdcue-streamer ;;
    description) v=$DESC ;;
    version) v=$VER ;;
    created) v=$NOW ;;
    url) v=$URL ;;
    *) v="" ;;
  esac
  args+=(--label "org.opencontainers.image.$k=$v")
  if [ -n "$v" ]; then args+=(--annotation "index:org.opencontainers.image.$k=$v"); fi
done

docker buildx build --platform linux/amd64,linux/arm64 -f infra/streamer/Dockerfile "${args[@]}" \
  -t "$IMAGE:$VER" --output "type=oci,dest=$out/oci,tar=false" .
crane push "$out/oci" "$IMAGE:$VER"
crane tag "$IMAGE:$VER" latest
crane digest "$IMAGE:$VER"
