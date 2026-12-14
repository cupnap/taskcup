#!/bin/sh
set -eu

run_plugin() {
  docker compose run --rm --no-deps -T -e PLUGIN_ACTION -e PLUGIN_ARCHIVE -e PLUGIN_KEY -e PLUGIN_SHA256 -e PLUGIN_CONSENT \
    -e PLUGIN_UPDATE_URL -e PLUGIN_UPDATE_KEY -e PLUGIN_AUTO_UPDATE -e PLUGIN_ENVIRONMENT -e PLUGIN_PROJECT_IDS \
    -e TASKCUP_URL -e TASKCUP_TOKEN tools pnpm exec tsx docker/taskcup-plugin.ts
}

case "${PLUGIN_ACTION:-}:${PLUGIN_ARCHIVE:-}" in
  install:http://*|install:https://*|update:http://*|update:https://*|*:-|*:) run_plugin ;;
  install:*|update:*)
    archive_path=$PLUGIN_ARCHIVE
    PLUGIN_ARCHIVE=-
    export PLUGIN_ARCHIVE
    if [ ! -f "$archive_path" ] || [ ! -r "$archive_path" ]; then
      printf '%s\n' 'Provide a readable ZIP archive in PLUGIN_ARCHIVE' >&2
      exit 1
    fi
    run_plugin < "$archive_path"
    ;;
  *) run_plugin ;;
esac
