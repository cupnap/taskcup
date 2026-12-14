#!/usr/bin/env bash
set -euo pipefail

[[ $# == 2 && $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || {
  echo 'Usage: packaging/linux/build.sh VERSION OUTPUT_DIRECTORY' >&2
  exit 2
}
version=$1
mkdir -p -- "$2"
output=$(realpath -- "$2")
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
case $(uname -m) in
  x86_64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo 'Taskcup builds on Linux x86-64 or ARM64.' >&2; exit 1 ;;
esac
[[ $(uname -s) == Linux ]] || { echo 'A Linux build host is required.' >&2; exit 1; }

# Build outside the checkout so builds on the same host do not share node_modules
# or generated files. All installed native modules target the build host.
work=$(mktemp -d)
temporary=$(mktemp "$output/.taskcup-linux.XXXXXXXX")
trap 'rm -rf -- "$work"; rm -f -- "$temporary"' EXIT
name=taskcup-$version-linux-$arch
bundle=$work/package/$name
mkdir -p "$bundle"/{runtime,app/apps/api,app/web,app/docker/production} "$work/source"

node_version=22.24.0
node_archive=node-v$node_version-linux-$arch.tar.xz
node_dist=https://nodejs.org/dist/v$node_version
(
  cd -- "$work"
  curl -fsSLo "$node_archive" "$node_dist/$node_archive"
  curl -fsSLo SHASUMS256.txt "$node_dist/SHASUMS256.txt"
  awk -v file="$node_archive" '$2 == file { print; found++ } END { exit !(found == 1) }' SHASUMS256.txt > node.sha256
  sha256sum --strict -c node.sha256
  tar -xJf "$node_archive" --strip-components=1 -C "$bundle/runtime" \
    "node-v$node_version-linux-$arch/bin/node" "node-v$node_version-linux-$arch/LICENSE"
  tar -xJf "$node_archive" --strip-components=1 -C "$work" \
    "node-v$node_version-linux-$arch/lib/node_modules/npm"
)
export PATH=$bundle/runtime/bin:$PATH
node "$work/lib/node_modules/npm/bin/npm-cli.js" install --ignore-scripts --no-audit --no-fund \
  --registry https://registry.npmjs.org --prefix "$work/pnpm" pnpm@10.28.2
export PATH=$work/pnpm/node_modules/.bin:$PATH

tar -C "$root" --exclude=node_modules --exclude=dist --exclude=apps/api/src/generated \
  -cf - package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json patches LICENSE \
  scripts/third-party-notices.mjs scripts/third-party-notices.d.mts apps/api apps/web packages/shared packages/sdk/package.json \
  | tar -xf - -C "$work/source"
cd -- "$work/source"
pnpm install --frozen-lockfile
pnpm --filter @taskcup/shared build
pnpm --filter @taskcup/api features

# Use the API's TypeScript settings for both the application and the site-backup worker.
cat > apps/api/tsconfig.release.json <<'JSON'
{
  "extends":"./tsconfig.json",
  "compilerOptions":{"rootDir":".","outDir":".release"},
  "include":["src/**/*","tools/site-backup/**/*.ts"]
}
JSON
pnpm exec tsc -p apps/api/tsconfig.release.json
pnpm --filter @taskcup/api deploy --legacy --prod "$work/api"
node scripts/third-party-notices.mjs "$work/api" "$work/api"
mv -- "$work/api/node_modules" "$bundle/app/apps/api/node_modules"
cp -- "$work/api"/{LICENSE.txt,THIRD-PARTY-NOTICES.txt} "$bundle/app/"
cp -- "$work/api/package.json" "$bundle/app/apps/api/"
mv -- apps/api/.release/src "$bundle/app/apps/api/dist"
mv -- apps/api/.release/tools "$bundle/app/apps/api/tools"
ln -s dist "$bundle/app/apps/api/src"
cp -R -- apps/api/migrations "$bundle/app/apps/api/"

pnpm --filter @taskcup/web build
pnpm exec tsc --target es2022 --module NodeNext --skipLibCheck --rootDir . --outDir "$bundle/app/web/web-policy" \
  apps/web/frame-shell.ts apps/web/network-denial.ts
mv -- apps/web/dist "$bundle/app/web/"
# The container image needs the wildcard bind. The host package uses loopback.
sed "s/,'0\.0\.0\.0');$/,'127.0.0.1');/" "$root/docker/production/web.mjs" > "$bundle/app/web/web.mjs"
grep -Fq "server.listen(Number(process.env.PORT ?? 8080),'127.0.0.1');" "$bundle/app/web/web.mjs"

cp -- "$root/docker/production/release-compatibility.json" "$bundle/app/docker/production/"
cp -- "$root/docker/plugin-sql-roles.sh" "$bundle/app/"
cp -- "$root/packaging/linux/settings.env.example" "$bundle/app/"
cp -- "$root/packaging/linux/"{install.sh,driver,pg-external.mjs} "$bundle/"
cp -R -- "$root/packaging/linux/systemd" "$root/packaging/common" "$bundle/"
printf '%s\n' "$version" > "$bundle/VERSION"
printf '%s\n' "$arch" > "$bundle/ARCH"
chmod -R u=rwX,go=rX "$bundle"
tar -C "$work/package" --sort=name --owner=0 --group=0 -cf - "$name" | gzip -n > "$temporary"
chmod 0644 "$temporary"
mv -f -- "$temporary" "$output/$name.tar.gz"
printf '%s\n' "$output/$name.tar.gz"
