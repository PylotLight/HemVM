#!/usr/bin/env bash
# Fixed transport helpers called by the Blood lifecycle controller.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib-instance.sh
instance=$(ferritin_instance)
ferritin_valid_name "$instance" || { echo "Invalid Ferritin instance name: $instance" >&2; exit 2; }
export LIMA_HOME="${LIMA_HOME:-$(ferritin_home "$instance")}"
vm="$LIMA_HOME/$instance"
if [[ ${1:-} != check ]]; then
  cmp vm/lima.yaml "$vm/lima.yaml"
fi
case "${1:-}" in
  check)
    limactl validate vm/lima.yaml
    grep -Eq '^    digest: sha256:[0-9a-f]{64}$' vm/lima.yaml
    command -v docker
    bash scripts/build-in-guest.sh --check
    ;;
  ready)
    limactl shell --workdir=/ "$instance" bash -ec '
      source /etc/os-release
      [[ $ID == fedora && $VERSION_ID == 45 && $(uname -m) == aarch64 ]]
      docker info --format "{{.ServerVersion}}"
    '
    ;;
  deploy)
    PLATFORM=linux/arm64 bash scripts/run.sh --check
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - bin/ferritin-nasd web/index.html vm/hemlin-nasd.service |
      limactl shell --workdir=/ "$instance" sudo -n sh -ec "$(cat vm/install.sh)"
    ;;
  smoke)
    url=http://127.0.0.1:18199
    curl -q --noproxy '*' -fsS --max-time 3 --retry 45 --retry-delay 1 --retry-max-time 60 --retry-connrefused "$url/api/health" | grep -F '"ok":true' | grep -E '"name":"(hemlin|ferritin)"'
    inventory=$(curl -q --noproxy '*' -fsS --max-time 5 "$url/api/inventory")
    printf '%s\n' "$inventory" | grep -F '"type":"disk"'
    printf '%s\n' "$inventory" | bin/ferritin audit
    curl -q --noproxy '*' -fsS --max-time 5 -H 'Content-Type: application/json' -d '{"verb":"lsblk"}' "$url/api/jobs" | grep -F '"state":"done"'
    curl -q --noproxy '*' -fsS --max-time 5 "$url/" | grep -E '<title>(Hemlin|Ferritin) — Blood NAS</title>'
    ;;
  onboard)
    # First boot inside the guest: user, data disk, share — idempotent,
    # real loop devices and mounts. Network publication is opt-in.
    url=http://127.0.0.1:18199
    get() { curl -q --noproxy '*' -fsS --max-time 5 "$url$1"; }
    post() { curl -q --noproxy '*' -fsS --max-time 30 -H 'content-type: application/json' -d "$2" "$url$1"; }
    get /api/health | grep -E '"name":"(hemlin|ferritin)"'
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
