#!/usr/bin/env bash
set -euo pipefail

cache=$1
distro=$2
release=$3
sources=$(dirname -- "$0")/../vm-sources.conf
metadata=$(awk -v os="$distro:$release" '$1 == os {print $2, $3, $4}' "$sources")
if [[ -z $metadata ]]; then printf 'Unsupported test distribution %s %s\n' "$distro" "$release" >&2; exit 2; fi
read -r origin image checksums <<< "$metadata"
tool=${checksums,,}
tool=${tool%sums}sum
mkdir -p -- "$cache"
exec 9>"$cache/$image.lock"
flock 9

# Cache the verified digest beside the image for offline reruns.
if [[ -f $cache/$image && -f $cache/$image.digest ]] &&
  (cd -- "$cache" && "$tool" --status -c "$image.digest"); then
  printf '%s\n' "$image"
  exit
fi

partial=$(mktemp -d "$cache/.download.XXXXXXXX")
trap 'rm -rf -- "$partial"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
download() {
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --retry 3 "$origin/$1" -o "$partial/$1"
}
download "$checksums"
awk -v image="$image" '$2 == image || $2 == "*" image {print $1 "  " image}' \
  "$partial/$checksums" > "$partial/$image.digest"
[[ $(wc -l < "$partial/$image.digest") == 1 ]] || { echo "No unique checksum for $image" >&2; exit 1; }
download "$image"
(cd -- "$partial" && "$tool" --status -c "$image.digest")
chmod 0444 "$partial/$image" "$partial/$image.digest"
mv -f -- "$partial/$image" "$partial/$image.digest" "$cache/"
printf '%s\n' "$image"
