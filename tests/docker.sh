#!/usr/bin/env bash
# Mock both programs in a subshell. No Docker daemon, VM or socket needed.
set -euo pipefail
cd "$(dirname "$0")/.."
expected='unix:///mock-home/.hemlin-lima-hemlin/hemlin/sock/docker.sock'
digest=$(printf '%064d' 1)
cid=$(printf '%064d' 2)

docker() {
  echo "docker $*" >>"$fixture/trace"
  [[ -z ${DOCKER_CONTEXT-}${DOCKER_HOST-}${BUILDX_BUILDER-}${BUILDKIT_HOST-} ]] || exit 33
  case "$*" in
    'context ls --format {{.Name}}')
      echo colima
      if [[ $mode != missing ]]; then echo hemlin; fi ;;
    "context create hemlin --docker host=$expected") ;;
    'context inspect hemlin --format {{.Endpoints.docker.Host}}')
      if [[ $mode == collision ]]; then echo unix:///other; else echo "$expected"; fi ;;
    '--context hemlin info --format {{.ID}}') echo hemlin-id ;;
    '--context hemlin version --format '*|'--context hemlin info --format '*) ;;
    '--context hemlin build --quiet -')
      definition=$(cat)
      token=$(sed -n 's/.*echo \([^ ]*\) > .*/\1/p' <<< "$definition")
      [[ -n $token ]]
      echo "$token" > "$fixture/token"
      [[ $definition == *"echo $token > /www/index.html"* ]] || exit 32
      echo "sha256:$digest" ;;
    '--context hemlin run --detach '*'--publish 127.0.0.1:8080:8080 sha256:'"$digest")
      if [[ $mode == busy ]]; then exit 19; fi
      echo "$cid" ;;
    "--context hemlin container rm --force $cid"|"--context hemlin image rm sha256:$digest") ;;
    *) exit 31 ;;
  esac
}

limactl() {
  [[ $LIMA_HOME == /mock-home/.hemlin-lima-hemlin &&
     $* == 'shell --workdir=/ hemlin docker --host unix:///var/run/docker.sock info --format {{.ID}}' ]] || exit 35
  if [[ $mode == wrongengine ]]; then echo wrong-id; else echo hemlin-id; fi
}

curl() {
  echo "curl $*" >>"$fixture/trace"
  case "$*" in
    *"--unix-socket ${expected#unix://} "*"http://localhost/_ping")
      if [[ $mode == unavailable ]]; then exit 7; fi
      echo OK ;;
    *"http://127.0.0.1:18080/")
      if [[ $mode == stale ]]; then echo unrelated; else cat "$fixture/token"; fi ;;
    *) exit 30 ;;
  esac
}

fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export fixture digest cid expected
for tool in curl docker limactl; do
  { echo '#!/bin/bash'; declare -f "$tool"; echo "$tool \"\$@\""; } > "$fixture/$tool"
  chmod +x "$fixture/$tool"
done

exercise() {
  local mode=$1 op=$2 expected_status=$3 rc
  set +e
  trace=$(
    exec 2>&1
    export mode PATH="$fixture:/usr/bin:/bin"
    unset LIMA_HOME LIMA_INSTANCE
    : > "$fixture/trace"
    export HOME=/mock-home DOCKER_CONTEXT=colima DOCKER_HOST=unix:///wrong HEMLIN_INSTANCE=hemlin
    unset HEMVM_INSTANCE HEMLIN_INSTANCE
    export BUILDX_BUILDER=elsewhere BUILDKIT_HOST=tcp://wrong
    bin/hemvm-tools docker "$op"
    rc=$?
    cat "$fixture/trace"
    exit "$rc"
  )
  rc=$?
  set -e
  [[ $rc == "$expected_status" ]] || { echo "$mode/$op failed with $rc: $trace" >&2; exit 1; }
}

exercise missing connect 0
[[ $trace == *"context create hemlin --docker host=$expected"* ]]
exercise ready connect 0
[[ $trace != *"context create"* && $trace == *"--context hemlin version"* ]]
exercise unavailable connect 1
[[ $trace != *"context create"* ]]
exercise collision connect 1
[[ $trace != *"--context hemlin"* && $trace != *"context create"* ]]
exercise collision smoke 1
[[ $trace != *"--context hemlin"* ]]
exercise wrongengine smoke 1
[[ $trace != *"--context hemlin build"* ]]
exercise ready smoke 0
[[ $trace == *"container rm --force $cid"*"image rm sha256:$digest"* ]]
exercise stale smoke 1
[[ $trace == *"container rm --force $cid"*"image rm sha256:$digest"* ]]
exercise busy smoke 19
[[ $trace != *"container rm"* && $trace == *"image rm sha256:$digest"* ]]
exercise ready benchmark 0
[[ $(grep -c 'ping_seconds' <<<"$trace") == 5 ]]
exercise ready unknown 2

echo "Docker context, isolation, smoke cleanup and benchmark tests passed"
