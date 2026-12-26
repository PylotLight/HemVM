#!/usr/bin/env bash
# Optional Fedora guest dependencies. Do not change the base instance template.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
limactl shell --workdir=/ ferritin sudo -n dnf -y install nfs-utils samba samba-common-tools acl
