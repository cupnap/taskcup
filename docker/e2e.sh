#!/bin/sh
set -eu
# A fresh PG volume per invocation (removed by down -v) also supports concurrent runs.
slug=$(pwd -P | cksum | cut -d' ' -f1)
project="taskcup-e2e-$slug-$$"
export E2E_RUN_ID="$project"
TASKCUP_E2E_SETUP_CODE=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
export TASKCUP_E2E_SETUP_CODE
mail_compose=
dns_compose=
slack_compose=
plugin_compose=
ecosystem_compose=
ai_compose=
incidents_compose=
project_source_compose=
push_compose=
project_export_compose=
export_replica=
if [ "${TASKCUP_LARGE_EXPORT_TEST:-0}" = 1 ]; then
  project_export_compose="-f docker/compose.project-export-test.yaml"
  export_replica=api-replica
  df -h /
  while [ "$(df -B1 --output=avail / | tail -1)" -lt 40000000000 ]; do
    printf '%s\n' 'Waiting for 40 GB of free disk space for the project export test'
    sleep 30
  done
fi
stack() {
  docker compose -p "$project" -f compose.yaml $mail_compose -f docker/compose.e2e.yaml $plugin_compose $dns_compose $slack_compose $ai_compose $project_source_compose $incidents_compose $push_compose $project_export_compose $ecosystem_compose "$@"
}
mkdir -p "$EVIDENCE_DIR"
# Playwright's own listing includes dependency and teardown projects even for filtered runs.
started=
browser_pid=
cleanup() {
  if [ -n "$browser_pid" ]; then
    docker stop --signal SIGINT --time 10 "$project-browser" >/dev/null 2>&1 || true
    wait "$browser_pid" 2>/dev/null || true
  fi
  if [ -n "$started" ]; then
    stack logs --no-color --timestamps api > "$EVIDENCE_DIR/e2e-api.log" 2>&1 || true
  fi
  stack down -v --remove-orphans
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for arg in "$@"; do
  case "$arg" in
    --list) stack run --rm --no-deps -T browser node_modules/.bin/playwright test "$@"; exit ;;
  esac
done
for arg in "$@"; do
  case "$arg" in
    --reporter|--reporter=*|--output|--output=*)
      printf '%s\n' 'The e2e runner configures --reporter and --output to persist failure artifacts from tmpfs.' >&2
      exit 2
      ;;
  esac
done
plan=$(stack run --rm --no-deps -T -e E2E_FIXTURES_PLAN=1 browser node_modules/.bin/playwright test "$@" --list --reporter=./docker/e2e-fixtures.ts)
administrator_count=${plan%% *}
fixtures=${plan#"$administrator_count"}
fixtures=${fixtures# }
printf 'Playwright administrator pool: %s\n' "$administrator_count"
printf 'Playwright fixtures: %s\n' "${fixtures:-none}"
services=
for fixture in $fixtures; do
  case "$fixture" in
    greenmail) mail_compose='-f docker/compose.mail-test.yaml' ;;
    dns-fixture) dns_compose='-f docker/compose.dns-test.yaml' ;;
    slack-fixture) slack_compose='-f docker/compose.chat-slack-test.yaml -f docker/compose.chat-slack-e2e.yaml' ;;
    plugin-comments|plugin-db) plugin_compose='-f docker/compose.plugins-test.yaml' ;;
    plugin-ecosystem)
      ecosystem_compose='-f plugins/confluence/compose.test.yaml -f docker/compose.plugins-e2e.yaml'
      services="$services confluence-fixture confluence-e2e figma-e2e loom-e2e"
      continue
      ;;
    ai-fixture) ai_compose='-f docker/compose.ai-test.yaml' ;;
    peer-fixture) project_source_compose='-f docker/compose.project-source-e2e.yaml' ;;
    incidents-fixture) incidents_compose='-f docker/compose.incidents-test.yaml -f docker/compose.incidents-e2e.yaml' ;;
    push-fixture)
      push_compose='-f docker/compose.push-test.yaml -f docker/compose.push-e2e.yaml'
      export PUSH_TEST_PROVIDER=push-fixture:9443
      ;;
    policy-peer|vcs-gitlab|webhook-receiver) ;;
    *) printf 'Unexpected Playwright fixture: %s\n' "$fixture" >&2; exit 1 ;;
  esac
  if [ "$fixture" != plugin-db ]; then services="$services $fixture"; fi
done
printf '%s\n' 'Building the web bundle for Playwright'
if ! stack run --rm --no-deps -T web-build; then
  printf '%s\n' 'The Playwright web build failed. See the Vite output above.' >&2
  exit 1
fi
if [ -n "$plugin_compose" ]; then
  PLUGIN=zapier PLUGIN_OUTPUT="$EVIDENCE_DIR/packages" python3 plugins/tools/build-archive.py
fi
if [ -n "$ecosystem_compose" ]; then
  stack run --rm --no-deps tools sh plugins/loom/build.sh
  for provider in confluence figma loom; do
    case "$provider" in
      confluence) port=3211 ;;
      figma) port=3202 ;;
      loom) port=3400 ;;
    esac
    PLUGIN="$provider" PLUGIN_REMOTE_ORIGIN="http://$provider-e2e:$port" PLUGIN_OUTPUT="$EVIDENCE_DIR/packages" python3 plugins/tools/build-archive.py
  done
  for connector in zapier make n8n workato power-automate; do
    PLUGIN="$connector" PLUGIN_OUTPUT="$EVIDENCE_DIR/packages" python3 plugins/tools/build-archive.py
  done
fi
if [ -n "$mail_compose$incidents_compose$project_source_compose$push_compose" ]; then
  MAIL_TEST_PKI=${MAIL_TEST_PKI:-$EVIDENCE_DIR/greenmail-pki}
  export MAIL_TEST_PKI
  docker/mail-test-pki.sh
fi
started=true
stack up -d --wait postgres $services
if [ -n "$dns_compose" ]; then
  SSO_DNS_RESOLVER="$(stack exec -T dns-fixture node -e "require('node:dns').lookup('dns-fixture',{family:4},(err,ip)=>{if(err)throw err;process.stdout.write(ip+':5353')})")"
  export SSO_DNS_RESOLVER
fi
stack exec -T postgres taskcup-plugin-sql-roles
stack run --rm --no-deps tools pnpm --filter @taskcup/api migrate
stack up -d --wait api web $export_replica
run_browser() {
  if [ -n "$mail_compose$push_compose" ]; then
    set -- -v "$MAIL_TEST_PKI/ca.pem:/certs/ca.pem:ro" -e NODE_EXTRA_CA_CERTS=/certs/ca.pem -e GREENMAIL_HOST=greenmail "$@"
  fi
  stack run --rm --no-deps -T --name "$project-browser" -e E2E_ADMINISTRATOR_COUNT="$administrator_count" "$@"
}
run_browser browser node_modules/.bin/playwright test "$@" &
browser_pid=$!
wait "$browser_pid"
