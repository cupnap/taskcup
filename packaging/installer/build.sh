#!/usr/bin/env bash
set -euo pipefail
umask 022

[[ $# == 2 && $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || {
  echo 'Usage: packaging/installer/build.sh VERSION OUTPUT_DIRECTORY' >&2
  exit 2
}
version=$1
output=$2
here=$(cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "$output"
output=$(realpath -- "$output")
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/files"

install -m 0755 "$here/driver" "$here/dispatch" "$here/../common/taskcup" "$work/files/"
install -m 0644 "$here/compose.yaml" "$here/compose.direct.yaml" "$here/../common/Caddyfile" \
  "$here/docker-ownership.sh" "$here/taskcup-recover.service" "$work/files/"
printf '%s\n' "$version" > "$work/files/version"

name=taskcup-$version-compose.tar.gz
LC_ALL=C tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -C "$work/files" -cf - . | gzip -n > "$work/$name"
digest=$(sha256sum -- "$work/$name")
sed -e "s/@RELEASE_VERSION@/$version/g" -e "s/@BUNDLE_SHA256@/${digest%% *}/g" \
  -e '/^# @DOCKER_OWNERSHIP@$/ {' -e "r $here/docker-ownership.sh" -e 'd' -e '}' \
  "$here/install.sh" > "$work/install.sh"
# Compose interpolates dollars before passing the inline files to the containers.
awk -v version="$version" -v here="$here" '
  function embed(path, line) {
    while ((getline line < path) > 0) {
      gsub(/\$/, "$$", line)
      print "        " line
    }
    if (close(path) != 0) exit 1
  }
  /^@SECRETS_SCRIPT@$/ { embed(here "/local-secrets.sh"); next }
  /^@EDGE_CONFIG@$/ { embed(here "/local.Caddyfile"); next }
  { gsub(/@RELEASE_VERSION@/, version); print }
' "$here/local.yaml.in" > "$work/taskcup-local.yaml"
install -m 0644 "$work/$name" "$output/$name"
install -m 0755 "$work/install.sh" "$output/install.sh"
install -m 0644 "$work/taskcup-local.yaml" "$output/taskcup-local.yaml"
