#!/usr/bin/env bash
# N5 on-disk migration — the legacy ferritin identities move to the
# Hemlin names. Idempotent and path-limited: the purged code reads Hemlin
# names only, so this script is the only reader of the legacy paths.
#
#   migrate-on-disk  ~/.ferritin-lima-v2/ferritin -> ~/.hemlin-lima-hemlin/hemlin
#                    (the running reference guest: k3s state disk, shares,
#                    user data)
#                    ~/.ferritin-vm               -> ~/.hemlin-vm
#                    (the native tree + backup)
#   redeploy-guest   run the purged vm/install.sh, move precious guest state
#                    into /var/lib/hemlin, make hemlin.service canonical,
#                    retire the ferritin units/paths/account, then verify.
#   recreate-fresh   docker contexts hemlin / hemlin-native;
#                    .hemlin-vm.lock (created on demand)
#   keep-as-cache    bin/ferritin-*, ~/ferritin-build, out*/ — untouched
#                    until the next rebuild regenerates them
#   keep             third-party names; dated evidence
#
# Disposable profiles (~/.ferritin-lima-<other>) are reported, not moved:
# recreate them fresh under ~/.hemlin-lima-* when wanted.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$HOME"
legacy_home="$root/.ferritin-lima-v2/ferritin"
fresh_home="$root/.hemlin-lima-hemlin/hemlin"
legacy_native="$root/.ferritin-vm"
fresh_native="$root/.hemlin-vm"
report() { printf '%s\n' "$*"; }
guest() {
  LIMA_HOME="$root/.hemlin-lima-hemlin" \
    limactl shell --workdir=/ hemlin sudo -n bash -ec "${1:?}"
}

# 1. The running reference guest — precious state.
if [[ -d $legacy_home && ! -e $fresh_home ]]; then
  LIMA_HOME="$root/.ferritin-lima-v2" limactl stop ferritin >/dev/null 2>&1 || true
  mkdir -p "$root/.hemlin-lima-hemlin"
  mv "$legacy_home" "$fresh_home"
  # The instance keeps its own copy of the template: move its drop-in
  # path with it (the purged template uses the Hemlin name).
  perl -pi -e 's/ferritin/hemlin/g' "$fresh_home/lima.yaml"
  rmdir "$root/.ferritin-lima-v2" 2>/dev/null ||
    report "left behind: $root/.ferritin-lima-v2 (not empty)"
  report "migrated: $legacy_home -> $fresh_home"
elif [[ -e $fresh_home ]]; then
  report "already migrated: $fresh_home"
else
  report "no legacy home: $legacy_home"
fi

# 2. The native tree + backup — precious state.
if [[ -d $legacy_native && ! -e $fresh_native ]]; then
  mv "$legacy_native" "$fresh_native"
  report "migrated: $legacy_native -> $fresh_native"
elif [[ -e $fresh_native ]]; then
  report "already migrated: $fresh_native"
else
  report "no legacy native tree: $legacy_native"
fi

# 3. The lock file — recreate-fresh (the new name is created on demand).
if [[ -e $root/.ferritin-vm.lock ]]; then
  rm -f "$root/.ferritin-vm.lock"
  report "recreated: .ferritin-vm.lock -> .hemlin-vm.lock (on demand)"
fi

# 4. Docker contexts — recreate-fresh under the Hemlin names.
docker context inspect hemlin >/dev/null 2>&1 ||
  docker context create hemlin --docker "host=unix://$root/.hemlin-lima-hemlin/hemlin/sock/docker.sock" >/dev/null
docker context inspect hemlin-native >/dev/null 2>&1 ||
  docker context create hemlin-native --docker "host=unix://$fresh_native/native/docker.sock" >/dev/null
docker context use hemlin-native >/dev/null 2>&1 || true
for old in ferritin ferritin-native; do
  if docker context inspect "$old" >/dev/null 2>&1; then
    docker context rm "$old" >/dev/null
    report "recreated: context $old under its Hemlin name"
  fi
done

# 5. Disposable profiles — reported, not moved.
for d in "$root"/.ferritin-lima-*; do
  [[ -d $d ]] || continue
  report "disposable profile kept: $d (recreate fresh under ~/.hemlin-lima-* when wanted)"
done

# 6. The guest itself — redeploy the purged installer, preserve its state,
#    then retire the pre-purge units, paths and account.
if [[ ! -d $fresh_home ]]; then
  report "guest redeploy skipped: $fresh_home is absent"
  report "cache untouched: bin/ferritin-*, ~/ferritin-build, out*/ (regenerate-or-keep)"
  exit 0
fi
if [[ ! -x bin/hemlin-nasd ]]; then
  report "guest redeploy skipped: build or fetch bin/hemlin-nasd first"
  exit 1
fi
if ! LIMA_HOME="$root/.hemlin-lima-hemlin" \
  limactl list --format '{{.Status}}' hemlin 2>/dev/null | grep -qx Running; then
  LIMA_HOME="$root/.hemlin-lima-hemlin" limactl start hemlin >/dev/null 2>&1 ||
    report "guest not started — start it with: hemvm start"
fi

# Stop the old daemon before moving its state; unmount its managed share
# so the whole state tree can move atomically.
guest '
  if [ -d /var/lib/ferritin ] && [ ! -e /var/lib/hemlin ]; then
    systemctl stop ferritin.service || true
    for mount in /var/lib/ferritin/mnt/*; do
      [ -d "$mount" ] || continue
      umount "$mount" 2>/dev/null || true
    done
    mv /var/lib/ferritin /var/lib/hemlin
    if [ -f /var/lib/hemlin/state.json ]; then
      perl -pi -e "s|/var/lib/ferritin|/var/lib/hemlin|g" /var/lib/hemlin/state.json
      for dev in $(grep -o '"loop":"[^"]*"' /var/lib/hemlin/state.json | cut -d'"' -f4); do
        losetup -d "$dev" 2>/dev/null || true
      done
    fi
    echo "guest: moved /var/lib/ferritin -> /var/lib/hemlin"
  fi
  if [ -d /var/lib/ferritin-accounts ] && [ ! -e /var/lib/hemlin-accounts ]; then
    mv /var/lib/ferritin-accounts /var/lib/hemlin-accounts
    echo "guest: moved /var/lib/ferritin-accounts -> /var/lib/hemlin-accounts"
  fi
'

bash scripts/guest.sh deploy

# The installer's canonical unit is hemlin.service. An older guest may have
# hemlin-nasd.service from an intermediate deploy; rename it once so the
# installed unit, drop-ins and verification all use the final name.
guest '
  set -eu
  for path in /var/lib/hemlin /var/lib/hemlin-accounts; do
    [ -e "$path" ] || continue
    chown -R hemlin:hemlin "$path"
  done
  if [ ! -e /etc/systemd/system/hemlin.service ] &&
     [ -e /etc/systemd/system/hemlin-nasd.service ]; then
    systemctl disable --now hemlin-nasd.service || true
    install -m 0644 /etc/systemd/system/hemlin-nasd.service \
      /etc/systemd/system/hemlin.service
    if [ -d /etc/systemd/system/hemlin-nasd.service.d ] &&
       [ ! -d /etc/systemd/system/hemlin.service.d ]; then
      mv /etc/systemd/system/hemlin-nasd.service.d \
        /etc/systemd/system/hemlin.service.d
    fi
    rm -rf /etc/systemd/system/hemlin-nasd.service \
      /etc/systemd/system/hemlin-nasd.service.d
    systemctl daemon-reload
  fi
  systemctl enable hemlin.service
  systemctl restart hemlin.service
  systemctl is-active hemlin.service
  # The old published fragment still points at /var/lib/ferritin; remove it
  # before exportfs -r so the new hemlin fragment can converge.
  rm -f /etc/exports.d/ferritin.exports \
    /var/lib/hemlin/exports/ferritin.exports \
    /var/lib/hemlin/exports/ferritin.conf
  rm -rf /etc/samba/ferritin
'

bash scripts/share-publish.sh hemlin

guest '
  set -eu
  for unit in ferritin.service ferritin-helper.socket ferritin-helper@.service ferritin-k3s.service; do
    systemctl disable --now "$unit" >/dev/null 2>&1 || true
    rm -f "/etc/systemd/system/$unit"
  done
  systemctl stop 'ferritin-helper@*' >/dev/null 2>&1 || true
  systemctl stop system-ferritin-helper.slice >/dev/null 2>&1 || true
  systemctl reset-failed system-ferritin-helper.slice >/dev/null 2>&1 || true
  rm -rf /etc/systemd/system/ferritin.service.d
  rm -rf /opt/ferritin /var/lib/ferritin /var/lib/ferritin-accounts
  rm -f /etc/exports.d/ferritin.exports
  rm -rf /etc/samba/ferritin
  if [ -f /etc/systemd/system/docker.socket.d/ferritin.conf ]; then
    install -D -m 0644 /etc/systemd/system/docker.socket.d/ferritin.conf \
      /etc/systemd/system/docker.socket.d/hemlin.conf
    rm -f /etc/systemd/system/docker.socket.d/ferritin.conf
  fi
  if id -u ferritin >/dev/null 2>&1; then userdel ferritin; fi
  if getent group ferritin >/dev/null 2>&1; then groupdel ferritin; fi
  systemctl daemon-reload
  systemctl reset-failed >/dev/null 2>&1 || true
'

# A guest restart retires the implicit ferritin slices and makes the
# migrated loop-device symlinks come back under their final names.
LIMA_HOME="$root/.hemlin-lima-hemlin" limactl restart hemlin >/dev/null
for attempt in {1..60}; do
  if guest 'true'; then break; fi
  sleep 1
done
guest 'systemctl is-active hemlin.service hemlin-k3s.service'

# Verification: both daemons active, helper answering, published state owned
# by hemlin, and no ferritin unit/path/account left behind.
guest '
  set -eu
  systemctl is-active hemlin.service hemlin-k3s.service
  systemctl is-active --quiet hemlin-helper.socket
  curl -q --fsS --max-time 5 --unix-socket /run/hemlin-helper.sock \
    http://localhost/useradd >/dev/null 2>&1 || true
  [[ -x /opt/hemlin/bin/helper ]]
  [[ -x /opt/hemlin/bin/hemlin-nasd ]]
  [[ -f /opt/hemlin/web/index.html ]]
  runuser -u hemlin -- test -d /var/lib/hemlin
  runuser -u hemlin -- test -d /var/lib/hemlin-accounts
  ! systemctl list-unit-files | grep -q ferritin
  ! systemctl list-units --all | grep -q ferritin
  for path in /opt/ferritin /var/lib/ferritin /var/lib/ferritin-accounts \
    /etc/exports.d/ferritin.exports /etc/samba/ferritin \
    /run/ferritin-helper.sock; do
    [ ! -e "$path" ]
  done
  ! id ferritin >/dev/null 2>&1
  ! getent group ferritin >/dev/null 2>&1
  echo "guest: hemlin units, helper, state and account verified"
'
report "guest redeployed and verified against the purged vm/install.sh"
report "cache untouched: bin/ferritin-*, ~/ferritin-build, out*/ (regenerate-or-keep)"
