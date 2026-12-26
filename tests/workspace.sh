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
reject() {
  local expected=$1 rc=0
  shift
  (
    trap - EXIT
    limactl() { exit 99; }
    docker() { exit 99; }
    source scripts/workspace.sh "$@"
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
[[ ${1-} == --live ]] || exit 0

before=$(docker context show)
token="workspace-$$-$RANDOM"
printf '%s\n' "$token" > "$project/input"
# Exercise a real host build, then change the source to distinguish the live
# mount from a copy baked into the image. No pre-existing project is used.
DOCKER_CONTEXT=invalid DOCKER_HOST=unix:///wrong BUILDX_BUILDER=invalid BUILDKIT_HOST=tcp://wrong \
  bash scripts/workspace.sh --writable "$scratch/link" -- bash -seu -- "$project" "$token" <<'COMMAND'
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
