#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd)
expected='Direct tests require both GITHUB_ACTIONS=true and --disposable-runner.'

for backend in installer linux; do
  for env_value in '' false; do
    status=0
    result=$(GITHUB_ACTIONS=$env_value "$root/$backend/test.sh" --disposable-runner /nonexistent 2>&1) || status=$?
    if [[ $status != 2 || $result != "$expected" ]]; then
      printf 'vm guard: %s did not explicitly reject direct execution: %s\n' "$backend" "$result" >&2
      exit 1
    fi
  done
  status=0
  result=$(GITHUB_ACTIONS=false TASKCUP_TEST_NO_KVM=1 "$root/$backend/test.sh" /nonexistent 2>&1) || status=$?
  if [[ $status != 2 || $result != "$expected" ]]; then
    printf 'vm guard: %s accepted a host without KVM or GitHub Actions: %s\n' "$backend" "$result" >&2
    exit 1
  fi
  status=0
  result=$(GITHUB_ACTIONS=true TASKCUP_TEST_NO_KVM=1 "$root/$backend/test.sh" /nonexistent 2>&1) || status=$?
  if [[ $status != 2 || $result != "$expected" ]]; then
    printf 'vm guard: %s did not require the direct-run flag: %s\n' "$backend" "$result" >&2
    exit 1
  fi
done
echo 'vm guard: direct system tests refused before validating artifacts or making changes'
