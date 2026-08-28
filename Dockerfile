FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY app ./app
COPY migrations ./migrations
COPY tsconfig.json tsconfig.build.json ./
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/kodin00/ultimate-deployer"
LABEL org.opencontainers.image.description="Ultimate Deployer control plane"
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/package.json ./package.json
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin deployer \
  && mkdir -p /var/lib/ultimate-deployer \
  && chown -R deployer:deployer /var/lib/ultimate-deployer
USER 10001:10001
EXPOSE 3737
CMD ["node", "dist/server/index.js"]
