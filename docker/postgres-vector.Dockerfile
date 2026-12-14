# Alpine 3.22 packages this extension for PostgreSQL 17. Copy just its
# server module and SQL files into Taskcup's PostgreSQL 17 Alpine base.
FROM alpine:3.22 AS vector
RUN apk add --no-cache postgresql-pgvector=0.6.2-r1

FROM postgres:17-alpine
COPY --from=vector /usr/lib/postgresql17/vector.so /usr/local/lib/postgresql/vector.so
COPY --from=vector /usr/share/postgresql17/extension/vector* /usr/local/share/postgresql/extension/
