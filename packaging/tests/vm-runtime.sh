# The system checks use these transports for the same guest commands and client probes.
# shellcheck shell=bash
# shellcheck disable=SC2154 # Runtime inputs come from system.sh.

inside() {
  if (( direct )); then
    sudo -n -- "$@"
  else
    local remote
    printf -v remote '%q ' sudo -n -- "$@"
    docker exec -i "$system" ssh -F /dev/null -p 2222 -i /vm/ssh -o IdentityAgent=none \
      -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
      -o UserKnownHostsFile=/vm/known_hosts -o ConnectTimeout=5 -o LogLevel=ERROR \
      runner@127.0.0.1 "$remote"
  fi
}

vm_slot() {
  exec 8>"$cache/slot-1.lock"
  exec 9>"$cache/slot-2.lock"
  until flock -n 8 || flock -n 9; do sleep 2; done
}

start_vm() {
  local base=$1
  vm_slot
  ssh-keygen -q -t ed25519 -N '' -C taskcup-test-fixture -f "$case_dir/ssh"
  cat > "$case_dir/user-data" <<CLOUD
#cloud-config
users:
  - name: runner
    shell: /bin/bash
    sudo: ["ALL=(ALL) NOPASSWD:ALL"]
    lock_passwd: true
    ssh_authorized_keys:
      - $(<"$case_dir/ssh.pub")
ssh_pwauth: false
disable_root: true
package_update: false
package_upgrade: false
CLOUD
  printf 'instance-id: %s\nlocal-hostname: taskcup-fixture\n' "$system" > "$case_dir/meta-data"
  local -a mounts=(
    --mount "type=bind,source=$cache,target=/base,readonly"
    --mount "type=bind,source=$case_dir,target=/vm"
  )
  local -a limits=()
  if [[ -n ${CPUQ_JOB:-} ]]; then limits=(--cpuset-cpus "$CPUQ_JOB"); fi
  docker run --rm "${mounts[@]}" --entrypoint bash "$qemu_image" -ec '
    qemu-img create -f qcow2 -F qcow2 -b "/base/$1" /vm/disk.qcow2 20G
    cloud-localds /vm/seed.img /vm/user-data /vm/meta-data
  ' -- "$base"
  docker run -d --name "$system" --device /dev/kvm "${limits[@]}" "${mounts[@]}" "$qemu_image" \
    -accel kvm -cpu host -smp 2 -m 4096 -nographic -monitor none \
    -drive file=/vm/disk.qcow2,if=virtio,format=qcow2 \
    -drive file=/vm/seed.img,if=virtio,format=raw,readonly=on \
    -netdev 'user,id=guest,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:80-:80,hostfwd=tcp:127.0.0.1:443-:443,hostfwd=tcp:127.0.0.1:8081-:8081,hostfwd=tcp:127.0.0.1:8443-:8443' \
    -device virtio-net-pci,netdev=guest >/dev/null
  [[ $(docker inspect --format '{{.HostConfig.Privileged}} {{json .HostConfig.PortBindings}}' "$system") == 'false {}' ]]
  bounded 90 inside true 2>/dev/null || fail "KVM guest did not start"
  inside timeout 180 cloud-init status --wait
  probe_network="container:$system"
  probe_address=127.0.0.1
  acme_address=10.0.2.2
}

start_direct() {
  [[ ! -e /fixture && ! -L /fixture ]] || fail 'The disposable runner already has /fixture.'
  inside install -d -m 0700 /fixture
  direct_fixture=1
  probe_network=host
  probe_address=$(hostname -I | awk '{print $1}')
  acme_address=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
  [[ -n $probe_address && -n $acme_address ]] || fail 'The disposable runner must have a reachable IPv4 address and Docker bridge.'
}

upload() {
  local source=$1
  shift
  tar -C "$source" -cf - -- "$@" | inside tar -xf - -C /fixture
}

init_ready() { inside systemctl is-active --quiet multi-user.target; }

rebooted() {
  local boot_id
  boot_id=$(inside cat /proc/sys/kernel/random/boot_id) || return 1
  [[ $boot_id != "$1" ]] && init_ready
}

reboot_guest() {
  if (( direct )); then
    echo 'system: reboot check requires a KVM guest; the disposable runner would terminate its job'
    return
  fi
  local boot_id result=0
  boot_id=$(inside cat /proc/sys/kernel/random/boot_id)
  inside systemctl reboot || result=$?
  (( result == 0 || result == 255 ))
  bounded 90 rebooted "$boot_id" 2>/dev/null
  peek verify
  echo 'system: guest boot ID changed and Taskcup restarted with data intact'
}

client() {
  docker run --rm -i --name "$system-client" --network "$probe_network" \
    --user "$(id -u):$(id -g)" \
    --mount "type=bind,source=$case_dir/hosts,target=/etc/hosts,readonly" \
    --mount "type=bind,source=$case_dir/state,target=/state" \
    --mount "type=bind,source=$root/packaging/tests/system-probe.mjs,target=/probe.mjs,readonly" \
    -e NODE_EXTRA_CA_CERTS=/state/root.crt -e "TASKCUP_TEST_PROXY_PORT=${TASKCUP_TEST_PROXY_PORT:-}" \
    -e "TASKCUP_TEST_DOMAIN=$domain" "$client_image" node "$@"
}

case_cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if ((result)); then
    if [[ $backend == linux ]]; then
      inside journalctl --no-pager -n 80 -u taskcup-api.service -u taskcup-extract.service \
        -u taskcup-backup.service -u 'taskcup-postgres@*.service' \
        2>/dev/null | sed -E 's#(/setup\#code=)[A-Za-z0-9_-]+#\1<redacted>#g' >&2 || true
    fi
    if [[ $tls == automatic ]]; then docker logs --tail 60 "$system-pebble" >&2 2>&1 || true; fi
    if (( !direct )); then docker logs --tail 50 "$system" >&2 2>&1 || true; fi
  fi
  if (( direct && direct_fixture )); then
    if [[ $tls == proxy ]]; then
      inside systemctl stop taskcup-fixture-neighbor-watch.service >/dev/null 2>&1 || true
      inside systemctl disable --now taskcup-fixture-nginx.service >/dev/null 2>&1 || true
      inside rm -f /etc/systemd/system/taskcup-fixture-nginx.service
    fi
    if inside test -x /usr/local/bin/taskcup; then
      inside timeout 90 taskcup uninstall --purge >&2 || result=1
    fi
    if [[ $backend == installer ]]; then inside docker rm -fv foreign-caddy foreign-postgres >/dev/null 2>&1 || true; fi
    if [[ $backend == linux ]]; then
      remove_linux_neighbor_container || result=1
      inside systemctl disable --now taskcup-fixture-site.service >/dev/null 2>&1 || true
      inside rm -f /etc/systemd/system/taskcup-fixture-site.service
    fi
    inside rm -rf -- /fixture || result=1
  fi
  local name
  for name in "$system-client" "$system-pebble" "$system"; do
    if docker container inspect "$name" >/dev/null 2>&1; then
      docker rm -fv "$name" >/dev/null || result=1
    fi
  done
  rm -rf -- "$case_dir" || result=1
  exit "$result"
}
