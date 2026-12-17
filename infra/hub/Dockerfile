# Crowdcue hub: H's fnn 0.10.1 and the relay (with the pay page) in one container, on one volume
# (/data). The relay serves the pay page and the API on $PORT, and passes browser wallets'
# WebSocket connections to fnn's p2p port, so one HTTPS domain serves all of it. Streamers' nodes
# dial fnn's p2p port (8228) over TCP.
#
# Build from the repo root:
#   docker build -f infra/hub/Dockerfile -t crowdcue-hub .

# ---- build: the relay as one file, and the pay page ---------------------------------------------
FROM node:22-bookworm-slim AS build
ENV CI=true
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter "@crowdcue/relay..." --filter "@crowdcue/pay..."
RUN pnpm --filter "@crowdcue/relay^..." --filter "@crowdcue/pay^..." build \
 && pnpm --filter @crowdcue/pay build:release
# ws is CommonJS inside an ESM bundle, so the bundle gets a real `require`. Its two native speed-ups are optional.
RUN mkdir -p /out/app/relay \
 && pnpm --filter @crowdcue/pay exec esbuild ../../services/relay/src/main.ts \
      --bundle --platform=node --target=node22 --format=esm --legal-comments=none \
      --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" \
      --external:bufferutil --external:utf-8-validate \
      --outfile=/out/app/relay/main.mjs \
 && cp -r apps/pay/dist /out/app/pay \
 && cp infra/hub/relay-config.mjs /out/app/relay/relay-config.mjs

# ---- the node: the official fnn image (Debian 12), pinned by digest, plus Node 22 ---------------
FROM nervos/fiber:0.10.1@sha256:a808a66e9b3d0f8b31fc848e6a96b7e225add71213b266f01e1a5780abdfbbab
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /out/app /app
COPY infra/hub/fnn-testnet.yml infra/hub/viewer-node-testnet.yml infra/hub/fnn-mainnet.yml infra/hub/viewer-node-mainnet.yml /usr/local/share/crowdcue/
COPY --chmod=755 infra/hub/entrypoint.sh /usr/local/bin/crowdcue-hub

ENV FIBER_HOME=/data/fiber \
    CROWDCUE_DATA_DIR=/data/relay \
    CROWDCUE_NETWORK=testnet \
    PORT=8787 \
    RUST_LOG=info \
    NO_COLOR=1 \
    NODE_ENV=production
EXPOSE 8787 8228
WORKDIR /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/crowdcue-hub"]
