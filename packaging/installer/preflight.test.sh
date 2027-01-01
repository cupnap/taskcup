#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
scratch=$(mktemp -d "${EVIDENCE_DIR:-$HOME}/installer-preflight.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
"$here/build.sh" 1.1.0 "$scratch"

# Only rejected invocations run in this container. There is no Docker socket.
docker run --rm -i --network none -v "$scratch:/release:ro" node:22-bookworm-slim bash -se <<'CONTAINER'
install_flags=(--domain installer.example.test --email ops@example.test --tls internal
  --bundle /release/taskcup-1.1.0-compose.tar.gz)
refuses() {
  local reason=$1
  shift
  if bash /release/install.sh "${install_flags[@]}" "$@" > /run/installer.log 2>&1; then
    echo "installer preflight: expected refusal: $reason" >&2
    exit 1
  fi
  if ! grep -Fq "$reason" /run/installer.log; then
    cat /run/installer.log >&2
    echo "installer preflight: missing refusal: $reason" >&2
    exit 1
  fi
  test ! -e /etc/taskcup
  test ! -e /opt/taskcup/backend
  test ! -e /etc/apt/sources.list.d/taskcup-docker.list
}

refuses 'Docker installation was declined'
echo 'installer preflight: Docker installation declined without changes'
refuses 'Use a separate hostname or subdomain; path prefixes are unsupported.' --domain installer.example.test/tasks
echo 'installer preflight: subpath URLs refused before changes'

node -e 'require("http").createServer().listen(80, "127.0.0.1",
  () => require("fs").writeFileSync("/run/listener.ready", ""))' &
listener=$!
trap 'kill "$listener" 2>/dev/null || true' EXIT
for ((waited = 0; waited < 50; waited++)); do
  if [[ -f /run/listener.ready ]]; then break; fi
  sleep 0.1
done
test -f /run/listener.ready
refuses 'Use --behind-proxy' --install-docker
refuses 'Docker installation was declined' --behind-proxy
kill "$listener"
wait "$listener" || true
trap - EXIT
echo 'installer preflight: busy HTTPS ports refused before Docker installation'

rm -f /run/listener.ready
node -e 'require("http").createServer().listen(18080, "127.0.0.1",
  () => require("fs").writeFileSync("/run/listener.ready", ""))' &
listener=$!
trap 'kill "$listener" 2>/dev/null || true' EXIT
for ((waited = 0; waited < 50; waited++)); do
  if [[ -f /run/listener.ready ]]; then break; fi
  sleep 0.1
done
test -f /run/listener.ready
refuses 'Taskcup HTTP port 18080 is already in use' --behind-proxy --proxy-port 18080 --install-docker
kill "$listener"
wait "$listener" || true
trap - EXIT
echo 'installer preflight: busy proxy HTTP port refused before Docker installation'

mkdir /var/lib/taskcup
printf 'unrelated data\n' > /var/lib/taskcup/foreign
refuses '/var/lib/taskcup belongs to a different installation'
grep -Fxq 'unrelated data' /var/lib/taskcup/foreign
echo 'installer preflight: pre-existing unrelated data refused and preserved'
rm -r /var/lib/taskcup

cat > /usr/local/bin/docker <<'MOCK'
#!/usr/bin/env bash
case "$*" in
  'context inspect '*) echo unix:///var/run/docker.sock ;;
  'info --format '*) echo '[]' ;;
  info) ;;
  'compose version --short') echo 2.24.0 ;;
  'version --format '*) echo "${FIXTURE_ENGINE_VERSION:-28.0.0}" ;;
  'ps -q --filter '*|'ps -aq --filter '*|'network ls -q --filter '*|'volume ls -q --filter '*) ;;
  'volume inspect --format '*' taskcup_database') [[ ${FOREIGN_VOLUME:-0} == 1 ]] || exit 1; echo '/' ;;
  'network inspect --format '*' taskcup_backend') [[ ${FOREIGN_NETWORK:-0} == 1 ]] || exit 1; echo '/' ;;
  'container inspect --format '*' taskcup-edge-1') [[ ${FOREIGN_CONTAINER:-0} == 1 ]] || exit 1; echo '/' ;;
  'network inspect --format '*' proxy-network') printf 'proxy-network bridge local \n172.21.15.0/24 172.21.15.1\n' ;;
  'ps -q') echo foreign-container ;;
  'container inspect --format '*' foreign-container') printf 'foreign-container 8080/tcp 443\nforeign-container 8080/tcp 18080\n' ;;
  *) exit 2 ;;
esac
MOCK
chmod +x /usr/local/bin/docker
FOREIGN_VOLUME=1 refuses 'Docker volume taskcup_database belongs to a different installation'
FOREIGN_NETWORK=1 refuses 'Docker network taskcup_backend belongs to a different installation'
FOREIGN_CONTAINER=1 refuses 'Docker container taskcup-edge-1 belongs to a different installation'
echo 'installer preflight: occupied Docker resource names refused before changes'
refuses 'TCP port 80 or 443 is already published by Docker'
echo 'installer preflight: Docker-published HTTPS ports refused without a listening socket'
refuses 'Taskcup HTTP port 18080 is already published by Docker' --behind-proxy --proxy-port 18080
echo 'installer preflight: Docker-published proxy port refused without a listening socket'
refuses 'Set --proxy-trusted-ip to the fixed IPv4 address' --behind-proxy --proxy-network proxy-network
refuses 'Docker network absent does not exist' --behind-proxy --proxy-network absent --proxy-trusted-ip 172.21.15.10
refuses 'The fixed proxy IPv4 address must belong to the Docker bridge' --behind-proxy --proxy-network proxy-network --proxy-trusted-ip 172.21.15.1
refuses 'The fixed proxy IPv4 address must belong to the Docker bridge' --behind-proxy --proxy-network proxy-network --proxy-trusted-ip 172.21.16.10
echo 'installer preflight: shared Docker network and fixed proxy address checked before changes'
FIXTURE_ENGINE_VERSION=27.5.1 refuses 'Behind a proxy requires Docker Engine 28 or newer' --behind-proxy
echo 'installer preflight: Docker Engine without loopback port isolation refused before changes'
FIXTURE_ENGINE_VERSION=24.0.9 refuses 'Taskcup requires Docker Engine 25 or newer'
echo 'installer preflight: Docker Engine without start_interval support refused before changes'

# Simulate a daemon with the official repository configured but no Compose plugin.
sed -i 's/echo 2\.24\.0/exit 1/' /usr/local/bin/docker
mkdir -p /run/systemd/system
cat > /usr/local/bin/apt-get <<'MOCK'
#!/usr/bin/env bash
case "$*" in
  '--print-uris update')
    if [[ ${EXISTING_DOCKER_SOURCE:-0} == 1 ]]; then
      origin=$(awk '/^Pin: origin / {print $3; exit}' /release/install.sh)
      test -n "$origin" || exit 1
      printf "'https://%s/linux/debian/dists/bookworm/stable/binary-amd64/Packages.xz'\n" "$origin"
    fi ;;
  *update)
    if [[ ${EXISTING_DOCKER_SOURCE:-0} == 1 && -e /etc/apt/sources.list.d/taskcup-docker.list ]]; then
      echo 'Conflicting values set for option Signed-By' >&2
      exit 1
    fi
    if [[ ${FAILED_APT_UPDATE:-0} == 1 ]]; then
      preference=/etc/apt/preferences.d/taskcup-docker
      if grep -Fqx 'Package: docker-ce docker-ce-cli containerd.io docker-compose-plugin' "$preference" &&
         grep -Fqx 'Pin-Priority: -1' "$preference"; then touch /run/docker.pin; fi
      exit 1
    fi ;;
  *'install '*docker-compose-plugin*) touch /run/compose.install ;;
  *) exit 2 ;;
esac
MOCK
cat > /usr/local/bin/dpkg-query <<'MOCK'
#!/bin/sh
echo installed
MOCK
cat > /usr/local/bin/curl <<'MOCK'
#!/usr/bin/env bash
printf 'Docker key fixture\n' > "${*: -1}"
MOCK
cat > /usr/local/bin/gpg <<'MOCK'
#!/bin/sh
echo 'pub:::::::::'
echo "fpr:::::::::${DOCKER_KEY_FINGERPRINT:-9DC858229FC7DD38854AE2D88D81803C0EBFCD88}:"
MOCK
cat > /usr/local/bin/systemctl <<'MOCK'
#!/bin/sh
if [ "$1" = enable ]; then touch /run/docker.enable; fi
MOCK
chmod +x /usr/local/bin/{apt-get,dpkg-query,curl,gpg,systemctl}
EXISTING_DOCKER_SOURCE=1 refuses 'Docker Compose 2.24 or newer is required' \
  --behind-proxy --proxy-port 18082 --install-docker
test -f /run/compose.install
test ! -e /run/docker.enable
echo 'installer preflight: Compose setup reuses an existing APT source and keeps Docker boot policy'
FAILED_APT_UPDATE=1 refuses 'Could not refresh the Docker APT repository' \
  --behind-proxy --proxy-port 18082 --install-docker
test -f /run/docker.pin
test ! -e /etc/apt/preferences.d/taskcup-docker
test ! -e /etc/apt/keyrings/taskcup-docker.asc
apt-get update
echo 'installer preflight: failed Docker APT setup removes its own source, key and preference'
DOCKER_KEY_FINGERPRINT=wrong refuses 'Unexpected fingerprint for the Docker APT signing key' \
  --behind-proxy --proxy-port 18082 --install-docker
echo 'installer preflight: foreign Docker APT signing key rejected before configuring the source'
CONTAINER
