#!/bin/sh
set -eu

test_root=$(mktemp -d)
export TASKCUP_VSCODE_TEST_DIR="$test_root"
export TASKCUP_VSCODE_ASSET="${TASKCUP_VSCODE_ASSET:-/work/clients/dist/vscode/taskcup.vsix}"
test -s "$TASKCUP_VSCODE_ASSET"
npm install --prefix "$test_root" --no-audit --no-fund --no-package-lock @vscode/test-electron@2.5.2
cp /work/clients/vscode/test/launch.cjs "$test_root/launch.cjs"
xvfb-run --auto-servernum node "$test_root/launch.cjs"
