#!/usr/bin/env bash
# Fixed transport helpers called by the Blood lifecycle controller.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
case "${1:-}" in
  check)
    limactl validate vm/lima.yaml
    grep -Eq '^    digest: sha256:[0-9a-f]{64}$' vm/lima.yaml
    command -v docker
    bash scripts/build-in-guest.sh --check
    ;;
  ready)
    cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
    limactl shell --workdir=/ ferritin bash -ec '
      source /etc/os-release
      [[ $ID == fedora && $VERSION_ID == 45 && $(uname -m) == aarch64 ]]
      docker info --format "{{.ServerVersion}}"
    '
    ;;
  deploy)
    cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
    PLATFORM=linux/arm64 bash scripts/run.sh --check
    COPYFILE_DISABLE=1 tar -cf - bin/ferritin-nasd web/index.html vm/ferritin.service |
      limactl shell --workdir=/ ferritin sudo -n sh -ec '
        set -eu
        command -v lsblk
        command -v systemctl
        stage=$(mktemp -d)
        trap "rm -rf -- \"$stage\"" EXIT
        tar --no-same-owner -xf - -C "$stage"
        install -D -m 755 "$stage/bin/ferritin-nasd" /opt/ferritin/bin/ferritin-nasd
        install -D -m 644 "$stage/web/index.html" /opt/ferritin/web/index.html
        install -m 644 "$stage/vm/ferritin.service" /etc/systemd/system/
        restorecon -RF /opt/ferritin /etc/systemd/system/ferritin.service
        systemd-analyze verify /etc/systemd/system/ferritin.service
        systemctl daemon-reload
        systemctl enable ferritin.service
        systemctl restart ferritin.service
        systemctl is-active ferritin.service
      '
    ;;
  smoke)
    url=http://127.0.0.1:18199
    curl -q --noproxy '*' -fsS --max-time 3 --retry 5 --retry-connrefused "$url/api/health" | grep -F '"ok":true' | grep -F '"name":"ferritin"'
    inventory=$(curl -q --noproxy '*' -fsS --max-time 5 "$url/api/inventory")
    printf '%s\n' "$inventory" | grep -F '"type":"disk"'
    printf '%s\n' "$inventory" | bin/ferritin audit
    curl -q --noproxy '*' -fsS --max-time 5 -H 'Content-Type: application/json' -d '{"verb":"lsblk"}' "$url/api/jobs" | grep -F '"state":"done"'
    curl -q --noproxy '*' -fsS --max-time 5 "$url/" | grep -i '<title>.*ferritin'
    ;;
  *) exit 2 ;;
esac
