#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export TC_ROOT=$scratch/opt TC_CONFIG=$scratch/etc TC_DATA=$scratch/data
export PATH="$scratch/bin:$PATH"
mkdir -p "$scratch/bin" "$TC_CONFIG/edge" "$TC_ROOT/1.1.0"
printf 'TASKCUP_IMAGE_PULL=never\n' > "$TC_CONFIG/install.env"
printf 'TASKCUP_PUBLIC_HOST=installer.taskcup.test\n' > "$TC_CONFIG/edge.env"

cat > "$scratch/bin/docker" <<'MOCK'
#!/usr/bin/env bash
if [[ $1 == compose ]]; then
  arguments=$*
  case " $arguments " in
    *' up -d edge ') exit 0 ;;
    *' stop '*) printf 'stop %s\n' "${arguments#* stop }" ;;
    *) exit 2 ;;
  esac
else
  exit 1
fi
MOCK
cat > "$scratch/bin/curl" <<'MOCK'
#!/usr/bin/env bash
case "${*: -1}" in
  */api/status) exit 0 ;;
  */api/health/ready) [[ ${FAILED_SERVICE:-} != api ]] ;;
  */healthz) [[ ${FAILED_SERVICE:-} != web ]] ;;
  *) exit 2 ;;
esac
MOCK
printf '#!/bin/sh\nexit 0\n' > "$scratch/bin/sleep"
chmod +x "$scratch/bin/"*

for service in api web; do
  if FAILED_SERVICE=$service "$here/driver" publish 1.1.0 > "$scratch/probe.log" 2>&1; then
    printf 'installer publication: accepted an unready %s service\n' "$service" >&2
    exit 1
  fi
  grep -Fq 'Taskcup did not answer over local HTTPS' "$scratch/probe.log"
done
"$here/driver" publish 1.1.0
printf 'installer publication: HTTPS probes require both the ready API and the web route\n'

stop_calls=$("$here/driver" stop 1.1.0)
if [[ $stop_calls != $'stop edge\nstop api web extract backup' ]]; then
  printf 'installer publication: ingress was not stopped before the application services (%s)\n' "$stop_calls" >&2
  exit 1
fi
echo 'installer publication: ingress is stopped before application services and snapshots'

printf 'TASKCUP_PROXY_MODE=1\nTASKCUP_PROXY_PORT=18080\n' >> "$TC_CONFIG/edge.env"
cat > "$scratch/bin/curl" <<'MOCK'
#!/usr/bin/env bash
case "${*: -1}" in
  http://127.0.0.1:18080/api/health/ready|http://127.0.0.1:18080/healthz)
    [[ $* == *'Host: installer.taskcup.test'* ]] ;;
  *) exit 2 ;;
esac
MOCK
if ! "$here/driver" publish 1.1.0; then
  echo 'installer publication: proxy mode did not probe both routes over the loopback HTTP port' >&2
  exit 1
fi
echo 'installer publication: proxy mode probes both routes over its loopback HTTP port'

printf '#!/bin/sh\nexit 0\n' > "$TC_ROOT/taskcup"
chmod +x "$TC_ROOT/taskcup"
cat > "$scratch/bin/curl" <<'MOCK'
#!/usr/bin/env bash
if [[ ${*: -3:1} == */SHA256SUMS ]]; then
  printf '%064d  install.sh\n' 0 > "${*: -1}"
else
  printf 'wrong installer\n' > "${*: -1}"
fi
MOCK
if "$here/driver" upgrade 1.1.1 > "$scratch/checksum.log" 2>&1 ||
   ! grep -Fq 'The SHA-256 of install.sh does not match SHA256SUMS.' "$scratch/checksum.log"; then
  echo 'installer upgrade: checksum mismatch lacked a diagnostic' >&2
  exit 1
fi
echo 'installer upgrade: checksum mismatch names both release files'

printf '1.1.0\n' > "$TC_ROOT/.staged"
cp -- "$here/docker-ownership.sh" "$TC_ROOT/1.1.0/"
printf '#!/bin/sh\ntouch "%s"\n' "$scratch/purge-ran" > "$TC_ROOT/1.1.0/driver"
chmod +x "$TC_ROOT/1.1.0/driver"
cat > "$scratch/bin/docker" <<'MOCK'
#!/usr/bin/env bash
if [[ $1 == volume && ${*: -1} == taskcup_backup-verification ]]; then echo '/'; else exit 1; fi
MOCK
if "${DISPATCH_UNDER_TEST:-$here/dispatch}" uninstall 1.1.0 --purge > "$scratch/purge.log" 2>&1 ||
   [[ -e $scratch/purge-ran ]] ||
   ! grep -Fq 'Docker volume taskcup_backup-verification belongs to a different installation' "$scratch/purge.log"; then
  echo 'installer purge: a foreign volume was passed to Compose down' >&2
  exit 1
fi
echo 'installer purge: refusal protects a foreign volume also after installation'

mkdir "$TC_ROOT/1.1.1"
printf '1.1.1\n' > "$TC_ROOT/.staged"
cp -- "$here/docker-ownership.sh" "$TC_ROOT/1.1.1/"
for version in 1.1.0 1.1.1; do
  printf '#!/bin/sh\necho %s\n' "$version" > "$TC_ROOT/$version/driver"
  chmod +x "$TC_ROOT/$version/driver"
done
printf '#!/bin/sh\nexit 1\n' > "$scratch/bin/docker"
for command in snapshot-size verify-restore uninstall; do
  selected=$("${DISPATCH_UNDER_TEST:-$here/dispatch}" "$command" 1.1.0)
  if [[ $selected != 1.1.0 ]]; then
    printf 'installer dispatch: %s used staged release %s instead of installed release 1.1.0\n' "$command" "$selected" >&2
    exit 1
  fi
done
echo 'installer dispatch: snapshots, verification and removal use the installed release'
