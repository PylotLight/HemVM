#!/usr/bin/env bash
# Opt-in integration test. Restarts the dedicated Ferritin VM only.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
active=$(docker context show)
guest() { limactl shell --workdir=/ ferritin "$@"; }
case "${1:-}" in
  --restart)
    bash scripts/guest.sh ready ;;
  --disposable)
    PLATFORM=linux/arm64 bash scripts/run.sh --check
    scratch=$(mktemp -d /private/tmp/ferritin-cycle.XXXXXXXX)
    export LIMA_HOME="$scratch"
    cleanup() {
      if [[ -d $scratch/ferritin ]]; then
        limactl stop ferritin || true
        limactl delete ferritin || { echo "Left test VM in $scratch" >&2; return 1; }
      fi
      rm -rf -- "$scratch"
    }
    trap cleanup EXIT
    limactl start -y --timeout=10m --name=ferritin \
      --set '.portForwards[1].hostPort = 18299 | .portForwards[2].hostPort = 18280' vm/lima.yaml
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - bin/ferritin-nasd web/index.html vm/hemlin-nasd.service |
      guest sudo -n sh -ec "$(cat vm/install.sh)"
    ;;
  *) echo "usage: bash tests/lifecycle.sh --disposable|--restart" >&2; exit 2 ;;
esac
# Guard against interrupting containers or a running OS build.
guest bash -ec '
  [[ -z $(docker ps -q) ]]
  ! pgrep -x make >/dev/null || exit 1
'
unit=hemlin-nasd.service
if [[ $1 == --restart ]] && guest test -f /etc/systemd/system/ferritin.service; then
  unit=ferritin.service
fi
guest systemctl is-active "$unit"
boot=$(guest cat /proc/sys/kernel/random/boot_id)
probe=$(guest mktemp -d /var/tmp/ferritin-probe.XXXXXXXX)
[[ $probe =~ ^/var/tmp/ferritin-probe\.[a-zA-Z0-9]{8}$ ]]
guest sh -ec 'printf "%s" "$1" > "$2/token"' sh "$boot" "$probe"
limactl stop ferritin
# Boot without redeploying. A reinstall would mask a disabled service.
limactl start -y --timeout=10m ferritin
[[ $(guest cat /proc/sys/kernel/random/boot_id) != "$boot" ]]
guest systemctl is-active "$unit"
guest bash -ec '
  [[ $(cat "$1/token") == "$2" ]]
  # SELinux relabel applies solely to the fresh guest-only directory.
  [[ $(docker run --rm -v "$1:/probe:ro,Z" busybox:1.37.0-musl cat /probe/token) == "$2" ]]
  rm "$1/token"
  rmdir "$1"
' bash "$probe" "$boot"
if [[ $1 == --disposable ]]; then
  curl -q --noproxy '*' -fsS --max-time 5 --retry 5 --retry-connrefused \
    http://127.0.0.1:18299/api/health | grep -F '"name":"hemlin"'
else
  bash scripts/vm.sh smoke
fi
[[ $(docker context show) == "$active" ]]
echo "Reboot, service autostart, guest bind mount, persistence and Docker context passed"
