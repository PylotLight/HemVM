#!/usr/bin/env bash
# Opt-in integration test. Restarts the dedicated Ferritin VM only.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
[[ ${1:-} == --restart ]] || { echo "usage: bash tests/lifecycle.sh --restart" >&2; exit 2; }
cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
active=$(docker context show)
guest() { limactl shell --workdir=/ ferritin "$@"; }
bash scripts/guest.sh ready
# Guard against interrupting containers or a running OS build.
guest bash -ec '
  [[ -z $(docker ps -q) ]]
  ! pgrep -x make >/dev/null || exit 1
  systemctl is-active ferritin.service
'
boot=$(guest cat /proc/sys/kernel/random/boot_id)
probe=$(guest mktemp -d /var/tmp/ferritin-probe.XXXXXXXX)
[[ $probe =~ ^/var/tmp/ferritin-probe\.[a-zA-Z0-9]{8}$ ]]
guest sh -ec 'printf "%s" "$1" > "$2/token"' sh "$boot" "$probe"
bash scripts/vm.sh stop
# Boot without redeploying. A reinstall would mask a disabled service.
limactl start -y --timeout=10m ferritin
[[ $(guest cat /proc/sys/kernel/random/boot_id) != "$boot" ]]
guest systemctl is-active ferritin.service
guest bash -ec '
  [[ $(cat "$1/token") == "$2" ]]
  # SELinux relabel applies solely to the fresh guest-only directory.
  [[ $(docker run --rm -v "$1:/probe:ro,Z" busybox:1.37.0-musl cat /probe/token) == "$2" ]]
  rm "$1/token"
  rmdir "$1"
' bash "$probe" "$boot"
bash scripts/vm.sh smoke
[[ $(docker context show) == "$active" ]]
echo "Reboot, service autostart, guest bind mount, persistence and Docker context passed"
