# Crowdcue streamer node: S's fnn 0.10.1 and the cue agent in one container, on one volume (/data).
# The agent also serves the OBS overlay page (/overlay/) and the studio (/studio/) on $PORT.
#
# Build from the repo root:
#   docker build -f infra/streamer/Dockerfile -t crowdcue-streamer .

# ---- build: the agent as one file, and the overlay and studio pages -----------------------------
FROM node:22-bookworm-slim AS build
ENV CI=true
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter "@crowdcue/agent..." --filter "@crowdcue/overlay..." --filter "@crowdcue/studio..."
RUN pnpm --filter @crowdcue/protocol --filter @crowdcue/keys --filter @crowdcue/fiber-rpc build \
 && pnpm --filter @crowdcue/overlay --filter @crowdcue/studio build
# ws is CommonJS inside an ESM bundle, so the bundle gets a real `require`. Its two native speed-ups are optional.
RUN mkdir -p /out/app/agent \
 && pnpm --filter @crowdcue/studio exec esbuild ../../services/agent/src/main.ts \
      --bundle --platform=node --target=node22 --format=esm --legal-comments=none \
      --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" \
      --external:bufferutil --external:utf-8-validate \
      --outfile=/out/app/agent/main.mjs \
 && cp -r apps/overlay/dist /out/app/overlay \
 && cp -r apps/studio/dist /out/app/studio

# ---- the node: the official fnn image (Debian 12), pinned by digest, plus Node 22 ---------------
FROM nervos/fiber:0.10.1@sha256:a808a66e9b3d0f8b31fc848e6a96b7e225add71213b266f01e1a5780abdfbbab
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /out/app /app
COPY infra/streamer/fnn-testnet.yml infra/streamer/fnn-mainnet.yml /usr/local/share/crowdcue/
COPY --chmod=755 infra/streamer/entrypoint.sh /usr/local/bin/crowdcue-streamer

ENV FIBER_HOME=/data/fiber \
    CROWDCUE_DATA_DIR=/data/agent \
    CROWDCUE_NETWORK=testnet \
    PORT=8788 \
    RUST_LOG=info \
    NO_COLOR=1 \
    NODE_ENV=production
EXPOSE 8788
WORKDIR /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/crowdcue-streamer"]
