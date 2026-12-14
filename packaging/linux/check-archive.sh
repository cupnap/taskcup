#!/usr/bin/env bash
set -euo pipefail

directory=$(mktemp -d)
trap 'rm -rf -- "$directory"' EXIT
[[ $# == 1 && -f $1 ]] || { echo 'linux archive: architecture bundle is missing' >&2; exit 1; }
tar -xzf "$1" -C "$directory"
shopt -s nullglob
directories=("$directory"/taskcup-*-linux-*)
[[ ${#directories[@]} == 1 ]]
cd -- "${directories[0]}"
[[ $(<VERSION) =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ -x install.sh && -x common/taskcup && -x driver ]]
test -s runtime/LICENSE
test -s app/LICENSE.txt
test -s app/THIRD-PARTY-NOTICES.txt
test -s app/web/dist/index.html
test -s app/web/dist/taskcup-build.json
test -s app/settings.env.example
for service in api web extract backup caddy boot postgres@; do
  test -s "systemd/taskcup-$service.service"
done
runtime/bin/node -e "
  if (process.versions.node.split('.')[0] !== '22') process.exit(1);
  process.env.NODE_ENV = 'production';
  require('./app/apps/api/dist/bootstrap.js');
  const requireAPI = require('node:module').createRequire(process.cwd() + '/app/apps/api/package.json');
  for (const dependency of ['argon2','sharp']) requireAPI(dependency);
"
runtime/bin/node --input-type=module -e "import './app/apps/api/dist/modules/security-detect/extract/runner.mjs'"
test -f app/apps/api/tools/site-backup/archive-cli.js
test -f app/docker/production/release-compatibility.json
echo 'linux archive: native Node 22, licenses, production modules, API, web, backup and systemd services'
