#!/bin/sh
set -eu
mkdir -p -- "$PLUGIN_OUTPUT"
destination=$(realpath -- "$PLUGIN_OUTPUT")
exec docker compose run --rm --no-deps --volume "$destination:/connector-output" \
  -e PLUGIN -e TASKCUP_CONNECTOR_ORIGIN -e TASKCUP_CONNECTOR_BROKER_ORIGIN -e TASKCUP_CONNECTOR_CLIENT_ID \
  -e CONNECTOR_OUTPUT=/connector-output tools pnpm exec tsx plugins/connector-tools/build.ts
