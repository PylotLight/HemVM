#!/bin/sh
# Runs inside the Fedora guest with a three-file archive on stdin.
# Phase 2: the daemon runs as the ferritin system user and writes the
# account files, so root prepares ownership and modes once, here.
set -eu
command -v lsblk
command -v systemctl
command -v useradd
command -v losetup
command -v mkfs.ext4
command -v awk
id -u ferritin >/dev/null 2>&1 ||
  useradd --system --home-dir /var/lib/ferritin --shell /usr/sbin/nologin ferritin
# useradd needs these writable for the ferritin user; gshadow may be absent.
# Fedora ships /etc/shadow mode 000 root:root, so chown alone is not enough:
# normalise modes first, then hand ownership over.
[ -e /etc/gshadow ] || install -m 0640 /dev/null /etc/gshadow
chmod 0644 /etc/passwd /etc/group /etc/subuid /etc/subgid
chmod 0640 /etc/shadow /etc/gshadow
# useradd/userdel create lock files next to the account files, so the
# ferritin user needs write access to /etc itself — not just the files.
chown ferritin:ferritin /etc \
  /etc/passwd /etc/group /etc/shadow /etc/gshadow \
  /etc/subuid /etc/subgid
chown ferritin:ferritin /home
rm -f /etc/passwd.[0-9]* /etc/group.[0-9]* /etc/shadow.[0-9]* /etc/gshadow.[0-9]*
# The daemon's useradd locks /etc/.pwd.lock (shadow-utils keeps one lock
# file beside the account files); hand it over like the account files.
chown ferritin:ferritin /etc/.pwd.lock 2>/dev/null || true
# losetup needs the loop control node and free loop devices. Fedora's udev
# ships /dev/loopN; a bare lima /dev can lack them, and the control node is
# root:disk — so join the disk group and materialise the nodes once.
id -nG ferritin | grep -qw disk || usermod -aG disk ferritin
for i in 0 1 2 3 4 5 6 7; do
  [ -e "/dev/loop$i" ] || mknod "/dev/loop$i" b 7 "$i"
  chgrp disk "/dev/loop$i"; chmod 0660 "/dev/loop$i"
done
# The image's first user can carry an oversized subid range that pushes
# every later allocation past SUB_UID_MAX ("Too many users"); clamp it to
# the login.defs default count.
sub_max=$(awk '$1 == "SUB_UID_MAX" { print $2 }' /etc/login.defs 2>/dev/null || true)
if [ -n "${sub_max:-}" ]; then
  for f in /etc/subuid /etc/subgid; do
    awk -F: -v OFS=: -v max="$sub_max" \
      '($2 + $3 - 1 > max) { $3 = 65536 } 1' "$f" > "$f.ferritin"
    mv "$f.ferritin" "$f"
    chown ferritin:ferritin "$f"
  done
fi
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
tar --no-same-owner -xf - -C "$stage"
install -D -m 755 "$stage/bin/ferritin-nasd" /opt/ferritin/bin/ferritin-nasd
install -D -m 644 "$stage/web/index.html" /opt/ferritin/web/index.html
install -m 644 "$stage/vm/ferritin.service" /etc/systemd/system/
restorecon -RF /opt/ferritin /etc/systemd/system/ferritin.service
systemd-analyze verify /etc/systemd/system/ferritin.service
systemctl daemon-reload
systemctl enable ferritin.service
systemctl restart ferritin.service
systemctl is-active ferritin.service