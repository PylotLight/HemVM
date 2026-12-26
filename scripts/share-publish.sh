#!/usr/bin/env bash
# Guest-local share publication state — scripted and idempotent
# (docs/shares.md). scripts/share-packages.sh installs the optional
# packages; this adds the state the live verification left by hand: the
# ferritin and smb service drop-ins (publication variables,
# ReadWritePaths, the registry handover), the smb.conf include, the
# publication directories and the exportfs registry ownership.
#
# A fresh instance reaches full publication — NFS + Samba reachable,
# shareteam ACL inheritance — with no manual steps:
#
#   bash scripts/guest.sh deploy      # daemon + unit on the fresh guest
#   bash scripts/share-publish.sh     # packages + publication config
#   bash scripts/guest.sh onboard     # user -> disk -> share, published
#   bash scripts/share-publish.sh     # again: the onboarding user joins
#                                     # the ACL group; the run after
#                                     # that converges with nothing to do
#
# Every step is safe to re-run: a converged guest changes nothing and
# does not restart ferritin. The optional argument names the guest
# instance (default: the live ferritin guest); LIMA_HOME overrides the
# Lima home — the disposable tests run under a scratch one.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="${LIMA_HOME:-$HOME/.ferritin-lima-v2}"
inst="${1:-ferritin}"
cmp vm/lima.yaml "$LIMA_HOME/$inst/lima.yaml"
bash scripts/share-packages.sh "$inst"
limactl shell --workdir=/ "$inst" sudo -n bash -seu <<'GUEST'
set -euo pipefail
# Everything below converges. `changed` tracks modified state so a
# converged guest reports it; `units_changed` is the drop-in subset that
# justifies restarting the services.
changed=0
units_changed=0

# --- shareteam: the ACL group the drop-in grants ----------------------
if getent group shareteam >/dev/null 2>&1; then
  :
else
  groupadd shareteam
  changed=1
  echo "group shareteam created"
fi
# The onboarding user joins the ACL group once it exists. The grant
# itself only needs the group, but client access through the ACL runs
# with the user's memberships. On a fresh guest onboard creates the
# user after this script runs — re-run it once after onboarding (the
# run after that converges).
if id admin >/dev/null 2>&1 && ! id -nG admin | tr ' ' '\n' | grep -qx shareteam; then
  usermod -aG shareteam admin
  changed=1
  echo "admin joined shareteam"
fi

# --- service drop-ins (the verified live-guest state, byte for byte) ---
write_unit_fragment() { # write_unit_fragment <path> — new content on stdin
  local path=$1 tmp
  tmp=$(mktemp "$path.XXXXXX")
  cat >"$tmp"
  if [[ -f $path ]] && cmp -s "$tmp" "$path"; then
    rm -f "$tmp"
    return 0
  fi
  install -m 0644 "$tmp" "$path"
  rm -f "$tmp"
  changed=1
  units_changed=1
  echo "wrote $path"
}
mkdir -p /etc/systemd/system/ferritin.service.d /etc/systemd/system/smb.service.d
write_unit_fragment /etc/systemd/system/ferritin.service.d/share-publish.conf <<'DROPIN_FERRITIN'
[Service]
# Opt-in publication + group ACLs (docs/shares.md). ProtectSystem=strict
# makes everything outside ReadWritePaths read-only, and the reload
# helpers write host-side state: exportfs locks /var/lib/nfs/etab, and
# smbcontrol creates its registry socket and lock file under /var/lib.
# List semantics append to the ReadWritePaths the unit already has.
Environment=FERRITIN_NFS_DIR=/etc/exports.d
Environment=FERRITIN_SAMBA_DIR=/etc/samba/ferritin
Environment=FERRITIN_ACL_GROUP=shareteam
ReadWritePaths=/var/lib/nfs /var/lib/samba
# mkfs.ext4 leaves disks unlabeled; enforcing smbd/nfsd cannot traverse
# unlabeled_t (docs/shares.md).
Environment=FERRITIN_SELINUX_CONTEXT=samba_share_t
DROPIN_FERRITIN
write_unit_fragment /etc/systemd/system/smb.service.d/ferritin.conf <<'DROPIN_SMB'
[Service]
# The unprivileged ferritin service reloads published shares through
# smbcontrol, and the DGRAM registry directories must be owned by
# sec_initial_uid(): root for smbd, the ferritin user for its clients.
# names.tdb is opened O_RDWR by the client as well. Hand them over
# after every start, and back before the next one. The "-" ignores the
# first start, when they do not exist yet.
ExecStartPre=-/usr/bin/chown root:root /var/lib/samba/lock/msg.lock /var/lib/samba/private/msg.sock /var/lib/samba/lock/names.tdb
ExecStartPost=/usr/bin/chown ferritin:ferritin /var/lib/samba/lock/msg.lock /var/lib/samba/private/msg.sock /var/lib/samba/lock/names.tdb
DROPIN_SMB

# --- publication directories + registry ownership ----------------------
# The daemon writes the generated fragments into the two publication
# directories as ferritin; install -d creates them when absent and
# converges modes/owners when present. exportfs (ferritin) locks
# /var/lib/nfs/etab, so the directory is the ferritin user's. The smb
# drop-in hands the three registry files over around every smb start,
# but they only exist once smbd has run — seed the ownership here too
# so a fresh guest needs no manual chown.
for dir in /etc/exports.d /etc/samba/ferritin /var/lib/nfs; do
  install -d -m 0755 -o ferritin -g ferritin "$dir"
done
for path in /var/lib/samba/lock/msg.lock /var/lib/samba/private/msg.sock \
  /var/lib/samba/lock/names.tdb; do
  if [[ -e $path ]]; then
    chown ferritin:ferritin "$path"
  fi
done

# --- the smb.conf include (docs/shares.md: at the end of the file) ----
include_line='include = /etc/samba/ferritin/ferritin.conf'
if grep -qxF "$include_line" /etc/samba/smb.conf; then
  :
else
  printf '%s\n' "$include_line" >>/etc/samba/smb.conf
  changed=1
  echo "added the smb.conf include"
fi

# --- labels, units, services ------------------------------------------
# The unit fragments take systemd_unit_file_t, the include stays
# samba_etc_t, and the new directories get the file_contexts defaults
# the verified guest runs with (exports_t, samba_etc_t, var_lib_nfs_t).
restorecon -RF /etc/systemd/system/ferritin.service.d \
  /etc/systemd/system/smb.service.d /etc/samba/smb.conf \
  /etc/exports.d /etc/samba/ferritin /var/lib/nfs

systemctl daemon-reload
systemd-analyze verify ferritin.service smb.service
if ((units_changed)); then
  # try-restart is a no-op while a service is not running yet; the
  # fresh-instance path enables them right after the fragments land.
  systemctl try-restart smb.service ferritin.service
fi
systemctl enable --now nfs-server smb
systemctl is-active ferritin.service nfs-server smb.service

if ((changed)); then
  echo "share publication configured"
else
  echo "share publication converged"
fi
GUEST
