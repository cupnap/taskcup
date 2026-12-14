#!/usr/bin/env bash
set -euo pipefail

root=${TASKCUP_ROOT:-$(git rev-parse --show-toplevel)}
here="$root/docker/production"
mode=${1:-smoke}
case "$mode" in
  smoke) ;;
  k6|load)
    mode=load
    export LOAD_CPUS=${LOAD_CPUS:-${CPUQ_JOB:-0-7}}
    ;;
  *) printf 'Usage: %s [smoke|k6]\n' "$0" >&2; exit 2 ;;
esac

evidence=${EVIDENCE_DIR:-"$(git rev-parse --show-toplevel)/out/evidence"}
mkdir -p "$evidence"
export TASKCUP_TEST_DIR
TASKCUP_TEST_DIR=$(mktemp -d "$evidence/production-fixture.XXXXXXXX")
project="taskcup-prod-smoke-${BASHPID}"
prebuilt=${TASKCUP_SMOKE_PREBUILT:-0}
revision=${TASKCUP_RELEASE_REVISION:-$(git -C "$root" rev-parse HEAD)}
smoke_images=()
export TASKCUP_EDGE_UID TASKCUP_EDGE_GID
TASKCUP_EDGE_UID=$(id -u)
TASKCUP_EDGE_GID=$(id -g)
export APP_ORIGIN=https://edge:8443
export DATABASE_URL='postgresql://taskcup:smoke-only@postgres:5432/taskcup?sslmode=verify-full&sslrootcert=/run/taskcup/postgres-ca.pem'
export TASKCUP_POSTGRES_PASSWORD=smoke-admin TASKCUP_POSTGRES_APP_PASSWORD=smoke-only
export TASKCUP_POSTGRES_CERT_PEM="$TASKCUP_TEST_DIR/postgres.crt"
export TASKCUP_POSTGRES_KEY_PEM="$TASKCUP_TEST_DIR/postgres.key"
export TASKCUP_POSTGRES_CA_PEM="$TASKCUP_POSTGRES_CERT_PEM"
export TASKCUP_BACKUP_VERIFY_PASSWORD=smokeverifier
export SECURITY_DETECT_EXTRACT_SOCKET=/run/taskcup-extract/extract.sock
export TASKCUP_SECRET_ACTIVE_KEY=smoke
test_key=$(openssl rand -base64 32)
export TASKCUP_SECRET_KEYS="smoke:$test_key"
export TASKCUP_SETUP_CODE
TASKCUP_SETUP_CODE=$(openssl rand -hex 32)
export TASKCUP_TLS_PEM="$TASKCUP_TEST_DIR/edge.pem"
export TASKCUP_SMOKE_RELEASE=$mode-a
export TASKCUP_API_IMAGE="$project-api:$TASKCUP_SMOKE_RELEASE"
export TASKCUP_WEB_IMAGE="$project-web:smoke"
export TASKCUP_POSTGRES_IMAGE="$project-postgres:smoke"
export TASKCUP_EXTRACT_IMAGE="$project-extract:smoke"
export TASKCUP_BACKUP_IMAGE="$project-backup:smoke"
if [[ "$mode" == load && -n "${TASKCUP_LOAD_API_IMAGE:-}" ]]; then
  TASKCUP_API_IMAGE=$TASKCUP_LOAD_API_IMAGE
fi
if [[ "$mode" == smoke && "$prebuilt" == 1 ]]; then
  export TASKCUP_SMOKE_RELEASE=${TASKCUP_VERSION:?Set TASKCUP_VERSION for prebuilt smoke}
  export TASKCUP_API_IMAGE=ghcr.io/cupnap/taskcup-api:$TASKCUP_VERSION
  export TASKCUP_WEB_IMAGE=ghcr.io/cupnap/taskcup-web:$TASKCUP_VERSION
  export TASKCUP_POSTGRES_IMAGE=ghcr.io/cupnap/taskcup-postgres:$TASKCUP_VERSION
  export TASKCUP_EXTRACT_IMAGE=ghcr.io/cupnap/taskcup-extract:$TASKCUP_VERSION
  export TASKCUP_BACKUP_IMAGE=ghcr.io/cupnap/taskcup-backup:$TASKCUP_VERSION
fi
rolling_image="$project-api:smoke-b"
cdn_image="$project-web:smoke-cdn"
export TASKCUP_DRAIN_DELAY_MS=2500
unset TASKCUP_API_A_IMAGE TASKCUP_API_B_IMAGE TASKCUP_WEB_A_IMAGE TASKCUP_WEB_B_IMAGE

compose_files=(-f "$here/compose.yaml" -f "$here/compose.smoke.yaml")
if [[ "$mode" == load ]]; then
  compose_files+=(-f "$here/compose.load.yaml")
fi
compose() {
  docker compose --project-name "$project" --env-file /dev/null --profile postgres "${compose_files[@]}" "$@"
}
monitor_pid=
database_paused=0
cleanup() {
  local status=$?
  trap - EXIT
  if (( status )); then compose logs --no-color > "$evidence/production-$mode-compose.log" 2>&1 || true; fi
  if [[ -n "$monitor_pid" ]]; then touch "$TASKCUP_TEST_DIR/monitor/finished"; fi
  if (( database_paused )); then compose unpause postgres || status=1; fi
  compose --profile '*' down --remove-orphans --volumes || status=1
  if [[ -n "$monitor_pid" ]]; then wait "$monitor_pid" || status=1; fi
  if (( ${#smoke_images[@]} )); then docker image rm "${smoke_images[@]}" || status=1; fi
  rm -r "$TASKCUP_TEST_DIR" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

if [[ "$mode" == smoke && "$prebuilt" == 1 ]]; then
  for image in "$TASKCUP_API_IMAGE" "$TASKCUP_WEB_IMAGE" "$TASKCUP_POSTGRES_IMAGE" "$TASKCUP_EXTRACT_IMAGE" "$TASKCUP_BACKUP_IMAGE"; do
    docker image inspect "$image" >/dev/null
  done
fi

cpu_list() {
  local part
  local -a parts
  IFS=, read -ra parts <<< "$1"
  for part in "${parts[@]}"; do
    if [[ "$part" == *-* ]]; then seq "${part%-*}" "${part#*-}"; else echo "$part"; fi
  done | sort -n | paste -sd,
}
assert_pinned() {
  local actual
  actual=$(awk '/^Cpus_allowed_list:/{print $2}' <<< "$2")
  if [[ "$(cpu_list "$actual")" != "$(cpu_list "$LOAD_CPUS")" ]]; then
    printf '%s runs on CPUs %s outside the reservation %s\n' "$1" "${actual:-unknown}" "$LOAD_CPUS" >&2
    exit 1
  fi
  printf '%s pinned to CPUs %s\n' "$1" "$actual"
}

mkdir "$TASKCUP_TEST_DIR"/{assets,monitor,load}
if [[ "$mode" == load ]]; then
  # The readiness alias is available in both the branch and its pre-cluster base.
  sed -E 's@/api/health/(ready|live) ver@/api/health ver@g' "$here/haproxy.cfg" \
    > "$TASKCUP_TEST_DIR/load/haproxy.cfg"
  printf 'Cluster load: image=%s cpuset=%s\n' "$TASKCUP_API_IMAGE" "$LOAD_CPUS"
fi
printf '/* Previous release chunk */\n' > "$TASKCUP_TEST_DIR/assets/archive-OxY9qPjb.js"
for name in postgres edge; do
  openssl req -x509 -nodes -newkey rsa:2048 -days 1 -subj "/CN=$name" -addext "subjectAltName=DNS:$name" \
    -keyout "$TASKCUP_TEST_DIR/$name.key" -out "$TASKCUP_TEST_DIR/$name.crt" >/dev/null 2>&1
done
cat "$TASKCUP_TEST_DIR/edge.crt" "$TASKCUP_TEST_DIR/edge.key" > "$TASKCUP_TLS_PEM"
chmod 0600 "$TASKCUP_TLS_PEM"

build() {
  local target=$1 image=$2
  shift 2
  docker build -f "$here/Dockerfile" --target "$target" --build-arg "TASKCUP_RELEASE_VERSION=$TASKCUP_SMOKE_RELEASE" \
    --build-arg "TASKCUP_RELEASE_REVISION=$revision" -t "$image" "$@" "$root"
  smoke_images+=("$image")
}
if [[ "$mode" == load || "$prebuilt" != 1 ]]; then
  if [[ "$mode" == smoke || -z "${TASKCUP_LOAD_API_IMAGE:-}" ]]; then
    build api "$TASKCUP_API_IMAGE"
  fi
  build postgres "$TASKCUP_POSTGRES_IMAGE"
fi
if [[ "$mode" == smoke && "$prebuilt" != 1 ]]; then
  build web "$TASKCUP_WEB_IMAGE"
  build extract "$TASKCUP_EXTRACT_IMAGE"
  build backup "$TASKCUP_BACKUP_IMAGE"
  docker build --build-arg "TASKCUP_SMOKE_BASE=$TASKCUP_API_IMAGE" -t "$rolling_image" "$here/rolling-smoke"
  smoke_images+=("$rolling_image")
  build web "$cdn_image" --build-arg TASKCUP_CDN_ORIGIN=https://static.example.test
  docker run --rm -v "$here/smoke.mjs:/work/smoke.mjs:ro" --entrypoint node "$cdn_image" /work/smoke.mjs cdn
fi
compose run --rm --no-deps edge haproxy -c -f /usr/local/etc/haproxy/haproxy.cfg
compose up -d --wait postgres
test "$(compose exec -T postgres psql -U postgres -d taskcup -Atc "SELECT '[1,2]'::vector")" = '[1,2]'
test "$(compose exec -T postgres psql -U postgres -d taskcup -Atc "SELECT rolsuper FROM pg_roles WHERE rolname='taskcup'")" = f
compose exec -T postgres sh -ec 'awk "\$1==\"Uid:\" {exit (\$2==0)}" /proc/1/status'
echo 'PostgreSQL 17 pgvector, TLS startup and unprivileged database role verified'
if [[ "$mode" == smoke ]]; then
  if compose run --rm --no-deps -e DATABASE_URL=postgresql://taskcup:smoke-only@postgres:5432/taskcup\?sslmode=disable \
    migrate node -e 'process.exit(0)' > "$evidence/production-db-tls-disabled.log" 2>&1; then
    echo 'The production API image accepted disabled database TLS' >&2
    exit 1
  fi
  grep -Fq 'Taskcup requires a PostgreSQL URL' "$evidence/production-db-tls-disabled.log"
  if compose run --rm --no-deps -e "DATABASE_URL=${DATABASE_URL/@postgres:/@wrong-database:}" migrate \
    > "$evidence/production-db-tls-hostname.log" 2>&1; then
    echo 'The production migration accepted a mismatched database certificate' >&2
    exit 1
  fi
  grep -Fq "does not match certificate" "$evidence/production-db-tls-hostname.log"
  echo 'Production migration rejects missing certificate verification and a mismatched database name'
fi
compose run --rm --no-deps migrate

if [[ "$mode" == load ]]; then
  compose run --rm --no-deps --user "$TASKCUP_EDGE_UID:$TASKCUP_EDGE_GID" \
    -e "TASKCUP_LOAD_VUS=${TASKCUP_LOAD_VUS:-200}" -e "TASKCUP_LOAD_STATS=${TASKCUP_LOAD_STATS:-fresh}" \
    -v "$root/docker/cluster-load/seed.mjs:/work/seed.mjs:ro" -v "$TASKCUP_TEST_DIR/load:/load" \
    migrate node /work/seed.mjs
  compose up -d --wait api-a api-b edge
  for service in postgres api-a api-b edge; do
    configured=$(docker inspect -f '{{.HostConfig.CpusetCpus}}' "$(compose ps -q "$service")")
    if [[ "$(cpu_list "$configured")" != "$(cpu_list "$LOAD_CPUS")" ]]; then
      printf '%s has CpusetCpus=%s instead of the reservation %s\n' "$service" "${configured:-unset}" "$LOAD_CPUS" >&2
      exit 1
    fi
    assert_pinned "$service" "$(compose exec -T "$service" cat /proc/1/status)"
  done
  assert_pinned k6 "$(compose run --rm --no-deps --entrypoint cat k6 /proc/self/status)"
  compose run --rm --no-deps k6
  exit
fi

compose up -d --wait api-a api-b web-a web-b edge
compose run --rm --no-deps smoke
compose --profile extract --profile backup up -d --wait extract site-backup
compose run --rm --no-deps smoke node /work/smoke.mjs optional-services
compose --profile backup stop site-backup
compose --profile backup run --rm --no-deps site-backup verify /monitor/downloaded-backup
if [[ "$prebuilt" == 1 ]]; then
  echo 'All five prebuilt production images passed smoke'
  exit
fi
compose run --rm --no-deps smoke node /work/smoke.mjs monitor > "$evidence/production-rolling-traffic.log" 2>&1 &
monitor_pid=$!
for ((i=0; i<60; i++)); do
  if [[ -f "$TASKCUP_TEST_DIR/monitor/running" ]]; then break; fi
  if ! kill -0 "$monitor_pid" 2>/dev/null; then
    cat "$evidence/production-rolling-traffic.log" >&2
    exit 1
  fi
  sleep 0.2
done
test -f "$TASKCUP_TEST_DIR/monitor/running"
rolling_migrate() {
  TASKCUP_API_IMAGE=$rolling_image compose run --rm --no-deps \
    -v "$TASKCUP_TEST_DIR/monitor:/monitor" migrate node /app/rolling-smoke.mjs "$@"
}
rolling_migrate pending
# Replay the previous smoke command, which selected the old migration image.
compose run --rm --no-deps migrate node apps/api/dist/migrate.js --rolling
if rolling_migrate applied > "$evidence/production-rolling-red.log" 2>&1; then
  echo 'The previous release unexpectedly applied the upcoming migration' >&2
  exit 1
fi
grep -Fq 'Expected applied migration 3798_cluster_smoke_issue_title_concurrent.sql and 3799_cluster_smoke_issue_channel.sql' \
  "$evidence/production-rolling-red.log"
rolling_migrate roll
compose run --rm --no-deps smoke node /work/smoke.mjs write expanded
compose stop api-a
export TASKCUP_API_A_IMAGE=$rolling_image
compose up -d --no-deps --force-recreate --wait api-a web-a
touch "$TASKCUP_TEST_DIR/monitor/finished"
wait "$monitor_pid"
monitor_pid=
cat "$evidence/production-rolling-traffic.log"
compose run --rm --no-deps smoke node /work/smoke.mjs write mixed
compose run --rm --no-deps smoke node /work/smoke.mjs cross-read
rolling_migrate writes
compose run --rm --no-deps smoke node /work/smoke.mjs readiness-spike > "$evidence/production-readiness-spike.log" 2>&1 &
monitor_pid=$!
for ((i=0; i<60; i++)); do
  if [[ -f "$TASKCUP_TEST_DIR/monitor/spike-running" ]]; then break; fi
  if ! kill -0 "$monitor_pid" 2>/dev/null; then
    cat "$evidence/production-readiness-spike.log" >&2
    exit 1
  fi
  sleep 0.1
done
test -f "$TASKCUP_TEST_DIR/monitor/spike-running"
database_paused=1
compose pause postgres
touch "$TASKCUP_TEST_DIR/monitor/spike-paused"
sleep 1.7
compose unpause postgres
touch "$TASKCUP_TEST_DIR/monitor/spike-resumed"
database_paused=0
wait "$monitor_pid"
monitor_pid=
cat "$evidence/production-readiness-spike.log"
compose run --rm --no-deps smoke node /work/smoke.mjs prime-status
database_paused=1
compose pause postgres
compose run --rm --no-deps smoke node /work/smoke.mjs outage
replica=$(compose ps -q api-b)
compose stop api-b
if [[ "$(docker inspect --format '{{.State.ExitCode}}' "$replica")" != 0 ]]; then
  echo 'The API did not finish shutting down with PostgreSQL paused' >&2
  exit 1
fi
compose unpause postgres
database_paused=0
compose up -d --wait api-b
compose run --rm --no-deps smoke node /work/smoke.mjs recovered
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d taskcup \
  -c "UPDATE policy_settings SET ip_allowlist=ARRAY['192.0.2.44/32'],version=version+1"
compose run --rm --no-deps smoke node /work/smoke.mjs denied
