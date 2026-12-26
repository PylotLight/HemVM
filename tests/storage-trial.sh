#!/usr/bin/env bash
# Disposable StorageHost backend trial. No caller-supplied devices or mountpoints.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
limactl shell --workdir=/ ferritin sudo -n unshare --mount --propagation private bash -seu <<'GUEST'
set -o pipefail
for cmd in mdadm mkfs.btrfs btrfs losetup mount umount truncate; do
    command -v "$cmd" >/dev/null || { echo "Missing $cmd" >&2; exit 1; }
done
work=$(mktemp -d /var/tmp/ferritin-storage.XXXXXXXX)
loops=()
array=/dev/md/frt-${work##*.}
mounted=0
created=0
cleanup() {
    if ((mounted)); then umount "$work/data" || return 1; fi
    if ((created)); then mdadm --stop "$array" || return 1; fi
    for loop in "${loops[@]}"; do losetup -d "$loop" || return 1; done
    rm -f "$work/1.img" "$work/2.img"
    rmdir "$work/data" "$work"
}
mkdir "$work/data"
trap cleanup EXIT
for i in 1 2; do
    truncate -s 256M "$work/$i.img"
    loops+=("$(losetup --find --show "$work/$i.img")")
done
[[ ! -e "$array" ]]
mdadm --create "$array" --run --level=1 --raid-devices=2 --metadata=1.2 "${loops[@]}"
created=1
mdadm --detail --test "$array"
mkfs.btrfs "$array"
mount "$array" "$work/data"
mounted=1
btrfs subvolume create "$work/data/live"
echo original > "$work/data/live/probe"
btrfs subvolume snapshot -r "$work/data/live" "$work/data/before"
echo changed > "$work/data/live/probe"
umount "$work/data"
mounted=0
mount "$array" "$work/data"
mounted=1
[[ $(cat "$work/data/before/probe") == original ]]
[[ $(cat "$work/data/live/probe") == changed ]]
btrfs scrub start -B "$work/data"
mdadm --detail --test "$array"
echo "RAID1 and btrfs snapshot/remount/scrub passed"
GUEST
