#!/usr/bin/env bash
set -euo pipefail
umask 077

file=${1:?Usage: local-runtime.test.sh TASKCUP-LOCAL.YAML VERSION [IMAGE_PREFIX]}
version=${2:?Usage: local-runtime.test.sh TASKCUP-LOCAL.YAML VERSION [IMAGE_PREFIX]}
prefix=${3:-ghcr.io/cupnap/taskcup-}
here=$(cd -- "$(dirname -- "$0")" && pwd)
"$here/local-package.test.sh" "$file" "$version"

# Reuse the release's images and reserve separate tags for the synthetic upgrade.
evidence=${EVIDENCE_DIR:?Set EVIDENCE_DIR to a directory for the local installer test}
work=$(mktemp -d "$evidence/local.XXXXXXXX")
project=taskcup-local-check-$BASHPID
second=$project-second
next=${version%.*}.$((10#${version##*.} + 1))
trial=("$project" "$second")
images=()
stack=$work/base.yaml
port=

compose() {
  TASKCUP_LOCAL_PORT=$port docker compose --env-file /dev/null -p "$1" -f "$stack" "${@:2}"
}
cleanup() {
  local result=$?
  for name in "${trial[@]}"; do
    compose "$name" down --volumes --remove-orphans >&2 || result=1
  done
  if (( ${#images[@]} )); then docker image rm "${images[@]}" >&2 || result=1; fi
  rm -rf -- "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cp -- "$file" "$stack"
for component in api web postgres extract backup; do
  if [[ $prefix != ghcr.io/cupnap/taskcup- ]]; then
    sed -i "s|ghcr.io/cupnap/taskcup-$component:|$prefix$component:|g" "$stack"
  fi
done
while IFS= read -r image; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    case "$image" in
      caddy:*|alpine/openssl:*) docker pull "$image"; images+=("$image") ;;
      *) printf 'local-runtime: required release image is missing: %s\n' "$image" >&2; exit 1 ;;
    esac
  fi
done < <(compose "$project" config --images)

api_image=$prefix"api:$version"
port=$(docker run --rm --init --network host --entrypoint node "$api_image" -e '
  const server = require("node:net").createServer().listen(0, "127.0.0.1", () => {
    console.log(server.address().port);
    server.close();
  });
')
probe() {
  # With DinD, the published loopback lives in the Docker daemon's namespace.
  docker run --rm -i --init --network host --entrypoint node "$api_image" \
    -e "$(cat "$here/local-probe.mjs")" "$1" "$port"
}
fingerprint() {
  # The quoted script runs inside the PostgreSQL container.
  # shellcheck disable=SC2016
  compose "$1" exec -T -u 0 postgres sh -ec '
    cd /run/taskcup/config
    for file in api/setup.code db/api.password db/postgres.password; do sha256sum "$file"; done
    grep "^TASKCUP_SECRET_KEYS=" api/settings | sha256sum
  '
}
assert_hidden() {
  local metadata
  local -a containers secrets
  mapfile -t containers < <(compose "$1" ps --all -q)
  metadata=$(docker inspect "${containers[@]}")
  mapfile -t secrets < <(compose "$1" exec -T -u 0 postgres sh -ec '
    cd /run/taskcup/config
    cat api/setup.code db/api.password db/postgres.password
    sed -n "s/^TASKCUP_SECRET_KEYS=//p" api/settings
  ')
  [[ ${#secrets[@]} == 4 ]]
  for secret in "${secrets[@]}"; do
    [[ -n $secret && $metadata != *"$secret"* ]] || {
      echo 'local-runtime: a generated secret is visible in Docker metadata' >&2
      return 1
    }
  done
}
start() {
  compose "$1" up -d --pull never --wait --wait-timeout 180 || {
    compose "$1" logs --tail 30 >&2
    return 1
  }
}

start "$project"
[[ $(compose "$project" port edge 8080) == "127.0.0.1:$port" ]]
compose "$project" exec -T api setup-link | probe create
[[ $(compose "$project" exec -T api setup-link) == 'The first administrator has already been created.' ]]
assert_hidden "$project"
mapfile -t first < <(fingerprint "$project")
[[ ${#first[@]} == 4 ]]
printf '%s\n' 'local-runtime: generated database passwords, encryption key and setup code are absent from docker inspect'

compose "$project" restart postgres api web edge
probe verify </dev/null
[[ $(fingerprint "$project") == "$(printf '%s\n' "${first[@]}")" ]]
echo 'local-runtime: restart preserved login, issue, attachment and secrets'

"$here/build.sh" "$next" "$work/next"
stack=$work/next/taskcup-local.yaml
for component in api web postgres extract backup; do
  from=$prefix"$component:$version"
  target=$project-$component:$next
  if [[ $component == api ]]; then
    printf 'CREATE TABLE local_release_upgrade (id integer PRIMARY KEY);\n' > "$work/9991_local_release_upgrade.sql"
    docker build --network none --pull=false -t "$target" -f - "$work" <<DOCKER
FROM $from
COPY --chmod=0644 9991_local_release_upgrade.sql /app/apps/api/migrations/core/
ENV TASKCUP_RELEASE_VERSION=$next
DOCKER
  else
    docker image tag "$from" "$target"
  fi
  images+=("$target")
  sed -i "s|ghcr.io/cupnap/taskcup-$component:$next|$target|g" "$stack"
done
start "$project"
probe verify </dev/null
[[ $(fingerprint "$project") == "$(printf '%s\n' "${first[@]}")" ]]
[[ $(compose "$project" exec -T postgres psql -X -U postgres -d taskcup -Atc "SELECT to_regclass('local_release_upgrade') IS NOT NULL") == t ]]
echo 'local-runtime: new release applied a migration and retained login, issue, attachment and secrets'

compose "$project" down
start "$project"
probe verify </dev/null
[[ $(fingerprint "$project") == "$(printf '%s\n' "${first[@]}")" ]]
compose "$project" down --volumes
[[ -z $(docker volume ls -q --filter "label=com.docker.compose.project=$project") ]]
echo 'local-runtime: down retained data and down --volumes removed the first stack'

stack=$work/base.yaml
start "$second"
probe fresh </dev/null
assert_hidden "$second"
mapfile -t fresh < <(fingerprint "$second")
(( ${#fresh[@]} == ${#first[@]} ))
for index in "${!first[@]}"; do
  [[ ${first[index]} != "${fresh[index]}" ]]
done
echo 'local-runtime: a separate installation generated different database passwords, encryption key and setup code'
