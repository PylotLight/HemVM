#!/usr/bin/env bash
# Called after boot by the Hemlin controller. No Docker or host mounts.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib-instance.sh
source scripts/lib-env.sh
flags=$(hemlin_env BLOOD_BUILD_FLAGS '--opt z --lto full')
instance=$(ferritin_instance)
ferritin_valid_name "$instance" || { echo "Invalid Hemlin instance name: $instance" >&2; exit 2; }
export LIMA_HOME="${LIMA_HOME:-$(ferritin_home "$instance")}"
export BLOOD_DIR="${BLOOD_DIR:-$HOME/repos/Personal/bloodos/vendor/blood-0.0.25}"
[[ ${PLATFORM:-linux/arm64} == linux/arm64 ]] || { echo "The Lima guest is ARM64" >&2; exit 2; }
PLATFORM=linux/arm64 bash scripts/build.sh --check

inputs() {
  COPYFILE_DISABLE=1 tar -cf - nasd/*.blood nasd/package.lock nasd/*.c \
    -C "$BLOOD_DIR" blood share std-store
}

case "${1:-}" in
  --check)
    # Exercise packing without opening a connection or requiring a VM.
    inputs | tar -tf - | grep -x 'std-store/sysroot.k2'
    exit 0 ;;
  '') ;;
  *) echo "usage: bash scripts/build-in-guest.sh [--check]" >&2; exit 2 ;;
esac
cmp vm/lima.yaml "$LIMA_HOME/$instance/lima.yaml"
mkdir -p bin
stage=$(mktemp bin/.ferritin-nasd.XXXXXXXX)
trap 'rm -f "$stage"' EXIT

# Only the resulting ELF is returned on stdout. Build in a private directory
# on the VM disk rather than consuming RAM for the unpacked compiler.
# Perf pass (docs/perf.md): size-first codegen; override with
# HEMVM_BLOOD_BUILD_FLAGS (legacy HEMLIN_/FERRITIN_ still read). The flags
# travel as an argument, not the env.
inputs | limactl shell --workdir=/ "$instance" bash -ec '
  source /etc/os-release
  [[ "$ID" == fedora && "$VERSION_ID" == 45 && $(uname -m) == aarch64 ]]
  command -v clang ld.lld gcc tar >&2
  work=$(mktemp -d /var/tmp/ferritin-build.XXXXXXXX)
  trap "rm -rf -- \"$work\"" EXIT
  tar --no-same-owner -xf - -C "$work"
  cd "$work/nasd"
  BLOOD_CPU=generic "$work/blood" build --release $1 -o "$work/ferritin-nasd" >&2
  cat "$work/ferritin-nasd"
' bash "$flags" > "$stage"
file "$stage" | grep -E 'ELF.*aarch64'
chmod 755 "$stage"
mv -f "$stage" bin/ferritin-nasd
echo "Built bin/ferritin-nasd in the Hemlin guest"
