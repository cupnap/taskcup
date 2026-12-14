#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export TC_ROOT=$scratch/opt TC_CONFIG=$scratch/etc TC_DATA=$scratch/data
old=postgres-17.8-1.pgdg12+1
new=postgres-17.9-1.pgdg12+1
mkdir -p "$TC_ROOT"/{"$old","$new"}/bin "$TC_CONFIG" "$TC_DATA"
touch "$TC_ROOT"/{"$old","$new"}/bin/postgres
chmod +x "$TC_ROOT"/{"$old","$new"}/bin/postgres
printf 'local\n' > "$TC_CONFIG/database.mode"
printf 'preserve this database\n' > "$TC_DATA/data"
ln -s "$old" "$TC_ROOT/postgres"

# Load the driver's functions without dispatching operations on the test host.
# shellcheck source=/dev/null
source <(sed '/^action=\$1$/,$d' "$here/driver")
declare -a events=()
bad=
stop_units() {
  events+=("stop $(readlink "$TC_ROOT/postgres") $*")
}
systemctl() {
  [[ $1 == start ]] || return 1
  shift
  local target
  target=$(readlink "$TC_ROOT/postgres")
  events+=("start $target $*")
  [[ $target != "$bad" ]]
}
db_psql() { [[ $# == 5 && $5 == 'SELECT 1' ]]; }

declare -F switch_postgres_runtime >/dev/null || {
  echo 'postgres runtime: the Linux driver cannot switch to a staged PostgreSQL minor version' >&2
  exit 1
}
bad=$new
if switch_postgres_runtime "$new"; then
  echo 'postgres runtime: a candidate that failed to start was accepted' >&2
  exit 1
fi
[[ $(readlink "$TC_ROOT/postgres") == "$old" && ! -L $TC_ROOT/.postgres-previous ]]
template=taskcup-postgres@
units="${template}postgres-verify.service ${template}postgres.service"
[[ "${events[*]}" == "stop $old $units start $new $units stop $new $units start $old $units" ]]
echo 'postgres runtime: startup failure restored the old link and restarted both databases'

events=()
bad=
switch_postgres_runtime "$new"
[[ $(readlink "$TC_ROOT/postgres") == "$new" && ! -L $TC_ROOT/.postgres-previous ]]
[[ "${events[*]}" == "stop $old $units start $new $units" ]]
echo 'postgres runtime: both databases stopped before switching to the new minor version'

events=()
switch_postgres_runtime "$new"
[[ ${#events[@]} == 0 ]]
echo 'postgres runtime: reinstall with the same minor version left both databases running'

ln -s "$old" "$TC_ROOT/.postgres-previous"
restore_postgres_runtime
[[ $(readlink "$TC_ROOT/postgres") == "$old" && ! -L $TC_ROOT/.postgres-previous ]]
[[ "${events[*]}" == "stop $new $units start $old $units" ]]
[[ $(<"$TC_DATA/data") == 'preserve this database' ]]
echo 'postgres runtime: an interrupted switch restored the previous runtime without changing data'

install() { mkdir -p -- "${*: -1}"; }
runuser() {
  [[ $4 == "$TC_ROOT/postgres/bin/initdb" ]]
  printf '%s\n' "$@" > "$scratch/initdb-args"
  touch -- "$6/postgresql.conf"
}
LC_ALL=C start_database postgres 55432
if ! grep -Fxq -- '--locale=C.UTF-8' "$scratch/initdb-args" || ! grep -Fxq -- '--encoding=UTF8' "$scratch/initdb-args"; then
  echo 'postgres runtime: initdb would inherit the installer locale and encoding' >&2
  exit 1
fi
echo 'postgres runtime: new clusters explicitly use a UTF-8 locale and encoding'
