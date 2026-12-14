#!/usr/bin/env bash

check_docker_name() {
  local kind=$1 name=$2 key=$3 expected=$4 label scope
  scope=.Labels
  if [[ $kind == container ]]; then scope=.Config.Labels; fi
  label="{{index $scope \"com.docker.compose.project\"}}/{{index $scope \"com.docker.compose.$key\"}}"
  if [[ $name == taskcup-migrate ]]; then
    label+='/{{index .Config.Labels "com.docker.compose.oneoff"}}'
  fi
  local actual
  actual=$(docker "$kind" inspect --format "$label" "$name" 2>/dev/null) || return 0
  if [[ $actual != "taskcup/$expected" ]]; then
    printf 'Docker %s %s belongs to a different installation. Free that name before retrying.\n' "$kind" "$name" >&2
    return 1
  fi
}

check_docker_resources() {
  local name
  for name in database backup-verification assets caddy-data caddy-config extract-socket; do
    check_docker_name volume "taskcup_$name" volume "$name" || return
  done
  for name in backend frontend database verification; do
    check_docker_name network "taskcup_$name" network "$name" || return
  done
  for name in postgres api web edge extract backup-db backup; do
    check_docker_name container "taskcup-$name-1" service "$name" || return
  done
  check_docker_name container taskcup-migrate service api/True
}
