#!/usr/bin/env bash
set -euo pipefail
umask 077

bundle=$(cd -- "$(dirname -- "$0")" && pwd)
root=/opt/taskcup
config=/etc/taskcup
data=/var/lib/taskcup
version=$(<"$bundle/VERSION")
export TC_ROOT=$root TC_CONFIG=$config TC_DATA=$data

die() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
Usage: ./install.sh [--yes] [--domain NAME] [--email EMAIL]
                    [--behind-proxy [--proxy-port PORT] | --direct]
                    [--tls automatic|internal|file] [--certificate FILE --private-key FILE]
                    [--database-url-file FILE]
                    [--api-port PORT] [--web-port PORT] [--admission-port PORT]
                    [--postgres-port PORT] [--verify-port PORT]
  --yes installs dependencies and allows applicable official APT repositories.
  --behind-proxy listens on 127.0.0.1:8080 by default; the other proxy handles TLS.
  --direct returns to Taskcup-managed HTTPS. Previous TLS settings are reused if available.
  Set DATABASE_URL or provide --database-url-file for an external database.
  PostgreSQL ports can be selected on first install (defaults 55432 and 55433).
  --acme-ca URL --acme-root FILE selects a private ACME directory and its CA.
HELP
}
option() { [[ $# -ge 2 && -n $2 && $2 != --* ]] || die "Missing value for $1."; }
yes=0
domain='' email='' tls='' cert='' key='' db_file='' acme_ca='' acme_root=''
proxy_request='' proxy_port=''
requested_api='' requested_web='' requested_admission='' requested_postgres='' requested_verify=''
external_database=${DATABASE_URL:-}
unset DATABASE_URL
while (( $# )); do
  case "$1" in
    --yes) yes=1; shift; continue ;;
    --behind-proxy|--direct)
      [[ -z $proxy_request || $proxy_request == "$1" ]] || die 'Choose either --behind-proxy or --direct.'
      proxy_request=$1; shift; continue ;;
    --proxy-port) option "$@"; proxy_port=$2 ;;
    --api-port) option "$@"; requested_api=$2 ;;
    --web-port) option "$@"; requested_web=$2 ;;
    --admission-port) option "$@"; requested_admission=$2 ;;
    --postgres-port) option "$@"; requested_postgres=$2 ;;
    --verify-port) option "$@"; requested_verify=$2 ;;
    --domain) option "$@"; domain=$2 ;;
    --email) option "$@"; email=$2 ;;
    --tls) option "$@"; tls=$2 ;;
    --cert|--certificate) option "$@"; cert=$2 ;;
    --key|--private-key) option "$@"; key=$2 ;;
    --database-url-file) option "$@"; db_file=$2 ;;
    --acme-ca) option "$@"; acme_ca=$2 ;;
    --acme-root) option "$@"; acme_root=$2 ;;
    --help|-h) usage; exit ;;
    *) die "Unknown option $1." ;;
  esac
  shift 2
done

validate_domain() {
  [[ $1 != */* ]] || die 'Use a separate subdomain for Taskcup. URL paths such as /tasks are unsupported.'
  [[ $1 =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && $1 != *..* && ${#1} -le 253 ]] ||
    die 'Provide a DNS name using --domain.'
}
if [[ -n $domain ]]; then validate_domain "$domain"; fi
valid_port() { [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 )); }
for port in "$requested_api" "$requested_web" "$requested_admission" "$requested_postgres" "$requested_verify"; do
  if [[ -z $port ]]; then continue; fi
  if ! valid_port "$port" || [[ $port == 80 || $port == 443 ]]; then
    die 'Choose private service ports between 1 and 65535, excluding HTTPS and its redirect (80 and 443).'
  fi
done
if [[ -n $proxy_port ]]; then
  [[ $proxy_request != --direct ]] || die 'Use --proxy-port in behind-proxy mode.'
  if ! valid_port "$proxy_port"; then
    die 'The proxy port must be between 1 and 65535.'
  fi
  case "$proxy_port" in
    80|443|3000|8081) die "Proxy port $proxy_port is reserved for HTTPS or internal Taskcup services. Choose another --proxy-port." ;;
  esac
fi
tls_options() { [[ -n $tls || -n $cert || -n $key || -n $acme_ca || -n $acme_root ]]; }
if [[ $proxy_request == --behind-proxy ]] && tls_options; then
  die 'TLS flags apply to --direct. Your reverse proxy handles TLS in behind-proxy mode.'
fi

(( EUID == 0 )) || die 'Run the Taskcup installer as root.'
# shellcheck source=/dev/null
. /etc/os-release
case "${ID:-}:${VERSION_ID:-}" in
  debian:12|debian:13|ubuntu:22.04|ubuntu:24.04) ;;
  *) die 'Use Debian 12/13 or Ubuntu 22.04/24.04.' ;;
esac
systemctl show-environment >/dev/null 2>&1 || die 'The systemd system manager must be running.'
case "$(uname -m):$(cat "$bundle/ARCH")" in
  x86_64:x64|aarch64:arm64|arm64:arm64) ;;
  *) die 'The package architecture differs from this machine.' ;;
esac
available=$(df -Pk /opt | awk 'NR == 2 { print $4 }')
(( available >= 2097152 )) || die 'At least 2 GiB of free space is required.'
memory=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
(( memory >= 900000 )) || die 'At least 1 GiB of memory is required.'

inspect_installation() {
  if [[ -e /usr/local/bin/taskcup || -L /usr/local/bin/taskcup ]]; then
    [[ $(readlink /usr/local/bin/taskcup) == "$root/taskcup" ]] || die 'Another command owns /usr/local/bin/taskcup.'
  fi
  "$bundle/driver" inspect-installation "$version"
  "$bundle/common/taskcup" check-version "$version"
  "$bundle/driver" check-units "$version"
  "$bundle/driver" check-accounts "$version"
}
inspect_installation
has_settings() { [[ -f $config/api.env || -f $config.taskcup-previous/api.env ]]; }
setting() { sed -n "s/^$1=//p" "$settings_source/$2"; }
validate_tls() {
  tls=${tls:-auto}
  case "$tls" in automatic) tls=auto ;; file) tls=files ;; esac
  case "$tls" in
    auto|internal) [[ -z $cert && -z $key ]] || die 'Use --tls file with --certificate and --private-key.' ;;
    files) [[ -r $cert && -r $key ]] || die 'Provide readable certificate and private key files.' ;;
    *) die 'TLS mode must be automatic, internal or file.' ;;
  esac
  if [[ $tls == auto ]]; then
    if [[ -z $email && -t 0 && $yes == 0 ]]; then
      read -r -p 'Certificate contact email: ' email
    fi
    [[ $email =~ ^[A-Za-z0-9_.+%-]+@[A-Za-z0-9.-]+$ ]] || die 'Provide a certificate contact address using --email.'
  fi
  if [[ -n $acme_ca || -n $acme_root ]]; then
    [[ $tls == auto && $acme_ca =~ ^https://[a-zA-Z0-9._:/-]+$ && -r $acme_root ]] ||
      die 'A private ACME directory requires an HTTPS URL and readable CA certificate.'
  fi
}
configure_edge() {
  local stored_domain='' stored_mode=direct stored_port='' stored_web_port=8080
  local stored_api_port=3000 stored_admission_port=8081 stored_postgres_port=55432 stored_verify_port=55433
  settings_source=$config
  if [[ ! -f $config/api.env && -f $config.taskcup-previous/api.env ]]; then
    settings_source=$config.taskcup-previous
  fi
  if has_settings; then
    stored_domain=$(setting TASKCUP_PUBLIC_HOST caddy.env)
    if [[ -n $domain && ${domain,,} != "${stored_domain,,}" ]]; then
      die "The installed Taskcup site uses $stored_domain. Keep that domain when changing proxy mode."
    fi
    domain=$stored_domain
    if [[ $(setting TASKCUP_PROXY_MODE caddy.env) == 1 ]]; then
      stored_mode=proxy
      stored_port=$(setting TASKCUP_PROXY_PORT caddy.env)
    fi
    stored_web_port=$(setting PORT web.env || true)
    stored_api_port=$(setting PORT api.env)
    stored_admission_port=$(setting TASKCUP_ADMISSION_PORT caddy.env)
    stored_postgres_port=$(setting TASKCUP_POSTGRES_PORT database.env 2>/dev/null || true)
    stored_verify_port=$(setting TASKCUP_VERIFY_PORT database.env 2>/dev/null || true)
    stored_web_port=${stored_web_port:-8080}
    stored_api_port=${stored_api_port:-3000}
    stored_admission_port=${stored_admission_port:-8081}
    stored_postgres_port=${stored_postgres_port:-55432}
    stored_verify_port=${stored_verify_port:-55433}
  elif [[ -z $domain && -t 0 && $yes == 0 ]]; then
    read -r -p 'Taskcup domain: ' domain
  fi
  edge_mode=$stored_mode
  case "$proxy_request" in
    --behind-proxy) edge_mode=proxy ;;
    --direct) edge_mode=direct ;;
  esac
  if [[ $edge_mode == direct ]] && ! "$bundle/driver" check-edge-ports "$version" direct; then
    [[ -z $proxy_request && -t 0 && $yes == 0 ]] || exit 1
    local response
    read -r -p 'Use behind-proxy mode? [y/N] ' response
    [[ $response == y || $response == Y || $response == yes ]] || exit 1
    edge_mode=proxy
    proxy_request=--behind-proxy
  fi
  validate_domain "$domain"
  domain=${domain,,}
  edge_port=''
  write_tls=0
  if [[ $edge_mode == proxy ]]; then
    if tls_options; then die 'TLS flags apply to --direct. Your reverse proxy handles TLS in behind-proxy mode.'; fi
    edge_port=${proxy_port:-${stored_port:-8080}}
    "$bundle/driver" check-edge-ports "$version" proxy "$edge_port"
  else
    [[ -z $proxy_port ]] || die 'Use --proxy-port in behind-proxy mode.'
    if tls_options || [[ ! -f $settings_source/tls.caddy ]]; then
      validate_tls
      write_tls=1
    fi
  fi
  database_mode=local
  if has_settings; then
    database_mode=$(<"$settings_source/database.mode")
    if [[ -n $requested_postgres && $requested_postgres != "$stored_postgres_port" ]] ||
      [[ -n $requested_verify && $requested_verify != "$stored_verify_port" ]]; then
      die 'Choose PostgreSQL ports when first installing Taskcup.'
    fi
  elif [[ -n $external_database ]]; then
    database_mode=external
    [[ -z $requested_postgres ]] || die 'The external connection URL selects the PostgreSQL port.'
  fi
  api_port=${requested_api:-$stored_api_port}
  web_port=${requested_web:-$stored_web_port}
  admission_port=${requested_admission:-$stored_admission_port}
  postgres_port=${requested_postgres:-$stored_postgres_port}
  verification_port=${requested_verify:-$stored_verify_port}
  if ! has_settings || [[ $edge_mode != "$stored_mode" || $edge_port != "$stored_port" ]] || (( write_tls )); then
    if [[ -z $requested_web && $web_port == "$edge_port" ]]; then
      web_port=$("$bundle/driver" choose-web-port "$version" "$edge_port" "$web_port" "$api_port" "$admission_port")
    fi
  fi
  local -a private_ports=("$api_port" "$web_port" "$admission_port" "$verification_port")
  if [[ $database_mode == local ]]; then private_ports+=("$postgres_port"); fi
  if [[ -n $edge_port ]]; then private_ports+=("$edge_port"); fi
  if [[ -n $(printf '%s\n' "${private_ports[@]}" | sort | uniq -d) ]]; then
    die 'Taskcup service ports must be different. Use the port options to change them.'
  fi
  "$bundle/driver" check-private-ports "$version" "$database_mode" "$api_port" "$web_port" "$admission_port" "$postgres_port" "$verification_port"
  write_edge=1
}
if ! has_settings; then
  if [[ -n $db_file ]]; then
    [[ -z $external_database ]] || die 'Provide the database URL only once.'
    [[ -f $db_file && -r $db_file ]] || die 'Cannot read the database URL file.'
    case $(stat -Lc %a -- "$db_file") in
      400|600) ;;
      *) die 'Set database URL file permissions to 0600.' ;;
    esac
    external_database=$(<"$db_file")
    [[ -n $external_database ]] || die 'The database URL file is empty.'
  fi
  if [[ -n $external_database ]]; then
    DATABASE_URL=$external_database "$bundle/runtime/bin/node" "$bundle/pg-external.mjs" check ||
      die 'Provide a PostgreSQL connection URL for a dedicated database.'
  fi
fi
configure_edge

packages=(ca-certificates curl gpg gpg-agent openssl fonts-dejavu-core fonts-noto-cjk locales tzdata)
case "$VERSION_CODENAME" in
  bookworm) packages+=(libicu72 libldap-2.5-0 libreadline8 libssl3 libllvm19) ;;
  trixie) packages+=(libicu76 libldap2 libreadline8t64 libssl3t64 libllvm19) ;;
  jammy) packages+=(libicu70 libldap-2.5-0 libreadline8 libssl3 libllvm15) ;;
  noble) packages+=(libicu74 libldap2 libreadline8t64 libssl3t64 libllvm19) ;;
esac
packages+=(libgssapi-krb5-2 libxml2 libxslt1.1 liblz4-1 libzstd1 libpam0g libselinux1 libsystemd0 libuuid1)
package_installed() { [[ $(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null || true) == installed ]]; }
needs_packages=0
for package in "${packages[@]}"; do
  if ! package_installed "$package"; then needs_packages=1; fi
done
if [[ ! -x $root/postgres/bin/postgres || ( ! -x $root/$version/runtime/bin/caddy && ! -x $root/current/runtime/bin/caddy ) ]]; then
  needs_packages=1
fi
if (( needs_packages && ! yes )); then
  [[ -t 0 ]] || die 'Use --yes to allow dependency installation without questions.'
  read -r -p 'Install required packages and enable official repositories when needed? [y/N] ' response
  [[ $response == y || $response == Y || $response == yes ]] || die 'Installation was cancelled before system changes.'
fi

install -d -o root -g root -m 0700 /run/taskcup-admin
exec 8>/run/taskcup-admin/install.lock
flock 8
inspect_installation
if [[ -d $data/.transaction && -x $root/taskcup ]]; then
  "$root/taskcup" recover
fi
configure_edge
work=$(mktemp -d)
chmod 0711 "$work"
stage=
settings=
trap 'rm -rf -- "$work"; if [[ -n $stage ]]; then rm -rf -- "$stage"; fi; if [[ -n $settings ]]; then rm -rf -- "$settings"; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export DEBIAN_FRONTEND=noninteractive

install_packages() {
  local package
  local -a required=()
  for package; do
    if ! package_installed "$package"; then
      required+=("$package")
    fi
  done
  if (( ${#required[@]} )); then
    local plan
    plan=$(apt-get -s install --no-install-recommends "${required[@]}")
    if grep -Eq '^Inst [^ ]+ \[|^Remv ' <<< "$plan"; then
      die 'Taskcup dependencies would upgrade or remove installed packages. Install the required OS updates separately and retry.'
    fi
    apt-get install -y --no-install-recommends "${required[@]}"
  fi
}

caddy_supports_config() {
  local installed
  [[ -x $1 ]] || return 1
  installed=$("$1" version | awk 'NR == 1 { print $1 }')
  [[ $installed =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] && printf '%s\n' v2.11.8 "$installed" | LC_ALL=C sort -VC &&
    TASKCUP_PUBLIC_HOST=taskcup.example.test TASKCUP_CADDY_TLS="$work/caddy-probe" \
      "$1" adapt --config "$bundle/common/Caddyfile" --adapter caddyfile >/dev/null 2>&1
}
private_apt() {
  local name=$1 key_url=$2 fingerprint=$3 repository=$4 distribution=$5
  local repo=$work/$name actual
  install -d -m 0755 "$repo" "$repo/lists"
  install -d -m 0700 "$repo/gnupg"
  curl -fsSLo "$repo/key.asc" "$key_url"
  actual=$(gpg --homedir "$repo/gnupg" --batch --with-colons --show-keys "$repo/key.asc" |
    awk -F: '$1=="pub" { primary=1 } $1=="fpr" && primary { print $10; primary=0 }')
  [[ $actual == "$fingerprint" ]] || die "Unexpected signing key fingerprint for $name."
  chmod 0644 "$repo/key.asc"
  printf 'deb [signed-by=%s/key.asc] %s %s main\n' "$repo" "$repository" "$distribution" > "$repo/source.list"
  apt_options=(-o "Dir::Etc::sourcelist=$repo/source.list" -o Dir::Etc::sourceparts=-
    -o Dir::Etc::preferences=/dev/null -o Dir::Etc::preferencesparts=-
    -o Dir::State::status=/dev/null
    -o "Dir::State::lists=$repo/lists" -o 'Dir::Cache::pkgcache=' -o 'Dir::Cache::srcpkgcache=')
  apt-get "${apt_options[@]}" -o APT::Update::Error-Mode=any update
}
stage_postgres_runtime() {
  local package stage_runtime multiarch candidate installed
  local -a apt_options
  private_apt pgdg https://www.postgresql.org/media/keys/ACCC4CF8.asc B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8 \
    https://apt.postgresql.org/pub/repos/apt "${VERSION_CODENAME}-pgdg"
  candidate=$(apt-cache "${apt_options[@]}" policy postgresql-17 | awk '$1 == "Candidate:" {print $2}')
  [[ $candidate =~ ^17\.[0-9]+[-+.~a-zA-Z0-9]*$ ]] || die 'PGDG did not provide a PostgreSQL 17 package.'
  if installed=$(readlink -- "$root/.postgres-previous" || readlink -- "$root/postgres"); then
    if ! dpkg --compare-versions "${installed#postgres-}" lt "$candidate"; then return; fi
  fi
  postgres_candidate=postgres-$candidate
  if [[ -x $root/$postgres_candidate/bin/postgres ]]; then return; fi
  (cd -- "$work/pgdg" && apt-get "${apt_options[@]}" download \
    "postgresql-17=$candidate" "postgresql-client-17=$candidate" postgresql-17-pgvector libpq5)
  stage_runtime=$(mktemp -d "$root/.postgres.XXXXXXXX")
  stage=$stage_runtime
  for package in "$work"/pgdg/*.deb; do dpkg-deb -x "$package" "$stage_runtime"; done
  case $(uname -m) in
    x86_64) multiarch=x86_64-linux-gnu ;;
    *) multiarch=aarch64-linux-gnu ;;
  esac
  install -d -m 0755 "$stage_runtime/bin"
  cat > "$stage_runtime/bin/pg-tool" <<EOF
#!/bin/sh
set -eu
base=\$(CDPATH='' cd -- "\$(dirname -- "\$0")/.." && pwd)
export LD_LIBRARY_PATH="\$base/usr/lib/$multiarch"
exec "\$base/usr/lib/postgresql/17/bin/\${0##*/}" "\$@"
EOF
  chmod 0755 "$stage_runtime/bin/pg-tool" "$stage_runtime"
  for package in postgres initdb pg_dump pg_restore pg_isready psql; do
    ln -s pg-tool "$stage_runtime/bin/$package"
  done
  "$stage_runtime/bin/postgres" --version
  sync -f "$stage_runtime"
  mv -T -- "$stage_runtime" "$root/$postgres_candidate"
  stage=
  sync -f "$root"
}

install -d -m 0755 "$root"
if [[ ! -f $root/backend ]]; then
  printf 'linux\n' > "$root/.backend-new"
  mv -fT "$root/.backend-new" "$root/backend"
  sync -f "$root"
fi
if (( needs_packages )); then
  apt-get update
  install_packages "${packages[@]}"
fi
postgres_candidate=
stage_postgres_runtime

# Use an isolated APT source so refreshing Caddy cannot change the host service.
fetch_caddy() {
  local -a apt_options
  private_apt caddy https://dl.cloudsmith.io/public/caddy/stable/gpg.key 65760C51EDEA2017CEA2CA15155B6D79CA56EA34 \
    https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version
  (cd -- "$work/caddy" && apt-get "${apt_options[@]}" download caddy)
  dpkg-deb -x "$work"/caddy/caddy_*.deb "$work/caddy"
}
printf 'tls internal\n' > "$work/caddy-probe"
fetch_caddy
caddy=$work/caddy/usr/bin/caddy
caddy_supports_config "$caddy" || die 'Taskcup requires Caddy 2.11.8 or later with support for its proxy configuration.'
for installed in "$root"/[0-9]*; do
  [[ -e $installed || -L $installed ]] || continue
  [[ ${installed##*/} =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
  [[ -d $installed && ! -L $installed ]] || die "Unexpected Taskcup release path $installed."
  chown --no-dereference -R root:root "$installed"
  chmod -R go-w "$installed"
done
if [[ -d $root/$version ]]; then
  installed=$root/$version/runtime/bin/caddy
  if ! caddy_supports_config "$installed" ||
    [[ $("$caddy" version) != "$("$installed" version)" ]]; then
    install -m 0755 "$caddy" "$root/$version/runtime/bin/.caddy-new"
    mv -fT -- "$root/$version/runtime/bin/.caddy-new" "$installed"
    sync -f "$root"
  fi
else
  stage=$(mktemp -d "$root/.release.XXXXXXXX")
  cp -a --no-preserve=ownership -- "$bundle/." "$stage/"
  chmod -R go-w "$stage"
  install -m 0755 "$caddy" "$stage/runtime/bin/caddy"
  install -d -m 0755 "$stage/extract-root/"{app/dist/modules/security-detect/extract,app/node_modules,run/taskcup-extract,runtime,tmp,usr/lib,var,etc}
  touch "$stage/extract-root/"{app/package.json,runtime/node}
  ln -s usr/lib "$stage/extract-root/lib"
  chmod 0755 "$stage"
  sync -f "$stage"
  mv -T -- "$stage" "$root/$version"
  stage=
  sync -f "$root"
fi

"$bundle/driver" create-accounts "$version"
install -d -m 0711 "$data"
for directory in "$data/"{attachments,site-backups,restore-uploads}; do
  if [[ ! -d $directory ]]; then install -d -m 2770 -o taskcup -g taskcup "$directory"; fi
done
install -d -m 0750 -o taskcup-web -g taskcup-web "$data/assets"
install -d -m 0700 -o taskcup-edge -g taskcup-edge "$data/caddy"

if [[ ! -f $config/api.env && -f $config.taskcup-previous/api.env && -x $root/taskcup ]]; then
  "$root/taskcup" recover
fi
if (( write_edge )); then
  settings=$(mktemp -d /etc/.taskcup.XXXXXXXX)
  if has_settings; then
    cp -a -- "$config/." "$settings/"
  else
    [[ ! -e $config ]] || die '/etc/taskcup exists and is not an initialized installation.'
    database_url=$external_database
    if [[ $database_mode == local ]]; then
      database_url="postgresql://taskcup@localhost:$postgres_port/taskcup?host=/run/taskcup-postgresql"
    fi
    printf '%s\n' "$database_mode" > "$settings/database.mode"
    secret_key=$(openssl rand -base64 32)
    setup_code=$(openssl rand -hex 32)
    openssl rand -hex 32 > "$settings/backup.key"
    {
      printf 'APP_ORIGIN=https://%s\nDATABASE_URL=%s\n' "$domain" "$database_url"
      printf 'TASKCUP_SECRET_ACTIVE_KEY=v1\nTASKCUP_SECRET_KEYS=v1:%s\nTASKCUP_SETUP_CODE=%s\n' "$secret_key" "$setup_code"
    } > "$settings/api.env"
    unset database_url external_database secret_key setup_code
    printf 'APP_ORIGIN=https://%s\n' "$domain" > "$settings/web.env"
    touch "$settings/caddy.env"
  fi
  printf 'TASKCUP_POSTGRES_PORT=%s\nTASKCUP_VERIFY_PORT=%s\n' "$postgres_port" "$verification_port" > "$settings/database.env"
  printf 'SITE_BACKUP_VERIFY_DATABASE_URL=postgresql://taskcup_backup@localhost:%s/postgres?host=/run/taskcup-postgresql\n' \
    "$verification_port" > "$settings/backup-worker.env"
  sed -i '/^PORT=/d' "$settings/api.env"
  printf 'PORT=%s\n' "$api_port" >> "$settings/api.env"
  sed -i '/^PORT=/d' "$settings/web.env"
  sed -i '/^TASKCUP_ADMISSION_ORIGIN=/d' "$settings/web.env"
  printf 'PORT=%s\nTASKCUP_ADMISSION_ORIGIN=http://127.0.0.1:%s\n' "$web_port" "$admission_port" >> "$settings/web.env"
  sed -Ei '/^TASKCUP_(PUBLIC_HOST|PROXY_MODE|PROXY_PORT|API_UPSTREAM|WEB_UPSTREAM|ADMISSION_PORT|CADDY_(TLS|SCHEME|SITE_PORT|BIND|REDIRECT|TRUSTED_PROXIES))=/d' "$settings/caddy.env"
  {
    printf 'TASKCUP_PUBLIC_HOST=%s\nTASKCUP_WEB_UPSTREAM=127.0.0.1:%s\n' "$domain" "$web_port"
    printf 'TASKCUP_API_UPSTREAM=127.0.0.1:%s\nTASKCUP_ADMISSION_PORT=%s\n' "$api_port" "$admission_port"
    if [[ $edge_mode == proxy ]]; then
      printf 'TASKCUP_PROXY_MODE=1\nTASKCUP_PROXY_PORT=%s\n' "$edge_port"
      printf 'TASKCUP_CADDY_SCHEME=http://\nTASKCUP_CADDY_SITE_PORT=:%s\n' "$edge_port"
      printf 'TASKCUP_CADDY_BIND=loopback_bind\nTASKCUP_CADDY_REDIRECT=proxy_redirect\n'
      printf 'TASKCUP_CADDY_TLS=proxy_tls\nTASKCUP_CADDY_TRUSTED_PROXIES=127.0.0.1\n'
    else
      printf 'TASKCUP_CADDY_TLS=%s/tls.caddy\n' "$config"
    fi
  } >> "$settings/caddy.env"
  if (( write_tls )); then
    case "$tls" in
      internal) printf 'tls internal\n' > "$settings/tls.caddy" ;;
      files)
        install -m 0600 -o taskcup-edge "$cert" "$settings/cert.pem"
        install -m 0600 -o taskcup-edge "$key" "$settings/key.pem"
        printf 'tls %s/cert.pem %s/key.pem\n' "$config" "$config" > "$settings/tls.caddy"
        ;;
      auto)
        {
          printf 'tls {\n  issuer acme {\n    email %s\n' "$email"
          if [[ -n $acme_ca ]]; then
            install -m 0600 -o taskcup-edge "$acme_root" "$settings/acme.pem"
            printf '    dir %s\n    trusted_roots %s/acme.pem\n' "$acme_ca" "$config"
          fi
          printf '  }\n}\n'
        } > "$settings/tls.caddy"
        ;;
    esac
    chown taskcup-edge "$settings/tls.caddy"
  fi
  chmod 0711 "$settings"
  sync -f "$settings"
  if ! has_settings; then
    mv -T -- "$settings" "$config"
    settings=
    sync -f /etc
  fi
fi

for file in taskcup driver; do
  if [[ $file == taskcup ]]; then source=$bundle/common/taskcup; else source=$bundle/driver; fi
  install -m 0755 "$source" "$root/.$file.new"
  mv -fT "$root/.$file.new" "$root/$file"
done
ln -sfn -- "$root/taskcup" /usr/local/bin/taskcup
deploy=(deploy "$version")
if [[ -n $settings ]]; then deploy+=("$settings"); fi
TASKCUP_POSTGRES_CANDIDATE=$postgres_candidate "$root/taskcup" "${deploy[@]}"
if curl -fsS --noproxy '*' "http://127.0.0.1:$api_port/api/auth/setup" | grep -Fq '"required":true'; then
  origin=$(sed -n 's/^APP_ORIGIN=//p' "$config/api.env")
  setup_code=$(sed -n 's/^TASKCUP_SETUP_CODE=//p' "$config/api.env")
  printf 'First administrator: %s/setup#code=%s\n' "$origin" "$setup_code"
fi
if [[ $edge_mode == proxy ]]; then
  "$root/taskcup" proxy-config
elif grep -Fxq 'tls internal' "$config/tls.caddy"; then
  printf 'Export the internal CA with sudo taskcup ca-cert > taskcup-root.crt.\n'
fi
