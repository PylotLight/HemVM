#!/usr/bin/env bash
# Exercise the SSH master and saved kubeconfig transaction without a VM.
set -euo pipefail
cd "$(dirname "$0")/.."
export HOME
HOME=$(mktemp -d)
trap 'rm -rf -- "$HOME"' EXIT
vm="$HOME/.ferritin-lima-v2/ferritin"
mkdir -p "$vm/sock"
cp vm/lima.yaml "$vm/lima.yaml"
export log="$HOME/calls"
limactl() {
  case "$*" in
    'shell --workdir=/ ferritin ip -4 -o addr show dev eth0 scope global')
      echo '2: eth0 inet 192.0.2.12/24 scope global eth0' ;;
    'shell --workdir=/ ferritin sudo -n cat /etc/rancher/k3s/k3s.yaml')
      echo '    server: https://127.0.0.1:6443'
      if [[ $mode == duplicate ]]; then echo '    server: https://example.invalid'; fi ;;
    *) return 91 ;;
  esac
}
ssh() {
  echo "$*" >>"$log"
  case "$*" in
    *'-O check'*) [[ $mode == existing ]] ;;
    *'-O exit'*) return 0 ;;
    *'-fNT'*) [[ $mode != busy ]] ;;
    *) return 92 ;;
  esac
}
kubectl() {
  echo kubectl >>"$log"
  [[ $mode == success ]]
}
export -f limactl ssh kubectl
for mode in busy duplicate timeout existing success; do
  export mode
  : >"$log"
  echo original >"$vm/kubeconfig"
  if bash scripts/k3s.sh connect; then
    [[ $mode == success ]]
    grep -Fxq '    server: https://127.0.0.1:16443' "$vm/kubeconfig"
  else
    [[ $mode != success && $(cat "$vm/kubeconfig") == original ]]
  fi
  ! compgen -G "$vm/.kubeconfig.*" >/dev/null || exit 1
  case $mode in
    duplicate|timeout) grep -q -- '-O exit' "$log" ;;
    *) ! grep -q -- '-O exit' "$log" || exit 1 ;;
  esac
  if [[ $mode == existing ]]; then
    ! grep -q -- '-fNT' "$log" || exit 1
  else
    grep -qF -- '-L 127.0.0.1:16443:127.0.0.1:6443 -L 127.0.0.1:18081:192.0.2.12:8081 -L 127.0.0.1:18082:192.0.2.12:8082' "$log"
  fi
  if [[ $mode == duplicate || $mode == busy ]]; then
    ! grep -q kubectl "$log" || exit 1
  fi
done
echo 'SSH forward and credential rollback tests passed'
