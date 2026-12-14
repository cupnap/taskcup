# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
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
RUN node scripts/third-party-notices.mjs /out/api /out/api

FROM node:22-bookworm-slim AS api
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3000 ATTACHMENTS_DIR=/var/lib/taskcup/attachments
ARG TASKCUP_RELEASE_VERSION=development
ENV TASKCUP_RELEASE_VERSION=${TASKCUP_RELEASE_VERSION}
LABEL org.opencontainers.image.title="Taskcup API" org.opencontainers.image.version="${TASKCUP_RELEASE_VERSION}"
RUN install -d -o node -g node -m 0700 /var/lib/taskcup/attachments
# Keep the files readable by the runtime user even when the checkout has a private umask.
COPY --from=build-api --chmod=u=rwX,go=rX /out/api/node_modules ./apps/api/node_modules
COPY --from=build-api --chmod=u=rwX,go=rX /out/api/LICENSE.txt /out/api/THIRD-PARTY-NOTICES.txt ./
COPY --from=build-api --chmod=u=rwX,go=rX /work/apps/api/dist ./apps/api/dist
COPY --from=build-api --chmod=u=rwX,go=rX /work/apps/api/migrations ./apps/api/migrations
COPY --chmod=u=rwX,go=rX docker/production/release-compatibility.json ./docker/production/
COPY --chmod=u=rwX,go=rX docker/production/api-entrypoint.sh docker/production/verify-database.mjs ./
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

FROM node:22-bookworm-slim AS web
WORKDIR /app
ENV NODE_ENV=production PORT=8080 TASKCUP_ASSET_DIR=/var/lib/taskcup/assets
ARG TASKCUP_RELEASE_VERSION=development
LABEL org.opencontainers.image.title="Taskcup Web" org.opencontainers.image.version="${TASKCUP_RELEASE_VERSION}"
RUN install -d -o node -g node -m 0755 /var/lib/taskcup/assets
COPY --from=build-web --chmod=u=rwX,go=rX /work/apps/web/dist ./dist
COPY --from=build-web --chmod=u=rwX,go=rX /out/web-policy ./web-policy
COPY --chmod=u=rwX,go=rX docker/production/web.mjs ./
USER node
EXPOSE 8080
CMD ["node", "web.mjs"]
