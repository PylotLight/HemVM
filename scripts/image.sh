#!/usr/bin/env bash
# Pin a registry image to one Linux platform in Ferritin's shared Docker/k3s store.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# != 3 || ! $1 =~ ^(arm64|amd64)$ || ! $2 =~ ^[a-zA-Z0-9][a-zA-Z0-9._/@:-]*$ ||
      ! $3 =~ ^[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]]; then
  echo "usage: bash scripts/image.sh arm64|amd64 REGISTRY_IMAGE LOCAL_NAME:TAG" >&2
  exit 2
fi
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_DEFAULT_PLATFORM
engine() { docker --context ferritin "$@"; }
bash scripts/docker.sh connect
platform=linux/$1
source=$2
target=$3
repo=${source%@*}
if [[ ${repo##*/} == *:* ]]; then repo=${repo%:*}; fi
engine pull --platform "$platform" "$source"
# A plain tag of a multi-platform index would still select ARM64 on the node.
digest=$(engine image inspect --platform "$platform" --format '{{.Descriptor.digest}}' "$source")
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
ref=$repo@$digest
engine pull --platform "$platform" "$ref"
[[ $(engine image inspect --format '{{.Os}}/{{.Architecture}}' "$ref") == "$platform" ]]
if old=$(engine image inspect --format '{{.Descriptor.digest}}' "$target" 2>/dev/null); then
  [[ $old == "$digest" ]] || { echo "Refusing to replace $target. Choose a new tag." >&2; exit 1; }
else
  engine image tag "$ref" "$target"
fi
[[ $(engine image inspect --format '{{.Os}}/{{.Architecture}}' "$target") == "$platform" ]]
echo "$target is $ref ($platform). Use imagePullPolicy: Never on Ferritin."
