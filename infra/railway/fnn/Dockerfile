# Crowdcue streamer-node image for Railway: the official fnn 0.10.1 image, pinned by digest,
# plus curl (for the readiness probe and `railway ssh` RPC calls) and our config.
FROM nervos/fiber:0.10.1@sha256:a808a66e9b3d0f8b31fc848e6a96b7e225add71213b266f01e1a5780abdfbbab

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY config.yml /usr/local/share/crowdcue/config.yml
COPY railway-entrypoint.sh /usr/local/bin/railway-entrypoint.sh
RUN chmod +x /usr/local/bin/railway-entrypoint.sh

# The official entrypoint copies this to /fiber/config.yml on first boot only.
ENV FIBER_CONFIG_TEMPLATE=/usr/local/share/crowdcue/config.yml \
    RUST_LOG=info

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/railway-entrypoint.sh"]
CMD []
