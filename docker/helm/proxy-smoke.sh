#!/bin/sh
set -eu

cat > /tmp/taskcup.cfg
haproxy -c -f /tmp/taskcup.cfg
cat > /tmp/fixtures.cfg <<'EOF'
listen fixture_api
  bind 127.0.0.1:3000
  timeout tarpit 1500ms
  http-request return status 503 if { path -m str /api/health/ready }
  http-request tarpit deny_status 429 if { path -m str /api/held }
  http-request return status 200 content-type text/plain lf-string "api:%[req.hdr(X-Forwarded-For)]"
listen fixture_web
  bind 127.0.0.1:8080
  http-request return status 204 if { path -m str /healthz }
  http-request return status 200 content-type text/plain string "web"
EOF
cat /tmp/fixtures.cfg >> /tmp/taskcup.cfg
haproxy -W -db -f /tmp/taskcup.cfg &
proxy_pid=$!
trap 'kill "$proxy_pid"; wait "$proxy_pid" || true' EXIT

request() {
  port=$1
  route=$2
  source=$3
  scheme=$4
  host=${5:-taskcup.example.test}
  method=${6:-GET}
  printf "%s %s HTTP/1.1\r\nHost: %s\r\nX-Forwarded-For: %s\r\nX-Forwarded-Proto: %s\r\nConnection: close\r\n\r\n" \
    "$method" "$route" "$host" "$source" "$scheme" | nc -w 3 127.0.0.1 "$port"
}

for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if request 8082 /healthz '' '' | grep -q '^HTTP/1.1 204'; then break; fi
  sleep 0.1
done

request 8082 /api/projects 203.0.113.14 https | grep -q 'api:203.0.113.14'
request 8082 /socket.io 2001:db8::2 https | grep -q 'api:2001:db8::2'
request 8082 /.well-known/oauth-authorization-server 203.0.113.14 https | grep -q 'api:203.0.113.14'
request 8082 /browse/SHIP-12 203.0.113.14 https | grep -q '^web$'
request 8082 / 203.0.113.14 http | grep -qi '^location: https://taskcup.example.test/'
request 8082 /api/projects '203.0.113.14, 192.0.2.4' https | grep -q '^HTTP/1.1 400'
request 8082 /api/projects client.invalid https | grep -q '^HTTP/1.1 400'
request 8082 /api/projects 203.0.113.14 https attacker.example.test | grep -q '^HTTP/1.1 400'
request 8081 /api/status 203.0.113.14 https | grep -q 'api:203.0.113.14'
request 8081 /api/projects 203.0.113.14 https | grep -q '^HTTP/1.1 403'
printf '%s\n' 'HAProxy preserves the trusted client IP, upgrades HTTP to HTTPS, and isolates admission'

request 8082 /api/health/ready 203.0.113.14 https | grep -q '^HTTP/1.1 503'
request 8083 /api/status 203.0.113.14 https | grep -q 'api:203.0.113.14'
request 8083 /status/ 203.0.113.14 https | grep -q '^web$'
request 8083 /frame-policy.js 203.0.113.14 https | grep -q '^web$'
request 8083 /assets/index-BkV71Mjk.js 203.0.113.14 https | grep -q '^web$'
request 8083 /assets/private.json 203.0.113.14 https | grep -q '^HTTP/1.1 404'
request 8083 /api/projects 203.0.113.14 https | grep -q '^HTTP/1.1 404'
request 8083 /api/status 203.0.113.14 https taskcup.example.test POST | grep -q '^HTTP/1.1 405'
printf '%s\n' 'The unready-Pod listener exposes only public status reads and static application assets'

request 8082 /api/held 203.0.113.14 https > /tmp/held-response &
held_pid=$!
sleep 0.1
request 8083 /api/status 203.0.113.14 https | grep -q 'api:203.0.113.14'
request 8082 /api/projects 203.0.113.14 https | grep -qi '^Retry-After: 1'
wait "$held_pid"
grep -q '^HTTP/1.1 429' /tmp/held-response
printf '%s\n' 'A full API connection slot expires queued work without blocking public status'
