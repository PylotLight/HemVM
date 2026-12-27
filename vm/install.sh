#!/bin/sh
# Runs inside the Fedora guest with a three-file archive on stdin.
set -eu
stage=$(mktemp -d /var/tmp/ferritin-install.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
command -v curl
command -v lsblk
command -v systemctl
command -v useradd
command -v losetup
command -v mkfs.ext4
command -v awk
unit=hemlin-nasd.service
if [ -e /etc/systemd/system/ferritin.service ]; then
  if [ -e "/etc/systemd/system/$unit" ]; then
    echo "Both Hemlin and legacy daemon units exist; resolve the duplicate before deploying." >&2
    exit 1
  fi
  # Keep the installed unit name and its drop-ins on an existing guest.
  unit=ferritin.service
fi
# Repair older deployments before starting any account tools.
if systemctl is-active --quiet "$unit"; then systemctl stop "$unit"; fi
chown root:root /etc /home
chmod 0755 /etc /home
for file in /etc/passwd /etc/group /etc/shadow /etc/gshadow /etc/subuid /etc/subgid /etc/.pwd.lock; do
  for path in "$file" "$file-"; do
    [ -e "$path" ] || continue
    [ ! -L "$path" ] && [ -f "$path" ] || exit 1
    chown root:root "$path"
    case "$path" in
      *shadow*|*.lock|*-) chmod 0600 "$path" ;;
      *) chmod 0644 "$path" ;;
    esac
  done
done
id -u ferritin >/dev/null 2>&1 ||
  useradd --system --home-dir /var/lib/ferritin --shell /usr/sbin/nologin ferritin
# losetup needs the loop control node and free loop devices. Fedora's udev
# ships /dev/loopN; a bare lima /dev can lack them, and the control node is
# root:disk — so join the disk group and materialise the nodes once.
id -nG ferritin | grep -qw disk || usermod -aG disk ferritin
for i in 0 1 2 3 4 5 6 7; do
  [ -e "/dev/loop$i" ] || mknod "/dev/loop$i" b 7 "$i"
  chgrp disk "/dev/loop$i"; chmod 0660 "/dev/loop$i"
done
# The service's cgroup device filter (DeviceAllow=block-loop) resolves
# at unit start against the loop devices the kernel and udev know; the
# mknod above fires no uevent, so a fresh boot knows none and the
# daemon's first losetup would hit an empty filter. Register loop0-7
# with the kernel and udev here — root prepares /dev, once — so the
# restart below resolves the filter before any job runs.
for i in 0 1 2 3 4 5 6 7; do
  if [ -e "/sys/block/loop$i" ]; then continue; fi
  truncate -s 1M "$stage/regloop.img"
  losetup "/dev/loop$i" "$stage/regloop.img"
  losetup -d "/dev/loop$i"
done
# The image's first user can carry an oversized subid range that pushes
# every later allocation past SUB_UID_MAX ("Too many users"); clamp it to
# the login.defs default count.
sub_max=$(awk '$1 == "SUB_UID_MAX" { print $2 }' /etc/login.defs 2>/dev/null || true)
if [ -n "${sub_max:-}" ]; then
  for f in /etc/subuid /etc/subgid; do
    [ -f "$f" ] || continue
    awk -F: -v OFS=: -v max="$sub_max" \
      '($2 + $3 - 1 > max) { $3 = 65536 } 1' "$f" > "$stage/subids"
    if ! cmp -s "$stage/subids" "$f"; then
      tmp=$(mktemp "$f.XXXXXXXX")
      install -m 0644 "$stage/subids" "$tmp"
      mv "$tmp" "$f"
      restorecon "$f"
    fi
  done
fi
tar --no-same-owner -xf - -C "$stage"
install -D -m 755 "$stage/bin/ferritin-nasd" /opt/ferritin/bin/hemlin-nasd
install -D -m 644 "$stage/web/index.html" /opt/ferritin/web/index.html
install -m 644 "$stage/vm/hemlin-nasd.service" "/etc/systemd/system/$unit"

# Keep the deployment archive unchanged. Only the daemon sees these PATH
# adapters. The root side independently validates every socket request.
cat > "$stage/client" <<'CLIENT'
#!/usr/bin/bash
set -eu
export LC_ALL=C
case "${0##*/}:$#:${1-}" in
  useradd:2:-m|userdel:2:-r)
    [[ $2 =~ ^[a-z_][a-zA-Z0-9_-]{0,31}$ ]] || exit 1
    request="${0##*/}/$2" ;;
  exportfs:1:-r) request=nfs ;;
  smbcontrol:2:smbd) [[ $2 == reload-config ]] || exit 1; request=smb ;;
  *) exit 1 ;;
esac
result=$(/usr/bin/curl -q --http1.1 --noproxy '*' --unix-socket /run/ferritin-helper.sock \
  --max-time 65 -fsS "http://localhost/$request")
[[ $result =~ ^[0-9]{1,3}$ ]] || exit 1
if [[ $result != 0 ]]; then echo "helper $request failed ($result), see guest journal" >&2; fi
exit "$result"
CLIENT
cat > "$stage/helper" <<'HELPER'
#!/usr/bin/bash
set -eu
export LC_ALL=C PATH=/usr/sbin:/usr/bin
IFS= read -r -t 5 -n 128 request
while IFS= read -r -t 5 -n 1024 header; do
  [[ $header == $'\r' ]] && break
done
exec </dev/null
perform() {
  if [[ $request =~ ^GET\ /(useradd|userdel)/([a-z_][a-zA-Z0-9_-]{0,31})\ HTTP/1\.1$'\r'$ ]]; then
    local op=${BASH_REMATCH[1]} name=${BASH_REMATCH[2]} record uid
    record=/var/lib/ferritin-accounts/$name
    flock -x 9 || return 1
    if [[ $op == useradd ]]; then
      [[ ! -e /home/$name && ! -L /home/$name ]] || return 1
      /usr/sbin/useradd -m -d "/home/$name" -s /usr/sbin/nologin -- "$name" || return $?
      id -u "$name" > "$record" || return 1
    else
      # Never trust the daemon's writable state to identify deletable users.
      [[ -f $record ]] || return 1
      uid=$(<"$record")
      [[ $uid =~ ^[1-9][0-9]*$ ]] || return 1
      awk -F: -v n="$name" -v u="$uid" \
        '$1 == n && $3 == u && $6 == "/home/" n && $7 == "/usr/sbin/nologin" { ok=1 } END { exit !ok }' /etc/passwd || return 1
      local status=0
      /usr/sbin/userdel -r -- "$name" || status=$?
      if ((status == 0 || status == 12)); then rm -f "$record"; fi
      return "$status"
    fi
  else
    [[ -f /etc/systemd/system/hemlin-nasd.service.d/share-publish.conf ||
       -f /etc/systemd/system/ferritin.service.d/share-publish.conf ]] || return 1
    case "$request" in
      'GET /nfs HTTP/1.1'$'\r') /usr/sbin/exportfs -r ;;
      'GET /smb HTTP/1.1'$'\r') /usr/bin/smbcontrol smbd reload-config ;;
      *) return 1 ;;
    esac
  fi
}
status=0
perform 9>/var/lib/ferritin-accounts/.lock >&2 || status=$?
printf 'HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s' "${#status}" "$status"
HELPER
install -d -m 0700 /var/lib/ferritin-accounts
for client in useradd userdel exportfs smbcontrol; do
  install -D -m 0755 "$stage/client" "/opt/ferritin/helpers/$client"
done
install -m 0755 "$stage/helper" /opt/ferritin/bin/helper
cat > /etc/systemd/system/ferritin-helper.socket <<'SOCKET'
[Socket]
ListenStream=/run/ferritin-helper.sock
SocketGroup=ferritin
SocketMode=0660
Accept=yes
SOCKET
cat > /etc/systemd/system/ferritin-helper@.service <<'SERVICE'
[Service]
ExecStart=/opt/ferritin/bin/helper
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=60
SERVICE
restorecon -RF /opt/ferritin "/etc/systemd/system/$unit" /etc/systemd/system/ferritin-helper.socket /etc/systemd/system/ferritin-helper@.service
systemd-analyze verify "/etc/systemd/system/$unit" /etc/systemd/system/ferritin-helper.socket
systemctl daemon-reload
systemctl enable "$unit"
systemctl restart "$unit"
systemctl is-active "$unit"
