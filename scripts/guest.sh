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
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - bin/ferritin-nasd web/index.html vm/ferritin.service |
      limactl shell --workdir=/ ferritin sudo -n sh -ec "$(cat vm/install.sh)"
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
  onboard)
    # First boot inside the guest: user, data disk, share — idempotent,
    # real loop devices, real mount table. exportfs may be absent; the
    # share job degrades to a note instead of failing.
    url=http://127.0.0.1:18199
    get() { curl -q --noproxy '*' -fsS --max-time 5 "$url$1"; }
    post() { curl -q --noproxy '*' -fsS --max-time 30 -H 'content-type: application/json' -d "$2" "$url$1"; }
    get /api/health | grep -F '"name":"ferritin"'
    if ! get /api/users | grep -qF '"name":"admin"'; then
      post /api/users '{"name":"admin"}' | grep -F '"state":"done"'
    fi
    if ! get /api/disks | grep -qF '"name":"data0"'; then
      post /api/disks '{"name":"data0","size_mb":256}' | grep -F '"state":"done"'
    fi
    get /api/disks | grep -F '"name":"data0"' | grep -F '"mounted":true'
    if ! get /api/shares | grep -qF '"name":"data"'; then
      post /api/shares '{"name":"data","disk":"data0"}' | grep -F '"state":"done"'
    fi
    get /api/onboarding | grep -F '"complete":true'
    echo "Guest onboarding passed: user admin, data disk data0, share data"
    ;;
  *) exit 2 ;;
esac
