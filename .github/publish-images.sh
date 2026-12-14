#!/usr/bin/env bash
set -euo pipefail

artifacts=$1
layouts=$(mktemp -d)
trap 'rm -rf "$layouts"' EXIT
images=(api web postgres extract backup)
registry=ghcr.io/cupnap

remote_index() {
  if ! skopeo inspect --raw --retry-times 3 "docker://$1" > "$layouts/remote.json" 2> "$layouts/remote.err"; then
    if ! grep -Eiq 'manifest unknown|name unknown' "$layouts/remote.err"; then
      cat "$layouts/remote.err" >&2
      return 1
    fi
    : > "$layouts/remote.json"
  fi
}
index_digest() {
  local sum
  sum=$(sha256sum "$1")
  printf 'sha256:%s\n' "${sum%% *}"
}
platform_digests() {
  jq -ce '[.manifests[]? | select(.platform.os == "linux") | [.platform.architecture, .digest]] | sort' "$1"
}

declare -A digests published
for image in "${images[@]}"; do
  name="$registry/taskcup-$image"
  digest=$(python3 .github/merge-image-index.py \
    "$artifacts/images-amd64/$image.tar" "$artifacts/images-arm64/$image.tar" "$layouts/$image")
  digests[$image]=$digest
  remote_index "$name:$VERSION"
  if [[ -s "$layouts/remote.json" ]]; then
    published[$image]=$(index_digest "$layouts/remote.json")
    # BuildKit's SBOM and provenance descriptors can change on a full rerun.
    # Preserve the original index if its runnable images are identical.
    if [[ ${published[$image]} != "$digest" ]]; then
      existing=$(platform_digests "$layouts/remote.json")
      built=$(platform_digests "$layouts/$image/blobs/sha256/${digest#sha256:}")
      if [[ $existing != "$built" ]]; then
        echo "Refusing to replace existing $name:$VERSION (${published[$image]})" >&2
        exit 1
      fi
    fi
  fi
done

for image in "${images[@]}"; do
  name="$registry/taskcup-$image"
  digest=${digests[$image]}
  if [[ -z ${published[$image]:-} ]]; then
    remote_index "$name:$VERSION"
    if [[ -s "$layouts/remote.json" ]]; then
      echo "Refusing to replace newly published $name:$VERSION" >&2
      exit 1
    fi
    bash .github/check-release-ref.sh
    skopeo copy --all --preserve-digests "oci:$layouts/$image" "docker://$name:$VERSION"
  else
    digest=${published[$image]}
    echo "Reusing $name:$VERSION ($digest)"
  fi
  remote_index "$name:$VERSION"
  if [[ $(index_digest "$layouts/remote.json") != "$digest" ]]; then
    echo "Registry digest mismatch for $name:$VERSION" >&2
    exit 1
  fi
  jq -nc --arg name "$name" --arg digest "$digest" '{name:$name,digest:$digest}' >> "$layouts/subjects.jsonl"
done

subjects=$(jq -cs '{include:.}' "$layouts/subjects.jsonl")
printf 'subjects=%s\n' "$subjects" >> "$GITHUB_OUTPUT"
