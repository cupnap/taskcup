ARG TASKCUP_SMOKE_BASE
FROM ${TASKCUP_SMOKE_BASE}

USER root
COPY 3798_cluster_smoke_issue_title_concurrent.sql 3799_cluster_smoke_issue_channel.sql /app/apps/api/migrations/cluster/
RUN node -e '\
  const fs = require("node:fs"); \
  const path = "/app/docker/production/release-compatibility.json"; \
  const matrix = JSON.parse(fs.readFileSync(path)); \
  matrix.rollingMigrations["3798_cluster_smoke_issue_title_concurrent.sql"] = "expand"; \
  matrix.rollingMigrations["3799_cluster_smoke_issue_channel.sql"] = "expand"; \
  fs.writeFileSync(path, JSON.stringify(matrix));'
COPY verify.mjs /app/rolling-smoke.mjs

USER node
ENV TASKCUP_RELEASE_VERSION=smoke-b
LABEL org.opencontainers.image.version="smoke-b"
CMD ["node", "/app/rolling-smoke.mjs"]
