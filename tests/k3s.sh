#!/usr/bin/env bash
# Exercise both the builder and the runtime on the same ARM64 node.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# == 0 || ( $# == 1 && $1 == --keep ) ]] || exit 2
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
unset BUILDX_BUILDER BUILDKIT_HOST DOCKER_DEFAULT_PLATFORM
active=$(docker context show)
context=$(kubectl config current-context || true)
config=$HOME/.ferritin-lima-v2/ferritin/kubeconfig
cluster() { kubectl --kubeconfig "$config" --context ferritin "$@"; }
engine() { docker --context ferritin "$@"; }
bash scripts/docker.sh connect
bash scripts/k3s.sh connect
[[ $(cluster get node ferritin -o jsonpath='{.status.nodeInfo.architecture}') == arm64 ]]
ns=ferritin-test-$$-$RANDOM
cluster create namespace "$ns"
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ $rc != 0 ]]; then
    cluster -n "$ns" get pods,svc -o wide || true
    cluster -n "$ns" get events --sort-by=.lastTimestamp | tail -15 || true
  fi
  cluster delete namespace "$ns" --timeout=90s || rc=1
  for arch in arm64 amd64; do
    if engine image inspect "$ns:$arch" >/dev/null 2>&1; then
      engine image rm "$ns:$arch" >/dev/null || rc=1
    fi
  done
  exit "$rc"
}
trap cleanup EXIT
for arch in arm64 amd64; do
  case $arch in
    arm64) machine=aarch64; port=8083 ;;
    amd64) machine=x86_64; port=8082 ;;
  esac
  engine build --quiet --platform "linux/$arch" --provenance=false -t "$ns:$arch" - <<EOF
FROM busybox:1.37.0-musl
RUN test "\$(uname -m)" = "$machine"
USER 65534:65534
CMD ["sh","-ec","echo $ns \$(uname -m) > /tmp/index.html; exec httpd -f -h /tmp -p 8080"]
EOF
  [[ $(engine image inspect "$ns:$arch" --format '{{.Architecture}}') == "$arch" ]]
  [[ $(engine run --platform "linux/$arch" --rm --network none "$ns:$arch" uname -m) == "$machine" ]]
  cluster -n "$ns" create -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-$arch
spec:
  selector:
    matchLabels: {app: web-$arch}
  template:
    metadata:
      labels: {app: web-$arch}
    spec:
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 1
      containers:
        - name: web
          image: $ns:$arch
          imagePullPolicy: Never
          securityContext:
            allowPrivilegeEscalation: false
            runAsNonRoot: true
            capabilities: {drop: ["ALL"]}
            seccompProfile: {type: RuntimeDefault}
          readinessProbe:
            httpGet: {path: /, port: 8080}
            periodSeconds: 2
---
apiVersion: v1
kind: Service
metadata:
  name: web-$arch
spec:
  type: LoadBalancer
  selector: {app: web-$arch}
  ports:
    - {port: $port, targetPort: 8080}
EOF
  cluster -n "$ns" rollout status deployment/web-"$arch" --timeout=100s
  cluster -n "$ns" wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/web-"$arch" --timeout=100s
  url=http://127.0.0.1:1$port/
  body=$(curl -q --noproxy '*' -fsS --retry 8 --retry-delay 1 --retry-all-errors --max-time 3 "$url")
  [[ $body == "$ns $machine" ]]
  echo "$url returned $body"
done
[[ $(docker context show) == "$active" && $(kubectl config current-context || true) == "$context" ]]
if [[ ${1:-} == --keep ]]; then
  trap - EXIT
  echo "Retained namespace $ns and Docker images $ns:arm64 and $ns:amd64"
fi
