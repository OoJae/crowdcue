# Crowdcue load-test worker for the WAN run: native fnn 0.10.1 viewer nodes plus the worker that
# drives them (tools/loadgen/src/worker.ts), and optionally the streamers' headless overlays.
#
# Build from the repo root:
#   docker build -f infra/loadgen/Dockerfile -t crowdcue-loadgen .

FROM node:22-bookworm-slim AS build
ENV CI=true
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter "@crowdcue/loadgen..." --filter "@crowdcue/overlay"
RUN pnpm --filter "@crowdcue/loadgen^..." build
RUN mkdir -p /out/app \
 && pnpm --filter @crowdcue/overlay exec esbuild ../../tools/loadgen/src/worker.ts \
      --bundle --platform=node --target=node22 --format=esm --legal-comments=none \
      --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" \
      --external:bufferutil --external:utf-8-validate \
      --outfile=/out/app/worker.mjs

FROM nervos/fiber:0.10.1@sha256:a808a66e9b3d0f8b31fc848e6a96b7e225add71213b266f01e1a5780abdfbbab
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /out/app /app
COPY infra/loadgen/fnn-viewer-testnet.yml /usr/local/share/crowdcue/fnn-viewer-testnet.yml
ENV DATA_DIR=/data \
    PORT=8790 \
    NO_COLOR=1 \
    NODE_ENV=production
EXPOSE 8790
WORKDIR /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/worker.mjs"]
