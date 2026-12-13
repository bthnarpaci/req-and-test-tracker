# syntax=docker/dockerfile:1
# Base image pinned by version AND digest (Node 22 LTS 22.24.0 on Alpine 3.25).
# Refresh tag + digest together when the image scan reports fixable findings.
ARG NODE_IMAGE=node:22.24.0-alpine3.25@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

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

# The runtime only runs `node`. Remove the package managers the base image bundles
# (npm/npx, corepack, yarn): they are unused here and carry their own dependency trees
# (tar, cross-spawn, sigstore, ...), which is where the image's npm-level CVEs live.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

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
