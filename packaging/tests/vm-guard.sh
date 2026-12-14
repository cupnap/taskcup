# shellcheck shell=bash
backend=$1
shift
allow_direct=0
if [[ ${1:-} == --disposable-runner ]]; then allow_direct=1; shift; fi
if [[ ${2:-} == --disposable-runner ]]; then allow_direct=1; set -- "$1"; fi
direct=0
if [[ $(uname -m) != x86_64 || ! -c /dev/kvm || ! -r /dev/kvm || ! -w /dev/kvm || ${TASKCUP_TEST_NO_KVM:-0} == 1 ]]; then
  direct=1
fi
if (( direct || allow_direct )) && [[ ${GITHUB_ACTIONS:-} != true || $allow_direct != 1 ]]; then
  echo 'Direct tests require both GITHUB_ACTIONS=true and --disposable-runner.' >&2
  exit 2
fi
[[ $# == 1 ]] || { printf 'Usage: packaging/%s/test.sh RELEASE [--disposable-runner]\n' "$backend" >&2; exit 2; }
if [[ $backend == installer ]]; then
  [[ -f $1/install.sh ]] || { echo 'installer systems: release install.sh is missing' >&2; exit 1; }
else
  [[ -f $1 ]] || { echo 'linux systems: release archive is missing' >&2; exit 1; }
fi
if [[ ${TASKCUP_SYSTEM_QUEUED:-} != 1 ]]; then
  if command -v cpuq >/dev/null; then
    args=("$@")
    if (( allow_direct )); then args+=(--disposable-runner); fi
    export TASKCUP_SYSTEM_QUEUED=1
    exec cpuq run --cpus 2 --label "taskcup-$backend-system" -- "$0" "$backend" "${args[@]}"
  fi
  [[ ${GITHUB_ACTIONS:-} == true ]] || { echo 'The system tests require cpuq.' >&2; exit 2; }
fi
# shellcheck disable=SC2034 # Read by the calling test harness.
release=$(realpath -- "$1")
