#!/usr/bin/env bash
set -euo pipefail

tag=${GITHUB_REF#refs/tags/}
api="repos/$GITHUB_REPOSITORY"
if [[ $GITHUB_REF != refs/tags/v* ]]; then
  echo 'Expected a release tag ref' >&2
  exit 1
fi

if ! gh api "$api/compare/$GITHUB_SHA...main" |
  jq -e --arg sha "$GITHUB_SHA" '.merge_base_commit.sha == $sha and (.status == "ahead" or .status == "identical")' >/dev/null; then
  echo "Release commit $GITHUB_SHA is not on main" >&2
  exit 1
fi

object=$(gh api "$api/git/ref/tags/$tag")
while [[ $(jq -er '.object.type' <<< "$object") == tag ]]; do
  sha=$(jq -er '.object.sha' <<< "$object")
  object=$(gh api "$api/git/tags/$sha")
done
if ! jq -e --arg sha "$GITHUB_SHA" '.object.type == "commit" and .object.sha == $sha' <<< "$object" >/dev/null; then
  echo "Release tag $tag no longer points to $GITHUB_SHA" >&2
  exit 1
fi
