#!/usr/bin/env bash
# Full e2e: docker pull -> automatically usable in k3s, like Colima.
#
# The hemlin guest runs one k3s node whose cri-dockerd shares the Docker
# image store, so `docker --context hemlin pull` is the whole distribution
# step: no registry, no push. Each proof deploys a pulled (or locally built)
# image as a Deployment + Service, reaches it through ServiceLB on the Mac
# loopback AND through cluster DNS, then writes and reads data back.
#
# The 2 GiB guest hosts the small workloads together and ClickHouse last with
# its memory measured. Sizing notes: docs/e2e.md. Usage:
#
#   bash tests/e2e.sh          # run, then remove the namespace and test images
#   bash tests/e2e.sh --keep   # keep namespace, images and ServiceLB tunnels
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# == 0 || ( $# == 1 && $1 == --keep ) ]] || exit 2
keep=${1:-}
export LIMA_HOME="$HOME/.hemlin-lima-hemlin"
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
unset BUILDX_BUILDER BUILDKIT_HOST DOCKER_DEFAULT_PLATFORM
active=$(docker context show)
context=$(kubectl config current-context || true)
vm=$HOME/.hemlin-lima-hemlin/hemlin
config=$vm/kubeconfig
cluster() { kubectl --kubeconfig "$config" --context hemlin "$@"; }
engine() { docker --context hemlin "$@"; }
guest_ip() {
  local address
  address=$(limactl shell --workdir=/ hemlin ip -4 -o addr show dev eth0 scope global |
    awk '{split($4,a,"/"); print a[1]}')
  [[ $address =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  echo "$address"
}

bin/hemvm-tools docker connect
bin/hemvm cluster connect
node_ip=$(guest_ip)

ns=hemlin-e2e-$$-$RANDOM
cluster create namespace "$ns"
here() { cluster -n "$ns" "$@"; }

# ServiceLB publishes via netfilter, which Lima's socket discovery cannot see,
# so every localhost check needs its own SSH forward. One master per port.
tunnels=()
tunnel_up() { # name guest_port host_port
  local name=$1 guest=$2 host=$3
  tunnel_down "$name" || true
  ssh -F "$vm/ssh.config" -S "$vm/sock/e2e-$name.sock" \
    -o ControlMaster=yes -o ControlPersist=no -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -fNT \
    -L "127.0.0.1:$host:$node_ip:$guest" lima-hemlin
  for _ in {1..20}; do
    nc -z -w 1 127.0.0.1 "$host" 2>/dev/null && return 0
    sleep 0.5
  done
  echo "tunnel $name did not open 127.0.0.1:$host -> $node_ip:$guest" >&2
  return 1
}
tunnel_down() { # name
  # -O needs the destination even on macOS ssh (same pattern as bin/hemvm cluster).
  ssh -F "$vm/ssh.config" -S "$vm/sock/e2e-$1.sock" -O exit lima-hemlin >/dev/null 2>&1 || true
  rm -f "$vm/sock/e2e-$1.sock"
}

# A client pod is done when it reaches Succeeded (or Failed); then read its logs.
pod_finished() { # name timeout_seconds
  local name=$1 deadline=$(( $(date +%s) + ${2:-90} )) phase
  while (( $(date +%s) < deadline )); do
    phase=$(here get pod "$name" -o jsonpath='{.status.phase}' 2>/dev/null || true)
    [[ $phase == Succeeded || $phase == Failed ]] && return 0
    sleep 1
  done
  return 1
}
client_pod() { # name image args...
  local name=$1 image=$2
  shift 2
  here run "$name" --image="$image" --image-pull-policy=IfNotPresent \
    --restart=Never --overrides='{"spec":{"automountServiceAccountToken":false}}' \
    --command -- "$@" >/dev/null
}
expect_log() { # name pattern
  local out
  out=$(here logs "$1" 2>/dev/null || true)
  grep -qF "$2" <<<"$out" || { echo "expected '$2' in pod $1:" >&2; printf '%s\n' "$out" >&2; return 1; }
  echo "$out" | grep -F "$2"
}

# metrics-server needs a scrape cycle before a new pod reports. Retry, then
# degrade to "n/a" — the memory figure is evidence, not a proof gate.
top_mem() { # label-selector
  local out
  for _ in {1..15}; do
    out=$(here top pod -l "$1" --no-headers 2>/dev/null | awk '{print $3}') || true
    [[ -n $out ]] && { echo "$out"; return 0; }
    sleep 4
  done
  return 1
}

built=()
cleanup() {
  local rc=$? t
  trap - EXIT
  if [[ $rc != 0 || $keep != --keep ]]; then
    for t in ${tunnels[@]+"${tunnels[@]}"}; do tunnel_down "${t%%:*}"; done
  fi
  if [[ $rc != 0 ]]; then
    here get pods,svc -o wide || true
    here get events --sort-by=.lastTimestamp | tail -20 || true
  fi
  if [[ $keep == --keep ]]; then
    echo "Retained namespace $ns, images ${built[*]:-none} and tunnels ${tunnels[*]:-none}."
    echo "Close a tunnel later with: ssh -F $vm/ssh.config -S $vm/sock/e2e-NAME.sock -O exit"
  else
    here delete namespace "$ns" --wait=false || true
    local gone=0
    for _ in {1..20}; do
      if ! here get namespace "$ns" >/dev/null 2>&1; then gone=1; break; fi
      sleep 0.5
    done
    if (( ! gone )); then
      echo "Retained namespace $ns; k3s teardown is still running."
      echo "Retry cleanup with: bash tests/e2e-cleanup.sh"
    fi
    for t in ${built[@]+"${built[@]}"}; do
      # The pod's container can still reference the image while the
      # namespace tears down; wait the container out, then report a
      # remaining conflict instead of failing an otherwise green gate.
      local waited=0
      while engine ps -a -q --filter "ancestor=$t" 2>/dev/null | grep -q . &&
            (( waited < 60 )); do
        sleep 1
        waited=$((waited + 1))
      done
      if engine image inspect "$t" >/dev/null 2>&1; then
        if ! engine image rm "$t" >/dev/null; then
          echo "Retained image $t; retry cleanup with: bash tests/e2e-cleanup.sh"
        fi
      fi
    done
  fi
  [[ $(docker context show) == "$active" && $(kubectl config current-context || true) == "$context" ]] || rc=1
  exit "$rc"
}
trap cleanup EXIT

# ---------------------------------------------------------------- mongo ----
# mongodb/mongodb-atlas-local:9 is the image the Mac workloads already use.
# It bundles mongod 9.0 plus the mongot (Atlas Search) JVM and self-initialises
# a single-node replica set. It must run WITHOUT a /data volume: the image
# ships /data pre-chowned for uid 1000, while an empty volume root is
# root:root 755, and mongot then dies with AccessDeniedException on /data/mongot.
mongo_image=mongodb/mongodb-atlas-local:9
echo "== mongo: pulling $mongo_image into the shared store (no push follows)"
engine pull "$mongo_image"
[[ $(engine image inspect --format '{{.Os}}/{{.Architecture}}' "$mongo_image") == linux/arm64 ]]
here apply -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: mongo
spec:
  replicas: 1
  selector: {matchLabels: {app: mongo}}
  template:
    metadata:
      labels: {app: mongo}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: mongo
          image: $mongo_image
          imagePullPolicy: IfNotPresent
          ports: [{containerPort: 27017}]
          readinessProbe:
            tcpSocket: {port: 27017}
            periodSeconds: 2
---
apiVersion: v1
kind: Service
metadata:
  name: mongo
spec:
  type: LoadBalancer
  selector: {app: mongo}
  ports:
    - {port: 27017, targetPort: 27017}
EOF
here rollout status deployment/mongo --timeout=240s
here wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/mongo --timeout=120s
mongo_lb=$(here get service/mongo -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
tunnel_up mongo 27017 17017
tunnels+=("mongo:17017")
# Client A writes and reads through cluster DNS; client B through the ServiceLB
# address. Both use the image's own mongosh.
client_pod mongo-dns "$mongo_image" \
  mongosh --quiet "mongodb://mongo:27017/e2e" --eval \
  'db.items.insertOne({via:"dns",ok:true}); print("MARKER " + db.items.findOne({via:"dns"}).ok)'
pod_finished mongo-dns 90 || { here logs mongo-dns --tail=10 || true; exit 1; }
dns_line=$(expect_log mongo-dns "MARKER true") || exit 1
echo "mongo DNS: $dns_line"
here delete pod mongo-dns --wait=false
client_pod mongo-lb "$mongo_image" \
  mongosh --quiet "mongodb://$mongo_lb:27017/e2e" --eval \
  'db.items.insertOne({via:"lb",ok:true}); print("MARKER " + db.items.findOne({via:"lb"}).ok)'
pod_finished mongo-lb 90 || { here logs mongo-lb --tail=10 || true; exit 1; }
lb_line=$(expect_log mongo-lb "MARKER true") || exit 1
echo "mongo ServiceLB IP: $lb_line"
here delete pod mongo-lb --wait=false
# Mac loopback: a raw OP_QUERY isMaster (admin.$cmd, {ismaster:1}) must come
# back through the ServiceLB tunnel. Verified against mongod 9.0: 304 bytes.
# Retry while the tunnel and mongod settle under load.
hello_bytes=0
for _ in {1..10}; do
  hello_bytes=$(printf '\x36\x00\x00\x00\x02\x00\x00\x00\x00\x00\x00\x00\xd4\x07\x00\x00admin.$cmd\x00\x00\x00\x00\x00\xff\xff\xff\xff\x13\x00\x00\x00\x10ismaster\x00\x01\x00\x00\x00\x00' |
    nc -w 3 127.0.0.1 17017 | wc -c | tr -d ' ')
  [[ $hello_bytes -ge 100 ]] && break
  sleep 1
done
[[ $hello_bytes -ge 100 ]] || { echo "mongo isMaster query got $hello_bytes bytes" >&2; exit 1; }
echo "mongo ServiceLB on 127.0.0.1:17017 answered the OP_QUERY isMaster with $hello_bytes bytes"
mongo_mem=$(top_mem app=mongo || echo "n/a")
echo "mongo working set: $mongo_mem (metrics-server)"

# ------------------------------------------------------------ postgres ----
# postgres:17 with trust auth. A psql client pod creates a table, inserts and
# selects through DNS; the Mac loopback proves the ServiceLB port responds.
postgres_image=postgres:17
echo "== postgres: pulling $postgres_image into the shared store"
engine pull "$postgres_image"
here apply -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: postgres
spec:
  replicas: 1
  selector: {matchLabels: {app: postgres}}
  template:
    metadata:
      labels: {app: postgres}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: postgres
          image: $postgres_image
          imagePullPolicy: IfNotPresent
          env: [{name: POSTGRES_HOST_AUTH_METHOD, value: trust}]
          ports: [{containerPort: 5432}]
          readinessProbe:
            exec: {command: [pg_isready, -U, postgres]}
            periodSeconds: 2
---
apiVersion: v1
kind: Service
metadata:
  name: postgres
spec:
  type: LoadBalancer
  selector: {app: postgres}
  ports:
    - {port: 5432, targetPort: 5432}
EOF
here rollout status deployment/postgres --timeout=180s
here wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/postgres --timeout=120s
tunnel_up postgres 5432 15432
tunnels+=("postgres:15432")
client_pod pg-client "$postgres_image" sh -ec "psql -U postgres -h postgres -v ON_ERROR_STOP=1 -tA <<SQL
CREATE TABLE e2e (k text primary key, v int);
INSERT INTO e2e VALUES ('hemlin', 6);
SELECT k || '=' || v FROM e2e;
SQL"
pod_finished pg-client 90 || { here logs pg-client --tail=10 || true; exit 1; }
pg_line=$(expect_log pg-client "hemlin=6") || exit 1
echo "postgres DNS: $pg_line"
here delete pod pg-client --wait=false
# A protocol-3.0 startup message for user/database postgres; the first reply
# byte must be 'R' (AuthenticationOk under trust).
pg_first=""
for _ in {1..10}; do
  pg_first=$(printf '\x00\x00\x00\x29\x00\x03\x00\x00user\x00postgres\x00database\x00postgres\x00\x00' |
    nc -w 3 127.0.0.1 15432 | head -c 1 | od -An -tx1 | tr -d ' \n')
  [[ $pg_first == 52 ]] && break
  sleep 1
done
[[ $pg_first == 52 ]] || { echo "postgres startup reply was $pg_first, expected 52 (R)" >&2; exit 1; }
echo "postgres ServiceLB on 127.0.0.1:15432 answered the wire startup with R"

# ------------------------------------------------------------- valkey ----
# valkey/valkey:8.0 is already in use on the Mac. Pin the ARM64 manifest so the
# native node runs it without emulation, then drive it with the plain RESP
# inline protocol: once from a client pod over DNS, once from the Mac.
valkey_image=valkey/valkey:8.0
echo "== valkey: pulling the ARM64 manifest of $valkey_image"
engine pull --platform linux/arm64 "$valkey_image"
[[ $(engine image inspect --format '{{.Os}}/{{.Architecture}}' "$valkey_image") == linux/arm64 ]]
here apply -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: valkey
spec:
  replicas: 1
  selector: {matchLabels: {app: valkey}}
  template:
    metadata:
      labels: {app: valkey}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: valkey
          image: $valkey_image
          imagePullPolicy: IfNotPresent
          args: [valkey-server, --save, "", --appendonly, "no"]
          ports: [{containerPort: 6379}]
          readinessProbe:
            exec: {command: [valkey-cli, ping]}
            periodSeconds: 2
---
apiVersion: v1
kind: Service
metadata:
  name: valkey
spec:
  type: LoadBalancer
  selector: {app: valkey}
  ports:
    - {port: 6379, targetPort: 6379}
EOF
here rollout status deployment/valkey --timeout=120s
here wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/valkey --timeout=120s
tunnel_up valkey 6379 16379
tunnels+=("valkey:16379")
client_pod vk-client busybox:1.37.0-musl sh -ec \
  'printf "SET hemlin-e2e dns-ok\r\nGET hemlin-e2e\r\n" | nc -w 5 valkey 6379;
   printf "DEL hemlin-e2e\r\n" | nc -w 5 valkey 6379'
pod_finished vk-client 90 || { here logs vk-client --tail=10 || true; exit 1; }
vk_line=$(expect_log vk-client "dns-ok") || exit 1
echo "valkey DNS: $(tail -1 <<<"$vk_line")"
here delete pod vk-client --wait=false
valkey_local=""
for _ in {1..10}; do
  valkey_local=$(printf 'SET hemlin-e2e mac-ok\r\nGET hemlin-e2e\r\n' |
    nc -w 3 127.0.0.1 16379 | tr -d '\r')
  [[ $valkey_local == *mac-ok* ]] && break
  sleep 1
done
[[ $valkey_local == *mac-ok* ]] || { echo "valkey ServiceLB round trip failed: $valkey_local" >&2; exit 1; }
echo "valkey ServiceLB on 127.0.0.1:16379: SET/GET from the Mac returned mac-ok"

# ------------------------------------------- local build, no registry ----
# The litellm pattern: docker build inside the guest, deploy straight from the
# shared store with imagePullPolicy Never. Nothing is pushed anywhere.
app_tag=hemlin-e2e-app:$RANDOM
echo "== local build: $app_tag (registry-free, litellm pattern)"
engine build --quiet --platform linux/arm64 --provenance=false -t "$app_tag" - <<EOF
FROM busybox:1.37.0-musl
RUN mkdir /www && echo built-locally-in-guest > /www/index.html
USER 65534:65534
CMD ["sh","-ec","exec httpd -f -h /www -p 8080"]
EOF
built+=("$app_tag")
here apply -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: local-app
spec:
  replicas: 1
  selector: {matchLabels: {app: local-app}}
  template:
    metadata:
      labels: {app: local-app}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: app
          image: $app_tag
          imagePullPolicy: Never
          ports: [{containerPort: 8080}]
          readinessProbe:
            httpGet: {path: /, port: 8080}
            periodSeconds: 2
---
apiVersion: v1
kind: Service
metadata:
  name: local-app
spec:
  type: LoadBalancer
  selector: {app: local-app}
  ports:
    - {port: 8080, targetPort: 8080}
EOF
here rollout status deployment/local-app --timeout=120s
here wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/local-app --timeout=120s
tunnel_up local-app 8080 18090
tunnels+=("local-app:18090")
app_body=$(curl -q --noproxy '*' -fsS --retry 8 --retry-delay 1 --retry-all-errors --max-time 3 \
  http://127.0.0.1:18090/)
[[ $app_body == built-locally-in-guest ]] || { echo "local app returned: $app_body" >&2; exit 1; }
echo "local build: ServiceLB on 127.0.0.1:18090 served '$app_body' (imagePullPolicy: Never)"

# ------------------------------------------------------------ clickhouse ----
# The heaviest in-use image, so it deploys last and its memory is measured.
# ClickHouse speaks SQL over plain HTTP, but since the 26.x image the
# entrypoint disables network access for user "default" unless
# CLICKHOUSE_USER/CLICKHOUSE_PASSWORD are set — so set them and use the
# http://user:password@host form (busybox wget understands it).
clickhouse_image=clickhouse/clickhouse-server:26.8.36.3
ch_pass=hemlin-e2e
echo "== clickhouse: pulling $clickhouse_image into the shared store"
engine pull "$clickhouse_image"
here apply -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: clickhouse
spec:
  replicas: 1
  selector: {matchLabels: {app: clickhouse}}
  template:
    metadata:
      labels: {app: clickhouse}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: clickhouse
          image: $clickhouse_image
          imagePullPolicy: IfNotPresent
          env:
            - {name: CLICKHOUSE_USER, value: default}
            - {name: CLICKHOUSE_PASSWORD, value: $ch_pass}
          ports: [{containerPort: 8123}]
          readinessProbe:
            httpGet: {path: /ping, port: 8123}
            periodSeconds: 2
---
apiVersion: v1
kind: Service
metadata:
  name: clickhouse
spec:
  type: LoadBalancer
  selector: {app: clickhouse}
  ports:
    - {port: 8123, targetPort: 8123}
EOF
here rollout status deployment/clickhouse --timeout=300s
here wait --for=jsonpath='{.status.loadBalancer.ingress[0].ip}' service/clickhouse --timeout=120s
tunnel_up clickhouse 8123 18123
tunnels+=("clickhouse:18123")
# Run one SQL statement through a disposable busybox pod (wget --post-data).
# The statement must not contain single quotes.
sql_pod() { # name sql
  client_pod "$1" busybox:1.37.0-musl sh -ec \
    "wget -qO /tmp/out --post-data='$2' http://default:$ch_pass@clickhouse:8123/ && cat /tmp/out"
  pod_finished "$1" 90 || { here logs "$1" --tail=5 || true; return 1; }
  local phase
  phase=$(here get pod "$1" -o jsonpath='{.status.phase}')
  [[ $phase == Succeeded ]] || {
    echo "clickhouse $1 finished as $phase:" >&2
    here logs "$1" --tail=5 >&2 || true
    return 1
  }
  here logs "$1"
}
sql_pod ch-ddl "CREATE TABLE IF NOT EXISTS e2e (k String, v UInt32) ENGINE = MergeTree ORDER BY k" >/dev/null
here delete pod ch-ddl --wait=false
sql_pod ch-insert 'INSERT INTO e2e FORMAT JSONEachRow {"k":"hemlin","v":7}' >/dev/null
here delete pod ch-insert --wait=false
ch_select=$(sql_pod ch-select "SELECT concat(k, toString(v)) FROM e2e")
[[ $ch_select == hemlin7 ]] || { echo "clickhouse select returned: $ch_select" >&2; exit 1; }
echo "clickhouse DNS: HTTP SQL created, inserted and selected hemlin7"
here delete pod ch-select --wait=false
ch_mac=""
for _ in {1..10}; do
  ch_mac=$(curl -q --noproxy '*' -fsS --max-time 5 -u "default:$ch_pass" --data-binary \
    "SELECT concat(k, toString(v)) FROM e2e" http://127.0.0.1:18123/ 2>/dev/null || true)
  [[ $ch_mac == hemlin7 ]] && break
  sleep 1
done
[[ $ch_mac == hemlin7 ]] || { echo "clickhouse ServiceLB returned: $ch_mac" >&2; exit 1; }
echo "clickhouse ServiceLB on 127.0.0.1:18123 read the same row back: hemlin7"
clickhouse_mem=$(top_mem app=clickhouse || echo "n/a")
echo "clickhouse working set: $clickhouse_mem (metrics-server)"

echo "E2E PASSED: pull/build into the Docker store -> Deployment -> ServiceLB + DNS -> data"
