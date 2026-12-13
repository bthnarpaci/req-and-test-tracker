# syntax=docker/dockerfile:1
# Base image pinned by version AND digest (node 22.14.0 on Alpine 3.21).
ARG NODE_IMAGE=node:22.14.0-alpine3.21@sha256:9bef0ef1e268f60627da9ba7d7605e8831d5b56ad07487d24d1aa386336d1944

# ---- deps: production dependencies from the lock file only ----
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force

# ---- runtime ----
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    NODE_OPTIONS=--max-old-space-size=96
WORKDIR /app

# The official image ships an unprivileged "node" user (UID/GID 1000).
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root package.json ./
COPY --chown=root:root src ./src
COPY --chown=root:root public ./public

# App files stay root-owned and read-only for the runtime user.
USER 1000:1000
EXPOSE 8080

# Kubernetes uses the platform probes (/healthz, /readyz); this is for local docker runs.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1

# exec form: node is PID 1 and receives SIGTERM directly for graceful drain.
CMD ["node", "src/server.js"]
