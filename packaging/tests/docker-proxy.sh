# shellcheck shell=bash
# shellcheck disable=SC2154,SC2317,SC2016 # Harness supplies guest transports and invokes callbacks.

exercise_container_proxies() (
  local network=$system-shared proxy=$system-proxy neighbor=$system-neighbor
  local address=10.232.47.10 port=8443 keys visitor kind bypass_response
  local -a expose=(--init --network "$network" --ip "$address" -p "$port:443"
    --mount 'type=bind,source=/fixture/pki,target=/pki,readonly'
    --mount 'type=bind,source=/fixture/proxies,target=/proxies,readonly')

  container_cleanup() {
    local result=$?
    if (( result )); then
      inside docker logs --tail 25 "$proxy" >&2 2>&1 || true
      inside docker network disconnect "$network" taskcup-edge-1 >/dev/null 2>&1 || true
    fi
    inside docker rm -fv "$proxy" "$neighbor" >/dev/null 2>&1 || result=1
    inside docker network rm "$network" >/dev/null 2>&1 || result=1
    inside rm -f /etc/taskcup/edge/proxy-labels.yaml || result=1
    exit "$result"
  }
  trap container_cleanup EXIT

  connect_edge() {
    if ! run_installer /run/taskcup-docker-proxy.log taskcup upgrade "${upgrade_next[@]}" --behind-proxy "$@"; then
      redacted_log /run/taskcup-docker-proxy.log
      return 1
    fi
    inside docker exec taskcup-postgres-1 taskcup-postgres-health ||
      fail 'PostgreSQL lost its application login after changing proxy settings'
    check_foreign
  }
  foreign_route() {
    [[ $(inside curl -fsS --noproxy '*' -m 3 -H 'Host: foreign.example.test' "http://$address") == 'foreign site' ]]
  }
  edge_ready_through_container() {
    inside curl -fsS --noproxy '*' -m 3 --cacert /fixture/pki/site.crt \
      --resolve "$domain:$port:127.0.0.1" "https://$domain:$port/api/health/ready" >/dev/null
  }
  assert_topology() {
    local members
    members=$(inside docker network inspect --format '{{range .Containers}}{{println .Name}}{{end}}' "$network" | sed '/^$/d' | sort)
    [[ $members == "$(printf '%s\n' taskcup-edge-1 "$proxy" "$neighbor" | sort)" ]]
    if inside docker exec "$neighbor" wget -T 2 -qO- http://taskcup-edge:8081/api/status; then
      fail 'admission is reachable from a container on the shared Docker bridge'
    fi
  }
  bypass_blocked() {
    bypass_response=$(inside docker exec "$neighbor" wget -T 2 -S -O /dev/null --header "Host: $domain" \
      --header "X-Forwarded-For: $visitor" http://taskcup-edge:8080/api/status 2>&1) || true
    [[ $bypass_response == *'HTTP/1.1 403 Forbidden'* ]]
  }
  check_503() {
    inside docker stop taskcup-api-1 >/dev/null
    inside bash -ec '
      host=$1 port=$2
      response=$(curl -sS --noproxy "*" -m 15 --cacert /fixture/pki/site.crt \
        --resolve "$host:$port:127.0.0.1" -i "https://$host:$port/api/projects")
      grep -Eq "^HTTP/[^ ]+ 503" <<< "$response"
      grep -Eqi "^retry-after: 1" <<< "$response"
      grep -Eqi "^cache-control: no-store" <<< "$response"
      grep -Fq "$3" <<< "$response"
    ' -- "$domain" "$port" '"code":"SERVICE_UNAVAILABLE"'
    inside docker start taskcup-api-1 >/dev/null
  }

  keys=$(fingerprint)
  mkdir "$case_dir/proxies"
  cat > "$case_dir/proxies/neighbor.caddy" <<'CADDY'
:8080 {
    respond "foreign site"
}
CADDY
  cat > "$case_dir/proxies/traefik.yaml" <<'YAML'
http:
  routers:
    foreign:
      rule: Host(`foreign.example.test`)
      entryPoints: [web]
      service: foreign
  services:
    foreign:
      loadBalancer:
        servers: [{url: 'http://neighbor.taskcup.test:8080'}]
tls:
  certificates: [{certFile: /pki/site.crt, keyFile: /pki/site.key}]
YAML
  upload "$case_dir" proxies
  inside docker network create --subnet 10.232.47.0/24 "$network" >/dev/null
  inside docker run -d --name "$neighbor" --init --network "$network" --network-alias neighbor.taskcup.test \
    --mount type=bind,source=/fixture/proxies,target=/proxies,readonly "$caddy_image" \
    caddy run --config /proxies/neighbor.caddy --adapter caddyfile >/dev/null

  connect_edge --proxy-network "$network" --proxy-trusted-ip "$address"
  inside taskcup proxy-config caddy docker | sed '1a\    log\n    tls /pki/site.crt /pki/site.key' > "$case_dir/proxies/front.caddy"
  cat >> "$case_dir/proxies/front.caddy" <<'CADDY'
http://foreign.example.test {
    reverse_proxy neighbor.taskcup.test:8080
}
CADDY
  upload "$case_dir" proxies/front.caddy
  inside docker run -d --name "$proxy" "${expose[@]}" "$caddy_image" \
    caddy run --config /proxies/front.caddy --adapter caddyfile >/dev/null
  bounded 30 foreign_route
  connect_edge --proxy-network none
  bounded 15 foreign_route
  connect_edge --proxy-network "$network" --proxy-trusted-ip "$address"

  for kind in Caddy Traefik; do
    if [[ $kind == Traefik ]]; then
      inside docker rm -fv "$proxy" >/dev/null
      inside sh -ec 'umask 077; taskcup proxy-config traefik > /etc/taskcup/edge/proxy-labels.yaml'
      inside docker run -d --name "$proxy" "${expose[@]}" \
        --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly "$traefik_image" \
        --entrypoints.web.address=:80 --entrypoints.websecure.address=:443 \
        --accesslog=true --accesslog.format=json \
        --providers.docker=true --providers.docker.exposedbydefault=false \
        --providers.file.filename=/proxies/traefik.yaml >/dev/null
      bounded 30 foreign_route
      connect_edge --proxy-network none
      bounded 15 foreign_route
      connect_edge --proxy-network "$network" --proxy-trusted-ip "$address"
    fi

    bounded 45 edge_ready_through_container
    assert_topology
    TASKCUP_TEST_PROXY_PORT=$port peek allowed
    visitor=$(inside docker logs "$proxy" 2>&1 |
      sed -nE 's/.*"(remote_ip|ClientHost)":"([0-9.]+)".*/\2/p' | tail -n 1)
    [[ $visitor =~ ^[0-9.]+$ ]]
    sql -c "UPDATE policy_settings SET ip_allowlist=ARRAY['$visitor/32'],version=version+1"
    if ! bounded 15 bypass_blocked; then
      printf 'system: the %s policy did not block the direct shared-network probe\n%s\n' "$kind" "$bypass_response" >&2
      return 1
    fi
    TASKCUP_TEST_PROXY_PORT=$port peek allowed
    sql -c "UPDATE policy_settings SET ip_allowlist=ARRAY['192.0.2.44/32'],version=version+1"
    TASKCUP_TEST_PROXY_PORT=$port peek denied
    sql -c "UPDATE policy_settings SET ip_allowlist='{}',version=version+1"
    TASKCUP_TEST_PROXY_PORT=$port peek proxy-app
    check_503
    bounded 30 edge_ready_through_container
    bounded 15 foreign_route
    echo "system: Docker $kind preserved the visitor IP, private admission, WebSocket, maximum attachment and 503; foreign site remained available"

    inside taskcup uninstall
    bounded 15 foreign_route
    check_foreign
    if edge_ready_through_container 2>/dev/null; then
      fail "Taskcup still answers through $kind after uninstall"
    fi
    connect_edge --proxy-network "$network" --proxy-trusted-ip "$address"
    bounded 30 edge_ready_through_container
    bounded 15 foreign_route
    TASKCUP_TEST_PROXY_PORT=$port peek verify
    [[ $(fingerprint) == "$keys" ]]
    echo "system: Docker $kind kept the foreign site available through uninstall and reinstall; Taskcup data and keys survived"
  done

  connect_edge --proxy-network none
  bounded 15 foreign_route
  peek verify
  [[ $(fingerprint) == "$keys" ]]
)
