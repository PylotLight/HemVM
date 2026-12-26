#!/bin/sh
# Runs inside the Fedora guest with a three-file archive on stdin.
set -eu
command -v lsblk
command -v systemctl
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
