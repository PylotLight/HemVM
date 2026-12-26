#!/usr/bin/env bash
# Run a registry-sourced AMD64 database with an ARM64 client over cluster DNS.
set -euo pipefail
cd "$(dirname "$0")/.."
export KUBECONFIG="$HOME/.ferritin-lima-v2/ferritin/kubeconfig"
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_DEFAULT_PLATFORM
bash scripts/k3s.sh connect
ns=ferritin-valkey-$$-$RANDOM
cluster() { kubectl --context ferritin "$@"; }
here() { cluster -n "$ns" "$@"; }
engine() { docker --context ferritin "$@"; }
cluster create namespace "$ns"
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ $rc != 0 ]]; then
    here get pods -o wide || true
    here logs cache --tail=20 || true
  fi
  cluster delete namespace "$ns" --timeout=100s || rc=1
  for tag in server client; do
    if engine image inspect "$ns:$tag" >/dev/null 2>&1; then
      engine image rm "$ns:$tag" >/dev/null || rc=1
    fi
  done
  exit "$rc"
}
trap cleanup EXIT
# Valkey 8.0.14 and BusyBox 1.37.0-musl multi-arch indexes.
bash scripts/image.sh amd64 valkey/valkey@sha256:26ee2f6b081262599637dc529105c70e068d35419dcb825de969874db6b153ac "$ns:server"
bash scripts/image.sh arm64 busybox@sha256:ab3c17bffe320906cb217e1ef8d840a2c188a4a133b53216f6f10acb6360981d "$ns:client"
# Keep Valkey's mappings below the x86-64 user address limit under qemu-user.
here run cache --env=QEMU_GUEST_BASE=0x800000000000 --image="$ns:server" \
  --image-pull-policy=Never --restart=Never --port=6379 --expose -- --save '' --appendonly no
here run client --image="$ns:client" --image-pull-policy=Never --restart=Never --command -- sleep 180
here wait --for=condition=Ready pod/cache pod/client --timeout=90s
[[ $(here exec cache -- uname -m) == x86_64 ]]
[[ $(here exec client -- uname -m) == aarch64 ]]
for attempt in {1..15}; do
  if [[ $(here exec cache -- valkey-cli ping) == PONG ]]; then break; fi
  sleep 1
done
response=$(here exec client -- sh -ec 'printf "SET ferritin %s\r\nGET ferritin\r\nQUIT\r\n" "$1" | nc -w 5 cache 6379' sh "$ns")
printf '%s\n' "$response" | tr -d '\r' | grep -Fx "$ns"
echo "ARM64 client read back its key from AMD64 Valkey via Kubernetes DNS"
