# Crowdcue watchtower: W's fnn 0.10.1 and the watch proxy in one container, on one volume (/data).
# Viewers' browser nodes reach the proxy over WSS at $PORT (one URL each, from the relay); the proxy
# writes each call down, passes it to W, and returns what W settles to each viewer (sweep-back).
#
# Build from the repo root:
#   docker build -f infra/watchtower/Dockerfile -t crowdcue-watchtower .

FROM node:22-bookworm-slim AS build
ENV CI=true
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter "@crowdcue/watch-proxy..." --filter "@crowdcue/overlay"
RUN pnpm --filter "@crowdcue/watch-proxy^..." build
RUN mkdir -p /out/app/watch \
 && pnpm --filter @crowdcue/overlay exec esbuild ../../services/watch-proxy/src/main.ts \
      --bundle --platform=node --target=node22 --format=esm --legal-comments=none \
      --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" \
      --external:bufferutil --external:utf-8-validate \
      --outfile=/out/app/watch/main.mjs \
 && cp infra/watchtower/proxy-config.mjs /out/app/watch/proxy-config.mjs

FROM nervos/fiber:0.10.1@sha256:a808a66e9b3d0f8b31fc848e6a96b7e225add71213b266f01e1a5780abdfbbab
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /out/app /app
COPY infra/watchtower/fnn-testnet.yml infra/watchtower/fnn-mainnet.yml /usr/local/share/crowdcue/
COPY --chmod=755 infra/watchtower/entrypoint.sh /usr/local/bin/crowdcue-watchtower

ENV FIBER_HOME=/data/fiber \
    CROWDCUE_DATA_DIR=/data/watch \
    CROWDCUE_NETWORK=testnet \
    PORT=8229 \
    RUST_LOG=info \
    NO_COLOR=1 \
    NODE_ENV=production
EXPOSE 8229
WORKDIR /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/crowdcue-watchtower"]
