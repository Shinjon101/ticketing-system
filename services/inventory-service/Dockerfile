# =============================================================================
# Stage 1: BASE — shared foundation
# =============================================================================
FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.30.2 --activate

# =============================================================================
# Stage 2: DEPENDENCIES — install everything once, cache this layer
# =============================================================================
FROM base AS dependencies
WORKDIR /app
COPY pnpm-workspace.yaml ./
COPY pnpm-lock.yaml ./
COPY package.json ./
COPY packages/common/package.json       ./packages/common/package.json
COPY packages/db/package.json           ./packages/db/package.json
COPY packages/kafka-client/package.json ./packages/kafka-client/package.json
COPY services/inventory-service/package.json ./services/inventory-service/package.json
RUN pnpm install --frozen-lockfile

# =============================================================================
# Stage 3: BUILDER — compile with esbuild
# =============================================================================
FROM dependencies AS builder
COPY tsconfig.base.json ./
COPY tsconfig.json ./
COPY packages/common/       ./packages/common/
COPY packages/db/           ./packages/db/
COPY packages/kafka-client/ ./packages/kafka-client/
COPY services/inventory-service/ ./services/inventory-service/

RUN pnpm --filter @ticketing/common build
RUN pnpm --filter @ticketing/db build
RUN pnpm --filter @ticketing/kafka-client build
RUN pnpm --filter @ticketing/inventory-service build


RUN pnpm deploy --filter @ticketing/inventory-service --prod --legacy /app/deploy

# =============================================================================
# Stage 4: RUNNER — minimal production image
# =============================================================================
FROM node:22-alpine AS runner

ARG PORT=4005

# apk upgrade pulls Alpine security fixes published after the node:22-alpine image was last rebuilt,
# so a fixable OS-package CVE (busybox, ssl_client, ...) does not block the Trivy gate until upstream catches up
RUN apk upgrade --no-cache && apk add --no-cache tini
# npm, yarn and corepack are never used at runtime; dropping them removes npm's bundled dependencies (and their CVEs) from the image
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
WORKDIR /app

COPY --chown=appuser:appgroup --from=builder /app/deploy/package.json ./
COPY --chown=appuser:appgroup --from=builder /app/deploy/node_modules ./node_modules/
COPY --chown=appuser:appgroup --from=builder /app/deploy/dist ./dist/
COPY --chown=appuser:appgroup --from=builder /app/services/inventory-service/src/db/migrations ./dist/db/migrations

USER appuser

ENV PORT=${PORT}
ENV NODE_ENV=production

EXPOSE ${PORT}

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:${PORT}/health || exit 1

LABEL version="2.0"
LABEL description="Inventory Service"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]   