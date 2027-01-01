# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
# The TypeScript build needs more heap than Node.js allows on a machine with less than 16 GB.
ENV NODE_OPTIONS=--max-old-space-size=4096
RUN npm install --global pnpm@10.28.2
WORKDIR /work
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches ./patches
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/sdk/package.json packages/sdk/package.json
RUN --mount=type=cache,id=taskcup-prod-pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY LICENSE ./
COPY scripts/third-party-notices.mjs scripts/third-party-notices.d.mts ./scripts/
COPY apps/api ./apps/api
COPY apps/web ./apps/web
COPY packages/shared ./packages/shared
RUN pnpm --filter @taskcup/shared build

FROM build AS build-api
RUN pnpm --filter @taskcup/api build
RUN --mount=type=cache,id=taskcup-prod-pnpm,target=/root/.local/share/pnpm/store pnpm --filter @taskcup/api deploy --legacy --prod /out/api
RUN shared=$(readlink -f /out/api/node_modules/@taskcup/shared) \
    && rm -rf "$shared/src" "$shared/test" "$shared/scripts" "$shared/tsconfig.json"

FROM build-api AS api-runtime
# Only the standalone extractor loads PDF.js and its native canvas package.
RUN rm -rf /out/api/node_modules/pdfjs-dist /out/api/node_modules/.pnpm/pdfjs-dist@* \
      /out/api/node_modules/.pnpm/@napi-rs+canvas@* /out/api/node_modules/.pnpm/@napi-rs+canvas-*@* \
      /work/apps/api/dist/modules/security-detect/extract/*.mjs \
    && node -e "const fs = require('node:fs'); const path = '/out/api/package.json'; const manifest = require(path); delete manifest.dependencies['pdfjs-dist']; fs.writeFileSync(path, JSON.stringify(manifest));" \
    && node scripts/third-party-notices.mjs /out/api /out/api \
    && chmod -R u=rwX,go=rX /out/api /work/apps/api/dist /work/apps/api/migrations

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS api
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3000 ATTACHMENTS_DIR=/var/lib/taskcup/attachments
ARG TASKCUP_RELEASE_VERSION=development
ARG TASKCUP_RELEASE_REVISION=unknown
ARG TASKCUP_RELEASE_DATE=
ENV TASKCUP_RELEASE_VERSION=${TASKCUP_RELEASE_VERSION} TASKCUP_RELEASE_DATE=${TASKCUP_RELEASE_DATE}
LABEL org.opencontainers.image.title="Taskcup API" \
      org.opencontainers.image.source="https://github.com/cupnap/taskcup" \
      org.opencontainers.image.version="${TASKCUP_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${TASKCUP_RELEASE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN install -d -o node -g node -m 0700 /var/lib/taskcup/attachments /var/lib/taskcup/backups /var/lib/taskcup/restore-uploads
RUN install -d -o node -g node -m 0755 /run/taskcup-extract && install -d -m 0755 /app/docker/production
# The build stages make these files readable even when the checkout has a private umask.
COPY --from=api-runtime /out/api/node_modules ./apps/api/node_modules
COPY --from=api-runtime /out/api/LICENSE.txt /out/api/THIRD-PARTY-NOTICES.txt ./
COPY --from=api-runtime /work/apps/api/dist ./apps/api/dist
COPY --from=api-runtime /work/apps/api/migrations ./apps/api/migrations
RUN install -d -m 0755 docker docker/production
COPY --chmod=0644 docker/production/release-compatibility.json ./docker/production/
COPY --chmod=0644 docker/production/api-entrypoint.sh docker/production/verify-database.mjs ./
USER node
# Check module initialization against the same compiled files and dependencies used at startup.
RUN --network=none node -e "require('./apps/api/dist/bootstrap.js')"
EXPOSE 3000
ENTRYPOINT ["/bin/sh", "/app/api-entrypoint.sh"]
CMD ["node", "apps/api/dist/main.js"]

FROM build AS build-web
ARG TASKCUP_CDN_ORIGIN
ENV TASKCUP_CDN_ORIGIN=${TASKCUP_CDN_ORIGIN}
RUN pnpm --filter @taskcup/web build
RUN pnpm exec tsc --target es2022 --module NodeNext --skipLibCheck --rootDir . --outDir /out/web-policy apps/web/frame-shell.ts apps/web/network-denial.ts
RUN chmod -R u=rwX,go=rX /work/apps/web/dist /out/web-policy

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS web
WORKDIR /app
ENV NODE_ENV=production PORT=8080 TASKCUP_ASSET_DIR=/var/lib/taskcup/assets
ARG TASKCUP_RELEASE_VERSION=development
ARG TASKCUP_RELEASE_REVISION=unknown
LABEL org.opencontainers.image.title="Taskcup Web" \
      org.opencontainers.image.source="https://github.com/cupnap/taskcup" \
      org.opencontainers.image.version="${TASKCUP_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${TASKCUP_RELEASE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN install -d -o node -g node -m 0755 /var/lib/taskcup/assets
COPY --from=build-web /work/apps/web/dist ./dist
COPY --from=build-web /out/web-policy ./web-policy
COPY --chmod=0644 docker/production/web.mjs ./
USER node
EXPOSE 8080
CMD ["node", "web.mjs"]

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS postgres-vector
RUN apk add --no-cache postgresql-pgvector=0.6.2-r1

FROM postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67 AS postgres
ARG TASKCUP_RELEASE_VERSION=development
ARG TASKCUP_RELEASE_REVISION=unknown
LABEL org.opencontainers.image.title="Taskcup PostgreSQL" \
      org.opencontainers.image.source="https://github.com/cupnap/taskcup" \
      org.opencontainers.image.version="${TASKCUP_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${TASKCUP_RELEASE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
COPY --from=postgres-vector /usr/lib/postgresql17/vector.so /usr/local/lib/postgresql/vector.so
COPY --from=postgres-vector /usr/share/postgresql17/extension/vector* /usr/local/share/postgresql/extension/
COPY --chmod=0644 LICENSE /usr/local/share/taskcup/LICENSE.txt
COPY --chmod=0644 docker/production/postgres-notices.txt /usr/local/share/taskcup/THIRD-PARTY-NOTICES.txt
COPY --chmod=0755 docker/plugin-sql-roles.sh /usr/local/bin/taskcup-plugin-sql-roles
COPY --chmod=0755 docker/production/postgres-tls.sh /usr/local/bin/taskcup-postgres-tls
COPY --chmod=0755 docker/production/postgres-health.sh /usr/local/bin/taskcup-postgres-health
COPY --chmod=0755 docker/production/postgres-init.sh /docker-entrypoint-initdb.d/10-taskcup.sh

FROM build-api AS build-extract
COPY docker/production/extract-runtime.mjs ./docker/production/
RUN node docker/production/extract-runtime.mjs /out/api /out/extract \
    && node scripts/third-party-notices.mjs /out/extract /out/extract \
    && chmod -R u=rwX,go=rX /out/extract

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS extract
WORKDIR /app
ENV NODE_ENV=production EXTRACT_SOCKET=/run/taskcup-extract/extract.sock
ARG TASKCUP_RELEASE_VERSION=development
ARG TASKCUP_RELEASE_REVISION=unknown
LABEL org.opencontainers.image.title="Taskcup document extractor" \
      org.opencontainers.image.source="https://github.com/cupnap/taskcup" \
      org.opencontainers.image.version="${TASKCUP_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${TASKCUP_RELEASE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN apk add --no-cache nodejs icu-data-full \
    && addgroup --gid 1000 node && adduser --uid 1000 -D -G node node \
    && install -d -o node -g node -m 0755 /run/taskcup-extract
COPY --from=build-extract /out/extract/package.json ./apps/api/
COPY --from=build-extract /out/extract/node_modules ./apps/api/node_modules
COPY --from=build-extract /out/extract/LICENSE.txt /out/extract/THIRD-PARTY-NOTICES.txt ./
RUN install -d -m 0755 apps/api/dist apps/api/dist/modules apps/api/dist/modules/security-detect apps/api/dist/modules/security-detect/extract
COPY --from=build-api --chmod=0644 /work/apps/api/dist/modules/security-detect/extract/*.mjs ./apps/api/dist/modules/security-detect/extract/
USER node
RUN --network=none node -e "import('./apps/api/dist/modules/security-detect/extract/runner.mjs')"
CMD ["node", "apps/api/dist/modules/security-detect/extract/server.mjs"]

FROM build-api AS build-backup
COPY docker/production/tsconfig.backup.json ./docker/production/
RUN pnpm exec tsc -p docker/production/tsconfig.backup.json --outDir /out/backup \
    && chmod -R u=rwX,go=rX /out/backup

# Debian Trixie ships the PostgreSQL 17 client tools used to dump and verify archives.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS backup
WORKDIR /app
ENV NODE_ENV=production ATTACHMENTS_DIR=/var/lib/taskcup/attachments \
    SITE_BACKUP_DIR=/var/lib/taskcup/backups SITE_RESTORE_UPLOAD_DIR=/var/lib/taskcup/restore-uploads
ARG TASKCUP_RELEASE_VERSION=development
ARG TASKCUP_RELEASE_REVISION=unknown
LABEL org.opencontainers.image.title="Taskcup site backup" \
      org.opencontainers.image.source="https://github.com/cupnap/taskcup" \
      org.opencontainers.image.version="${TASKCUP_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${TASKCUP_RELEASE_REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 node && useradd --uid 1000 --gid node --create-home node \
    && install -d -o node -g node -m 0700 "$ATTACHMENTS_DIR" "$SITE_BACKUP_DIR" "$SITE_RESTORE_UPLOAD_DIR"
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/LICENSE /usr/local/share/doc/node/LICENSE
COPY --from=api-runtime /out/api/node_modules ./apps/api/node_modules
COPY --from=api-runtime /out/api/LICENSE.txt /out/api/THIRD-PARTY-NOTICES.txt ./
COPY --from=api-runtime /work/apps/api/migrations ./apps/api/migrations
COPY --from=build-backup /out/backup ./apps/api/
RUN install -d -m 0755 docker docker/production
COPY --chmod=0644 docker/production/release-compatibility.json ./docker/production/
USER node
RUN --network=none node -e "require('./apps/api/tools/site-backup/archive-cli.js')" \
    && pg_dump --version && pg_restore --version
ENTRYPOINT ["node", "apps/api/tools/site-backup/archive-cli.js"]
CMD ["worker"]
