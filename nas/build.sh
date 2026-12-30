#!/bin/bash
# Build a bootable x86_64 UEFI image bundle (installer.iso + OVMF + SHA256SUMS).
# Run from a source checkout. Streams inputs because the Docker VM has its own filesystem.
set -euo pipefail
cd "$(dirname "$0")/.."

verbose=${HEMVM_VERBOSE:-0}
dest=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --verbose|-v) verbose=1 ;;
        --out) shift; dest=${1:?Missing value for --out} ;;
        --out=*) dest=${1#--out=} ;;
        -h|--help)
            echo "usage: nas/build.sh [--out DIR] [--verbose] [OUT_DIR]"
            exit 0 ;;
        -*) echo "Unknown option: $1" >&2; exit 2 ;;
        *) [ -z "$dest" ] || { echo "Unexpected argument: $1" >&2; exit 2; }; dest=$1 ;;
    esac
    shift
done
dest=${dest:-bin/nas-image}
test ! -e "$dest" || { echo "$dest already exists — remove it or pass --out with a new directory" >&2; exit 1; }

hemlin=${HEMLIN_SOURCE:-../hemlin}
iso=${HEMLIN_LIVE_ISO:-$hemlin/bin/gui/hemlin-os-0.3.0-x86_64-live.iso}
hw_tar=${HEMVM_HARDWARE_TAR:-}
if [ -z "$hw_tar" ] && [ -f bin/nas-deps/hardware.tar ]; then
    hw_tar=bin/nas-deps/hardware.tar
fi

mkdir -p "$(dirname "$dest")"
stage=$(mktemp -d "$dest.XXXXXXXX")
log=$(mktemp "${TMPDIR:-/tmp}/hemvm-iso-build.log.XXXXXXXX")
failed=0
cleanup() {
    rm -rf "$stage"
    if [ "$failed" -eq 0 ]; then rm -f "$log"; fi
}
on_err() {
    failed=1
    if [ "$verbose" -eq 0 ] && [ -s "$log" ]; then
        echo "--- Build log (last 60 lines): $log ---" >&2
        tail -n 60 "$log" >&2
    fi
}
trap cleanup EXIT
trap on_err ERR

step() { echo "$*"; }
run_quiet() {
    if [ "$verbose" -eq 1 ]; then
        "$@"
    else
        "$@" >>"$log" 2>&1
    fi
}

engine=(docker --context "${HEMVM_DOCKER_CONTEXT:-hemlin-native}")

step "Preparing build inputs..."
if [ -n "${HEMVM_LIMINE:-}" ]; then
    cp "$HEMVM_LIMINE" "$stage/BOOTX64.EFI"
else
    run_quiet curl -fLsS https://raw.githubusercontent.com/limine-bootloader/limine/v10.x-binary/BOOTX64.EFI -o "$stage/BOOTX64.EFI"
fi
cp "$iso" "$stage/live.iso"
cp "$hemlin/nasd/hemlin_host.c" "$stage/"
cp -R "$hemlin/web/portal" "$stage/"

if [ -n "$hw_tar" ]; then
    cp "$hw_tar" "$stage/hardware.tar"
else
    step "Building kernel & ZFS payload..."
    run_quiet "${engine[@]}" build -t hemvm-nas-hardware:local - <nas/hardware.Dockerfile
    if [ "$verbose" -eq 1 ]; then
        "${engine[@]}" run --rm hemvm-nas-hardware:local tar -C /payload -cf - . > "$stage/hardware.tar"
    else
        "${engine[@]}" run --rm hemvm-nas-hardware:local tar -C /payload -cf - . > "$stage/hardware.tar" 2>>"$log"
    fi
fi

step "Building ISO builder image..."
run_quiet "${engine[@]}" build -t hemvm-nas-iso:local - <nas/Dockerfile

step "Assembling ISO..."
mkdir "$stage/result"
tar_opts=(--no-xattrs)
if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then
    tar_opts+=(--no-mac-metadata)
fi
if [ "$verbose" -eq 1 ]; then
    COPYFILE_DISABLE=1 tar "${tar_opts[@]}" -cf - nas -C "$stage" BOOTX64.EFI live.iso hemlin_host.c portal hardware.tar |
        "${engine[@]}" run --network none -i --rm hemvm-nas-iso:local bash -ec 'tar --warning=no-unknown-keyword -xf - && bash nas/image.sh' |
        tar -C "$stage/result" -xf -
else
    COPYFILE_DISABLE=1 tar "${tar_opts[@]}" -cf - nas -C "$stage" BOOTX64.EFI live.iso hemlin_host.c portal hardware.tar 2>>"$log" |
        "${engine[@]}" run --network none -i --rm hemvm-nas-iso:local bash -ec 'tar --warning=no-unknown-keyword -xf - && bash nas/image.sh' 2>>"$log" |
        tar -C "$stage/result" -xf - 2>>"$log"
fi

step "Verifying checksums..."
run_quiet bash -c "cd \"$stage/result\" && shasum -a 256 -c SHA256SUMS"
mv "$stage/result" "$dest"
iso_size=$(du -h "$dest/installer.iso" | awk '{print $1}')
step "Built $dest/installer.iso ($iso_size)"
