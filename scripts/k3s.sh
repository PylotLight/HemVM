#!/usr/bin/env bash
# Isolated admin client and SSH forwards. No writes to ~/.kube/config.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib-instance.sh
instance=$(ferritin_instance)
ferritin_valid_name "$instance" || { echo "Invalid Ferritin instance name: $instance" >&2; exit 2; }
export LIMA_HOME="${LIMA_HOME:-$(ferritin_home "$instance")}"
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
connect() {
  local ip
  created=0
  ip=$(guest_ip)
  stage=$(mktemp "$vm/.kubeconfig.XXXXXXXX")
  # Only unwind a master opened by this invocation. Existing clients
  # may rely on a previously established connection.
  trap 'rm -f "$stage"; if ((created)); then tunnel -O exit || true; fi' EXIT
  # ServiceLB uses netfilter, so Lima's socket discovery cannot see its ports.
  if ! connected; then
    tunnel -o ControlMaster=yes -o ControlPersist=no -o ExitOnForwardFailure=yes \
      -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -fNT \
      -L 127.0.0.1:16443:127.0.0.1:6443 \
      -L "127.0.0.1:18081:$ip:8081" -L "127.0.0.1:18082:$ip:8082" \
      -L "127.0.0.1:18083:$ip:8083"
    created=1
  fi
  guest sudo -n cat /etc/rancher/k3s/k3s.yaml |
    sed -e 's|https://127\.0\.0\.1:6443$|https://127.0.0.1:16443|' \
        -e "s/: default$/: $instance/" > "$stage"
  # Fail closed if a changed kubeconfig could direct kubectl elsewhere.
  [[ $(grep -Ec '^[[:space:]]*server:' "$stage") == 1 ]]
  grep -qx '    server: https://127\.0\.0\.1:16443' "$stage"
  kubectl --kubeconfig "$stage" --context "$instance" wait --for=condition=Ready node/$instance --timeout=120s
  mv -f "$stage" "$KUBECONFIG"
  trap - EXIT
  echo "KUBECONFIG=$KUBECONFIG"
}
cmp vm/lima.yaml "$vm/lima.yaml"
case "${1:-}" in
  up)
    bash scripts/guest.sh ready
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - scripts/k3s-install.sh vm/ferritin-k3s.service |
      guest env FERRITIN_NODE_NAME="$instance" bash -ec '
        work=$(mktemp -d)
        trap "rm -rf -- \"$work\"" EXIT
        cd "$work"
        tar -xf - --strip-components=1
        sed -i "s/--node-name=ferritin/--node-name=$FERRITIN_NODE_NAME/" ferritin-k3s.service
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
