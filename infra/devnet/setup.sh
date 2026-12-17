#!/usr/bin/env bash
# Fetches pinned binaries (ckb 0.202.0, fnn 0.10.1) into .bin/
# and the fiber v0.10.1 source (for its devnet harness) into vendor/fiber.
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
bin="$root/.bin"; mkdir -p "$bin"
CKB_VERSION=0.202.0
FNN_VERSION=0.10.1
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)  ckb_asset="ckb_v${CKB_VERSION}_aarch64-apple-darwin-portable.zip"; fnn_asset="fnn_v${FNN_VERSION}-aarch64-darwin-portable.tar.gz" ;;
  Darwin-x86_64) ckb_asset="ckb_v${CKB_VERSION}_x86_64-apple-darwin-portable.zip";  fnn_asset="fnn_v${FNN_VERSION}-x86_64-darwin-portable.tar.gz" ;;
  Linux-x86_64)  ckb_asset="ckb_v${CKB_VERSION}_x86_64-unknown-linux-gnu-portable.tar.gz"; fnn_asset="fnn_v${FNN_VERSION}-x86_64-linux-portable.tar.gz" ;;
  Linux-aarch64) ckb_asset="ckb_v${CKB_VERSION}_aarch64-unknown-linux-gnu.tar.gz"; fnn_asset="fnn_v${FNN_VERSION}-aarch64-linux-portable.tar.gz" ;;
  *) echo "unsupported platform $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
if ! [ -x "$bin/ckb" ] || ! "$bin/ckb" --version | grep -q "$CKB_VERSION"; then
  curl -fsSL -o "$tmp/$ckb_asset" "https://github.com/nervosnetwork/ckb/releases/download/v${CKB_VERSION}/${ckb_asset}"
  mkdir -p "$tmp/ckb"
  case "$ckb_asset" in *.zip) unzip -q "$tmp/$ckb_asset" -d "$tmp/ckb" ;; *) tar -xzf "$tmp/$ckb_asset" -C "$tmp/ckb" ;; esac
  # Only ckb itself. The archive's ckb-cli isn't used, and on Linux arm64 it needs a newer glibc
  # (2.38) than Debian 12 or Ubuntu 22.04 have.
  find "$tmp/ckb" -type f -name ckb -exec cp {} "$bin/" \;
  chmod +x "$bin/ckb"
fi
if ! [ -x "$bin/fnn" ] || ! "$bin/fnn" --version 2>/dev/null | grep -q "$FNN_VERSION"; then
  curl -fsSL -o "$tmp/$fnn_asset" "https://github.com/nervosnetwork/fiber/releases/download/v${FNN_VERSION}/${fnn_asset}"
  mkdir -p "$tmp/fnn"; tar -xzf "$tmp/$fnn_asset" -C "$tmp/fnn"
  find "$tmp/fnn" -type f -name fnn -exec cp {} "$bin/fnn" \;
  chmod +x "$bin/fnn"
fi
if ! [ -d "$root/vendor/fiber/.git" ]; then
  git -c advice.detachedHead=false clone -q --depth 1 --branch "v${FNN_VERSION}" https://github.com/nervosnetwork/fiber.git "$root/vendor/fiber"
fi
# The devnet starts from Fiber's own dev-chain files (tools/devnet/src/devnet.ts genesis), which
# Fiber's tests/deploy/init-dev-chain.sh writes before it starts a chain. Write them the same way,
# without starting one.
node_data="$root/vendor/fiber/tests/deploy/node-data"
if ! [ -f "$node_data/specs/dev.toml" ] || ! [ -f "$node_data/ckb.toml" ]; then
  rm -rf "$node_data"
  "$bin/ckb" init -C "$node_data" -c dev --force --ba-arg 0xc8328aabcd9b9e8e64fbc566c4385c3bdeb219d7 >/dev/null
  sed -i.bak 's|info|info,ckb-script=debug|g' "$node_data/ckb.toml"
  sed -i.bak 's/\("Debug"\)/\1, "IntegrationTest"/' "$node_data/ckb.toml"
  cp "$root/vendor/fiber/tests/nodes/deployer/dev.toml" "$node_data/specs/dev.toml"
  sed -i.bak 's|\.\./\.\./deploy/contracts|\.\./\.\./\.\./deploy/contracts|g' "$node_data/specs/dev.toml"
fi
"$bin/ckb" --version; "$bin/fnn" --version
