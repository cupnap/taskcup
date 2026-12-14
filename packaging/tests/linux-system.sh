# shellcheck shell=bash
# shellcheck disable=SC2016,SC2154 # Quoted commands and variables belong to the guest harness.

start_linux_neighbor_container() {
  local docker_origin
  docker_origin=$(awk '/^Pin: origin / {print $3; exit}' "$root/packaging/installer/install.sh")
  [[ -n $docker_origin ]] || fail 'the Docker installer did not declare its official APT origin'
  inside bash -es -- "$system-neighbor" "$docker_origin" <<'GUEST'
export DEBIAN_FRONTEND=noninteractive
if ! command -v docker >/dev/null; then
  apt-get install -y --no-install-recommends ca-certificates curl gpg
  # shellcheck source=/dev/null
  . /etc/os-release
  keydir=$(mktemp -d)
  trap 'rm -rf -- "$keydir"' EXIT
  curl -fsSLo "$keydir/docker.asc" "https://$2/linux/$ID/gpg"
  fingerprint=$(gpg --no-options --homedir "$keydir" --batch --with-colons --show-keys "$keydir/docker.asc" |
    awk -F: '$1=="pub" {primary=1} $1=="fpr" && primary {print $10; primary=0}')
  [[ $fingerprint == 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 ]]
  install -d -m 0755 /etc/apt/keyrings
  install -m 0644 "$keydir/docker.asc" /etc/apt/keyrings/taskcup-fixture-docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/taskcup-fixture-docker.asc] https://%s/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$2" "$ID" "$VERSION_CODENAME" > /etc/apt/sources.list.d/taskcup-fixture-docker.list
  apt-get -o APT::Update::Error-Mode=any update
  apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io
fi
image=busybox:1.37.0
if ! docker image inspect "$image" >/dev/null 2>&1; then
  printf '%s\n' "$image" > /fixture/neighbor-owned-image
fi
docker run -d --init --restart unless-stopped --name "$1" "$image" \
  sh -ec 'echo "foreign container data" >/fixture-data; exec tail -f /dev/null' > /fixture/neighbor-container-id
GUEST
  bounded 30 check_linux_neighbor_container
  echo 'system: the unrelated container was running with its own data before Taskcup installation'
}

check_linux_neighbor_container() {
  local container_id
  container_id=$(inside docker inspect --format '{{.Id}}' "$system-neighbor") || return 1
  [[ $container_id == "$(inside cat /fixture/neighbor-container-id)" ]] &&
    [[ $(inside docker exec "$system-neighbor" cat /fixture-data) == 'foreign container data' ]]
}

remove_linux_neighbor_container() {
  local image
  if inside docker container inspect "$system-neighbor" >/dev/null 2>&1; then
    inside docker rm -fv "$system-neighbor" >/dev/null || return 1
  fi
  if image=$(inside cat /fixture/neighbor-owned-image 2>/dev/null) && inside docker image inspect "$image" >/dev/null 2>&1; then
    inside docker image rm "$image" >/dev/null || return 1
  fi
  inside rm -f /etc/apt/keyrings/taskcup-fixture-docker.asc /etc/apt/sources.list.d/taskcup-fixture-docker.list
}

check_native_database_dependencies() {
  [[ $(inside dpkg-query -W -f='${db:Status-Status}\n' tzdata locales) == $'installed\ninstalled' ]]
  [[ $(sql -c "SELECT name FROM pg_timezone_names WHERE name = 'Europe/Paris'") == Europe/Paris ]]
  [[ $(sql -c 'SHOW server_encoding') == UTF8 ]]
  echo 'system: PostgreSQL initialized from the Linux runtime with UTF-8 locales and timezone data'
}

stage_older_postgres_runtime() {
  local active=$1 older=$2
  inside bash -ec '
    cd /opt/taskcup
    [[ $(readlink postgres) == "$1" && -d $1 && ! -e $2 ]]
    systemctl stop taskcup-{caddy,backup,api,web,extract}.service \
      taskcup-postgres@{postgres,postgres-verify}.service
    mv -T -- "$1" "$2"
    ln -sfn -- "$2" postgres
    taskcup boot
  ' -- "$active" "$older"
  peek verify
  check_foreign
}

check_native_postgres_refresh() {
  local active older method identifier selected
  active=$(inside readlink /opt/taskcup/postgres)
  [[ $active =~ ^postgres-17\.[0-9]+- ]] || fail 'PostgreSQL runtime lacks a versioned target'
  identifier=$(sql -c 'SELECT system_identifier FROM pg_control_system()')
  for method in installer upgrade; do
    if [[ $method == installer ]]; then
      older=postgres-17.0-1.fixture
    else
      older=postgres-17.0-2.fixture
    fi
    stage_older_postgres_runtime "$active" "$older"
    local -a refresh
    if [[ $method == installer ]]; then
      refresh=("${install[@]}" "${tls_flags[@]}")
    else
      refresh=(taskcup upgrade "${upgrade_old[@]}")
    fi
    if ! run_installer /run/taskcup-postgres-refresh.log "${refresh[@]}"; then
      redacted_log /run/taskcup-postgres-refresh.log
      fail "the $method did not refresh PostgreSQL"
    fi
    inside grep -E '^Get:.* caddy [^ ]+ [0-9]' /run/taskcup-postgres-refresh.log
    selected=$(inside readlink /opt/taskcup/postgres)
    if [[ $selected != "$active" || $(sql -c 'SELECT system_identifier FROM pg_control_system()') != "$identifier" ]]; then
      fail "the $method did not preserve the active PostgreSQL version or database"
    fi
    inside test -x "/opt/taskcup/$older/bin/postgres"
    peek verify
    check_foreign
    printf 'system: %s refreshed the isolated PostgreSQL runtime and preserved the original cluster and attachment\n' "$method"
  done
}

check_native_workers() {
  local archive=/var/lib/taskcup/site-backups/release-test-site-archive
  peek workers
  inside sh -ec 'umask 077; cat >"$1"; chown taskcup-backup "$1"' -- "$archive" < "$case_dir/state/site-archive"
  inside systemd-run --quiet --wait --collect --pipe \
    -p User=taskcup-backup -p SupplementaryGroups=taskcup \
    -p WorkingDirectory=/opt/taskcup/.running/app \
    -p EnvironmentFile=/etc/taskcup/api.env -p EnvironmentFile=/etc/taskcup/backup-worker.env \
    -E PATH=/opt/taskcup/postgres/bin:/usr/bin:/bin -E NODE_ENV=production \
    -E ATTACHMENTS_DIR=/var/lib/taskcup/attachments -E SITE_BACKUP_DIR=/var/lib/taskcup/site-backups \
    -E TASKCUP_SHARED_ARCHIVE_FILES=1 \
    /opt/taskcup/.running/runtime/bin/node apps/api/tools/site-backup/archive-cli.js verify "$archive"
  inside rm -- "$archive"
  echo 'system: the native backup CLI independently verified the downloaded site archive'
}

check_native_purge() {
  inside bash -ec '
    cd /etc/systemd/system
    for path in /opt/taskcup /usr/local/bin/taskcup taskcup-{api,backup,boot,caddy,extract,postgres@,web}.service; do
      if [[ -e $path || -L $path ]]; then
        printf "Taskcup path survived purge: %s\n" "$path" >&2
        exit 1
      fi
    done
    for user in taskcup taskcup-web taskcup-edge taskcup-extract taskcup-backup taskcup-db; do
      if getent passwd "$user" >/dev/null || getent group "$user" >/dev/null; then
        printf "Taskcup account survived purge: %s\n" "$user" >&2
        exit 1
      fi
    done
  '
}
