#!/usr/bin/env bash
set -euo pipefail

cli=$(cd -- "$(dirname -- "$0")/../common" && pwd)/taskcup
[[ -x $cli ]] || { echo 'lifecycle: shared taskcup command is missing' >&2; exit 1; }
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export TC_ROOT=$fixture/opt TC_CONFIG=$fixture/etc TC_DATA=$fixture/data TC_LOCK=$fixture/lock
export TC_TEST_UNPRIVILEGED=1
mkdir -p "$TC_ROOT"/{1.1.0,1.1.1,1.1.2,1.1.3} "$TC_CONFIG" "$TC_DATA/attachments"
printf 'TASKCUP_SECRET_KEYS=initial-keyring\nTASKCUP_SECRET_ACTIVE_KEY=initial-key\n' > "$TC_CONFIG/api.env"
initial_keys() { grep -qx 'TASKCUP_SECRET_ACTIVE_KEY=initial-key' "$TC_CONFIG/api.env"; }
echo attached > "$TC_DATA/attachments/test"
echo 'site backup password' > "$TC_CONFIG/backup.key"

cat > "$TC_ROOT/driver" <<'DRIVER'
#!/usr/bin/env bash
set -euo pipefail
action=$1
version=${2:-}
if [[ ${KILL_AT:-} == "$action:$version" ]]; then
  kill -KILL "$PPID"
  exit 1
fi
if [[ ${FAIL_AT:-} == "$action:$version" ]]; then exit 1; fi
if [[ ${FAIL_PROXY:-} == 1 && $action == start && -f $TC_CONFIG/ingress ]]; then exit 1; fi
echo "$action $version" >> "$TC_DATA/actions"
case "$action" in
  prepare|status|logs|verify-restore) ;;
  snapshot-size) wc -c < "$TC_DATA/db" ;;
  stop|uninstall) rm -f -- "$TC_DATA/online" ;;
  publish)
    if [[ ${WRITE_THEN_FAIL:-} == 1 ]]; then
      echo visitor-write >> "$TC_DATA/db"
      exit 1
    fi
    touch "$TC_DATA/online"
    ;;
  migrate)
    if [[ $version == 1.1.2 ]]; then
      echo broken > "$TC_DATA/db"
      echo changed > "$TC_CONFIG/api.env"
      echo damaged > "$TC_DATA/attachments/test"
      exit 1
    fi
    echo "$version" > "$TC_DATA/db"
    ;;
  start) test "$(cat "$TC_DATA/db")" = "$version" ;;
  snapshot) cp "$TC_DATA/db" "$3" ;;
  recover) cp "$3" "$TC_DATA/db" ;;
  *) exit 2 ;;
esac
DRIVER
chmod +x "$TC_ROOT/driver"
"$cli" deploy 1.1.0
if [[ $# == 1 ]]; then
  case "$1" in
    publication)
      if WRITE_THEN_FAIL=1 "$cli" deploy 1.1.1; then exit 1; fi
      if ! grep -qx visitor-write "$TC_DATA/db" || [[ $(readlink "$TC_ROOT/current") != 1.1.1 ]]; then
        echo 'lifecycle: publication failure discarded the visitor write'
        exit 1
      fi
      ;;
    boot)
      KILL_AT=migrate:1.1.1 "$cli" deploy 1.1.1 && exit 1
      test ! -f "$TC_DATA/online"
      "$cli" boot
      test -f "$TC_DATA/online"
      ;;
    backup-restart)
      FAIL_AT=start:1.1.0 "$cli" backup "$fixture/site.gpg" && exit 1
      test -s "$fixture/site.gpg" || { echo 'lifecycle: the snapshot was lost after restart failed'; exit 1; }
      ;;
    backup-cleanup|space)
      mkdir "$fixture/bin"
      export PATH=$fixture/bin:$PATH
      if [[ $1 == backup-cleanup ]]; then
        cat > "$fixture/bin/ln" <<'STUB'
#!/usr/bin/env bash
if [[ ${*: -1} == */site.gpg ]]; then kill -KILL "$PPID"; exit 1; fi
exec /usr/bin/ln "$@"
STUB
        chmod +x "$fixture/bin/ln"
        "$cli" backup "$fixture/site.gpg" && exit 1
        "$cli" recover
        if compgen -G "$fixture/.taskcup-backup.*" >/dev/null; then
          echo 'lifecycle: interrupted backup left a temporary archive'; exit 1
        fi
      else
        printf '#!/bin/sh\nprintf "Avail\\n1\\n"\n' > "$fixture/bin/df"
        chmod +x "$fixture/bin/df"
        "$cli" backup "$fixture/site.gpg" && { echo 'lifecycle: low disk space was ignored'; exit 1; }
        if grep -q '^stop ' "$TC_DATA/actions"; then exit 1; fi
      fi
      ;;
    transfer)
      printf 'TASKCUP_SECRET_KEYS=source-keyring\nTASKCUP_SECRET_ACTIVE_KEY=source-key\nAPP_ORIGIN=https://a.example\n' > "$TC_CONFIG/api.env"
      cp "$TC_CONFIG/backup.key" "$fixture/source.key"
      "$cli" backup "$fixture/site.gpg"
      printf 'TASKCUP_SECRET_KEYS=target-keyring\nTASKCUP_SECRET_ACTIVE_KEY=target-key\nAPP_ORIGIN=https://b.example\n' > "$TC_CONFIG/api.env"
      echo server-b-key > "$TC_CONFIG/backup.key"
      "$cli" restore --key "$fixture/source.key" "$fixture/site.gpg"
      grep -qx 'TASKCUP_SECRET_KEYS=source-keyring' "$TC_CONFIG/api.env"
      grep -qx 'TASKCUP_SECRET_ACTIVE_KEY=source-key' "$TC_CONFIG/api.env"
      grep -qx 'APP_ORIGIN=https://b.example' "$TC_CONFIG/api.env"
      grep -qx server-b-key "$TC_CONFIG/backup.key"
      ;;
    *) exit 2 ;;
  esac
  echo "lifecycle: $1 passed"
  exit
fi
test "$(readlink "$TC_ROOT/current")" = 1.1.0
"$cli" deploy 1.1.0
test "$(grep -c 'migrate 1.1.0' "$TC_DATA/actions")" = 1
echo 'lifecycle: fresh deployment and repeat'

"$cli" backup "$fixture/site.gpg"
test "$(stat -c %a "$fixture/site.gpg")" = 600
if grep -aq initial-key "$fixture/site.gpg"; then
  echo 'Backup contains plaintext settings' >&2
  exit 1
fi
echo corrupt > "$TC_DATA/db"
echo corrupt > "$TC_DATA/attachments/test"
echo corrupt > "$TC_CONFIG/api.env"
"$cli" restore "$fixture/site.gpg"
test "$(cat "$TC_DATA/db")" = 1.1.0
test "$(cat "$TC_DATA/attachments/test")" = attached
initial_keys
echo 'lifecycle: encrypted backup and restore of database, attachments and settings'

for phase in prepare:1.1.1 stop:1.1.0 snapshot:1.1.0 migrate:1.1.1 start:1.1.1 publish:1.1.1; do
  if KILL_AT=$phase "$cli" deploy 1.1.1; then
    echo "Missing interruption at $phase" >&2
    exit 1
  fi
  if [[ $phase != publish:1.1.1 ]]; then
    test "$(readlink "$TC_ROOT/current")" = 1.1.0
  fi
done
"$cli" deploy 1.1.1
test "$(cat "$TC_DATA/db")" = 1.1.1
test "$(readlink "$TC_ROOT/current")" = 1.1.1
test "$(cat "$TC_DATA/attachments/test")" = attached
initial_keys
echo 'lifecycle: interruption at prepare, stop, snapshot, migrate, start and publish; retry succeeds'

if KILL_AT=start:1.1.3 "$cli" deploy 1.1.3; then
  echo 'Missing interruption before recovery' >&2
  exit 1
fi
mv "$TC_CONFIG" "$TC_CONFIG.taskcup-previous"
"$cli" recover
initial_keys
test "$(cat "$TC_DATA/db")" = 1.1.1
echo 'lifecycle: recovering a missing settings path after interruption'

mkdir -- "$TC_DATA/.transaction-new" "$TC_DATA/.transaction-complete"
touch -- "$TC_DATA/.transaction-complete/settings.tar"
"$cli" recover
if [[ -e $TC_DATA/.transaction-new || -e $TC_DATA/.transaction-complete ]]; then
  echo 'lifecycle: recovery retained a journal or an unencrypted snapshot after interruption' >&2
  exit 1
fi
echo 'lifecycle: recovery removes abandoned journals and snapshots'

if "$cli" deploy 1.1.2; then
  echo 'Broken migration accepted' >&2
  exit 1
fi
for phase in snapshot:1.1.1 start:1.1.3; do
  if FAIL_AT=$phase "$cli" deploy 1.1.3; then
    echo "Missing deployment failure at $phase" >&2
    exit 1
  fi
  test "$(readlink "$TC_ROOT/current")" = 1.1.1
  test "$(cat "$TC_DATA/db")" = 1.1.1
  initial_keys
  test "$(cat "$TC_DATA/attachments/test")" = attached
done
test "$(readlink "$TC_ROOT/current")" = 1.1.1
test "$(cat "$TC_DATA/db")" = 1.1.1
initial_keys
test "$(cat "$TC_DATA/attachments/test")" = attached
if "$cli" deploy 1.1.0; then
  echo 'Downgrade accepted' >&2
  exit 1
fi
echo 'lifecycle: failed snapshot, migration and private startup leave the prior site active; downgrade refused'

cp -a "$TC_CONFIG" "$fixture/proxy-settings"
echo proxy > "$fixture/proxy-settings/ingress"
if FAIL_PROXY=1 "$cli" deploy 1.1.1 "$fixture/proxy-settings"; then
  echo 'Failed ingress change accepted' >&2
  exit 1
fi
test ! -e "$TC_DATA/.transaction"
test ! -e "$TC_CONFIG/ingress"
test "$(cat "$TC_DATA/db")" = 1.1.1
"$cli" deploy 1.1.1 "$fixture/proxy-settings"
test "$(cat "$TC_CONFIG/ingress")" = proxy
initial_keys
test "$(cat "$TC_DATA/attachments/test")" = attached
echo 'lifecycle: same-release ingress switch publishes staged settings after private checks'

touch "$fixture/foreign"
"$cli" uninstall
test ! -e "$TC_DATA/online"
test -f "$TC_DATA/db"
test -f "$TC_CONFIG/api.env"
"$cli" uninstall --purge
test ! -e "$TC_DATA"
test ! -e "$TC_CONFIG"
test -f "$fixture/foreign"
echo 'lifecycle: keep or purge Taskcup data without touching other files'
