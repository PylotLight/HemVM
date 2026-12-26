#!/usr/bin/env bash
# Fixed transport helpers called by the Blood lifecycle controller.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima"
case "${1:-}" in
  check)
    limactl validate vm/lima.yaml
    image=$(awk '/- location:/ {print $3}' vm/lima.yaml | tr -d '"')
    image="$HOME/${image#\~/}"
    digest=$(awk -F: '/digest:/ {print $3}' vm/lima.yaml)
    printf '%s  %s\n' "$digest" "$image" | shasum -a 256 -c -
    ;;
  artifact)
    file bin/ferritin-nasd | grep -E 'ELF.*aarch64' || { echo "Build the arm64 daemon first" >&2; exit 1; }
    for source in nasd/*.blood nasd/*.c; do
      if [[ $source -nt bin/ferritin-nasd ]]; then
        echo "Rebuild the stale daemon with ./scripts/build.sh" >&2
        exit 1
      fi
    done
    ;;
  deploy)
    cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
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
