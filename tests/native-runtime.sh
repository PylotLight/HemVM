#!/usr/bin/env bash
# Isolated acceptance check against a running native instance. Never use
# implicit Docker or Kubernetes contexts, or take over an existing namespace.
set -euo pipefail
cd "$(dirname "$0")/.."
instance=${1:-"$HOME/.hemlin-vm/native"}
phase=${2:-once}
token=${3:-}
preset=${4:-v1}
case $phase in
    once) [[ $# -le 1 ]] ;;
    seed|verify) [[ ( $# == 3 || $# == 4 ) && $token =~ ^[0-9a-f]{24}$ ]] ;;
    *) exit 2 ;;
esac
case $preset in
    v1) [[ $# -lt 4 ]]; api=26443; lb=28081 ;;
    runtime) api=36443; lb=38081 ;;
    reference) api=46443; lb=48081 ;;
    *) exit 2 ;;
esac
socket="$instance/docker.sock"
config="$instance/kubeconfig"
[[ -S $socket && -f $config && -f $instance/hosts && -f $instance/state.ext4 ]]
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
unset KUBECONFIG DOCKER_DEFAULT_PLATFORM
engine() { docker --host "unix://$socket" "$@"; }
cluster() { kubectl --kubeconfig "$config" "$@"; }
[[ $(cluster config view --minify -o 'jsonpath={.clusters[0].cluster.server}') == https://127.0.0.1:$api ]]
# A warm boot converges through transient k3s restarts: every boot
# brings a new VZ NAT address, the node record goes stale, and k3s
# exits once per stale-address update before settling. The dying
# instances answer /healthz for seconds too — require three
# consecutive answers before asserting anything.
stable=0
attempt=0
while [[ $attempt -lt 45 ]]; do
    attempt=$((attempt + 1))
    if cluster get --raw=/healthz >/dev/null 2>&1; then
        stable=$((stable + 1))
        if [[ $stable -ge 3 ]]; then break; fi
    else
        stable=0
    fi
    sleep 2
done
if [[ $stable -lt 3 ]]; then
    echo "Kubernetes API never became stable"
    exit 1
fi
case $(engine info --format '{{.Name}}') in
    hemlin) ;;
    *) echo "Unexpected native Docker engine hostname" >&2; exit 1 ;;
esac
[[ $(engine run --rm --network none busybox:1.37.0-musl uname -m) == aarch64 ]]
cluster wait --for=condition=Ready node/hemlin --timeout=60s
if [[ $preset != v1 ]]; then
    [[ $(cluster get node hemlin -o 'jsonpath={.status.nodeInfo.containerRuntimeVersion}') == docker://* ]]
fi
if [[ $preset == reference ]]; then
    # POST only through the private SSH forward for this disposable client.
    [[ -S $instance/portal.sock && $(cat "$instance/enroll/format") == hemlin-host-v2 ]]
    portal() {
        local path=$1
        shift
        curl -q --noproxy '*' -fsS --max-time 10 --unix-socket "$instance/portal.sock" "http://localhost$path" "$@"
    }
    enroll() { portal "/api/$1" -H 'Content-Type: application/json' -d "$2" | jq -e '.state == "done"' >/dev/null; }
    portal /api/health | jq -e '.ok == true' >/dev/null
    asset=$(portal /portal/ | grep -Eo '/portal/assets/live\.[a-f0-9]+\.wasm' | sort -u)
    [[ $asset =~ ^/portal/assets/live\.[a-f0-9]+\.wasm$ ]]
    hash=$(jq -er --arg path "web$asset" '.Packages[] | select(.Name=="nas") |
        .Files[] | select(.Path==$path) | .SHA256' "$instance/qualified.lock")
    [[ $hash =~ ^[a-f0-9]{64}$ && $(portal "$asset" | shasum -a 256) == "$hash  -" ]]
    if [[ $phase == seed ]]; then
        portal /api/onboarding | jq -e '.next == "user"' >/dev/null
        enroll users '{"name":"admin"}'
        enroll disks '{"name":"state","source":"state"}'
        enroll shares '{"name":"data","disk":"state"}'
    fi
    portal /api/users | jq -e '[.users[] | select(.name=="admin")] | length==1 and
        .[0].exists==true and .[0].uid==2000 and .[0].shell=="/bin/false"' >/dev/null
    portal /api/disks | jq -e 'any(.disks[]; .name=="state" and .mounted==true and .fs=="ext4")' >/dev/null
    portal /api/shares | jq -e 'any(.shares[]; .name=="data" and .disk=="state")' >/dev/null
    portal /api/onboarding | jq -e '.complete==true and .publication=="disabled"' >/dev/null
    echo "Reference portal, admin and local share passed on $phase"
fi
ns="hemlin-native-${token:-$$-$RANDOM}"
volume="$ns-data"
if [[ $phase == verify ]]; then
    # Verify existing resources before running anything that might create them.
    [[ $(cluster -n "$ns" get configmap restart-proof -o 'jsonpath={.data.token}') == "$token" ]]
    engine volume inspect "$volume" >/dev/null
    [[ $(engine run --rm --network none --mount "type=volume,src=$volume,dst=/data,readonly" \
        busybox:1.37.0-musl cat /data/token) == "$token" ]]
    echo "Docker volume and Kubernetes state survived restart"
else
    cluster create namespace "$ns"
    if [[ $phase == seed ]]; then
        cluster -n "$ns" create configmap restart-proof --from-literal="token=$token"
        engine volume create "$volume" >/dev/null
        engine run --rm --network none --mount "type=volume,src=$volume,dst=/data" \
            busybox:1.37.0-musl sh -ec 'test ! -e /data/token && echo "$1" > /data/token && sync' sh "$token"
    else
        trap 'cluster delete namespace "$ns" --timeout=120s' EXIT
    fi
    cluster -n "$ns" create -f deploy/nginx.yaml
fi
cluster -n "$ns" rollout status deployment/nginx --timeout=180s
cluster -n "$ns" wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/nginx --timeout=90s
[[ -z $(cluster -n "$ns" get service nginx -o 'jsonpath={.spec.ports[0].nodePort}') ]]
# After a warm boot the svclb pod restarts behind the converged
# node record: give the LoadBalancer route a minute to answer
# before failing the gate.
page=$(curl -q --noproxy '*' --retry 29 --retry-delay 2 --retry-all-errors \
    -fsS --max-time 5 "http://127.0.0.1:$lb/")
grep -F 'Welcome to nginx!' <<<"$page"
if [[ $phase == verify ]]; then
    cluster delete namespace "$ns" --timeout=120s
    engine volume rm "$volume"
fi
echo 'Native Docker, k3s and ServiceLB passed'
