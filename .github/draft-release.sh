#!/usr/bin/env bash
set -euo pipefail

script_dir=$(realpath "$(dirname "$0")")
cd "$1"
tag="v$VERSION"
ready_title="Taskcup $tag"
api="repos/$GITHUB_REPOSITORY/releases"
files=(install.sh taskcup-local.yaml "taskcup-$VERSION-compose.tar.gz" "taskcup-$VERSION-linux-x64.tar.gz"
  "taskcup-$VERSION-linux-arm64.tar.gz" SHA256SUMS image-digests.json)

expected_json=$(
  for name in "${files[@]}"; do
    sum=$(sha256sum "$name") || exit
    jq -nc --arg name "$name" --arg digest "sha256:${sum%% *}" '{name:$name,digest:$digest,state:"uploaded"}'
  done | jq -cs 'sort_by(.name)'
)

releases=$(gh api --paginate "$api" | jq -sc --arg tag "$tag" '[.[][] | select(.tag_name == $tag)]')
count=$(jq 'length' <<< "$releases")
if [[ $count == 0 ]]; then
  bash "$script_dir/check-release-ref.sh"
  release=$(gh api --method POST "$api" -f tag_name="$tag" -f name="Preparing $tag" \
    -F draft=true -F prerelease="$PRERELEASE" -F generate_release_notes=true)
elif [[ $count == 1 ]]; then
  release=$(jq -c '.[0]' <<< "$releases")
else
  echo "Multiple releases for $tag" >&2
  exit 1
fi
id=$(jq -er '.id | select(type == "number")' <<< "$release")

get_draft() {
  local draft
  draft=$(gh api "$api/$id")
  if ! jq -e --arg tag "$tag" '.draft == true and .tag_name == $tag' <<< "$draft" >/dev/null; then
    echo "Refusing to modify release $tag: release $id is no longer its draft" >&2
    return 1
  fi
  printf '%s\n' "$draft"
}
guard_draft() {
  bash "$script_dir/check-release-ref.sh"
  get_draft >/dev/null
}
list_assets() {
  gh api --paginate "$api/$id/assets" | jq -sc '[.[][]]'
}

get_draft >/dev/null
assets=$(list_assets)
# Check existing files before modifying the draft. Only an empty starter can be removed.
if ! jq -e --argjson expected "$expected_json" '
  (group_by(.name) | all(length == 1)) and
  all(.[]; . as $asset |
    any($expected[]; .name == $asset.name and
      (($asset.state == "uploaded" and .digest == $asset.digest) or
       ($asset.state == "starter" and $asset.size == 0))))
' <<< "$assets" >/dev/null; then
  echo "Refusing to replace existing draft assets for $tag: unexpected name, state or digest" >&2
  exit 1
fi

for name in "${files[@]}"; do
  asset=$(jq -c --arg name "$name" '.[] | select(.name == $name)' <<< "$assets")
  if [[ -n $asset ]]; then
    if jq -e '.state == "uploaded"' <<< "$asset" >/dev/null; then
      continue
    fi
    asset_id=$(jq -er '.id | select(type == "number")' <<< "$asset")
    if ! gh api "$api/assets/$asset_id" |
      jq -e --arg name "$name" '.name == $name and .state == "starter" and .size == 0' >/dev/null; then
      echo "Refusing to delete $name: it is no longer an empty starter asset" >&2
      exit 1
    fi
    guard_draft
    gh api --method DELETE "$api/assets/$asset_id"
  fi
  guard_draft
  # The release asset endpoint takes a binary request body keyed by release ID.
  printf 'Authorization: Bearer %s\n' "$GH_TOKEN" |
    curl --fail-with-body --silent --show-error --header @- --header 'Content-Type: application/octet-stream' \
      --data-binary "@$name" "https://uploads.github.com/$api/$id/assets?name=$name" >/dev/null
done

assets=$(list_assets | jq -c 'map({name,digest,state}) | sort_by(.name)')
if [[ $assets != "$expected_json" ]]; then
  echo "Incomplete release $tag: final draft asset names, states or digests differ" >&2
  exit 1
fi

bash "$script_dir/check-release-ref.sh"
draft=$(get_draft)
if [[ $(jq -r '.name' <<< "$draft") != "$ready_title" ]]; then
  gh api --method PATCH "$api/$id" -f tag_name="$tag" -f name="$ready_title" >/dev/null
  get_draft >/dev/null
fi
printf 'Draft %s is ready to publish. All %s asset names and SHA-256 digests verified.\n' \
  "$tag" "${#files[@]}" >> "$GITHUB_STEP_SUMMARY"
