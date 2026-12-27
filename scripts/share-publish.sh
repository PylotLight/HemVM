#!/usr/bin/env bash
# Guest-local share publication state — scripted and idempotent
# (docs/shares.md). scripts/share-packages.sh installs the optional
# packages. Deploy the socket helper and daemon before running this script.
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
[[ -x /opt/ferritin/bin/helper ]]
systemctl is-active --quiet ferritin-helper.socket
exec 9>/run/ferritin-publish.lock
flock -x 9
nasd_unit=hemlin-nasd.service
if [[ -f /etc/systemd/system/ferritin.service ]]; then
  if [[ -f /etc/systemd/system/hemlin-nasd.service ]]; then
    echo "Both Hemlin and legacy daemon units exist." >&2
    exit 1
  fi
  nasd_unit=ferritin.service
fi
nasd_dropins=/etc/systemd/system/$nasd_unit.d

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

# --- service drop-in --------------------------------------------------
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
mkdir -p "$nasd_dropins"
write_unit_fragment "$nasd_dropins/share-publish.conf" <<'DROPIN_FERRITIN'
[Unit]
Wants=smb.service nfs-server.service
After=smb.service nfs-server.service
[Service]
Environment=FERRITIN_NFS_DIR=/etc/exports.d
Environment=FERRITIN_SAMBA_DIR=/etc/samba/ferritin
Environment=FERRITIN_ACL_GROUP=shareteam
ReadWritePaths=/etc/exports.d /etc/samba/ferritin
Environment=FERRITIN_SELINUX_CONTEXT=samba_share_t
DROPIN_FERRITIN

# Retire the old registry handovers. Only the socket helper reloads
# servers, so the daemon no longer needs any private Samba or NFS state.
for unit in smb nfs-server; do
  legacy=/etc/systemd/system/$unit.service.d/ferritin.conf
  if [[ -f $legacy ]]; then
    rm -f "$legacy"
    changed=1
    units_changed=1
  fi
done
for path in /var/lib/samba/lock/msg.lock /var/lib/samba/private/msg.sock \
  /var/lib/samba/lock/names.tdb /var/lib/nfs /var/lib/nfs/etab /var/lib/nfs/.etab.lock; do
  if [[ -e $path && $(stat -c %U "$path") == ferritin ]]; then
    chown -h root:root "$path"
    changed=1
  fi
done
if [[ $(stat -c '%U:%G:%a' /var/lib/samba/private) != root:root:700 ]]; then
  install -d -o root -g root -m 0700 /var/lib/samba/private
  changed=1
fi
for dir in /etc/exports.d /etc/samba/ferritin; do
  if [[ ! -d $dir || $(stat -c '%U:%G:%a' "$dir") != ferritin:ferritin:755 ]]; then
    install -d -m 0755 -o ferritin -g ferritin "$dir"
    changed=1
    units_changed=1
  fi
done

# --- the smb.conf include (docs/shares.md: at the end of the file) ----
include_line='include = /etc/samba/ferritin/ferritin.conf'
if grep -qxF "$include_line" /etc/samba/smb.conf; then
  :
else
  printf '%s\n' "$include_line" >>/etc/samba/smb.conf
  changed=1
  units_changed=1
  echo "added the smb.conf include"
fi

restorecon -RF "$nasd_dropins" /etc/samba/smb.conf \
  /etc/exports.d /etc/samba/ferritin
systemctl daemon-reload
systemd-analyze verify "$nasd_unit" smb.service nfs-server.service
for unit in nfs-server.service smb.service; do
  if ! systemctl is-enabled --quiet "$unit"; then
    systemctl enable "$unit"
    changed=1
  fi
  if ! systemctl is-active --quiet "$unit"; then
    systemctl start "$unit"
    changed=1
    units_changed=1
  fi
done

publication_ready() {
  local state
  state=$(curl -q --noproxy '*' -fsS --max-time 5 http://127.0.0.1:8199/api/onboarding) || return 1
  [[ $state == *'"publication":"ready"'* ]] || return 1
  runuser -u ferritin -- cmp -s /var/lib/ferritin/exports/ferritin.exports /etc/exports.d/ferritin.exports &&
    runuser -u ferritin -- cmp -s /var/lib/ferritin/exports/ferritin.conf /etc/samba/ferritin/ferritin.conf
}
# Startup regenerates both managed copies and reloads both servers.
# Retry even when a previous attempt installed the drop-in before failing.
if ((units_changed)) || ! systemctl is-active --quiet "$nasd_unit" || ! publication_ready; then
  systemctl restart "$nasd_unit"
  changed=1
  for attempt in {1..60}; do
    if publication_ready 2>/dev/null; then break; fi
    sleep 1
  done
fi
# The daemon's first exportfs is what creates /var/lib/nfs/etab; an
# nfs-mountd started before that fails with "couldn't open etab" and its
# stale rpcbind registration hangs v3 mounts (seen live: mount.nfs stuck
# in D state). Restart it now that the real export table exists — a
# converged guest already has an active mountd and changes nothing.
# nfs-mountd is BindsTo=nfs-server, so the restart cascades into the
# oneshot nfs-server: give the units a bounded settle time instead of
# sampling them the same instant.
if ! systemctl is-active --quiet nfs-mountd; then
  systemctl restart nfs-mountd
  changed=1
fi
for unit in "$nasd_unit" nfs-server.service nfs-mountd.service smb.service; do
  state=""
  for attempt in {1..60}; do
    state=$(systemctl is-active "$unit") || true
    [[ $state == active ]] && break
    sleep 1
  done
  [[ $state == active ]] ||
    { echo "$unit stuck in $state" >&2; exit 1; }
  echo "$state"
done
publication_ready || { echo "share publication failed verification" >&2; exit 1; }

if ((changed)); then
  echo "share publication configured"
else
  echo "share publication converged"
fi
GUEST
