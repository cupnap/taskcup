#!/usr/bin/env bash
set -euo pipefail

packaging=$(cd -- "$(dirname -- "$0")/.." && pwd)
fixture=$(mktemp -d "${EVIDENCE_DIR:-$HOME}/taskcup-proxy-edge.XXXXXXXX")
project=taskcup-proxy-edge-$BASHPID
compose() { docker compose -p "$project" -f "$fixture/compose.yaml" "$@"; }
owned_images=()
cleanup() {
  local result=$?
  if ((result)) && [[ -f $fixture/compose.yaml ]]; then compose logs --no-color --tail 8 >&2 || true; fi
  if [[ -f $fixture/compose.yaml ]]; then compose down -v --remove-orphans >&2 || result=1; fi
  if (( ${#owned_images[@]} )); then docker image rm "${owned_images[@]}" >&2 || result=1; fi
  rm -rf -- "$fixture"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for image in caddy:2.11.7-alpine nginx:1.28-alpine traefik:v3.6 node:22-bookworm-slim; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    docker pull "$image"
    owned_images+=("$image")
  fi
done
export TASKCUP_TEST_PROXY_FIXTURE=$fixture TASKCUP_TEST_PACKAGING=$packaging
export TASKCUP_TEST_CADDYFILE=${TASKCUP_TEST_CADDYFILE:-$packaging/common/Caddyfile}
mkdir -p "$fixture/opt" "$fixture/etc"
printf 'docker\n' > "$fixture/opt/backend"
cat > "$fixture/etc/edge.env" <<'ENV'
TASKCUP_PUBLIC_HOST=edge.taskcup.test
TASKCUP_PROXY_MODE=1
TASKCUP_PROXY_PORT=8080
TASKCUP_PROXY_NETWORK=fixture
ENV
config() {
  TC_ROOT=$fixture/opt TC_CONFIG=$fixture/etc TC_TEST_UNPRIVILEGED=1 "$packaging/common/taskcup" proxy-config "$@"
}
openssl req -x509 -nodes -newkey rsa:2048 -days 1 -subj '/CN=*.taskcup.test' \
  -addext 'subjectAltName=DNS:*.taskcup.test' -keyout "$fixture/key.pem" -out "$fixture/cert.pem" 2>/dev/null
config nginx docker > "$fixture/nginx.snippet"
{
  sed '/^location /,$d' "$fixture/nginx.snippet"
  cat <<'NGINX'
server {
    listen 443 ssl;
    server_name nginx.taskcup.test;
    ssl_certificate /fixture/cert.pem;
    ssl_certificate_key /fixture/key.pem;
NGINX
  sed -n '/^location /,$p' "$fixture/nginx.snippet"
  cat <<'NGINX'
}
server {
    listen 443 ssl;
    server_name nginx-foreign.taskcup.test;
    ssl_certificate /fixture/cert.pem;
    ssl_certificate_key /fixture/key.pem;
    return 200 "foreign site";
}
NGINX
} > "$fixture/nginx.conf"
config caddy docker | sed '1s/^edge/caddy/; 1a\    tls /fixture/cert.pem /fixture/key.pem' > "$fixture/proxy.caddy"
cat >> "$fixture/proxy.caddy" <<'CADDY'
caddy-foreign.taskcup.test {
    tls /fixture/cert.pem /fixture/key.pem
    respond "foreign site"
}
CADDY
config traefik > "$fixture/traefik-labels.yaml"
# shellcheck disable=SC2016 # Traefik's rule syntax uses literal backticks.
grep -Fq 'traefik.http.routers.taskcup-edge-taskcup-test.rule: "Host(`edge.taskcup.test`)"' "$fixture/traefik-labels.yaml"
cat > "$fixture/traefik.yaml" <<'YAML'
http:
  routers:
    taskcup:
      rule: Host(`traefik.taskcup.test`)
      service: taskcup
      middlewares: [canonical]
      tls: {}
    foreign:
      rule: Host(`traefik-foreign.taskcup.test`)
      service: foreign
      middlewares: [foreign-path]
      tls: {}
  middlewares:
    canonical:
      headers:
        customRequestHeaders: {Host: edge.taskcup.test}
    foreign-path:
      replacePath: {path: /fixture/foreign}
  services:
    taskcup:
      loadBalancer:
        servers: [{url: 'http://taskcup-edge:8080'}]
    foreign:
      loadBalancer:
        servers: [{url: 'http://mock.taskcup.test:8080'}]
tls:
  certificates: [{certFile: /fixture/cert.pem, keyFile: /fixture/key.pem}]
YAML
cat > "$fixture/compose.yaml" <<'YAML'
services:
  mock:
    image: node:22-bookworm-slim
    init: true
    command: [node, /test/edge.mjs, mock]
    volumes:
      - ${TASKCUP_TEST_PACKAGING}/tests:/test:ro
      - ${TASKCUP_TEST_PROXY_FIXTURE}:/fixture:ro
    networks:
      back:
        aliases: [mock.taskcup.test]
      front:
        ipv4_address: 10.232.49.20
        aliases: [mock.taskcup.test]
  edge:
    image: caddy:2.11.7-alpine
    init: true
    environment:
      TASKCUP_PUBLIC_HOST: edge.taskcup.test
      TASKCUP_CADDY_SCHEME: http://
      TASKCUP_CADDY_SITE_PORT: ':8080'
      TASKCUP_CADDY_REDIRECT: proxy_redirect
      TASKCUP_CADDY_TLS: proxy_tls
      TASKCUP_CADDY_TRUSTED_PROXIES: '10.232.49.11 10.232.49.12 10.232.49.13'
      TASKCUP_API_UPSTREAM: mock.taskcup.test:3000
      TASKCUP_WEB_UPSTREAM: mock.taskcup.test:8080
      TASKCUP_EDGE_QUEUE_TIMEOUT: 300ms
    volumes:
      - ${TASKCUP_TEST_CADDYFILE}:/etc/caddy/Caddyfile:ro
    networks:
      back:
      front:
        aliases: [taskcup-edge, edge.taskcup.test]
  nginx:
    image: nginx:1.28-alpine
    init: true
    volumes:
      - ${TASKCUP_TEST_PROXY_FIXTURE}:/fixture:ro
      - ${TASKCUP_TEST_PROXY_FIXTURE}/nginx.conf:/etc/nginx/conf.d/default.conf:ro
    networks:
      front:
        ipv4_address: 10.232.49.11
        aliases: [nginx.taskcup.test, nginx-foreign.taskcup.test]
  caddy:
    image: caddy:2.11.7-alpine
    init: true
    command: [caddy, run, --config, /fixture/proxy.caddy, --adapter, caddyfile]
    volumes:
      - ${TASKCUP_TEST_PROXY_FIXTURE}:/fixture:ro
    networks:
      front:
        ipv4_address: 10.232.49.12
        aliases: [caddy.taskcup.test, caddy-foreign.taskcup.test]
  traefik:
    image: traefik:v3.6
    init: true
    command: [--entrypoints.websecure.address=:443, --providers.file.filename=/fixture/traefik.yaml]
    volumes:
      - ${TASKCUP_TEST_PROXY_FIXTURE}:/fixture:ro
    networks:
      front:
        ipv4_address: 10.232.49.13
        aliases: [traefik.taskcup.test, traefik-foreign.taskcup.test]
networks:
  front:
    ipam:
      config: [{subnet: 10.232.49.0/24}]
  back: {internal: true}
YAML
compose up -d mock nginx caddy traefik
probe() { compose exec -T mock node --use-openssl-ca /test/edge.mjs "$@"; }
probe foreign
compose up -d edge
probe proxy
compose stop edge
probe foreign
