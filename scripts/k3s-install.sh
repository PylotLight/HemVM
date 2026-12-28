#!/usr/bin/env bash
# Run only inside the dedicated Hemlin VM as the unprivileged Lima login.
set -euo pipefail
source /etc/os-release
[[ $ID == fedora && $VERSION_ID == 45 && $(uname -m) == aarch64 ]]
unit_name=hemlin-k3s.service
unit_dir=/etc/systemd/system
unit=$unit_dir/$unit_name
if ! rpm -q qemu-user-static-x86 >/dev/null; then
  sudo -n dnf -y install qemu-user-static-x86
fi
handler=/proc/sys/fs/binfmt_misc/qemu-x86_64
if ! grep -qx enabled "$handler" || ! grep -q '^flags: .*F' "$handler"; then
  echo "Missing persistent x86-64 binfmt handler. Check systemd-binfmt in Hemlin." >&2
  exit 1
fi
version=v1.37.4%2Bk3s1
base=https://github.com/k3s-io/k3s/releases/download/$version
binary=01b36617b995c4f796072a711c52eb82631cb7340e0de07884b80ff6125118f0
if [[ ! -f $unit ]] && { command -v k3s || sudo -n test -e /etc/rancher/k3s || sudo -n test -e /var/lib/rancher/k3s; }; then
  echo "Refusing to take over an existing k3s installation" >&2
  exit 1
fi
dest=/usr/local/bin/k3s
if [[ -e $dest ]]; then
  echo "$binary  $dest" | sha256sum -c -
else
  curl -q -fSsL --proto '=https' --retry 3 --max-time 600 "$base/k3s-arm64" -o k3s-arm64
  echo "$binary  k3s-arm64" | sha256sum -c -
  sudo -n install -m 0755 k3s-arm64 "$dest"
  sudo -n restorecon "$dest"
fi
sudo -n install -m 0644 hemlin-k3s.service "$unit"
sudo -n restorecon "$unit"
sudo -n systemctl daemon-reload
sudo -n systemctl enable --now "$unit_name"
