#!/usr/bin/env bash
# Fresh-instance share publication, end to end. A disposable guest under
# a scratch LIMA_HOME runs the whole scripted path — deploy,
# share-publish, onboard — and the published share is then proven from
# the client side: an NFS client mount (root-squashed client denied,
# shareteam member write, root read-back) and an authenticated Samba
# list/put/get. ACL inheritance is checked on the share and on a
# directory created through Samba. The second share-publish run must
# not restart the daemon and must hand the onboarding user the ACL
# group; the run after that converges with nothing to do. The instance
# is deleted on exit, like tests/lifecycle.sh --disposable.
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM=linux/arm64 bash scripts/run.sh --check
scratch=$(mktemp -d /private/tmp/ferritin-share.XXXXXXXX)
export LIMA_HOME="$scratch"
inst=ferritin
guest() { limactl shell --workdir=/ "$inst" "$@"; }
cleanup() {
  if [[ -d $scratch/$inst ]]; then
    limactl stop "$inst" || true
    limactl delete "$inst" || { echo "Left test VM in $scratch" >&2; return 1; }
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

# The byte-identical template the live guest runs; a scratch Lima home
# keeps the instance clear of the running ferritin guest (its host
# port forwards shift on their own — the saved template stays equal).
limactl start -y --timeout=10m --name="$inst" vm/lima.yaml

# guest.sh deploy's transport, against the disposable instance.
COPYFILE_DISABLE=1 tar --no-xattrs -cf - bin/ferritin-nasd web/index.html vm/hemlin-nasd.service |
  guest sudo -n sh -ec "$(cat vm/install.sh)"

# The scripted publication path (packages + drop-ins + services) before
# onboarding: the share job below must run with the publication
# environment already in place.
bash scripts/share-publish.sh "$inst"

guest sudo -n bash -seu <<'BOUNDARY'
for path in /etc /home /etc/passwd /etc/shadow /etc/group /etc/gshadow /etc/subuid /etc/subgid; do
  [[ -e $path ]] || continue
  [[ $(stat -c %u "$path") == 0 ]]
  if runuser -u ferritin -- test -w "$path"; then exit 1; fi
done
[[ $(stat -c '%U:%G:%a' /var/lib/samba/private) == root:root:700 ]]
if runuser -u ferritin -- test -x /var/lib/samba/private; then exit 1; fi
client() { runuser -u ferritin -- "/opt/ferritin/helpers/$1" "${@:2}"; }
useradd -m -s /usr/sbin/nologin unmanagedprobe
if client useradd -o bogus || client userdel -r unmanagedprobe; then exit 1; fi
id unmanagedprobe
userdel -r unmanagedprobe
client useradd -m probeacct
id probeacct
client userdel -r probeacct
if id probeacct 2>/dev/null; then exit 1; fi
BOUNDARY

# Onboard over the guest-local API — the host-side port forwards belong
# to the live guest, so the disposable one speaks for itself.
guest bash -seu <<'ONBOARD'
url=http://127.0.0.1:8199
get() { curl -q --noproxy '*' -fsS --max-time 5 "$url$1"; }
post() { curl -q --noproxy '*' -fsS --max-time 30 -H 'content-type: application/json' -d "$2" "$url$1"; }
step() { # step <needle> <response> — print the response on failure
    grep -qF "$1" <<<"$2" || { echo "$2" >&2; exit 1; }
}
step '"name":"hemlin"' "$(get /api/health)"
step '"state":"done"' "$(post /api/users '{"name":"admin"}')"
step '"state":"done"' "$(post /api/disks '{"name":"data0","size_mb":256}')"
step '"mounted":true' "$(get /api/disks | grep -F '"name":"data0"')"
step '"state":"done"' "$(post /api/shares '{"name":"data","disk":"data0"}')"
step '"complete":true' "$(get /api/onboarding)"
echo "onboarded: user admin, disk data0, share data"
ONBOARD

# The publication state landed: generated fragments for both servers,
# and the share ACL the drop-in's FERRITIN_ACL_GROUP grants at creation
# (tests/onboard.sh proves the same two fragments against fixtures).
guest sudo -n bash -seu <<'FRAGMENTS'
share=/var/lib/ferritin/mnt/data0/data
grep -qF "$share *(rw,sync,no_subtree_check)" /etc/exports.d/ferritin.exports
grep -qF '[data]' /etc/samba/ferritin/ferritin.conf
getfacl -p "$share" | grep -qF 'group:shareteam:rwx'
getfacl -p "$share" | grep -qF 'default:group:shareteam:rwx'
echo "fragments published, share ACL granted at creation"
FRAGMENTS

# Idempotency: onboard created the user after the first run, so this
# run may only add the ACL group membership — it must not restart the
# daemon, and the run after that converges with nothing to do.
# A fresh guest installs hemlin-nasd.service; a redeployed legacy guest
# keeps ferritin.service (vm/install.sh) — the stamp tracks whichever
# unit the guest actually has.
stamp() { guest bash -c 'u=hemlin-nasd; [[ -f /etc/systemd/system/ferritin.service ]] && u=ferritin; systemctl show "$u" -p InvocationID --value'; }
before=$(stamp)
out=$(bash scripts/share-publish.sh "$inst")
grep -qF 'admin joined shareteam' <<<"$out" || { echo "$out" >&2; exit 1; }
[[ $(stamp) == "$before" ]] || { echo "second run restarted ferritin" >&2; exit 1; }
guest id -nG admin | grep -qw shareteam
out=$(bash scripts/share-publish.sh "$inst")
grep -qF 'share publication converged' <<<"$out" || { echo "$out" >&2; exit 1; }
[[ $(stamp) == "$before" ]]
echo "second run joined the ACL group without restarting; third converged"

# Simulate an interrupted publication after the unit was already installed.
guest sudo -n rm -f /etc/exports.d/ferritin.exports /etc/samba/ferritin/ferritin.conf
bash scripts/share-publish.sh "$inst"
[[ $(stamp) != "$before" ]]
guest sudo -n grep -qF '/var/lib/ferritin/mnt/data0/data' /etc/exports.d/ferritin.exports
guest sudo -n grep -qF '[data]' /etc/samba/ferritin/ferritin.conf

# Client access on the fresh guest, from inside it.
guest sudo -n bash -seu <<'VERIFY'
set -o pipefail
share=/var/lib/ferritin/mnt/data0/data
pass=ferritin-share
work=$(mktemp -d /var/tmp/shareprobe.XXXXXXXX)
# Mount over the mktemp dir itself: admin must traverse no root-owned
# parent to reach the share root, whose ACL grants the write.
mp=$work
cleanup() {
  if mountpoint -q "$mp"; then umount "$mp" || return 1; fi
  rm -rf -- "$work"
}
trap cleanup EXIT

# 1 — NFS: the kernel export is live; the root-squashed client is
# denied a create, a shareteam member writes through the ACL, and
# root reads the member's file back.
exportfs -v | grep -qF "$share"
mount -t nfs "localhost:$share" "$mp"
if sudo -u admin sh -c "echo nfs-probe > '$mp/nfs.txt'"; then
  :
else
  echo "shareteam member write through NFS failed" >&2; exit 1
fi
[[ $(sudo cat "$mp/nfs.txt") == nfs-probe ]]
if sudo sh -c "echo denied > '$mp/root.txt'" 2>/dev/null; then
  echo "root_squash did not deny the root write" >&2; exit 1
fi
umount "$mp"

# 2 — Samba: ferritin does not provision credentials, so seed the
# onboarding user's password, then list, put and get through it.
printf '%s\n%s\n' "$pass" "$pass" | smbpasswd -s -a admin
listing=$(smbclient -L //localhost -U "admin%$pass")
grep -qw data <<<"$listing" || { echo "$listing" >&2; exit 1; }
printf 'smb-probe\n' > "$work/local.txt"
putout=$(smbclient "//localhost/data" -U "admin%$pass" \
  -c "cd; put $work/local.txt smb.txt; mkdir viasmb; ls")
grep -qF 'smb.txt' <<<"$putout" || { echo "$putout" >&2; exit 1; }
smbclient "//localhost/data" -U "admin%$pass" \
  -c "cd; get smb.txt $work/back.txt; rm smb.txt"
cmp "$work/local.txt" "$work/back.txt"

# 3 — ACL inheritance: the directory created through Samba carries the
# share's default group grant, not just the creator's primary group.
inherited=$(getfacl -p "$share/viasmb")
grep -qF 'group:shareteam:rwx' <<<"$inherited" ||
  { echo "$inherited" >&2; exit 1; }
smbclient "//localhost/data" -U "admin%$pass" -c 'rmdir viasmb'
echo "NFS client access, Samba list/put/get and ACL inheritance passed"
VERIFY

echo "Fresh-instance share publication passed end to end"
