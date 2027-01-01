#!/usr/bin/env bash
# Functions passed to bounded or trap run indirectly. Quoted scripts run in the test server.
# shellcheck disable=SC2317,SC2016
set -euo pipefail
umask 077

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
# shellcheck source=packaging/tests/vm-guard.sh
source "$root/packaging/tests/vm-guard.sh"
domain=taskcup.example.test
id=taskcup-system-$BASHPID
cache=${TASKCUP_VM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/taskcup-tests/images}
evidence=${EVIDENCE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/taskcup-tests/runs}
mkdir -p -- "$evidence"
fixture=$(mktemp -d "$evidence/system.XXXXXXXX")
owned_images=()
client_image=node:22-bookworm-slim
components=(api web postgres extract backup)
traefik_image=traefik:v3.6
pebble_image=$id-pebble:fixture
qemu_image=$id-qemu:fixture
# shellcheck source=packaging/tests/vm-runtime.sh
source "$root/packaging/tests/vm-runtime.sh"
# shellcheck source=packaging/tests/docker-proxy.sh
source "$root/packaging/tests/docker-proxy.sh"
# shellcheck source=packaging/tests/linux-system.sh
source "$root/packaging/tests/linux-system.sh"

cleanup() {
  local result=$?
  if [[ -n ${child:-} ]]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" || true
  fi
  if (( ${#owned_images[@]} )); then docker image rm "${owned_images[@]}" >&2 || result=1; fi
  rm -rf -- "$fixture"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { printf '%s systems: %s\n' "$backend" "$*" >&2; return 1; }
bounded() {
  local limit=$1
  shift
  local attempt
  for ((attempt=0; attempt<limit; attempt++)); do
    if "$@"; then return 0; fi
    sleep 1
  done
  return 1
}
pull_fixture() {
  if ! docker image inspect "$1" >/dev/null 2>&1; then
    docker pull "$1"
    owned_images+=("$1")
  fi
}
release_version() {
  local filename
  if [[ $backend == installer ]]; then
    local -a archives
    shopt -s nullglob
    archives=("$release"/taskcup-*-compose.tar.gz)
    shopt -u nullglob
    [[ ${#archives[@]} == 1 ]] || { fail 'expected one versioned Compose archive'; return 1; }
    filename=${archives[0]##*/}
    filename=${filename%-compose.tar.gz}
  else
    filename=${release##*/}
    filename=${filename%-linux-*.tar.gz}
  fi
  filename=${filename#taskcup-}
  [[ $filename =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { fail 'invalid release archive name'; return 1; }
  printf '%s\n' "$filename"
}

add_migrations() (
  umask 022
  local directory=$1 phase=$2
  mkdir -p "$directory"
  if [[ $phase == next ]]; then
    cat > "$directory/9991_packaging_release_success.sql" <<'SQL'
SELECT pg_sleep(3);
CREATE TABLE packaging_release_success (id integer PRIMARY KEY);
SQL
  else
    cat > "$directory/9992_packaging_release_partial.sql" <<'SQL'
CREATE TABLE packaging_release_partial (id integer PRIMARY KEY);
SQL
    cat > "$directory/9993_packaging_release_failure.sql" <<'SQL'
SELECT function_intentionally_missing_in_release_test();
SQL
  fi
)

prepare_native() {
  local arch=${release##*-linux-} version_name phase input
  arch=${arch%.tar.gz}
  mkdir -p "$fixture/releases"/{base,next,broken}
  cp -- "$release" "$fixture/releases/base/"
  input=$release
  for phase in next broken; do
    if [[ $phase == next ]]; then version_name=$next; else version_name=$broken; fi
    mkdir "$fixture/native"
    tar -xpf "$input" -C "$fixture/native"
    local -a unpacked=("$fixture/native"/*)
    local packaged=$fixture/native/taskcup-$version_name-linux-$arch
    mv -- "${unpacked[0]}" "$packaged"
    printf '%s\n' "$version_name" > "$packaged/VERSION"
    add_migrations "$packaged/app/apps/api/migrations/core" "$phase"
    input=$fixture/releases/$phase/${packaged##*/}.tar.gz
    tar -czf "$input" -C "$fixture/native" "${packaged##*/}"
    rm -rf -- "$fixture/native"
  done
}

save_release_images() {
  local component image local_releases=1
  local -a images=()
  for component in "${components[@]}"; do
    image=ghcr.io/cupnap/taskcup-$component:$version
    images+=("$image")
    docker image inspect "$image" >/dev/null 2>&1 || local_releases=0
  done
  image_archive=$fixture/release-images.tar
  image_tag_prefix=ghcr.io/cupnap/taskcup-
  if (( !local_releases )); then
    images=()
    image_tag_prefix=$id-
    for component in "${components[@]}"; do
      image=$image_tag_prefix$component:$version
      images+=("$image")
      owned_images+=("$image")
      docker build -f "$root/docker/production/Dockerfile" --target "$component" \
        --build-arg "TASKCUP_RELEASE_VERSION=$version" -t "$image" "$root"
    done
  fi
  docker save --output "$image_archive" "${images[@]}"
}

prepare_installer() {
  mkdir -p "$fixture/releases"/{base,next,broken}
  local archive=$release/taskcup-$version-compose.tar.gz
  # A workflow artifact keeps the file contents but drops the executable bit.
  install -m 0755 -- "$release/install.sh" "$fixture/releases/base/"
  cp -- "$archive" "$fixture/releases/base/"
  caddy_release=$(tar -xOf "$archive" ./compose.yaml | sed -nE 's/^[[:space:]]+image: (caddy:.*)/\1/p')
  [[ -n $caddy_release ]] || fail 'the Compose archive did not name its Caddy image'
  caddy_image=${caddy_release%%@*}
  "$root/packaging/installer/build.sh" "$next" "$fixture/releases/next"
  "$root/packaging/installer/build.sh" "$broken" "$fixture/releases/broken"
  # Before release publication, the tests accept a save archive built from the current source.
  if [[ -n ${TASKCUP_TEST_RELEASE_IMAGES:-} ]]; then
    [[ -f $TASKCUP_TEST_RELEASE_IMAGES ]] || fail 'The supplied release image archive does not exist.'
    image_archive=$(realpath -- "$TASKCUP_TEST_RELEASE_IMAGES")
    image_tag_prefix=${TASKCUP_TEST_RELEASE_TAG_PREFIX:-ghcr.io/cupnap/taskcup-}
  else
    save_release_images
  fi

  local phase
  for phase in next broken; do
    mkdir -p "$fixture/obj/$phase"
    add_migrations "$fixture/obj/$phase/core" "$phase"
    cat > "$fixture/obj/$phase/Dockerfile" <<'DOCKER'
ARG BASE=node:22-bookworm-slim
FROM ${BASE}
ARG RELEASE
COPY core /app/apps/api/migrations/core
ENV TASKCUP_RELEASE_VERSION=${RELEASE}
DOCKER
  done
}

make_site_certificate() {
  mkdir -p "$fixture/pki"
  openssl req -x509 -nodes -newkey rsa:2048 -days 2 -subj "/CN=$domain" -addext "subjectAltName=DNS:$domain" \
    -keyout "$fixture/pki/site.key" -out "$fixture/pki/site.crt" >/dev/null 2>&1
}

make_pebble_certificate() {
  mkdir -p "$case_dir/pebble"
  chmod 0755 "$case_dir/pebble"
  openssl req -x509 -nodes -newkey rsa:2048 -days 2 -subj /CN=pebble.taskcup.test \
    -addext "subjectAltName=IP:127.0.0.1,IP:$acme_address" \
    -keyout "$case_dir/pebble/pebble.key" -out "$case_dir/pebble/pebble.crt" >/dev/null 2>&1
  chmod 0644 "$case_dir/pebble"/{pebble.crt,pebble.key}
  cat > "$case_dir/pebble/pebble.json" <<'JSON'
{
  "pebble": {
    "listenAddress": "0.0.0.0:14000",
    "managementListenAddress": "0.0.0.0:15000",
    "certificate": "/pki/pebble.crt",
    "privateKey": "/pki/pebble.key",
    "httpPort": 80,
    "tlsPort": 443
  }
}
JSON
  chmod 0644 "$case_dir/pebble/pebble.json"
}
sql() {
  if [[ $backend == installer ]]; then
    inside docker exec -i taskcup-postgres-1 psql -X -U postgres -d taskcup -v ON_ERROR_STOP=1 -At "$@"
  else
    inside /fixture/native-psql -X -p 55432 -d taskcup -v ON_ERROR_STOP=1 -At "$@"
  fi
}
peek() {
  local mode=$1
  if [[ $# == 2 ]]; then
    inside cat "$2" | client /probe.mjs "$mode"
  else
    client /probe.mjs "$mode" </dev/null
  fi
}
run_installer() {
  local output=$1
  shift
  inside bash -c 'umask 077; output=$1; shift; "$@" </dev/null >"$output" 2>&1' -- "$output" "$@"
}
redacted_log() {
  inside sed -E 's#(/setup\#code=)[A-Za-z0-9_-]+#\1<redacted>#g' "$1" >&2
}

pebble_root() {
  client -e '
    fetch("https://127.0.0.1:15000/roots/0", {signal: AbortSignal.timeout(2000)})
      .then(async response => {
        if (!response.ok) throw new Error("Cannot read Pebble test CA");
        process.stdout.write(await response.text());
      }).catch(() => { process.exitCode = 1; });
  ' </dev/null
}
bootstrap_pebble() {
  make_pebble_certificate
  install -m 0644 "$case_dir/pebble/pebble.crt" "$case_dir/state/root.crt"
  upload "$case_dir" pebble/pebble.crt
  docker run -d --name "$system-pebble" --network "$probe_network" \
    --mount "type=bind,source=$case_dir/hosts,target=/etc/hosts,readonly" \
    --mount "type=bind,source=$case_dir/pebble,target=/pki,readonly" \
    -e PEBBLE_VA_NOSLEEP=1 -e PEBBLE_WFE_NONCEREJECT=0 "$pebble_image" -config /pki/pebble.json >/dev/null
  bounded 15 pebble_root > "$case_dir/issuer.crt"
  mv -f -- "$case_dir/issuer.crt" "$case_dir/state/root.crt"
}
certificate_root() {
  local certificate=$case_dir/state/root.crt
  case "$tls" in
    file|proxy) cp -- "$fixture/pki/site.crt" "$certificate" ;;
    automatic) ;;
    internal) inside taskcup ca-cert > "$certificate" ;;
  esac
  openssl x509 -in "$certificate" -noout
}
run_install() {
  local base=$1
  if ! run_installer /run/taskcup-system.log "${install[@]}" "${tls_flags[@]}"; then
    redacted_log /run/taskcup-system.log
    fail "installation failed for $base"
  fi
}
configure_install() {
  if [[ $backend == installer ]]; then
    install=(bash /fixture/releases/base/install.sh --domain "$domain" --email ops@example.test
      --install-docker --bundle "/fixture/releases/base/taskcup-$version-compose.tar.gz" --use-local-images)
    upgrade_next=(/fixture/releases/next/install.sh --bundle "/fixture/releases/next/taskcup-$next-compose.tar.gz")
    upgrade_broken=(/fixture/releases/broken/install.sh --bundle "/fixture/releases/broken/taskcup-$broken-compose.tar.gz")
    upgrade_old=(/fixture/releases/base/install.sh --bundle "/fixture/releases/base/taskcup-$version-compose.tar.gz")
    case "$tls" in
      internal) tls_flags=(--tls internal) ;;
      proxy) tls_flags=(--behind-proxy) ;;
      file) tls_flags=(--tls file --certificate /fixture/pki/site.crt --private-key /fixture/pki/site.key) ;;
      automatic) tls_flags=(--tls automatic --acme-ca "https://$acme_address:14000/dir" --acme-root /fixture/pebble/pebble.crt) ;;
    esac
  else
    local arch=${release##*-linux-}
    arch=${arch%.tar.gz}
    inside tar -xf "/fixture/releases/base/taskcup-$version-linux-$arch.tar.gz" -C /fixture
    install=("/fixture/taskcup-$version-linux-$arch/install.sh" --domain "$domain" --email ops@example.test --yes)
    upgrade_next=("/fixture/releases/next/taskcup-$next-linux-$arch.tar.gz")
    upgrade_broken=("/fixture/releases/broken/taskcup-$broken-linux-$arch.tar.gz")
    upgrade_old=("/fixture/releases/base/taskcup-$version-linux-$arch.tar.gz")
    case "$tls" in
      internal) tls_flags=(--tls internal) ;;
      proxy) tls_flags=(--behind-proxy) ;;
      file) tls_flags=(--tls file --certificate /fixture/pki/site.crt --private-key /fixture/pki/site.key) ;;
      automatic) tls_flags=(--tls automatic --acme-ca "https://$acme_address:14000/dir" --acme-root /fixture/pebble/pebble.crt) ;;
    esac
  fi
}
load_installer_images() {
  inside docker load < "$image_archive"
  inside docker pull "$caddy_release"
  if [[ $caddy_release != "$caddy_image" ]]; then inside docker image tag "$caddy_release" "$caddy_image"; fi
  if [[ $tls == proxy ]]; then inside docker load < "$fixture/traefik.tar"; fi
  upload "$fixture" obj
  local component target phase base
  for component in "${components[@]}"; do
    base=ghcr.io/cupnap/taskcup-$component:$version
    if [[ $image_tag_prefix != ghcr.io/cupnap/taskcup- ]]; then
      inside docker image tag "$image_tag_prefix$component:$version" "$base"
    fi
    for phase in next broken; do
      if [[ $phase == next ]]; then target=$next; else target=$broken; fi
      target=ghcr.io/cupnap/taskcup-$component:$target
      if [[ $component == api ]]; then
        inside docker build --network none --pull=false --build-arg "BASE=$base" --build-arg "RELEASE=${target##*:}" \
          -t "$target" "/fixture/obj/$phase"
      else
        inside docker image tag "$base" "$target"
      fi
      base=$target
    done
  done
}
check_site_workers() {
  peek workers
  inside docker exec -i taskcup-backup-1 sh -ec '
    archive=$(mktemp)
    trap '\''rm -f -- "$archive"'\'' EXIT
    cat > "$archive"
    node apps/api/tools/site-backup/archive-cli.js verify "$archive"
  ' < "$case_dir/state/site-archive"
  echo 'system: the backup image independently verified the downloaded site archive'
}
fingerprint() {
  inside bash -e -o pipefail -c 'grep "^TASKCUP_SECRET_KEYS=" /etc/taskcup/api.env | sha256sum'
}
corrupt_settings() {
  inside sed -i 's/^TASKCUP_SECRET_KEYS=.*/TASKCUP_SECRET_KEYS=broken-fixture/' /etc/taskcup/api.env
}
native_isolation() {
  inside sh -ec '
    port=$(sed -n "s/^PORT=//p" /etc/taskcup/web.env)
    for port in 3000 "${port:-8080}"; do
      [ "$(ss -H -ltn "sport = :$port" | awk "{print \$4}")" = "127.0.0.1:$port" ]
    done
    curl -fsS http://127.0.0.1:3000/api/health/live >/dev/null
    printf fixture > /fixture/foreign-readable
    chmod 0644 /fixture/foreign-readable
    mkdir -p /etc/systemd/system/taskcup-extract.service.d
    printf "%s\n" "[Service]" "BindReadOnlyPaths=/fixture/extract-probe.mjs:/probe.mjs" \
      "ExecStartPre=/runtime/node /probe.mjs" > /etc/systemd/system/taskcup-extract.service.d/fixture.conf
  '
  upload "$root/packaging/tests" extract-probe.mjs
  inside systemctl daemon-reload
  inside systemctl restart taskcup-extract.service
  inside journalctl -u taskcup-extract.service --no-pager -g 'extractor shell can neither connect'
  bounded 25 inside curl -fsS --unix-socket /run/taskcup-extract/extract.sock http://localhost/health >/dev/null 2>&1
  inside rm /etc/systemd/system/taskcup-extract.service.d/fixture.conf
  inside systemctl daemon-reload
  printf '%s\n' 'system: native API and web listen exclusively on loopback'
}

configure_proxy() {
  mkdir "$case_dir/proxy-settings" "$case_dir/proxy-release"
  printf 'linux\n' > "$case_dir/proxy-release/backend"
  printf 'TASKCUP_PUBLIC_HOST=%s\nTASKCUP_PROXY_MODE=1\nTASKCUP_PROXY_PORT=8080\n' "$domain" > "$case_dir/proxy-settings/caddy.env"
  TC_CONFIG=$case_dir/proxy-settings TC_ROOT=$case_dir/proxy-release TC_TEST_UNPRIVILEGED=1 \
    "$root/packaging/common/taskcup" proxy-config nginx > "$case_dir/nginx.snippet"
  {
    cat <<'NGINX'
pid /run/taskcup-fixture-nginx.pid;
error_log /run/taskcup-fixture-nginx.error;
events {}
http {
log_format visitor '$remote_addr $host';
access_log /run/taskcup-fixture-nginx.access visitor;
server {
  listen 80;
  server_name taskcup.example.test;
  return 308 https://taskcup.example.test$request_uri;
}
server {
  listen 80;
  server_name foreign.example.test;
  return 200 "foreign site";
}
NGINX
    sed '/^location /,$d' "$case_dir/nginx.snippet"
    cat <<'NGINX'
server {
  listen 443 ssl;
  server_name taskcup.example.test;
  ssl_certificate /fixture/pki/site.crt;
  ssl_certificate_key /fixture/pki/site.key;
NGINX
    sed -n '/^location /,$p' "$case_dir/nginx.snippet"
    printf '}\n}\n'
  } > "$case_dir/nginx.conf"
  upload "$case_dir" nginx.conf
  inside bash -ec '
    apt-get update && apt-get install -y --no-install-recommends nginx
    systemctl disable --now nginx
    printf "%s\n" "[Service]" "ExecStart=/usr/sbin/nginx -c /fixture/nginx.conf -g \"daemon off;\"" \
      "[Install]" "WantedBy=multi-user.target" > /etc/systemd/system/taskcup-fixture-nginx.service
    systemctl enable --now taskcup-fixture-nginx.service
  '
  check_proxy_neighbor
  start_neighbor_watch
}

check_proxy_neighbor() {
  [[ $(inside curl -fsS --noproxy '*' -H 'Host: foreign.example.test' http://127.0.0.1/) == 'foreign site' ]]
}

start_neighbor_watch() {
  inside rm -f /run/taskcup-fixture-neighbor.failed
  inside systemd-run --quiet --collect --unit=taskcup-fixture-neighbor-watch sh -ec '
    while :; do
      if [ "$(curl -fsS --noproxy "*" -m 2 -H "Host: foreign.example.test" http://127.0.0.1/)" != "foreign site" ]; then
        touch /run/taskcup-fixture-neighbor.failed
      fi
      sleep 0.25
    done
  '
}

stop_neighbor_watch() {
  inside systemctl stop taskcup-fixture-neighbor-watch.service
  inside test ! -e /run/taskcup-fixture-neighbor.failed || fail 'the unrelated nginx site was interrupted'
}

check_proxy_conflicts() {
  if run_installer /run/taskcup-conflict.log "${install[@]}"; then fail 'the direct installer accepted occupied ports'; fi
  inside grep -q -- '--behind-proxy' /run/taskcup-conflict.log
  if run_installer /run/taskcup-conflict.log "${install[@]}" --behind-proxy --proxy-port 443; then
    fail 'the proxy installer accepted a reserved port'
  fi
  inside bash -ec '
    install -d /run/taskcup-fixture-busy
    printf "pid /run/taskcup-fixture-busy/nginx.pid; error_log /run/taskcup-fixture-busy/error.log; events {} http { server { listen 8080; return 200; } }\n" > /run/taskcup-fixture-busy/nginx.conf
    nginx -c /run/taskcup-fixture-busy/nginx.conf </dev/null >/run/taskcup-fixture-busy/start.log 2>&1
  '
  if run_installer /run/taskcup-conflict.log "${install[@]}" "${tls_flags[@]}"; then fail 'proxy port 8080 was already in use'; fi
  inside grep -Eqi '8080.*(use|listen|occupied)|8080 is' /run/taskcup-conflict.log
  inside nginx -c /run/taskcup-fixture-busy/nginx.conf -s stop
  inside test ! -e /opt/taskcup/backend
  check_proxy_neighbor
  echo 'system: occupied HTTPS and loopback ports refused before changing the host'
}

check_proxy_admission() {
  local visitor
  visitor=$(inside awk '$2=="taskcup.example.test" {ip=$1} END{print ip}' /run/taskcup-fixture-nginx.access)
  [[ $visitor =~ ^[0-9.]+$ ]]
  sql -c "UPDATE policy_settings SET ip_allowlist=ARRAY['192.0.2.44/32'],version=version+1"
  peek denied
  sql -c "UPDATE policy_settings SET ip_allowlist=ARRAY['$visitor/32'],version=version+1"
  peek allowed
  sql -c "UPDATE policy_settings SET ip_allowlist='{}',version=version+1"
  inside sh -ec '! curl -fsS --noproxy "*" --max-time 2 -H "Host: taskcup.example.test" "http://$(hostname -I | cut -d" " -f1):8080/api/status"'
  echo 'system: behind nginx the allowlist accepts the visitor IP and the public HTTP listener is loopback-only'
}

exercise_switch() {
  local keys
  keys=$(fingerprint)
  stop_neighbor_watch
  inside systemctl stop taskcup-fixture-nginx.service
  if ! run_installer /run/taskcup-switch.log taskcup upgrade "${upgrade_next[@]}" --direct --tls file \
      --certificate /fixture/pki/site.crt --private-key /fixture/pki/site.key; then
    redacted_log /run/taskcup-switch.log
    return 1
  fi
  peek verify
  if ! run_installer /run/taskcup-switch.log taskcup upgrade "${upgrade_next[@]}" --behind-proxy; then
    redacted_log /run/taskcup-switch.log
    return 1
  fi
  inside systemctl start taskcup-fixture-nginx.service
  start_neighbor_watch
  peek verify
  [[ $(fingerprint) == "$keys" ]]
  echo 'system: switched from reverse proxy to Taskcup HTTPS and back on the same release; data and keys survived'
}

interrupt_upgrade() {
  local boot_id='' output result=0
  if (( !direct )); then
    boot_id=$(inside cat /proc/sys/kernel/random/boot_id)
    if [[ $tls == proxy ]]; then stop_neighbor_watch; fi
  fi
  output=$(inside bash -ec '
    set -u
    umask 077
    backend=$1
    direct=$2
    shift 2
    migration_active() {
      local query="SELECT count(*) FROM pg_stat_activity WHERE wait_event = \$\$PgSleep\$\$ AND query LIKE \$\$%packaging_release_success%\$\$"
      if [[ $backend == installer ]]; then
        docker exec taskcup-postgres-1 psql -X -U postgres -d taskcup -Atc "$query"
      else
        /fixture/native-psql -X -p 55432 -d taskcup -Atc "$query"
      fi
    }
    setsid taskcup upgrade "$@" </dev/null >/run/taskcup-interrupt.log 2>&1 &
    pid=$!
    for ((attempt=0; attempt<180; attempt++)); do
      if [[ -f /var/lib/taskcup/.transaction/changing ]] && [[ $(migration_active) == 1 ]]; then
        if (( !direct )); then
          echo "system: reboot requested while PostgreSQL was executing the upgrade migration"
          systemctl --no-block reboot
          exit
        fi
        kill -KILL -- "-$pid"
        result=0
        wait "$pid" || result=$?
        [[ $result == 137 ]]
        exit
      fi
      kill -0 "$pid" || break
      sleep 0.25
    done
    echo "The upgrade never reached the test migration in PostgreSQL" >&2
    exit 1
  ' -- "$backend" "$direct" "${upgrade_next[@]}") || result=$?
  printf '%s\n' "$output"
  if (( direct && result || !direct && result != 0 && result != 255 )); then
    redacted_log /run/taskcup-interrupt.log
    return 1
  fi
  if (( !direct )); then
    [[ $output == *'reboot requested while PostgreSQL was executing'* ]]
    bounded 90 rebooted "$boot_id" 2>/dev/null || fail 'the guest did not reboot during the migration'
    if [[ $tls == proxy ]]; then start_neighbor_watch; fi
    if ! peek verify; then fail 'the guest rebooted during migration but Taskcup did not recover automatically'; fi
    bounded 60 inside test ! -e /var/lib/taskcup/.transaction ||
      fail 'recovery left an unfinished journal after reopening the site'
    printf '%s\n' 'system: boot ID changed during migration; Taskcup came back with its original data without manual recovery'
  fi
  [[ $(inside readlink /opt/taskcup/current) == "$version" ]]
  printf '%s\n' 'system: abrupt interruption during the real migration'
}
exercise_lifecycle() {
  local keys
  keys=$(fingerprint)
  sql -c "UPDATE policy_settings SET ip_allowlist=ARRAY['192.0.2.44/32'],version=version+1"
  peek denied
  sql -c "UPDATE policy_settings SET ip_allowlist='{}',version=version+1"
  peek ready

  inside taskcup backup /fixture/backup.tar.gpg
  [[ $(inside stat -c '%a' /fixture/backup.tar.gpg) == 600 ]]
  check_foreign
  if [[ $transfer == source ]]; then save_transfer; fi
  peek corrupt
  inside sh -ec 'find /var/lib/taskcup/attachments -type f -delete'
  corrupt_settings
  inside taskcup restore /fixture/backup.tar.gpg
  [[ $(fingerprint) == "$keys" ]]
  peek verify
  check_foreign
  printf '%s\n' 'system: encrypted backup restored database, attachments and matching key ring'

  interrupt_upgrade
  check_foreign
  if ! run_installer /run/taskcup-upgrade.log taskcup upgrade "${upgrade_next[@]}"; then
    redacted_log /run/taskcup-upgrade.log
    return 1
  fi
  [[ $(inside readlink /opt/taskcup/current) == "$next" ]]
  [[ $(sql -c "SELECT to_regclass('packaging_release_success') IS NOT NULL") == t ]]
  [[ $(fingerprint) == "$keys" ]]
  peek verify
  check_foreign
  printf '%s\n' 'system: retry applied new migration and preserved data and keys'

  if run_installer /run/taskcup-broken.log taskcup upgrade "${upgrade_broken[@]}"; then
    fail 'accepted broken migration'
  fi
  redacted_log /run/taskcup-broken.log
  [[ $(inside readlink /opt/taskcup/current) == "$next" ]]
  [[ $(sql -c "SELECT to_regclass('packaging_release_partial') IS NULL") == t ]]
  [[ $(fingerprint) == "$keys" ]]
  peek verify
  check_foreign
  printf '%s\n' 'system: broken migration rolled back schema and release'

  if run_installer /run/taskcup-downgrade.log taskcup upgrade "${upgrade_old[@]}"; then
    fail 'accepted release downgrade'
  fi
  inside grep -qi downgrade /run/taskcup-downgrade.log
  [[ $(inside readlink /opt/taskcup/current) == "$next" ]]
  check_foreign
  printf '%s\n' 'system: release downgrade refused'
}
foreign_db_ready() {
  if [[ $backend == installer ]]; then
    inside docker exec foreign-postgres pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1
  else
    foreign_sql postgres -c 'SELECT 1' >/dev/null 2>&1
  fi
}
install_foreign() {
  inside sh -ec '
    mkdir -p /etc/caddy
    printf ":8188 {\n  respond \"foreign site\"\n}\n" > /etc/caddy/foreign.caddy
  '
  if [[ $backend == installer ]]; then
    inside docker run -d --restart unless-stopped --name foreign-postgres -e POSTGRES_HOST_AUTH_METHOD=trust \
      "ghcr.io/cupnap/taskcup-postgres:$version" >/dev/null
    inside docker run -d --restart unless-stopped --name foreign-caddy --publish 127.0.0.1:8188:8188 \
      --mount type=bind,source=/etc/caddy/foreign.caddy,target=/etc/caddy/Caddyfile,readonly "$caddy_image" >/dev/null
    bounded 25 foreign_db_ready
  else
    inside bash -ec '
      export DEBIAN_FRONTEND=noninteractive
      apt-get update
      apt-get install -y --no-install-recommends postgresql curl
      # Hosted runners ship PostgreSQL with its service turned off.
      systemctl enable --now postgresql
      cd /fixture
      if apt-cache show caddy >/dev/null 2>&1; then
        apt-get download caddy
        dpkg-deb -x caddy_*.deb foreign
        exec_start="/fixture/foreign/usr/bin/caddy run --config /etc/caddy/foreign.caddy --adapter caddyfile"
      else
        install -d -m 0755 /fixture/foreign-site
        printf "foreign site\n" > /fixture/foreign-site/index.html
        exec_start="/usr/bin/python3 -m http.server --bind 127.0.0.1 --directory /fixture/foreign-site 8188"
      fi
      printf "%s\n" "[Service]" "ExecStart=$exec_start" \
        "[Install]" "WantedBy=multi-user.target" > /etc/systemd/system/taskcup-fixture-site.service
      systemctl enable --now taskcup-fixture-site.service
      pg_lsclusters --no-header | awk "\$2 == \"main\" {print \$1; exit}" > /fixture/foreign-version
      dpkg-query -W "postgresql-$(cat /fixture/foreign-version)" libpq5 > /fixture/foreign-packages
    '
    start_linux_neighbor_container
    bounded 25 foreign_db_ready
  fi
  foreign_sql postgres -c 'CREATE DATABASE foreign_fixture'
  foreign_sql foreign_fixture -c "CREATE TABLE control (value text); INSERT INTO control VALUES ('foreign data')"
  bounded 30 check_foreign 2>/dev/null || check_foreign
  echo 'system: the unrelated site and database were serving before Taskcup installation'
}
foreign_sql() {
  local database=$1
  shift
  if [[ $backend == installer ]]; then
    inside docker exec foreign-postgres psql -X -U postgres -d "$database" -v ON_ERROR_STOP=1 -At "$@"
  else
    inside runuser -u postgres -- psql -X -p 5432 -d "$database" -v ON_ERROR_STOP=1 -At "$@"
  fi
}
check_foreign() {
  [[ $(inside curl -fsS --noproxy '*' -m 3 http://127.0.0.1:8188/) == 'foreign site' ]] ||
    { fail 'unrelated site stopped responding'; return 1; }
  [[ $(foreign_sql foreign_fixture -c 'SELECT value FROM control') == 'foreign data' ]] ||
    { fail 'unrelated PostgreSQL no longer serves its control record'; return 1; }
  if [[ $backend == installer ]]; then
    [[ $(inside docker inspect --format '{{.State.Running}}' foreign-caddy) == true ]] || return 1
  else
    inside bash -ec 'dpkg-query -W "postgresql-$(cat /fixture/foreign-version)" libpq5 | cmp - /fixture/foreign-packages' ||
      { fail 'installation changed an unrelated PostgreSQL package'; return 1; }
    check_linux_neighbor_container || { fail 'the unrelated container or its data changed'; return 1; }
  fi
  if [[ $tls == proxy ]]; then check_proxy_neighbor || return 1; fi
}
exercise_uninstall() {
  local containers networks volumes
  inside taskcup uninstall
  peek stopped
  inside test -x /usr/local/bin/taskcup
  inside test -d /opt/taskcup
  inside test -s /etc/taskcup/api.env
  inside test -d /var/lib/taskcup/attachments
  if [[ $backend == linux ]]; then
    inside test -s /var/lib/taskcup/postgres/PG_VERSION
  else
    inside docker volume inspect taskcup_database >/dev/null
  fi
  check_foreign
  inside taskcup uninstall --purge
  peek stopped
  inside sh -ec '
    for path in /etc/taskcup /opt/taskcup /var/lib/taskcup /usr/local/bin/taskcup; do
      if test -e "$path" || test -L "$path"; then
        printf "Purge left %s\n" "$path" >&2
        exit 1
      fi
    done
  '
  if [[ $backend == linux ]]; then
    check_native_purge
  else
    containers=$(inside docker container ls -aq --filter label=com.docker.compose.project=taskcup)
    networks=$(inside docker network ls -q --filter label=com.docker.compose.project=taskcup)
    volumes=$(inside docker volume ls -q --filter label=com.docker.compose.project=taskcup)
    [[ -z $containers$networks$volumes ]] || fail 'purge left Taskcup Docker resources'
    inside test ! -e /etc/systemd/system/taskcup-recover.service
  fi
  check_foreign
  printf '%s\n' 'system: data kept by default and purged on request; unrelated database, site and containers survived'
}
native_psql() {
  inside sh -ec 'cat > /fixture/native-psql; chmod 0755 /fixture/native-psql' <<'SH'
#!/bin/sh
exec runuser -u taskcup-db -- /opt/taskcup/postgres/bin/psql -h /run/taskcup-postgresql -U postgres "$@"
SH
}

server_fingerprint() {
  inside bash -e -o pipefail -c '
    cd /etc/taskcup
    {
      find . -type f ! -name api.env -exec sha256sum {} + | sort
      grep -vE "^TASKCUP_SECRET_(KEYS|ACTIVE_KEY)=" api.env | sort
    } | sha256sum
  '
}

save_transfer() {
  mkdir "$fixture/transfer"
  inside cat /fixture/backup.tar.gpg > "$fixture/transfer/source.gpg"
  inside cat /etc/taskcup/backup.key > "$fixture/transfer/source.key"
  fingerprint > "$fixture/transfer/source.fingerprint"
  cp -- "$case_dir/state/site.json" "$fixture/transfer/site.json"
}

restore_transfer() {
  local server keys
  server=$(server_fingerprint)
  keys=$(<"$fixture/transfer/source.fingerprint")
  [[ $(fingerprint) != "$keys" ]] || fail 'the two installations generated the same application key ring'
  upload "$fixture/transfer" source.gpg source.key
  cp -- "$fixture/transfer/site.json" "$case_dir/state/site.json"
  inside taskcup restore --key /fixture/source.key /fixture/source.gpg
  [[ $(fingerprint) == "$keys" ]] || fail 'portable restore did not adopt the source application keys'
  [[ $(server_fingerprint) == "$server" ]] || fail 'portable restore overwrote new server settings'
  peek verify
  check_foreign
  echo 'system: a clean destination restored source login and encrypted attachments with its own address, credentials and backup key'
}

check_consent() {
  local -a no_consent=()
  local argument
  for argument in "${install[@]}"; do
    if [[ $argument != --yes && $argument != --install-docker ]]; then no_consent+=("$argument"); fi
  done
  if run_installer /run/taskcup-consent.log "${no_consent[@]}" "${tls_flags[@]}"; then
    fail 'the installer proceeded without package installation consent'
  fi
  if [[ $backend == installer ]]; then
    if inside sh -c 'command -v docker >/dev/null'; then fail 'Docker was installed without consent'; fi
    inside grep -qi 'Docker installation was declined' /run/taskcup-consent.log
  else
    if ! inside grep -qi 'allow dependency installation' /run/taskcup-consent.log; then
      redacted_log /run/taskcup-consent.log
      fail 'the native installer did not ask for dependency installation consent'
    fi
  fi
  inside test ! -e /opt/taskcup/backend
  echo 'system: unattended package installation requires explicit consent'
}

run_case() {
  local distro=$1 release_number=$2 base=$4 transfer=${5:-}
  tls=$3
  system=$id-$distro-${release_number//./-}-$tls
  if [[ $transfer == destination ]]; then
    domain=taskcup-destination.example.test
    system+=-destination
  fi
  direct_fixture=0
  local probe_address probe_network acme_address
  local -a install tls_flags upgrade_next upgrade_broken upgrade_old
  case_dir=$(mktemp -d "$fixture/case.XXXXXXXX")
  trap case_cleanup EXIT
  mkdir "$case_dir/state"
  if (( direct )); then start_direct; else start_vm "$base"; fi
  inside grep -qx "ID=$distro" /etc/os-release
  inside grep -Fx -e "VERSION_ID=$release_number" -e "VERSION_ID=\"$release_number\"" /etc/os-release >/dev/null
  inside bash -ec 'echo "$(hostname -I | cut -d" " -f1) $1" >> /etc/hosts' -- "$domain"
  printf '127.0.0.1 localhost\n%s %s\n' "$probe_address" "$domain" > "$case_dir/hosts"
  chmod 0644 "$case_dir/hosts"
  inside install -d -m 0700 /fixture
  upload "$fixture" releases pki
  bounded 30 init_ready
  printf '%s\n' "system: booted $distro $release_number"
  if [[ $tls == automatic ]]; then bootstrap_pebble; fi

  configure_install
  if [[ $tls == proxy ]]; then
    configure_proxy
    check_proxy_conflicts
  fi
  if (( !direct )) && [[ $transfer != destination ]]; then check_consent; fi
  if [[ $backend == installer ]]; then
    if ! inside sh -c 'command -v docker >/dev/null'; then
      if run_installer /run/taskcup-bootstrap.log "${install[@]}" "${tls_flags[@]}"; then
        fail 'local-image installation unexpectedly worked before loading release images'
      fi
      if ! inside docker info >/dev/null 2>&1; then
        redacted_log /run/taskcup-bootstrap.log
        fail 'the official Docker packages did not provide a working daemon'
      fi
      inside docker compose version
      inside dpkg-query -W docker-ce docker-compose-plugin
      echo 'system: installer bootstrapped Docker on a clean server'
    fi
    load_installer_images
  else
    native_psql
  fi
  install_foreign
  run_install "$distro $release_number"
  check_foreign
  [[ $(inside stat -c '%a' /etc/taskcup/api.env) == 600 ]]
  if [[ $tls == internal ]]; then
    if inside grep -qi 'before requesting a public certificate' /run/taskcup-system.log; then
      fail 'the internal CA installation printed a public DNS warning'
    fi
  fi
  bounded 30 certificate_root
  if [[ $transfer == destination ]]; then
    restore_transfer
    exercise_uninstall
    return
  fi
  peek create /run/taskcup-system.log
  if [[ $tls == automatic ]]; then
    docker logs "$system-pebble" 2>&1 | grep 'set VALID by completed challenge'
  fi
  printf '%s\n' "system: verified HTTPS certificate in $tls mode"

  if [[ $backend == installer ]]; then check_site_workers; fi
  if [[ $backend == linux ]]; then
    check_native_database_dependencies
    native_isolation
    check_native_workers
  fi
  run_installer /run/taskcup-repeat.log "${install[@]}" "${tls_flags[@]}" ||
    { redacted_log /run/taskcup-repeat.log; fail 'repeating the installer failed'; }
  if inside grep -q '/setup#code=' /run/taskcup-repeat.log; then
    fail 'the repeated installer printed a setup link after administrator creation'
  fi
  check_foreign
  if [[ $backend == linux && $transfer == source ]]; then check_native_postgres_refresh; fi
  if [[ $tls == internal || $tls == proxy ]]; then exercise_lifecycle; fi
  if [[ $tls == proxy ]]; then
    check_proxy_admission
    peek max-upload
    exercise_switch
    if [[ $backend == installer ]]; then exercise_container_proxies; fi
  fi
  inside taskcup status
  if [[ $tls == proxy ]]; then stop_neighbor_watch; fi
  reboot_guest
  if [[ $tls == proxy ]]; then start_neighbor_watch; fi
  bounded 30 check_foreign
  exercise_uninstall
  if [[ $tls == proxy ]]; then
    stop_neighbor_watch
    echo 'system: the unrelated nginx site answered throughout installation, updates and removal'
  fi
}

main() {
  version=$(release_version)
  next=${version%.*}.$((10#${version##*.} + 1))
  broken=${version%.*}.$((10#${version##*.} + 2))
  if (( direct )); then
    # The workflow matrix supplies a fresh runner for each OS and architecture.
    # shellcheck source=/dev/null
    source /etc/os-release
    cases=${TASKCUP_SYSTEM_CASES:-$ID:$VERSION_ID:internal}
    [[ $cases == "$ID:$VERSION_ID:"* && $cases != *' '* ]] ||
      fail 'Set exactly one TLS case matching the disposable runner OS.'
  elif [[ $backend == installer ]]; then
    cases=${TASKCUP_SYSTEM_CASES:-'debian:12:internal debian:13:internal ubuntu:22.04:internal ubuntu:24.04:internal ubuntu:24.04:file debian:13:automatic debian:13:proxy'}
  else
    cases=${TASKCUP_SYSTEM_CASES:-'debian:12:internal debian:13:internal ubuntu:22.04:internal ubuntu:24.04:internal ubuntu:22.04:file ubuntu:24.04:automatic debian:13:proxy'}
  fi
  if [[ $backend == installer ]]; then
    prepare_installer
    if [[ $cases == *:proxy* ]]; then
      pull_fixture "$traefik_image"
      docker save --output "$fixture/traefik.tar" "$traefik_image"
    fi
    if [[ ${TASKCUP_TEST_SKIP_LOCAL:-0} != 1 ]]; then
      EVIDENCE_DIR=$evidence "$root/packaging/installer/local-runtime.test.sh" "$release/taskcup-local.yaml" "$version" "$image_tag_prefix"
    fi
  else
    prepare_native
  fi
  pull_fixture "$client_image"
  if (( !direct )); then
    mkdir -p -- "$cache"
    owned_images+=("$qemu_image")
    docker build -t "$qemu_image" - < "$root/packaging/tests/vm.Dockerfile"
  fi
  if [[ $cases == *:automatic* ]]; then
    owned_images+=("$pebble_image")
    docker build -t "$pebble_image" - < "$root/packaging/tests/pebble.Dockerfile"
  fi
  make_site_certificate
  read -r -a case_list <<< "$cases"
  overall=0
  for choice in "${case_list[@]}"; do
    IFS=: read -r distro release_number tls <<< "$choice"
    [[ $choice =~ ^(debian:(12|13)|ubuntu:(22[.]04|24[.]04)):(internal|file|automatic|proxy)$ ]] ||
      fail "invalid case $choice"
    key=$distro-$release_number
    base=
    if (( !direct )); then
      base=$("$root/packaging/tests/vm-images.sh" "$cache" "$distro" "$release_number")
    fi
    log=$evidence/vm-$backend-$key-$tls.log
    transfer=
    if (( !direct )) && [[ $choice == debian:13:internal ]]; then transfer=source; fi
    # A subshell traps its own guests and keeps failures from skipping later distributions.
    set +e
    (set -e; run_case "$distro" "$release_number" "$tls" "$base" "$transfer") > "$log" 2>&1 &
    child=$!
    wait "$child"
    result=$?
    child=
    set -e
    cat "$log"
    printf '%s\n' "$backend $key $tls exit $result"
    if ((result)); then overall=$result; fi
    if [[ $result == 0 && $transfer == source ]]; then
      log=$evidence/vm-$backend-$key-transfer.log
      set +e
      (set -e; run_case "$distro" "$release_number" "$tls" "$base" destination) > "$log" 2>&1 &
      child=$!
      wait "$child"
      result=$?
      child=
      set -e
      cat "$log"
      printf '%s\n' "$backend $key transfer exit $result"
      if ((result)); then overall=$result; fi
    fi
  done
  exit "$overall"
}
main
