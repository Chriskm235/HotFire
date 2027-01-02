# The HotFire backend: one image, run as the relay, the recorder or the API (HOTFIRE_ROLE). Build from the repository root:
#   docker build -f server/Dockerfile -t hotfire-server .
# or just: docker compose up
# Node runs the TypeScript directly (type stripping), so there is no build step and no compiler in the image.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
# only the server's runtime dependencies (ws, pg, PGlite, the S3 client), none of HotFire's
RUN npm ci --workspace server --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules node_modules
# the root package.json says "type": "module" for src/shared
COPY package.json ./
COPY server/package.json server/
COPY server/src server/src
# the one file the backend shares with HotFire and the Game Master: the ingest protocol
COPY src/shared/ingest-protocol.ts src/shared/
USER node
ENV HOTFIRE_ROLE=relay
# relay 8090, API 8091, recorder 8092 (health and metrics only)
EXPOSE 8090 8091 8092
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s CMD case "$HOTFIRE_ROLE" in api) p=8091;; recorder) p=8092;; *) p=8090;; esac; wget -qO- http://127.0.0.1:$p/healthz >/dev/null || exit 1
CMD ["node", "server/src/main.ts"]
