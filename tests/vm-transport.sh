#!/usr/bin/env bash
# Exercise the SSH master and saved kubeconfig transaction without a VM.
set -euo pipefail
cd "$(dirname "$0")/.."
export HOME
HOME=$(mktemp -d)
trap 'rm -rf -- "$HOME"' EXIT
vm="$HOME/.hemlin-lima-hemlin/hemlin"
mkdir -p "$vm/sock"
cp vm/lima.yaml "$vm/lima.yaml"
export log="$HOME/calls" master="$HOME/master" portal="$HOME/portal"
unset LIMA_HOME HEMVM_INSTANCE HEMLIN_INSTANCE
limactl() {
  case "$*" in
    'list --format {{.Status}} hemlin') echo Running ;;
    'shell --workdir=/ hemlin ip -4 -o addr show dev eth0 scope global')
      echo "2: eth0 inet $lease/24 scope global eth0" ;;
    'shell --workdir=/ hemlin curl '*)
      [[ $mode != undeployed ]] || return 7
      echo '{"ok":true,"name":"hemlin"}' ;;
    'shell --workdir=/ hemlin sudo -n cat /etc/rancher/k3s/k3s.yaml')
      echo '    server: https://127.0.0.1:6443'
      if [[ $mode == duplicate ]]; then echo '    server: https://example.invalid'; fi ;;
    *) return 91 ;;
  esac
}
ssh() {
  echo "$*" >>"$log"
  [[ $* == *'/sock/k3s.sock '* && ${!#} == lima-hemlin ]] || return 93
  case "$*" in
    *'-O check'*) [[ -f $master ]] || return 1; echo 'Master running (pid=123)' >&2 ;;
    *'-O exit'*) rm -f "$master" ;;
    *'-O forward -L 127.0.0.1:18199:'*)
      [[ $mode != occupied ]] || return 1
      touch "$portal" ;;
    *'-O forward -L 127.0.0.1:18081:'*)
      [[ ! -s $master ]] ;;
    *'-O forward -L '*) return 0 ;;
    *'-O cancel -L '*)
      [[ $* == *"1:$(cat "$master"):8081 "* ]] || return 1
      : >"$master" ;;
    *'-fNT'*) [[ $mode != busy ]] || return 1; : >"$master" ;;
    *) return 92 ;;
  esac
}
lsof() {
  [[ $* == *'-p 123 '* ]] || return 1
  echo p123
  echo n127.0.0.1:16443
  if [[ $mode != foreign ]]; then echo n127.0.0.1:18081; fi
  if [[ $mode == shared ]]; then echo n127.0.0.1:19000; fi
}
curl() {
  [[ ${!#} == http://127.0.0.1:18199/api/health && -f $portal ]] || return 7
  echo '{"ok":true,"name":"hemlin"}'
}
kubectl() {
  echo "kubectl $*" >>"$log"
  [[ $* == *'--context hemlin wait --for=condition=Ready node/hemlin '* &&
     $mode != timeout && $mode != existing ]]
}
mkdir "$HOME/tools"
for tool in limactl ssh kubectl curl lsof; do
  { echo '#!/bin/bash'; declare -f "$tool"; echo "$tool \"\$@\""; } > "$HOME/tools/$tool"
  chmod +x "$HOME/tools/$tool"
done
export PATH="$HOME/tools:/usr/bin:/bin"
for mode in busy duplicate timeout existing success undeployed occupied migrate pod dhcp foreign shared; do
  export mode lease=192.0.2.12
  rm -f "$master" "$portal"
  touch "$portal"
  case $mode in
    existing) touch "$master" ;;
    undeployed|occupied|success) rm "$portal" ;;
    migrate) echo "$lease" >"$master" ;;
    pod|foreign|shared) echo 10.42.0.33 >"$master" ;;
    dhcp) echo "$lease" >"$master"; lease=192.0.2.51; rm "$portal" ;;
  esac
  expected=fail
  case $mode in success|undeployed|migrate|pod|dhcp) expected=pass ;; esac
  : >"$log"
  echo original >"$vm/kubeconfig"
  if bin/hemvm cluster connect; then
    [[ $expected == pass ]]
    grep -Fxq '    server: https://127.0.0.1:16443' "$vm/kubeconfig"
  else
    [[ $expected == fail && $(cat "$vm/kubeconfig") == original ]]
  fi
  ! compgen -G "$vm/.kubeconfig.*" >/dev/null || exit 1
  case $mode in
    timeout|occupied|pod|dhcp) grep -q -- '-O exit' "$log" ;;
    *) ! grep -q -- '-O exit' "$log" || exit 1 ;;
  esac
  case $mode in
    existing|duplicate|migrate|shared|foreign) ! grep -q -- '-fNT' "$log" || exit 1 ;;
    *) grep -qF -- '-L 127.0.0.1:16443:127.0.0.1:6443 -L 127.0.0.1:18081:127.0.0.1:8081 -L 127.0.0.1:18082:127.0.0.1:8082 -L 127.0.0.1:18083:127.0.0.1:8083' "$log" ;;
  esac
  case $mode in
    success|occupied|dhcp) grep -qF -- '-O forward -L 127.0.0.1:18199:127.0.0.1:8199' "$log" ;;
    *) ! grep -q '18199' "$log" || exit 1 ;;
  esac
  if [[ $mode == dhcp || $mode == migrate ]]; then
    grep -qF -- "-O cancel -L 127.0.0.1:18081:$lease:8081" "$log"
  fi
  if [[ $expected == pass ]]; then
    [[ -f $master && ! -s $master ]]
    bin/hemvm cluster connect
    [[ $(grep -c -- '-fNT' "$log" || true) -le 1 ]]
  fi
  if [[ $mode == duplicate || $mode == busy ]]; then
    ! grep -q kubectl "$log" || exit 1
  fi
done
echo 'SSH forward and credential rollback tests passed'
