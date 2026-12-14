FROM node:22-bookworm AS node
FROM postgres:17-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN node /usr/local/lib/node_modules/npm/bin/npm-cli.js install -g pnpm@10.28.2
RUN install -d -m 1777 /home/node/.taskcup-attachments /home/node/.taskcup-backups /home/node/.taskcup-restore-uploads
WORKDIR /work
