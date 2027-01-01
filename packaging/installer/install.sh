#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

version='@RELEASE_VERSION@'
digest='@BUNDLE_SHA256@'
asset=taskcup-$version-compose.tar.gz
export TC_ROOT=/opt/taskcup TC_CONFIG=/etc/taskcup TC_DATA=/var/lib/taskcup

die() { printf '%s\n' "$*" >&2; exit 1; }
# @DOCKER_OWNERSHIP@

usage() {
  cat <<'HELP'
Taskcup single-server installer
  --domain NAME --email ADDRESS     HTTPS hostname and certificate contact
  --tls automatic|file|internal     Certificate mode (default: automatic)
  --certificate FILE --private-key FILE
  --acme-ca URL --acme-root FILE    Custom ACME issuer and its CA certificate
  --behind-proxy                   Let an existing proxy handle HTTPS
  --proxy-port PORT                Loopback HTTP port (default: 8080)
  --proxy-network NAME|none        Existing Docker bridge for the proxy
  --proxy-trusted-ip IPV4          Fixed proxy address on that bridge
  --direct                         Switch back to Taskcup-managed HTTPS
  --yes                            Install required packages without asking
  --install-docker                 Permit installation from Docker's official repository
  --bundle FILE                    Use the downloaded compose archive
  --verify FILE                    Verify a compose archive and exit
  --use-local-images               Require all images to exist in the local daemon
  --core-only                      Skip extraction and backup workers
HELP
}
verify() {
  [[ -f $1 && $digest =~ ^[0-9a-f]{64}$ ]] || die 'Use the install.sh and compose archive from the same Taskcup release.'
  local checksum
  checksum=$(sha256sum < "$1")
  [[ ${checksum%% *} == "$digest" ]] || die 'The compose archive SHA-256 does not match this installer.'
}
download() {
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 "$1" -o "$2"
}
setting() { sed -n "s/^$2=//p" "$1"; }
confirm() {
  local answer=
  [[ -t 0 ]] || return 1
  read -r -p "$1 [y/N] " answer
  [[ $answer == [yY] || $answer == [yY][eE][sS] ]]
}

domain='' email='' tls='' certificate='' private_key='' acme_ca='' acme_root='' bundle=''
requested_mode='' requested_port='' requested_network='' requested_proxy_ip=''
yes=0 allow_docker=0 local_images=0 core_only=0
while (( $# )); do
  case "$1" in
    --domain|--email|--tls|--certificate|--private-key|--acme-ca|--acme-root|--bundle|--proxy-port|--proxy-network|--proxy-trusted-ip)
      [[ $# -ge 2 && -n $2 ]] || die "$1 needs a value."
      case "$1" in
        --domain) domain=$2 ;; --email) email=$2 ;; --tls) tls=$2 ;;
        --certificate) certificate=$2 ;; --private-key) private_key=$2 ;;
        --acme-ca) acme_ca=$2 ;; --acme-root) acme_root=$2 ;; --bundle) bundle=$2 ;;
        --proxy-port) requested_port=$2 ;; --proxy-network) requested_network=$2 ;;
        --proxy-trusted-ip) requested_proxy_ip=$2 ;;
      esac
      shift ;;
    --behind-proxy|--direct)
      [[ -z $requested_mode || $requested_mode == "$1" ]] || die 'Choose either --behind-proxy or --direct.'
      requested_mode=$1 ;;
    --yes) yes=1 ;;
    --install-docker) allow_docker=1 ;;
    --use-local-images) local_images=1 ;;
    --core-only) core_only=1 ;;
    --verify) [[ $# == 2 ]] || die 'Usage: install.sh --verify FILE'; verify "$2"; exit ;;
    --help|-h) usage; exit ;;
    *) die "Unknown option: $1" ;;
  esac
  shift
done
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die 'Use install.sh from a Taskcup release.'
requested_tls=$tls
if [[ -n $bundle ]]; then verify "$bundle"; fi
(( EUID == 0 )) || die 'Run the installer as root.'
domain=${domain,,}
[[ $domain != */* ]] || die 'Use a separate hostname or subdomain; path prefixes are unsupported.'

# shellcheck source=/dev/null
. /etc/os-release
case "${ID:-}/${VERSION_ID:-}" in
  debian/12|debian/13|ubuntu/22.04|ubuntu/24.04) ;;
  *) die 'Supported systems are Debian 12/13 and Ubuntu 22.04/24.04.' ;;
esac
case "$(dpkg --print-architecture)" in
  amd64|arm64) ;;
  *) die 'Supported architectures are amd64 and arm64.' ;;
esac
awk '/^MemTotal:/ {ok=$2 >= 1000000} END {exit !ok}' /proc/meminfo || die 'Taskcup needs at least 1 GiB of RAM.'
for location in /opt /var/lib; do
  df -Pk "$location" | awk 'END {exit $4 < 3145728}' || die "Taskcup needs 3 GiB free under $location."
done
if [[ ( -e /usr/local/bin/taskcup || -L /usr/local/bin/taskcup ) &&
      $(readlink /usr/local/bin/taskcup) != "$TC_ROOT/taskcup" ]]; then
  die '/usr/local/bin/taskcup is already used by another installation.'
fi
inspect_installation() {
  local saved_domain
  for directory in "$TC_ROOT" "$TC_CONFIG" "$TC_DATA"; do
    [[ ! -L $directory && ( ! -e $directory || -d $directory ) ]] ||
      die "$directory is already used by another installation."
  done
  if [[ -f $TC_ROOT/backend ]]; then
    [[ $(< "$TC_ROOT/backend") == docker ]] || die '/opt/taskcup belongs to a different installation.'
  else
    [[ ! -e $TC_DATA ]] || die '/var/lib/taskcup belongs to a different installation.'
    if [[ -d $TC_ROOT && -n $(find "$TC_ROOT" -mindepth 1 -maxdepth 1 ! -name '.backend-new' -print -quit) ]]; then
      die '/opt/taskcup belongs to a different installation.'
    fi
  fi
  saved_config=$TC_CONFIG
  if [[ ! -d $saved_config && -d $TC_CONFIG.taskcup-previous ]]; then saved_config=$TC_CONFIG.taskcup-previous; fi
  saved_tls='' saved_proxy_port='' saved_proxy_network='' saved_proxy_ip='' saved_proxy_mode=''
  if [[ -e $saved_config || -e $TC_ROOT/driver ]]; then
    [[ -f $saved_config/install.env && -f $saved_config/edge.env ]] ||
      die '/etc/taskcup belongs to a different installation.'
    if [[ -x $TC_ROOT/taskcup ]]; then "$TC_ROOT/taskcup" check-version "$version"; fi
    saved_domain=$(setting "$saved_config/edge.env" TASKCUP_PUBLIC_HOST)
    saved_tls=$(setting "$saved_config/install.env" TASKCUP_TLS_MODE)
    saved_proxy_mode=$(setting "$saved_config/edge.env" TASKCUP_PROXY_MODE)
    saved_proxy_port=$(setting "$saved_config/edge.env" TASKCUP_PROXY_PORT)
    saved_proxy_network=$(setting "$saved_config/edge.env" TASKCUP_PROXY_NETWORK)
    saved_proxy_ip=$(setting "$saved_config/edge.env" TASKCUP_PROXY_TRUSTED_IP)
    [[ -z $domain || $domain == "$saved_domain" ]] || die 'The installed hostname is retained during upgrade.'
    domain=$saved_domain
  fi
}
inspect_installation
if [[ -z $domain && $yes == 0 && -t 0 ]]; then read -r -p 'Taskcup hostname: ' domain; domain=${domain,,}; fi
[[ $domain != */* ]] || die 'Use a separate hostname or subdomain; path prefixes are unsupported.'
[[ ${#domain} -le 253 && $domain =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ ]] ||
  die 'Set a valid DNS hostname with --domain.'
awk -F. '{for (i=1; i<=NF; i++) if (length($i)>63) exit 1}' <<< "$domain" ||
  die 'Each hostname label must be at most 63 characters.'
need_engine=0 need_compose=0 edge_running=
# The container health checks use start_interval, which older engines reject.
require_engine() {
  local engine_version
  engine_version=$(docker version --format '{{.Server.Version}}') || die 'Could not read the Docker Engine version.'
  dpkg --compare-versions "${engine_version#v}" ge 25.0.0 || die 'Taskcup requires Docker Engine 25 or newer.'
}
compose_available() {
  local installed_version
  installed_version=$(docker compose version --short 2>/dev/null) || return
  dpkg --compare-versions "${installed_version#v}" ge 2.24
}
if command -v docker >/dev/null; then
  endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}
  [[ $endpoint == unix://* ]] || die 'Taskcup requires a local Docker Engine.'
  docker info >/dev/null 2>&1 || die 'Docker Engine is installed but unavailable. Start Docker and rerun the installer.'
  require_engine
  if docker info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless'; then
    die 'Taskcup requires rootful Docker to preserve client addresses at the HTTPS edge.'
  fi
  if ! compose_available; then need_compose=1; fi
  check_docker_resources
  edge_running=$(docker ps -q --filter label=com.docker.compose.project=taskcup --filter label=com.docker.compose.service=edge)
  if [[ ! -f $saved_config/install.env ]]; then
    containers=$(docker ps -aq --filter label=com.docker.compose.project=taskcup)
    networks=$(docker network ls -q --filter label=com.docker.compose.project=taskcup)
    volumes=$(docker volume ls -q --filter label=com.docker.compose.project=taskcup)
    [[ -z $containers$networks$volumes ]] || die 'An existing Docker Compose project already uses the name taskcup.'
  fi
else
  need_engine=1
  need_compose=1
fi
ingress_settings() {
  proxy_mode=$saved_proxy_mode
  case "$requested_mode" in
    --behind-proxy) proxy_mode=1 ;;
    --direct) proxy_mode='' ;;
  esac
  proxy_port='' proxy_network='' proxy_ip=''
  if [[ $proxy_mode != 1 ]]; then
    [[ -z $requested_port$requested_network$requested_proxy_ip ]] || die 'Proxy settings require --behind-proxy.'
    return 0
  fi
  proxy_port=${requested_port:-${saved_proxy_port:-8080}}
  if [[ ! $proxy_port =~ ^[1-9][0-9]{0,4}$ ]] || (( proxy_port > 65535 || proxy_port == 80 || proxy_port == 443 )); then
    die 'Set --proxy-port to a TCP port from 1 to 65535 other than 80 or 443.'
  fi
  proxy_network=${requested_network:-$saved_proxy_network}
  if [[ $proxy_network == none ]]; then proxy_network=''; fi
  proxy_ip=$requested_proxy_ip
  if [[ -n $proxy_network && $proxy_network == "$saved_proxy_network" ]]; then proxy_ip=${proxy_ip:-$saved_proxy_ip}; fi
  if [[ -z $proxy_network ]]; then
    [[ -z $proxy_ip ]] || die '--proxy-trusted-ip requires --proxy-network.'
    return 0
  fi
  [[ $proxy_network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || die 'Set --proxy-network to an existing Docker bridge name.'
  [[ $proxy_ip =~ ^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$ ]] ||
    die 'Set --proxy-trusted-ip to the fixed IPv4 address of the proxy on that Docker bridge.'
  (( ! need_engine )) || die 'Create the proxy network on Docker before installing Taskcup with --proxy-network.'
  local network_info
  network_info=$(docker network inspect --format \
    '{{.Name}} {{.Driver}} {{.Scope}} {{index .Labels "com.docker.compose.project"}}{{range .IPAM.Config}}{{println}}{{println .Subnet .Gateway}}{{end}}' \
    "$proxy_network" 2>/dev/null) || die "Docker network $proxy_network does not exist."
  [[ ${network_info%%$'\n'*} != "$proxy_network bridge local taskcup" ]] || die 'Choose a Docker network outside the Taskcup project.'
  [[ ${network_info%%$'\n'*} == "$proxy_network bridge local "* && $proxy_network != bridge ]] ||
    die 'Use an existing user-defined local Docker bridge for --proxy-network.'
  awk -v ip="$proxy_ip" '
    function number(ip, octets, i, result) {
      if (split(ip, octets, /[.]/) != 4) return -1
      for (i=1; i<=4; i++) {
        if (octets[i] !~ /^[0-9]+$/ || octets[i] > 255) return -1
        result = 256 * result + octets[i]
      }
      return result
    }
    NR > 1 && split($1, subnet, "/") == 2 && subnet[2] ~ /^[0-9]+$/ {
      base = number(subnet[1]); address = number(ip); size = 2 ^ (32-subnet[2]); gateway = number($2)
      if (base >= 0 && address > base && address < base + size - 1 && address != gateway) valid=1
    }
    END {exit !valid}
  ' <<< "$network_info" || die 'The fixed proxy IPv4 address must belong to the Docker bridge and differ from its gateway.'
}
port_conflict() {
  local wanted=$1 own_ports='' bindings='' port port_hex details running
  local -a container_ids=()
  if (( ! need_engine )); then
    running=$(docker ps -q) || return 1
    if [[ -n $running ]]; then
      mapfile -t container_ids <<< "$running"
      details=$(docker container inspect --format \
        '{{ $id := .Id }}{{range $port, $binds := .NetworkSettings.Ports}}{{range $binds}}{{println $id $port .HostPort}}{{end}}{{end}}' \
        "${container_ids[@]}") || return 1
      if [[ -n $edge_running ]]; then
        own_ports=$(awk -v edge="$edge_running" '$2 ~ /\/tcp$/ && index($1,edge) == 1 {print $3}' <<< "$details")
      fi
      bindings=$(awk -v edge="$edge_running" '$2 ~ /\/tcp$/ && (edge == "" || index($1,edge) != 1) {print $3}' <<< "$details")
    fi
  fi
  for port in $wanted; do
    if grep -Fqx "$port" <<< "$bindings"; then printf 'already published by Docker\n'; return; fi
    if grep -Fqx "$port" <<< "$own_ports"; then continue; fi
    printf -v port_hex ':%04X' "$port"
    if awk -v end="$port_hex" '$4 == "0A" && substr($2,length($2)-4) == end {found=1} END {exit !found}' \
        /proc/net/tcp /proc/net/tcp6; then
      printf 'already in use\n'
      return
    fi
  done
}
check_ingress_ports() {
  local conflict
  if [[ $proxy_mode == 1 ]]; then
    conflict=$(port_conflict "$proxy_port")
    [[ -z $conflict ]] || die "Taskcup HTTP port $proxy_port is $conflict. Choose another --proxy-port."
    return 0
  fi
  conflict=$(port_conflict '80 443')
  if [[ -n $conflict ]]; then
    if [[ -z $requested_mode && $yes == 0 ]] && confirm "TCP port 80 or 443 is $conflict. Use the existing HTTPS proxy?"; then
      requested_mode=--behind-proxy
      ingress_settings
      check_ingress_ports
    else
      die "TCP port 80 or 443 is $conflict. Use --behind-proxy to keep the existing HTTPS proxy."
    fi
  fi
}
require_secure_proxy_engine() {
  if [[ $proxy_mode == 1 ]]; then
    dpkg --compare-versions "${1#v}" ge 28.0.0 ||
      die 'Behind a proxy requires Docker Engine 28 or newer to keep the HTTP port on loopback.'
  fi
}
certificate_settings() {
  [[ $proxy_mode != 1 ]] || return 0
  if [[ -n $saved_tls ]]; then
    [[ -z $requested_tls || $requested_tls == "$saved_tls" ]] || die 'The installed certificate mode is retained during upgrade.'
    return 0
  fi
  tls=${requested_tls:-automatic}
  case "$tls" in
    automatic)
      if [[ -z $email && $yes == 0 && -t 0 ]]; then read -r -p 'Certificate contact email: ' email; fi
      [[ $email =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || die 'Set a valid certificate contact with --email.'
      if [[ -n $acme_ca ]]; then
        [[ $acme_ca =~ ^https://[A-Za-z0-9._:/-]+$ && -r $acme_root ]] ||
          die 'A custom ACME issuer requires an HTTPS directory URL and a readable --acme-root.'
      fi
      local resolved addresses address
      resolved=$(getent ahosts "$domain" | awk '{print $1}' | sort -u) || true
      addresses=$(hostname -I 2>/dev/null) || addresses=
      for address in $addresses; do
        if grep -Fqx "$address" <<< "$resolved"; then return 0; fi
      done
      printf 'Warning: %s did not resolve to a local interface. Check DNS and NAT before requesting a public certificate.\n' "$domain" >&2 ;;
    internal) ;;
    file) [[ -r $certificate && -r $private_key ]] || die 'Provide readable certificate and private key files.' ;;
    *) die 'Use --tls automatic, --tls file or --tls internal.' ;;
  esac
}
ingress_settings
check_ingress_ports
if [[ $proxy_mode == 1 ]] && (( ! need_engine )); then
  require_secure_proxy_engine "$(docker version --format '{{.Server.Version}}')"
fi
certificate_settings
checked_ingress=$proxy_mode:$saved_tls

packages=()
for package in ca-certificates curl openssl gpg gpg-agent; do
  if ! dpkg-query -W -f='${db:Status-Status}\n' "$package" 2>/dev/null | grep -qx installed; then packages+=("$package"); fi
done
if (( need_engine || need_compose )); then
  if (( ! allow_docker && ! yes )); then
    confirm 'Install Docker packages from the official Docker repository?' ||
      die 'Docker installation was declined. Rerun with --install-docker to approve it.'
  fi
fi
if (( ${#packages[@]} && ! yes && ! allow_docker )); then
  confirm "Install prerequisite packages from the system repository (${packages[*]})?" ||
    die 'Prerequisite package installation was declined. Rerun with --yes to approve it.'
fi

install -d -m 0700 /run/taskcup-admin
exec 8>/run/taskcup-admin/install.lock
flock 8
inspect_installation
work=$(mktemp -d)
config_stage=
release_stage=
apt_added=()
cleanup() {
  rm -rf -- "$work"
  if [[ -n $config_stage ]]; then rm -rf -- "$config_stage"; fi
  if [[ -n $release_stage ]]; then rm -rf -- "$release_stage"; fi
  if (( ${#apt_added[@]} )); then rm -f -- "${apt_added[@]}"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ -x $TC_ROOT/taskcup ]]; then
  "$TC_ROOT/taskcup" recover
  "$TC_ROOT/taskcup" check-version "$version"
fi
inspect_installation
if (( ! need_engine )); then
  check_docker_resources
  edge_running=$(docker ps -q --filter label=com.docker.compose.project=taskcup --filter label=com.docker.compose.service=edge)
fi
ingress_settings
check_ingress_ports
if [[ $proxy_mode:$saved_tls != "$checked_ingress" ]]; then certificate_settings; fi

if (( ${#packages[@]} )); then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove --no-install-recommends "${packages[@]}"
fi
if [[ -n $bundle ]]; then
  install -m 0600 -- "$bundle" "$work/$asset"
else
  download "https://github.com/cupnap/taskcup/releases/download/v$version/$asset" "$work/$asset"
fi
bundle=$work/$asset
verify "$bundle"
if (( need_engine || need_compose )); then
  indexes=$(apt-get --print-uris update) || die 'Check the existing APT source configuration before installing Docker packages.'
  if [[ $indexes != *"https://download.docker.com/linux/$ID/dists/$VERSION_CODENAME/"* ]]; then
    key=/etc/apt/keyrings/taskcup-docker.asc
    preference=/etc/apt/preferences.d/taskcup-docker
    source_list=/etc/apt/sources.list.d/taskcup-docker.list
    for path in "$key" "$preference" "$source_list"; do
      [[ ! -e $path && ! -L $path ]] || die "The Docker APT file $path already exists. Review the existing source before retrying."
    done
    download "https://download.docker.com/linux/$ID/gpg" "$work/docker.asc"
    mkdir -m 0700 "$work/gnupg"
    fingerprint=$(gpg --no-options --homedir "$work/gnupg" --batch --with-colons --show-keys "$work/docker.asc" |
      awk -F: '$1 == "pub" {primary=1} $1 == "fpr" && primary {print $10; primary=0}') ||
      die 'Could not verify the Docker APT signing key.'
    [[ $fingerprint == 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 ]] ||
      die 'Unexpected fingerprint for the Docker APT signing key.'
    install -d -m 0755 /etc/apt/keyrings
    apt_added=("$source_list" "$preference" "$key")
    install -m 0644 "$work/docker.asc" "$key"
    cat > "$work/docker.pref" <<'APT'
Package: docker-ce docker-ce-cli containerd.io docker-compose-plugin
Pin: origin download.docker.com
Pin-Priority: 500

Package: *
Pin: origin download.docker.com
Pin-Priority: -1
APT
    install -m 0644 "$work/docker.pref" "$preference"
    printf 'deb [arch=%s signed-by=%s] https://download.docker.com/linux/%s %s stable\n' \
      "$(dpkg --print-architecture)" "$key" "$ID" "$VERSION_CODENAME" > "$work/docker.list"
    install -m 0644 "$work/docker.list" "$source_list"
  fi
  apt-get -o APT::Update::Error-Mode=any update || die 'Could not refresh the Docker APT repository.'
  docker_packages=(docker-compose-plugin)
  if (( need_engine )); then docker_packages+=(docker-ce docker-ce-cli containerd.io); fi
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove --no-install-recommends "${docker_packages[@]}"
  apt_added=()
fi
if (( need_engine )) && [[ -d /run/systemd/system ]] && systemctl cat docker.service >/dev/null 2>&1; then
  systemctl enable --now docker.service
fi
require_engine
engine_version=$(docker version --format '{{.Server.Version}}')
require_secure_proxy_engine "$engine_version"
compose_available || die 'Docker Compose 2.24 or newer is required.'

install -d -m 0755 "$TC_ROOT"
printf 'docker\n' > "$TC_ROOT/.backend-new"
mv -Tf -- "$TC_ROOT/.backend-new" "$TC_ROOT/backend"
sync -f "$TC_ROOT"
if [[ ! -d $TC_ROOT/$version ]]; then
  release_stage=$(mktemp -d "$TC_ROOT/.staging.XXXXXXXX")
  tar --no-same-owner --no-same-permissions -xzf "$bundle" -C "$release_stage"
  [[ $(< "$release_stage/version") == "$version" ]] || die 'Unexpected release inside the compose archive.'
  mv -T -- "$release_stage" "$TC_ROOT/$version"
  release_stage=
fi

write_tls_config() {
  case "$tls" in
    internal) printf 'tls internal\n' ;;
    automatic)
      if [[ -n $acme_ca ]]; then
        install -m 0600 -- "$acme_root" "$config_stage/edge/acme-root.crt"
        printf 'tls %s {\n ca %s\n ca_root /run/taskcup/tls/acme-root.crt\n}\n' "$email" "$acme_ca"
      else
        printf 'tls %s\n' "$email"
      fi ;;
    file)
      LC_ALL=C openssl x509 -in "$certificate" -noout -checkhost "$domain" |
        grep -Fq 'does match certificate' || die 'The certificate does not cover the configured hostname.'
      openssl x509 -in "$certificate" -noout -checkend 0 >/dev/null || die 'The certificate has expired.'
      cmp -s <(openssl x509 -in "$certificate" -noout -pubkey) \
        <(openssl pkey -in "$private_key" -passin pass: -pubout) || die 'The certificate and private key do not match.'
      install -m 0600 -- "$certificate" "$config_stage/edge/cert.pem"
      install -m 0600 -- "$private_key" "$config_stage/edge/key.pem"
      printf 'tls /run/taskcup/tls/cert.pem /run/taskcup/tls/key.pem\n' ;;
  esac > "$config_stage/edge/tls.caddy"
  sed -i '/^TASKCUP_TLS_MODE=/d' "$config_stage/install.env"
  printf 'TASKCUP_TLS_MODE=%s\n' "$tls" >> "$config_stage/install.env"
}
write_ingress_settings() {
  local edge_dir=$config_stage/edge
  sed -i -E '/^TASKCUP_(PROXY_(MODE|PORT|NETWORK|TRUSTED_IP)|CADDY_(SCHEME|SITE_PORT|REDIRECT|TLS))=/d' "$config_stage/edge.env"
  rm -f -- "$edge_dir/compose.proxy.yaml"
  if [[ $proxy_mode != 1 ]]; then
    if [[ -z $saved_tls ]]; then write_tls_config; fi
    return 0
  fi
  {
    printf 'TASKCUP_PROXY_MODE=1\nTASKCUP_PROXY_PORT=%s\n' "$proxy_port"
    printf 'TASKCUP_PROXY_NETWORK=%s\nTASKCUP_PROXY_TRUSTED_IP=%s\n' "$proxy_network" "$proxy_ip"
    printf 'TASKCUP_CADDY_SCHEME=http://\nTASKCUP_CADDY_SITE_PORT=:8080\n'
    printf 'TASKCUP_CADDY_REDIRECT=proxy_redirect\nTASKCUP_CADDY_TLS=proxy_tls\n'
  } >> "$config_stage/edge.env"
  cat > "$edge_dir/compose.proxy.yaml" <<YAML
services:
  edge:
    ports: ['127.0.0.1:$proxy_port:8080']
YAML
  if [[ -n $proxy_network ]]; then
    cat >> "$edge_dir/compose.proxy.yaml" <<YAML
    networks:
      proxy:
        aliases: [taskcup-edge]
networks:
  proxy:
    name: '$proxy_network'
    external: true
YAML
  fi
}

if [[ ! -f $TC_CONFIG/install.env ]]; then
  config_stage=$(mktemp -d "$TC_CONFIG.new.XXXXXXXX")
  mkdir "$config_stage"/{edge,postgres}
  openssl rand -hex 32 > "$config_stage/backup.key"
  openssl rand -hex 32 > "$config_stage/backup-db.password"
  openssl rand -hex 32 > "$config_stage/postgres/postgres.password"
  openssl rand -hex 32 > "$config_stage/postgres/api.password"
  openssl req -x509 -nodes -newkey rsa:3072 -days 3650 -subj /CN=postgres \
    -addext subjectAltName=DNS:postgres -keyout "$config_stage/postgres/server.key" \
    -out "$config_stage/postgres/server.crt" >/dev/null 2>&1
  chmod 0644 "$config_stage/postgres/server.crt"
  {
    printf 'APP_ORIGIN=https://%s\n' "$domain"
    printf 'DATABASE_URL=postgresql://taskcup:%s@postgres:5432/taskcup?sslmode=verify-full&sslrootcert=/run/taskcup/postgres-ca.pem\n' \
      "$(< "$config_stage/postgres/api.password")"
    printf 'TASKCUP_SECRET_ACTIVE_KEY=v1\nTASKCUP_SECRET_KEYS=v1:%s\nTASKCUP_SETUP_CODE=%s\n' \
      "$(openssl rand -base64 32)" "$(openssl rand -hex 32)"
    if (( ! core_only )); then printf 'SECURITY_DETECT_EXTRACT_SOCKET=/run/taskcup-extract/extract.sock\n'; fi
  } > "$config_stage/api.env"
  printf 'SITE_BACKUP_VERIFY_DATABASE_URL=postgresql://postgres:%s@backup-db:5432/postgres\n' \
    "$(< "$config_stage/backup-db.password")" > "$config_stage/backup.env"
  printf 'APP_ORIGIN=https://%s\n' "$domain" > "$config_stage/web.env"
  printf 'TASKCUP_PUBLIC_HOST=%s\n' "$domain" > "$config_stage/edge.env"
  {
    if (( local_images )); then printf 'TASKCUP_IMAGE_PULL=never\n'; else printf 'TASKCUP_IMAGE_PULL=missing\n'; fi
    if (( ! core_only )); then printf 'TASKCUP_SITE_SERVICES=enabled\n'; fi
  } > "$config_stage/install.env"
  write_ingress_settings
  sync -f "$config_stage"
  mv -T -- "$config_stage" "$TC_CONFIG"
  sync -f "$TC_CONFIG"
  config_stage=
elif [[ $proxy_mode != "$saved_proxy_mode" || $proxy_port != "$saved_proxy_port" ||
        $proxy_network != "$saved_proxy_network" || $proxy_ip != "$saved_proxy_ip" ]]; then
  config_stage=$(mktemp -d "$TC_CONFIG.new.XXXXXXXX")
  cp -a -- "$TC_CONFIG/." "$config_stage/"
  write_ingress_settings
  sync -f "$config_stage"
fi
install -d -m 0700 "$TC_DATA"
install -d -m 0700 -o 1000 -g 1000 "$TC_DATA"/{attachments,backups,restore-uploads}
release_dir=$TC_ROOT/$version
printf '%s\n' "$version" > "$TC_ROOT/.staged-new"
mv -Tf -- "$TC_ROOT/.staged-new" "$TC_ROOT/.staged"
for program in taskcup driver; do
  source=$release_dir/$program
  if [[ $program == driver ]]; then source=$release_dir/dispatch; fi
  install -m 0755 "$source" "$TC_ROOT/.$program-new"
  mv -Tf -- "$TC_ROOT/.$program-new" "$TC_ROOT/$program"
done
if [[ ! -L /usr/local/bin/taskcup ]]; then ln -s "$TC_ROOT/taskcup" /usr/local/bin/taskcup; fi
if [[ -d /run/systemd/system ]]; then
  install -m 0644 "$release_dir/taskcup-recover.service" /etc/systemd/system/taskcup-recover.service
  systemctl daemon-reload
  systemctl enable taskcup-recover.service
fi
sync -f "$TC_ROOT"
deploy=(deploy "$version")
if [[ -n $config_stage ]]; then deploy+=("$config_stage"); fi
"$TC_ROOT/taskcup" "${deploy[@]}"
if "$release_dir/driver" setup-required "$version"; then
  code=$(sed -n 's/^TASKCUP_SETUP_CODE=//p' "$TC_CONFIG/api.env")
  if [[ -n $code ]]; then printf 'https://%s/setup#code=%s\n' "$domain" "$code"; fi
fi
if [[ $proxy_mode == 1 ]]; then "$TC_ROOT/taskcup" proxy-config; fi
