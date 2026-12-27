#!/usr/bin/env bash
# Retry the deferred part of tests/e2e.sh cleanup: stale workload namespaces
# and locally built app images. The e2e gate itself does not wait for k3s
# namespace termination on the 2-CPU/2-GiB reference node.
set -euo pipefail
cd "$(dirname "$0")/.."

export LIMA_HOME="$HOME/.hemlin-lima-hemlin"
vm="$LIMA_HOME/hemlin"
config="$vm/kubeconfig"
[[ -f $config ]] || { echo "No Hemlin kubeconfig at $config" >&2; exit 1; }
cluster() { kubectl --kubeconfig "$config" --context hemlin "$@"; }
engine() { docker --context hemlin "$@"; }

rc=0
for suffix in $(cluster get namespaces -o name 2>/dev/null |
  sed -n 's|^namespace/hemlin-e2e-||p'); do
  ns="hemlin-e2e-$suffix"
  echo "== cleanup namespace $ns"
  gone=0
  for attempt in {1..12}; do
    cluster delete namespace "$ns" --wait=false --ignore-not-found >/dev/null || rc=1
    for _ in {1..10}; do
      if ! cluster get namespace "$ns" >/dev/null 2>&1; then gone=1; break; fi
      sleep 2
    done
    (( gone )) && break
    echo "namespace $ns is still terminating; retry $attempt/12"
  done
  if (( gone )); then
    echo "cleaned: $ns"
  else
    echo "retained: $ns (retry with bash tests/e2e-cleanup.sh)" >&2
    rc=1
  fi
done

while IFS= read -r image; do
  [[ -n $image ]] || continue
  echo "== cleanup image $image"
  if engine image rm "$image" >/dev/null; then
    echo "cleaned: $image"
  else
    echo "retained: $image" >&2
    rc=1
  fi
done < <(engine image ls --format '{{.Repository}}:{{.Tag}}' 2>/dev/null |
  grep '^hemlin-e2e-app:' | sort -u)

exit "$rc"
