# The always-on stage (tools/stage): a streamer's OBS and VTube Studio played on a server, with the
# overlay's own code and the stand-ins from the tests, plus the public page that draws them.
#
# Build from the repo root:
#   docker build -f infra/stage/Dockerfile -t crowdcue-stage .

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
ENV CI=true
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter "@crowdcue/stage..." --filter "@crowdcue/overlay"
RUN pnpm --filter "@crowdcue/stage^..." build
RUN mkdir -p /out/app/public \
 && cp tools/stage/public/index.html /out/app/public/ \
 && cp -r tools/stage/public/brand /out/app/public/brand \
 && if [ -f tools/stage/public/demo.mp4 ]; then cp tools/stage/public/demo.mp4 /out/app/public/; fi \
 && pnpm --filter @crowdcue/overlay exec esbuild ../../tools/stage/src/index.ts \
      --bundle --platform=node --target=node22 --format=esm --legal-comments=none \
      --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" \
      --external:bufferutil --external:utf-8-validate \
      --outfile=/out/app/index.mjs

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS run
COPY --from=build /out/app /app
ENV PORT=8080 \
    NO_COLOR=1 \
    NODE_ENV=production
EXPOSE 8080
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "/app/index.mjs"]
