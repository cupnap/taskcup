#!/bin/sh
set -eu
mkdir -p -- "$PLUGIN_OUTPUT"
destination=$(realpath -- "$PLUGIN_OUTPUT")
exec docker compose run --rm --no-deps --volume "$destination:/plugin-output" \
  -e FIGMA_COMPANION_ID -e FIGMA_COMPANION_TASKCUP_ORIGIN -e FIGMA_COMPANION_OUTPUT=/plugin-output/figma-companion \
  tools node --experimental-strip-types plugins/figma/companion/build.ts
