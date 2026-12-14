#!/bin/sh
set -eu

context=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
dockerfile="$context/docker/production/Dockerfile"
check=$(mktemp -d)
trap 'rm -rf "$check"' EXIT

# Let BuildKit apply the real ignore rules and resolve the local COPY sources.
# A scratch build needs no base image, packages or build-stage outputs.
awk '
  BEGIN { print "FROM scratch" }
  /^[[:space:]]*#/ { next }
  /\\[[:space:]]*$/ {
    sub(/\\[[:space:]]*$/, " ")
    instruction = instruction $0
    next
  }
  {
    instruction = instruction $0
    if (toupper(instruction) ~ /^[[:space:]]*COPY[[:space:]]/ &&
        instruction !~ /[[:space:]]--from=/) print instruction
    instruction = ""
  }
' "$dockerfile" > "$check/Dockerfile"
if [ -f "$dockerfile.dockerignore" ]; then
  cp "$dockerfile.dockerignore" "$check/Dockerfile.dockerignore"
fi
docker buildx build --output type=cacheonly -f "$check/Dockerfile" "$context"
