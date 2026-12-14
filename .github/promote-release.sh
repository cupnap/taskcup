#!/usr/bin/env bash
set -euo pipefail

files=$(mktemp -d)
trap 'rm -rf "$files"' EXIT
api="repos/$GITHUB_REPOSITORY/releases"
tag=${GITHUB_REF#refs/tags/}
version=${tag#v}
release=$(gh api "$api/$RELEASE_ID")
if ! jq -e --arg tag "$tag" '
  .tag_name == $tag and .draft == false and .name == ("Taskcup "+$tag)
  and .prerelease == ($tag | contains("-"))
' <<< "$release" >/dev/null; then
  echo "Release $tag is not marked ready for promotion" >&2
  exit 1
fi
asset_id=$(jq -er '[.assets[] | select(.name == "image-digests.json" and .state == "uploaded")]
  | select(length == 1) | .[0].id | select(type == "number")' <<< "$release")
manifest="$files/image-digests.json"
gh api -H 'Accept: application/octet-stream' "$api/assets/$asset_id" > "$manifest"
gh attestation verify "$manifest" --repo "$GITHUB_REPOSITORY" \
  --signer-workflow "$GITHUB_REPOSITORY/.github/workflows/release.yml" \
  --source-digest "$GITHUB_SHA" --source-ref "$GITHUB_REF" --deny-self-hosted-runners

images=$(jq -er --arg version "$version" '
  select(.version == $version) | .images |
  select((map(.name) | sort) == (["api","web","postgres","extract","backup"] | map("ghcr.io/cupnap/taskcup-"+.) | sort)) |
  select(all(.[]; .digest | test("\\Asha256:[0-9a-f]{64}\\z"))) |
  .[] | [.name,.digest] | @tsv
' "$manifest")
while IFS=$'\t' read -r name digest; do
  skopeo inspect --raw --retry-times 3 "docker://$name@$digest" >/dev/null
done <<< "$images"

aliases=$(gh api --paginate "$api" |
  jq -r '.[] | select(.draft == false and (.prerelease == false or (.tag_name | contains("-")))) | .tag_name' |
  node .github/release-version.mjs published-aliases "$version")
while IFS= read -r alias; do
  [[ -n $alias ]] || continue
  while IFS=$'\t' read -r name digest; do
    bash .github/check-release-ref.sh
    skopeo copy --all --preserve-digests "docker://$name@$digest" "docker://$name:$alias"
    actual=$(skopeo inspect --raw --retry-times 3 "docker://$name:$alias" | sha256sum)
    if [[ sha256:${actual%% *} != "$digest" ]]; then
      echo "Registry digest mismatch for $name:$alias" >&2
      exit 1
    fi
  done <<< "$images"
done <<< "$aliases"
