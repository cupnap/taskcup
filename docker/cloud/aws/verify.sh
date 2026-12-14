#!/bin/sh
set -eu

source_dir="$(cd "$(dirname "$0")" && pwd)"
exec ${CPUQ:+cpuq run --cpus 1 --} docker run --rm \
  --mount "type=bind,source=$source_dir,target=/input,readonly" \
  --entrypoint sh hashicorp/terraform:1.11.4 -ec '
    terraform -chdir=/input fmt -check -recursive
    cp -r /input /tmp/taskcup-infra
    cd /tmp/taskcup-infra
    terraform init -backend=false -input=false -no-color
    terraform validate -no-color
    terraform test -no-color
  '
