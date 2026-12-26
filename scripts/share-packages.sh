#!/usr/bin/env bash
# Optional Fedora guest dependencies. Do not change the base instance
# template. The optional argument names the guest instance (default: the
# live ferritin guest); LIMA_HOME overrides the Lima home — the
# disposable tests run under a scratch one.
#   bash scripts/share-packages.sh [instance]
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="${LIMA_HOME:-$HOME/.ferritin-lima-v2}"
inst="${1:-ferritin}"
cmp vm/lima.yaml "$LIMA_HOME/$inst/lima.yaml"
# The rpm -q guard is the template's own provisioning pattern: a re-run
# on a converged guest skips dnf entirely. samba-client provides the
# smbclient the client-side proofs run with (the samba package alone
# ships only the server and libraries on Fedora 45).
limactl shell --workdir=/ "$inst" sudo -n \
  sh -ec 'rpm -q nfs-utils samba samba-client samba-common-tools acl >/dev/null 2>&1 ||
    dnf -y install nfs-utils samba samba-client samba-common-tools acl'
