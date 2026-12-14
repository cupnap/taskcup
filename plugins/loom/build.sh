#!/bin/sh
set -eu
npm --prefix plugins/loom ci --no-audit --no-fund
npm --prefix plugins/loom run build
