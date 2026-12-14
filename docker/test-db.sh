#!/bin/sh
# One PostgreSQL cluster per parallel test process: snapshots, locks and connections never cross.
set -eu
root=/var/lib/postgresql/data
wal_root=/var/lib/postgresql/wal
count=${TEST_DB_CLUSTERS:-${TEST_DB_DEFAULT_CLUSTERS:-1}}
if ! [ "$count" -ge 1 ] || ! [ "$count" -le 60104 ]; then
  echo 'test-db: TEST_DB_CLUSTERS must be between 1 and 60104' >&2
  exit 1
fi
ports() {
  i=0
  while [ "$i" -lt "$count" ]; do
    echo $((5432 + i))
    i=$((i + 1))
  done
}
if [ "${1:-}" = --check ]; then
  test -f "$root/ready"
  for port in $(ports); do pg_isready -q -h 127.0.0.1 -p "$port" -U "$POSTGRES_USER" -d "$POSTGRES_DB"; done
  exit 0
fi
if [ "$(id -u)" = 0 ]; then
  if [ "$(stat -f -c %T "$wal_root")" != tmpfs ]; then
    echo 'test-db: the WAL directory must be mounted as tmpfs' >&2
    exit 1
  fi
  chown postgres:postgres "$root" "$wal_root"
  chmod 700 "$root" "$wal_root"
  exec gosu postgres "$0" "$@"
fi
rm -f "$root/ready"
# Only an explicit count authorizes deleting clusters from the shared test volume.
if [ -n "${TEST_DB_CLUSTERS:-}" ]; then
  for data in "$root"/[1-9][0-9][0-9][0-9] "$root"/[1-9][0-9][0-9][0-9][0-9]; do
    [ -d "$data" ] && [ ! -L "$data" ] || continue
    port=${data##*/}
    [ "$port" -le 65535 ] && [ "$((port - 5432))" -ge "$count" ] || continue
    [ ! -e "$data/postmaster.pid" ] && [ ! -L "$data/postmaster.pid" ] || continue
    rm -rf -- "$data"
    echo "test-db: removed stopped PostgreSQL cluster directory $data"
  done
fi
boot_id=$(cat /proc/sys/kernel/random/boot_id)
clean_cluster() {
  LC_ALL=C pg_controldata "$1" | grep -q '^Database cluster state: *shut down$'
}
prepare_cluster() {
  data=$root/$1
  wal=$wal_root/$1
  if [ -f "$data/PG_VERSION" ] && [ -L "$data/pg_wal" ] && [ "$(readlink "$data/pg_wal")" = "$wal" ] &&
    [ "$(cat "$data/.clean-boot" 2>/dev/null)" = "$boot_id" ] && clean_cluster "$data"; then
    # Consume the marker before starting. The shutdown checkpoint flushed all data pages.
    # Recreate only that checkpoint in RAM, using pg_control, with no forced recovery.
    rm -f "$data/.clean-boot"
    mkdir -p "$wal/archive_status" "$wal/summaries"
    if pg_resetwal -D "$data"; then return; fi
  fi
  if [ -e "$data" ] || [ -L "$data" ]; then
    echo "test-db: recreating $data without a clean in-memory WAL restart"
    rm -rf -- "$data"
  fi
  rm -rf -- "$wal"
  initdb -D "$data" --waldir="$wal" -U "$POSTGRES_USER" --pwfile="$password" \
    --auth-local=trust --auth-host=scram-sha-256 >/dev/null
  echo 'host all all all scram-sha-256' >> "$data/pg_hba.conf"
}

shutdown() {
  trap '' INT TERM
  rm -f "$root/ready"
  for child in $children; do kill -INT "${child#*:}" 2>/dev/null || :; done
  for child in $children; do
    data=$root/${child%:*}
    if wait "${child#*:}" && clean_cluster "$data"; then
      printf '%s\n' "$boot_id" > "$data/.clean-boot"
    fi
  done
}

password=$(mktemp)
trap 'rm -f "$password"' EXIT
printf '%s\n' "$POSTGRES_PASSWORD" > "$password"
children=
trap 'shutdown; exit 0' INT TERM
for port in $(ports); do
  prepare_cluster "$port"
  # Tests find a blocked statement in pg_stat_activity by its text; keep long statements whole.
  # WAL inspection needs the full record range after a write of roughly 240 MiB.
  postgres -D "$root/$port" -p "$port" -c listen_addresses='*' -c max_connections=300 \
    -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_wal_size=256MB \
    -c wal_keep_size=384MB -c track_activity_query_size=65536 &
  children="$children $port:$!"
done
rm -f "$password"
for child in $children; do
  port=${child%:*}
  until pg_isready -q -h /var/run/postgresql -p "$port"; do
    kill -0 "${child#*:}" 2>/dev/null || exit 1
    sleep 0.2
  done
  psql -h /var/run/postgresql -p "$port" -U "$POSTGRES_USER" -d postgres -qAtc "SELECT 1 FROM pg_database WHERE datname='$POSTGRES_DB'" | grep -q 1 ||
    createdb -h /var/run/postgresql -p "$port" -U "$POSTGRES_USER" "$POSTGRES_DB"
  PGPORT=$port taskcup-plugin-sql-roles
done
touch "$root/ready"
wait
