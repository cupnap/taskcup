#!/bin/sh
set -eu

env_file=${1:?Usage: compose.sh ENV_FILE [Compose arguments]}
shift
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
compose() {
  docker compose --env-file "$env_file" -f "$here/compose.yaml" "$@"
}

# Read the resolved version and effective images without opening service env files.
config=$(compose --profile '*' config --format json --no-env-resolution)
printf '%s\n' "$config" | jq -e '
  .["x-taskcup-release"] as $release |
  $release.version as $version |
  "(0|[1-9][0-9]*)" as $number |
  "("+$number+"|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)" as $identifier |
  if ($version | length > 128 or
      (test("\\A"+$number+"\\."+$number+"\\."+$number+"(-"+$identifier+"(\\."+$identifier+")*)?\\z") | not))
  then error("TASKCUP_VERSION must be a full release version, such as 1.1.0 or 1.1.0-rc.1")
  else
    .services as $services |
    {"migrate":"api","api-a":"api","api-b":"api","web-a":"web","web-b":"web",
     "postgres":"postgres","backup-db":"postgres","extract":"extract","site-backup":"backup"} |
    if any(to_entries[]; $services[.key].image != ("ghcr.io/cupnap/taskcup-"+.value+":"+$version))
       and $release.overrideVersion != $version
    then error("Image overrides are active. Clear them or update their images and set TASKCUP_IMAGE_OVERRIDE_VERSION to "+$version)
    else true end
  end
' >/dev/null
compose "$@"
