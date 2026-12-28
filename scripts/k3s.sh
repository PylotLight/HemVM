#!/usr/bin/env bash
# Isolated admin client and SSH forwards. No writes to ~/.kube/config.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib-instance.sh
instance=$(hemvm_instance)
hemvm_valid_name "$instance" || { echo "Invalid Hemlin instance name: $instance" >&2; exit 2; }
export LIMA_HOME="${LIMA_HOME:-$(hemvm_home "$instance")}"
vm=$LIMA_HOME/$instance
export KUBECONFIG="$vm/kubeconfig"
umask 077
guest() { limactl shell --workdir=/ "$instance" "$@"; }
tunnel() { ssh -F "$vm/ssh.config" -S "$vm/sock/k3s.sock" "$@" "lima-$instance"; }
connected() { tunnel -O check 2>/dev/null; }
guest_ip() {
  local address
  address=$(guest ip -4 -o addr show dev eth0 scope global | awk '{split($4,a,"/"); print a[1]}')
  [[ $address =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  echo "$address"
}
portal_up() {
  curl -q --noproxy '*' -fs --max-time 3 http://127.0.0.1:18199/api/health |
    grep -F '"name":"hemlin"' | grep -Fq '"ok":true'
}

# Old masters may have a pod IP or a lost lease as the destination.
# OpenSSH requires the original destination to cancel a forward. Only
# retire our dedicated master if it owns the conflicting listener and
# carries no other TCP listeners. Never signal a PID or touch ssh.sock.
owns_bindings() {
  local check pid listeners
  check=$(tunnel -O check 2>&1) || return 1
  [[ $check =~ pid=([0-9]+) ]] || return 1
  pid=${BASH_REMATCH[1]}
  listeners=$(lsof -nP -a -p "$pid" -iTCP -sTCP:LISTEN -Fn) || return 1
  grep -Fxq "n127.0.0.1:$1" <<<"$listeners" || return 1
  ! grep -Ev '^n127\.0\.0\.1:(16443|1808[123]|18199)$' <<<"$listeners" | grep '^n' >/dev/null
}

connect() {
  local ip port spec attempt
  local forwards=(-L 127.0.0.1:16443:127.0.0.1:6443)
  # Use guest hostPorts. Pod addresses and the eth0 lease can both change.
  for port in 8081 8082 8083; do
    forwards+=(-L "127.0.0.1:1$port:127.0.0.1:$port")
  done
  created=0
  ip=$(guest_ip)
  stage=$(mktemp "$vm/.kubeconfig.XXXXXXXX")
  # On failure only unwind a master opened by this invocation.
  trap 'rm -f "$stage"; if ((created)); then tunnel -O exit || true; fi' EXIT
  guest sudo -n cat /etc/rancher/k3s/k3s.yaml |
    sed -e 's|https://127\.0\.0\.1:6443$|https://127.0.0.1:16443|' \
        -e "s/: default$/: $instance/" > "$stage"
  # Fail closed if a changed kubeconfig could direct kubectl elsewhere.
  [[ $(grep -Ec '^[[:space:]]*server:' "$stage") == 1 ]]
  grep -qx '    server: https://127\.0\.0\.1:16443' "$stage"
  if connected; then
    # Identical mux requests are idempotent. Fill missing listeners and
    # migrate the old node-IP target without dropping the API connection.
    tunnel -O forward -L "${forwards[1]}"
    for port in 8081 8082 8083; do
      spec="127.0.0.1:1$port:127.0.0.1:$port"
      if tunnel -O forward -L "$spec" 2>/dev/null; then continue; fi
      if tunnel -O cancel -L "127.0.0.1:1$port:$ip:$port" 2>/dev/null; then
        tunnel -O forward -L "$spec"
      else
        owns_bindings "1$port" || { echo "Cannot replace listener on 1$port" >&2; return 1; }
        tunnel -O exit
        # The mux acknowledges exit before it has closed its listeners.
        for attempt in {1..30}; do
          [[ -S $vm/sock/k3s.sock ]] || break
          sleep 0.1
        done
        [[ ! -S $vm/sock/k3s.sock ]] || { echo 'Old k3s master did not exit' >&2; return 1; }
        break
      fi
    done
  fi
  if ! connected; then
    tunnel -o ControlMaster=yes -o ControlPersist=no -o ExitOnForwardFailure=yes \
      -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -fNT "${forwards[@]}"
    created=1
  fi
  kubectl --kubeconfig "$stage" --context "$instance" wait --for=condition=Ready node/$instance --timeout=120s
  # A cluster can be installed before the portal. Leave a healthy
  # hostagent mapping alone, and never evict a foreign port owner.
  if ! portal_up && guest curl -q --noproxy '*' -fs --max-time 3 http://127.0.0.1:8199/api/health |
      grep -Fq '"name":"hemlin"'; then
    tunnel -O forward -L 127.0.0.1:18199:127.0.0.1:8199
    portal_up || { echo 'Portal forward failed on 18199' >&2; return 1; }
  fi
  mv -f "$stage" "$KUBECONFIG"
  trap - EXIT
  echo "KUBECONFIG=$KUBECONFIG"
}
cmp vm/lima.yaml "$vm/lima.yaml"
case "${1:-}" in
  up)
    bash scripts/guest.sh ready
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - scripts/k3s-install.sh vm/hemlin-k3s.service |
      guest env HEMVM_NODE_NAME="$instance" bash -ec '
        work=$(mktemp -d)
        trap "rm -rf -- \"$work\"" EXIT
        cd "$work"
        tar -xf - --strip-components=1
        sed -i "s/--node-name=hemlin/--node-name=$HEMVM_NODE_NAME/" hemlin-k3s.service
        bash k3s-install.sh
      '
    connect
    ;;
  connect) connect ;;
  disconnect)
    if connected; then tunnel -O exit; fi
    ;;
  status)
    connected
    kubectl --context "$instance" get nodes -o wide
    kubectl --context "$instance" get pods,svc -A
    ;;
  forward)
    # Other ServiceLB TCP ports. The tunnel lasts until Ctrl-C.
    [[ $# == 3 && $2 =~ ^[1-9][0-9]{0,4}$ && $3 =~ ^[1-9][0-9]{0,4}$ ]] || exit 2
    (( $2 <= 65535 && $3 >= 1024 && $3 <= 65535 )) || exit 2
    ip=$(guest_ip)
    exec ssh -F "$vm/ssh.config" -S none -o ExitOnForwardFailure=yes -NT \
      -L "127.0.0.1:$3:$ip:$2" "lima-$instance"
    ;;
  *) echo "usage: bash scripts/k3s.sh up|connect|disconnect|status|forward GUEST_PORT HOST_PORT" >&2; exit 2 ;;
esac
