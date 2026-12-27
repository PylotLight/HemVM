#!/usr/bin/env bash
# Isolated acceptance check against a running native instance. Never use
# implicit Docker or Kubernetes contexts, or take over an existing namespace.
set -euo pipefail
cd "$(dirname "$0")/.."
instance=${1:-"$HOME/.ferritin-vm/native"}
socket="$instance/docker.sock"
config="$instance/kubeconfig"
[[ -S $socket && -f $config && -f $instance/hosts && -f $instance/state.ext4 ]]
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
unset KUBECONFIG DOCKER_DEFAULT_PLATFORM
engine() { docker --host "unix://$socket" "$@"; }
cluster() { kubectl --kubeconfig "$config" "$@"; }
[[ $(cluster config view --minify -o 'jsonpath={.clusters[0].cluster.server}') == https://127.0.0.1:26443 ]]
[[ $(engine info --format '{{.Name}}') == ferritin ]]
[[ $(engine run --rm --network none busybox:1.37.0-musl uname -m) == aarch64 ]]
cluster wait --for=condition=Ready node/ferritin --timeout=60s
curl -q --noproxy '*' -fsS --max-time 5 http://127.0.0.1:28199/api/health | grep -F '"name":"ferritin"'
ns="ferritin-native-$$-$RANDOM"
cluster create namespace "$ns"
trap 'cluster delete namespace "$ns" --timeout=120s' EXIT
cluster -n "$ns" create -f deploy/nginx.yaml
cluster -n "$ns" rollout status deployment/nginx --timeout=180s
cluster -n "$ns" wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/nginx --timeout=90s
[[ -z $(cluster -n "$ns" get service nginx -o 'jsonpath={.spec.ports[0].nodePort}') ]]
page=$(curl -q --noproxy '*' --retry 8 --retry-delay 1 --retry-all-errors \
    -fsS --max-time 5 http://127.0.0.1:28081/)
grep -F 'Welcome to nginx!' <<<"$page"
echo 'Native Docker, portal, k3s and ServiceLB passed'
