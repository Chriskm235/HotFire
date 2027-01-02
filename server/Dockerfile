# The HotFire relay server. Build from the repository root:
#   docker build -f server/Dockerfile -t hotfire-relay .
# or just: docker compose up
# Node runs the TypeScript directly (type stripping), so there is no build step and no compiler in the image.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
# only the server's runtime dependencies (ws), none of HotFire's
RUN npm ci --workspace server --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules node_modules
# the root package.json says "type": "module" for src/shared
COPY package.json ./
COPY server/package.json server/
COPY server/src server/src
# the one file the relay shares with HotFire and the Game Master: the ingest protocol
COPY src/shared/ingest-protocol.ts src/shared/
USER node
EXPOSE 8090
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s CMD wget -qO- http://127.0.0.1:8090/healthz >/dev/null || exit 1
CMD ["node", "server/src/main.ts"]
