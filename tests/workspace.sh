#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1-}" in
  ''|--live) ;;
  *) echo 'usage: bash tests/workspace.sh [--live]' >&2; exit 2 ;;
esac
[[ $# -le 1 ]] || exit 2
scratch=$(mktemp -d /tmp/workspace-test.XXXXXXXX)
scratch=$(cd -P -- "$scratch" && pwd)
trap 'rm -rf -- "$scratch"' EXIT
project="$scratch/test project"
mkdir "$project" "$scratch/a,b"
ln -s "$HOME" "$scratch/home"
ln -s "$project" "$scratch/link"

# Guard tests cannot start a VM, even on a regression.
mkdir "$scratch/guards"
for tool in docker limactl; do ln -s /usr/bin/false "$scratch/guards/$tool"; done
reject() {
  local expected=$1 rc=0
  shift
  (
    trap - EXIT
    PATH="$scratch/guards:/usr/bin:/bin" bin/hemvm-tools workspace "$@"
  ) 2>/dev/null || rc=$?
  [[ $rc == "$expected" ]] || { echo "unexpected status $rc for $*" >&2; exit 1; }
}
reject 2 "$project" -- true
reject 2 --writable "$project" --
reject 2 --writable "$project" true true
reject 2 --writable '' -- true
for path in / /Users /tmp /private/tmp "$HOME" "$scratch/home" "$scratch/a,b" "$scratch/missing" -; do
  reject 1 --writable "$path" -- true
done
echo "Workspace opt-in and path guards passed"
run_mock() {
  local scenario=$1 expected=$2 actions=$3 rc=0
  local root="$scratch/$1"
  mkdir "$root"
  /bin/bash tests/workspace-mock.sh "$scenario" "$root" "$project" "$scratch/link" \
    >"$root/log" 2>&1 || rc=$?
  if [[ $rc != "$expected" || $(cat "$root/actions") != "$actions" ]]; then
    echo "unexpected $scenario status $rc or actions" >&2
    cat "$root/log" "$root/actions" >&2
    exit 1
  fi
  case "$scenario" in
    partial|delete_error|leftover|replace_home|replace_guest)
      [[ -e $root/session/dev && -e $root/session/marker ]]
      grep -Fq "LIMA_HOME=$root/session" "$root/log" ;;
    *) [[ ! -e $root/session ]] ;;
  esac
}
normal='create start shell ping command stop delete '
run_mock success 0 "$normal"
run_mock command_error 42 "$normal"
run_mock terminated 143 "$normal"
run_mock stop_error 0 "$normal"
run_mock delete_error 1 "$normal"
run_mock leftover 1 "$normal"
run_mock partial 1 'create '
run_mock start_error 23 'create start stop delete '
run_mock wrong_source 1 'create stop delete '
run_mock drift 1 'create start stop delete '
run_mock wrong_state 1 'create start stop delete '
run_mock extra 1 'create start shell stop delete '
run_mock readonly 1 'create start shell stop delete '
run_mock ping_error 1 'create start shell ping stop delete '
run_mock late_drift 1 'create start shell ping stop delete '
run_mock replace_home 1 'create start shell ping command '
run_mock replace_guest 1 'create start shell ping command '
echo "Mock workspace mount, drift and lifecycle checks passed"
[[ ${1-} == --live ]] || exit 0

before=$(docker context show)
token="workspace-$$-$RANDOM"
printf '%s\n' "$token" > "$project/input"
# Exercise a real host build, then change the source to distinguish the live
# mount from a copy baked into the image. No pre-existing project is used.
DOCKER_CONTEXT=invalid DOCKER_HOST=unix:///wrong BUILDX_BUILDER=invalid BUILDKIT_HOST=tcp://wrong \
  bin/hemvm-tools workspace --writable "$scratch/link" -- bash -seu -- "$project" "$token" <<'COMMAND'
[[ $PWD == "$1" && $LIMA_HOME == /private/tmp/fw.* ]]
[[ $DOCKER_HOST == "unix://$LIMA_HOME/dev/sock/docker.sock" && -z ${DOCKER_CONTEXT-} ]]
[[ -z ${BUILDX_BUILDER-}${BUILDKIT_HOST-} ]]
guest=$(limactl shell --workdir=/ dev -- docker info --format '{{.ID}}' </dev/null)
[[ -n $guest && $(docker info --format '{{.ID}}') == "$guest" ]]
docker build -t workspace-test -f - . <<'DOCKERFILE'
FROM busybox:1.37.0-musl
COPY input /built
DOCKERFILE
printf 'edited-%s\n' "$2" > input
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --mount "type=bind,src=$PWD,dst=/work" \
  workspace-test sh -ec 'cat /built /work/input > /work/output'
printf '%s\n' "$LIMA_HOME" > instance-path
COMMAND
[[ $(cat "$project/output") == "$token"$'\n'"edited-$token" ]]
[[ -O "$project/output" && -w "$project/output" ]]
instance=$(cat "$project/instance-path")
[[ $instance == /private/tmp/fw.* && ! -e $instance ]]
[[ $(docker context show) == "$before" ]]
echo "Docker build, live bind, Mac ownership, VM removal and context preservation passed"
