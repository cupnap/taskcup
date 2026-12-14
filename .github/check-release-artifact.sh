#!/usr/bin/env bash
set -euo pipefail

exists=$(gh api --paginate --method GET "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts" \
  -f "name=$1" | jq -sc --arg name "$1" 'any(.[].artifacts[]; .name == $name and .expired == false)')
printf 'exists=%s\n' "$exists" >> "$GITHUB_OUTPUT"
