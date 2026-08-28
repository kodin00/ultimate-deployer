FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/kodin00/ultimate-deployer"
LABEL org.opencontainers.image.description="Ultimate Deployer Cloudflare Worker runner"

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable && corepack prepare pnpm@10.12.1 --activate \
  && npm install -g wrangler@4 @opennextjs/cloudflare@1 \
  && useradd --uid 10001 --create-home --shell /usr/sbin/nologin runner
COPY --chown=10001:10001 entrypoint.sh /usr/local/bin/ultimate-deployer-worker
RUN chmod 0555 /usr/local/bin/ultimate-deployer-worker
USER 10001:10001
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/ultimate-deployer-worker"]
