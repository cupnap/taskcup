#!/bin/sh
set -eu

version=${1:?Supply the local image version}
revision=${2:?Supply the expected revision}
arch=${3:?Supply the expected architecture}

for component in api web postgres extract backup; do
  image=ghcr.io/cupnap/taskcup-$component:$version
  docker image inspect "$image" >/dev/null || {
    echo "Missing release image: $component" >&2
    exit 1
  }
  actual=$(docker image inspect -f '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.source"}} {{index .Config.Labels "org.opencontainers.image.version"}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.licenses"}}' "$image")
  expected="linux/$arch https://github.com/cupnap/taskcup $version $revision AGPL-3.0-only"
  if [ "$actual" != "$expected" ]; then
    printf '%s: expected %s, got %s\n' "$component" "$expected" "$actual" >&2
    exit 1
  fi
  docker run --rm --network none --read-only --entrypoint sh "$image" -ec '
    case "$1" in
      postgres) directory=/usr/local/share/taskcup ;;
      web) directory=/app/dist ;;
      *) directory=/app ;;
    esac
    test -s "$directory/LICENSE.txt"
    test -s "$directory/THIRD-PARTY-NOTICES.txt"
    if [ "$1" != postgres ]; then
      test "$(id -u)" -ne 0
    fi
    case "$1" in
      api)
        if [ -e /app/apps/api/node_modules/pdfjs-dist ]; then
          echo "The API image ships the extractor PDF parser" >&2
          exit 1
        fi
        ;;
      extract|backup)
        test -z "$(find /app/apps/api -name node_modules -prune -o -type f \( -name "*.ts" -o -name "*.tsx" \) -print -quit)"
        test ! -e /app/apps/api/node_modules/tsx
        test ! -e /app/apps/api/node_modules/typescript
        ;;
    esac
  ' sh "$component"
  printf '%s: architecture, OCI labels, licenses and runtime user verified\n' "$component"
done
