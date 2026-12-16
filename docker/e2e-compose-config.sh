#!/bin/sh
set -eu

allowlist() {
  for file do
    shift
    set -- "$@" -f "$file"
  done
  docker compose -f compose.yaml "$@" config --format json |
    jq -er '.services.api.environment.OUTBOUND_ALLOWLIST'
}

overlays='docker/compose.mail-test.yaml
docker/compose.e2e.yaml
docker/compose.plugins-test.yaml
docker/compose.dns-test.yaml
docker/compose.chat-slack-test.yaml
docker/compose.chat-slack-e2e.yaml
docker/compose.ai-test.yaml
docker/compose.incidents-test.yaml
docker/compose.incidents-e2e.yaml
docker/compose.push-test.yaml
docker/compose.push-e2e.yaml
docker/compose.project-source-e2e.yaml
docker/compose.project-export-test.yaml
plugins/confluence/compose.test.yaml
docker/compose.plugins-e2e.yaml'
reversed=''
for file in $overlays; do
  reversed="$file $reversed"
done

export TASKCUP_E2E_ALLOWLIST_BASE TASKCUP_E2E_ALLOWLIST_FULL TASKCUP_E2E_ALLOWLIST_REVERSED
TASKCUP_E2E_ALLOWLIST_BASE=$(allowlist docker/compose.e2e.yaml)
TASKCUP_E2E_ALLOWLIST_FULL=$(allowlist $overlays)
TASKCUP_E2E_ALLOWLIST_REVERSED=$(allowlist $reversed)
docker compose run --rm --no-deps -T \
  -e TASKCUP_E2E_ALLOWLIST_BASE -e TASKCUP_E2E_ALLOWLIST_FULL -e TASKCUP_E2E_ALLOWLIST_REVERSED \
  tools node --test docker/e2e-compose-config.test.mjs
