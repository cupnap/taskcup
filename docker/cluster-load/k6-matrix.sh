#!/usr/bin/env bash
set -euo pipefail

export LOAD_CPUS=${LOAD_CPUS:-${CPUQ_JOB:-0-7}}
base=$(git rev-parse --verify "${1:?Supply BASE_REF for the merge base of the two branches}^{commit}")
branch=$(git rev-parse --verify HEAD^{commit})
evidence=${EVIDENCE_DIR:-"$(git rev-parse --show-toplevel)/out/evidence"}
mkdir -p "$evidence"
matrix=$(mktemp -d "$evidence/k6-matrix.XXXXXXXX")
source=$(mktemp -d "$matrix/source.XXXXXXXX")
trap 'rm -r "$source"' EXIT

# Both versions come from commits, so edits to the working tree cannot leak into the samples.
mkdir "$source/branch" "$source/base"
git archive "$branch" | tar -xf - -C "$source/branch"
git archive "$base" | tar -xf - -C "$source/base"
here="$source/branch/docker/production"
mkdir -p "$source/base/docker/production"
cp "$here"/{release-compatibility.json,api-entrypoint.sh,verify-database.mjs} "$source/base/docker/production/"

branch_image="taskcup-api:k6-$BASHPID-branch"
base_image="taskcup-api:k6-$BASHPID-base"
printf 'Branch %s, base %s, CPU reservation %s\nLogs in %s\n' "$branch" "$base" "$LOAD_CPUS" "$matrix"
docker build -f "$here/Dockerfile" --target api --build-arg "TASKCUP_RELEASE_VERSION=$branch" -t "$branch_image" "$source/branch"
docker build -f "$here/Dockerfile" --target api --build-arg "TASKCUP_RELEASE_VERSION=$base" -t "$base_image" "$source/base"

overall=0
for rep in 1 2 3; do
  for stats in fresh stale; do
    for version in branch base; do
      image=$branch_image
      if [[ "$version" == base ]]; then image=$base_image; fi
      sample="$version-$stats-$rep"
      mkdir "$matrix/$sample"
      result=0
      TASKCUP_ROOT="$source/branch" EVIDENCE_DIR="$matrix/$sample" TASKCUP_LOAD_API_IMAGE="$image" TASKCUP_LOAD_STATS="$stats" \
        "$here/smoke.sh" k6 > "$matrix/$sample.log" 2>&1 || result=$?
      printf '%s exit=%s %s\n' "$sample" "$result" "$(date -Is)"
      if (( result )); then overall=1; fi
      # k6 exits 99 for threshold failures. An infrastructure failure invalidates the run.
      if (( result != 0 && result != 99 )); then
        tail -n 40 "$matrix/$sample.log" >&2
        exit "$result"
      fi
    done
  done
done
docker image rm "$branch_image" "$base_image" > /dev/null
exit "$overall"
