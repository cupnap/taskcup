#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
[[ -x $here/build.sh ]] || { echo 'installer package: release builder is missing' >&2; exit 1; }
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
"$here/build.sh" 1.1.0 "$scratch/one"
(umask 077; "$here/build.sh" 1.1.0 "$scratch/two")
archive=taskcup-1.1.0-compose.tar.gz
if ! cmp -s "$scratch/one/$archive" "$scratch/two/$archive" ||
   ! cmp -s "$scratch/one/install.sh" "$scratch/two/install.sh"; then
  echo 'installer package: the caller umask changed the release bytes' >&2
  exit 1
fi
digest=$(sha256sum "$scratch/one/$archive")
grep -Fq "${digest%% *}" "$scratch/one/install.sh"
bash "$scratch/one/install.sh" --help
bash -n "$scratch/one/install.sh"
if "$here/build.sh" '1.1.0/../../escape' "$scratch/bad" > /dev/null 2>&1; then
  echo 'installer package: invalid release identifier accepted' >&2
  exit 1
fi
printf 'forged file' > "$scratch/forged.tar.gz"
if bash "$scratch/one/install.sh" --verify "$scratch/forged.tar.gz"; then
  echo 'installer package: forged archive accepted' >&2
  exit 1
fi
bash "$scratch/one/install.sh" --verify "$scratch/one/$archive"
tar -xzf "$scratch/one/$archive" -C "$scratch"
test -x "$scratch/driver"
test -x "$scratch/taskcup"
test -f "$scratch/Caddyfile"
test -f "$scratch/compose.direct.yaml"
grep -Eq '^[[:space:]]*init:[[:space:]]*true' "$scratch/compose.yaml"
grep -Fq 'entrypoint: [taskcup-postgres-tls]' "$scratch/compose.yaml" || {
  echo 'installer package: PostgreSQL does not use the repeatable release initializer' >&2
  exit 1
}
grep -Fq 'taskcup-postgres-health' "$scratch/compose.yaml"
grep -Eq 'caddy:[0-9.]+-alpine@sha256:[0-9a-f]{64}$' "$scratch/compose.yaml"
test -f "$scratch/taskcup-recover.service"
printf 'installer package: reproducible archive, embedded SHA-256 rejects tampering, executable release contents\n'
