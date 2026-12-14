#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd)
config=${TASKCUP_TEST_CADDYFILE:-$root/common/Caddyfile}
[[ -f $config ]] || { echo 'edge: shared Caddyfile is missing' >&2; exit 1; }
fixture=$(mktemp -d "${EVIDENCE_DIR:-${TMPDIR:-$HOME}}/edge.XXXXXXXX")
project=taskcup-edge-$BASHPID
cleanup() {
  local result=$?
  if ((result)); then docker compose -p "$project" -f "$fixture/compose.yaml" logs --no-color >&2 || true; fi
  docker compose -p "$project" -f "$fixture/compose.yaml" down -v --remove-orphans >&2
  rm -r -- "$fixture"
}
trap cleanup EXIT
export TASKCUP_TEST_PACKAGING=$root TASKCUP_TEST_EDGE_FIXTURE=$fixture TASKCUP_TEST_CADDYFILE=$config
openssl req -x509 -nodes -newkey rsa:2048 -days 2 -subj /CN=edge.taskcup.test -addext subjectAltName=DNS:edge.taskcup.test \
  -keyout "$fixture/key.pem" -out "$fixture/cert.pem" >/dev/null 2>&1
printf 'tls /fixture/cert.pem /fixture/key.pem\n' > "$fixture/tls.caddy"
cat > "$fixture/compose.yaml" <<'YAML'
services:
  mock:
    image: node:22-bookworm-slim
    command: [node, /test/edge.mjs, mock]
    environment:
      TASKCUP_TEST_CHUNK_DELAY: ${TASKCUP_TEST_CHUNK_DELAY:-}
    volumes:
      - ${TASKCUP_TEST_PACKAGING}/tests:/test:ro
      - ${TASKCUP_TEST_EDGE_FIXTURE}:/fixture:ro
    networks:
      default:
        aliases: [mock.taskcup.test]
  edge:
    image: ${TASKCUP_TEST_CADDY_IMAGE:-caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0}
    environment:
      TASKCUP_PUBLIC_HOST: edge.taskcup.test
      TASKCUP_CADDY_TLS: /fixture/tls.caddy
      TASKCUP_API_UPSTREAM: mock.taskcup.test:3000
      TASKCUP_WEB_UPSTREAM: mock.taskcup.test:8080
      TASKCUP_ADMISSION_BIND: 0.0.0.0
      TASKCUP_ADMISSION_TRUSTED_IP: private_ranges
      TASKCUP_EDGE_QUEUE_TIMEOUT: 300ms
      TASKCUP_EDGE_TUNNEL_TIMEOUT: ${TASKCUP_TEST_TUNNEL_TIMEOUT:-1500ms}
      TASKCUP_EDGE_HTTP_TIMEOUT: ${TASKCUP_TEST_HTTP_TIMEOUT:-120s}
      TASKCUP_EDGE_IO_TIMEOUT: ${TASKCUP_TEST_IO_TIMEOUT:-120s}
      TASKCUP_API_CONNECTIONS_PER_REPLICA: "${TASKCUP_TEST_API_LIMIT:-1}"
      TASKCUP_WS_CONNECTIONS_PER_REPLICA: "1"
    volumes:
      - ${TASKCUP_TEST_CADDYFILE}:/etc/caddy/Caddyfile:ro
      - ${TASKCUP_TEST_EDGE_FIXTURE}:/fixture:ro
    networks:
      default:
        aliases: [edge.taskcup.test]
YAML
compose() { docker compose -p "$project" -f "$fixture/compose.yaml" "$@"; }
compose up -d
test "$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$(compose ps -q edge)")" = '{}'
compose exec -T mock node --use-openssl-ca /test/edge.mjs "${1:-check}"
