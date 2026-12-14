#!/bin/sh
set -eu
node /app/verify-database.mjs
exec "$@"
