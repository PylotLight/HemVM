#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima"
url=http://127.0.0.1:18199
check() {
  limactl validate vm/lima.yaml
  image=$(awk '/- location:/ {print $3}' vm/lima.yaml | tr -d '"')
  image="$HOME/${image#\~/}"
  digest=$(awk -F: '/digest:/ {print $3}' vm/lima.yaml)
  printf '%s  %s\n' "$digest" "$image" | shasum -a 256 -c -
}
smoke() {
  curl -fsS --max-time 3 --retry 5 --retry-connrefused "$url/api/health" | grep -F '"ok":true'
  curl -fsS --max-time 5 "$url/api/inventory" | grep -F '"type":"disk"'
  curl -fsS --max-time 5 -H 'Content-Type: application/json' -d '{"verb":"lsblk"}' "$url/api/jobs" | grep -F '"state":"done"'
  curl -fsS --max-time 5 "$url/" | grep -i '<title>.*ferritin'
}
case "${1:-}" in
  check) check ;;
  start)
    check
    file bin/ferritin-nasd | grep -E 'ELF.*aarch64' || { echo "Build the arm64 daemon first" >&2; exit 1; }
    if [[ bin/ferritin-nasd -ot nasd/ferritin_host.c || bin/ferritin-nasd -ot nasd/main.blood ]]; then
      echo "Rebuild the stale daemon with ./scripts/build.sh" >&2
      exit 1
    fi
    if [[ -f "$LIMA_HOME/ferritin/lima.yaml" ]]; then
      limactl start -y ferritin
    else
      limactl start -y --name=ferritin vm/lima.yaml
    fi
    COPYFILE_DISABLE=1 tar -cf - bin/ferritin-nasd web/index.html vm/ferritin.service |
      limactl shell --workdir=/ ferritin sudo -n sh -ec '
        mkdir -p /opt/ferritin
        systemctl stop ferritin.service 2>/dev/null || true
        tar --no-same-owner -xf - -C /opt/ferritin
        install -m 644 /opt/ferritin/vm/ferritin.service /etc/systemd/system/
        systemctl daemon-reload
        systemctl enable --now ferritin.service
      '
    smoke ;;
  smoke) smoke ;;
  status) limactl list ferritin ;;
  stop) limactl stop ferritin ;;
  *) echo "usage: bash scripts/vm.sh check|start|status|smoke|stop" >&2; exit 2 ;;
esac
