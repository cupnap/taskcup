#!/bin/sh
set -eu

if [ -n "${TASKCUP_POSTGRES_APP_PASSWORD_FILE:-}" ]; then
  TASKCUP_POSTGRES_APP_PASSWORD=$(cat "$TASKCUP_POSTGRES_APP_PASSWORD_FILE")
  export TASKCUP_POSTGRES_APP_PASSWORD
fi
: "${TASKCUP_POSTGRES_APP_PASSWORD:?Set a password for the Taskcup database role}"
install -m 0644 -o postgres -g postgres "${TASKCUP_POSTGRES_CERT_FILE:-/pki/server.crt}" /var/lib/postgresql/server.crt
install -m 0600 -o postgres -g postgres "${TASKCUP_POSTGRES_KEY_FILE:-/pki/server.key}" /var/lib/postgresql/server.key
# With PG_VERSION present, the upstream entrypoint skips its init hooks.
# Repair an interrupted setup and apply configuration before opening TCP.
if [ -s "$PGDATA/PG_VERSION" ]; then
  socket=$(mktemp -d)
  chown postgres:postgres "$socket"
  stop_setup_server() {
    if gosu postgres pg_ctl -D "$PGDATA" status >/dev/null 2>&1; then
      gosu postgres pg_ctl -D "$PGDATA" -m fast -w stop
    fi
    rmdir "$socket"
  }
  trap stop_setup_server EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  gosu postgres pg_ctl -D "$PGDATA" -w start \
    -o "-c listen_addresses='' -c unix_socket_directories=$socket -c ssl=off"
  PGHOST="$socket" gosu postgres /docker-entrypoint-initdb.d/10-taskcup.sh
  stop_setup_server
  trap - EXIT TERM INT
fi

exec docker-entrypoint.sh postgres \
  -c ssl=on -c ssl_cert_file=/var/lib/postgresql/server.crt -c ssl_key_file=/var/lib/postgresql/server.key "$@"
