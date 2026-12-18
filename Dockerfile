FROM node:20-bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini tzdata \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node lib ./lib
COPY --chown=node:node config ./config
COPY --chown=node:node data ./data

ENTRYPOINT ["tini", "--"]

FROM runtime AS github-runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

FROM github-runtime AS collector
# The same image runs the backlog collector, CI inventory, and full report job.
COPY --chown=node:node scripts/backlog-refresh.js scripts/ci-refresh.js scripts/collect-github.js scripts/collect-ci-inventory.js scripts/run-cycle.js ./scripts/
USER node
CMD ["npm", "run", "backlog-collector"]

FROM github-runtime AS test-health-auditor
COPY --chown=node:node scripts/repository-audit-worker.js scripts/collect-test-health.js ./scripts/
USER node
CMD ["npm", "run", "test-health-audit"]

FROM runtime AS notification
COPY --chown=node:node scripts/google-chat-delivery.js ./scripts/
USER node
CMD ["npm", "run", "notification-delivery"]

# Keep the dashboard last so a plain docker build still builds the web app.
FROM github-runtime AS dashboard
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*
ENV PORT=4173
COPY --chown=node:node server.js ./
COPY --chown=node:node models ./models
COPY --chown=node:node db ./db
COPY --chown=node:node public ./public
# Compose and Kubernetes can reuse this image for one-shot database jobs.
COPY --chown=node:node scripts/prepare-database-secrets.js scripts/migrate-database.js scripts/init-database.js scripts/import-json-history.js scripts/compact-mariadb-history.js ./scripts/

USER node

EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4173/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server.js"]
