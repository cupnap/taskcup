#!/usr/bin/env bash
set -euo pipefail

cli=$(cd -- "$(dirname -- "$0")/../common" && pwd)/taskcup
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export TC_CONFIG=$fixture/etc TC_ROOT=$fixture/opt TC_DATA=$fixture/data
export TC_TEST_UNPRIVILEGED=1
mkdir -p "$TC_CONFIG" "$TC_ROOT" "$TC_DATA/caddy/caddy/pki/authorities/local"
printf 'linux\n' > "$TC_ROOT/backend"
cat > "$TC_CONFIG/caddy.env" <<'ENV'
TASKCUP_PUBLIC_HOST=inside.taskcup.test
TASKCUP_PROXY_MODE=1
TASKCUP_PROXY_PORT=8180
ENV
"$cli" proxy-config nginx > "$fixture/nginx.conf"
grep -Fq 'proxy_pass http://127.0.0.1:8180;' "$fixture/nginx.conf"
# shellcheck disable=SC2016 # This is a literal nginx variable.
grep -Fq 'proxy_set_header X-Forwarded-For $remote_addr;' "$fixture/nginx.conf"
"$cli" proxy-config caddy | grep -F 'reverse_proxy 127.0.0.1:8180' >/dev/null
if "$cli" proxy-config traefik >/dev/null 2>&1; then
  echo 'ingress CLI: Traefik labels were offered without a shared network' >&2
  exit 1
fi
echo 'ingress CLI: host proxy snippets use the configured loopback port and overwrite forwarding headers'

printf 'tls internal\n' > "$TC_CONFIG/tls.caddy"
sed -i '/^TASKCUP_PROXY_MODE=/d' "$TC_CONFIG/caddy.env"
openssl req -x509 -nodes -newkey rsa:2048 -days 1 -subj '/CN=Fixture Root' \
  -keyout "$fixture/private.key" -out "$TC_DATA/caddy/caddy/pki/authorities/local/root.crt" 2>/dev/null
"$cli" ca-cert > "$fixture/export.crt"
cmp "$fixture/export.crt" "$TC_DATA/caddy/caddy/pki/authorities/local/root.crt"
grep -Fxq -- '-----END CERTIFICATE-----' "$fixture/export.crt"
echo 'ingress CLI: internal CA exports exactly the public root certificate'
