#!/usr/bin/env bash
# Static linux-x86_64 hemvm for the x86_64 live guest (M2's guest proof,
# docs/package-management.md).
#
# One-shot builder: the x86_64 colima profile (the fleet's default
# aarch64 profile is untouched) IS the build environment — no container,
# so docker.io stays out of the critical path. The pinned linux Blood is
# downloaded into the VM; scripts/thorn-sdk.sh stamps its SDK per host
# (thorn/sdk/.stamp records the build host), so the mac and the VM never
# link each other's native objects. scripts/link's -static -no-pie path
# produces a static binary (no INTERP — it runs on the read-only
# squashfs root with no host libc). The result rides the guest data
# volume.
#
# Usage: bash scripts/build-linux.sh   (bin/hemvm-linux-x86_64)
set -euo pipefail
cd "$(dirname "$0")/.."
profile=hemlin-x64
blood_version=$(sed -n 's/.*toolchain: *"\([0-9.]*\)".*/\1/p' workspace.blood | head -1)
[[ -n $blood_version ]] || { echo "no toolchain pin in workspace.blood" >&2; exit 1; }

if ! colima list 2>/dev/null | awk 'NR > 1 { print $1 }' | grep -qx "$profile"; then
  colima start -p "$profile" --arch x86_64 --cpu 4 --memory 4 --disk 20
fi

colima ssh -p "$profile" -- bash -s <<EOF
  set -eu
  cd "$PWD"
  # The colima VM inherits the mac's proxy env (and apt conf); the
  # privoxy hop flaps, the direct route does not.
  unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy 2>/dev/null || true
  export no_proxy="*" NO_PROXY="*"
  export DEBIAN_FRONTEND=noninteractive
  sudo apt-get update -qq
  sudo apt-get install -y -qq --no-install-recommends \\
    clang cmake ninja-build git curl ca-certificates file jq xz-utils libarchive-tools >/dev/null
  if [[ ! -x /opt/blood/bin/blood ]]; then
    curl -fsSL --retry 3 -o /tmp/blood.tar.gz \\
      https://github.com/anomalyco/blood/releases/download/v$blood_version/blood-$blood_version-linux-x86_64.tar.gz
    sudo mkdir -p /opt/blood
    sudo tar xzf /tmp/blood.tar.gz -C /opt/blood
  fi
  blood=\$(find /opt/blood -name blood -type f | head -1)
  [[ -n \$blood ]] || { echo 'no blood binary in the tarball' >&2; exit 1; }
  export PATH=\$(dirname \$blood):\$PATH
  \$blood --version
  BLOOD=\$blood bash scripts/thorn-sdk.sh
  BLOOD=\$blood thorn/sdk/build-app hemvm.cli.main bin/hemvm-linux-x86_64
EOF