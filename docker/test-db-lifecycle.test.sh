#!/bin/sh
# Run from an isolated checkout with no other test-db users.
set -eu
export TEST_DB_CLUSTERS=1

compose() { docker compose --profile testing "$@"; }
sql() { compose exec -T test-db psql -X -v ON_ERROR_STOP=1 -At -U taskcup -d "$1" -c "$2"; }
start() { compose up -d --wait --wait-timeout 90 test-db; }
system_id() { sql taskcup_test 'SELECT system_identifier FROM pg_control_system()'; }
has_dataset() { sql postgres "SELECT EXISTS (SELECT FROM pg_database WHERE datname='$dataset' AND datistemplate)"; }
check() {
  if "$@"; then printf 'ok - %s\n' "$scenario"
  else printf 'not ok - %s\n' "$scenario"; failed=1
  fi
}
trap 'compose down' EXIT

failed=0
dataset=lifecycle_cache_$$
start
scenario='pg_wal is on non-swappable tmpfs and wal_level is replica'
check compose exec -T test-db sh -ec '
  test "$(stat -f -L -c %T /var/lib/postgresql/data/5432/pg_wal)" = tmpfs
  test "$(cat /sys/fs/cgroup/memory.swap.max)" = 0
  test "$(psql -XAt -U taskcup -d taskcup_test -c "SHOW wal_level")" = replica'

sql postgres "CREATE DATABASE $dataset"
sql "$dataset" "CREATE TABLE stock (item text); INSERT INTO stock VALUES ('Приёмка на складе')"
sql postgres "ALTER DATABASE $dataset IS_TEMPLATE true"
saved=$(system_id)
compose stop test-db
start
scenario='stop/start with lost WAL preserves the dataset and cluster identity'
check test "$(system_id):$(has_dataset):$(sql "$dataset" 'SELECT item FROM stock')" = "$saved:t:Приёмка на складе"
compose down
start
scenario='down/up with lost WAL preserves the dataset and cluster identity'
check test "$(system_id):$(has_dataset):$(sql "$dataset" 'SELECT item FROM stock')" = "$saved:t:Приёмка на складе"
compose kill -s SIGKILL test-db
start
scenario='SIGKILL with lost WAL initializes a fresh cluster'
check test "$(system_id)" != "$saved"
scenario='the discarded dataset is absent'
check test "$(has_dataset)" = f

saved=$(system_id)
compose stop test-db
compose run --rm --no-deps --entrypoint sh test-db -ec '
  printf "previous-boot\n" > /var/lib/postgresql/data/5432/.clean-boot'
start
scenario='a clean marker from a previous boot cannot reuse the cluster'
check test "$(system_id)" != "$saved"
exit "$failed"
