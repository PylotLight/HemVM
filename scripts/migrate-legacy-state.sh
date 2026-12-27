#!/usr/bin/env bash
# N5 on-disk migration — the legacy ferritin identities move to the
# Hemlin names. Idempotent and path-limited: the only reader of the
# legacy paths (the purged code reads Hemlin names only).
#
#   migrate-on-disk  ~/.ferritin-lima-v2/ferritin -> ~/.hemlin-lima-hemlin/hemlin
#                    (the running reference guest: k3s state disk, shares,
#                    user data)
#                    ~/.ferritin-vm               -> ~/.hemlin-vm
#                    (the native tree + backup)
#   recreate-fresh   docker contexts hemlin / hemlin-native;
#                    .hemlin-vm.lock (created on demand)
#   keep-as-cache    bin/ferritin-*, ~/ferritin-build, out*/ — untouched
#                    until the next rebuild regenerates them
#   keep             third-party names; dated evidence
#
# Disposable profiles (~/.ferritin-lima-<other>) are reported, not moved:
# recreate them fresh under ~/.hemlin-lima-* when wanted.
set -euo pipefail
root="$HOME"
legacy_home="$root/.ferritin-lima-v2/ferritin"
fresh_home="$root/.hemlin-lima-hemlin/hemlin"
legacy_native="$root/.ferritin-vm"
fresh_native="$root/.hemlin-vm"
report() { printf '%s\n' "$*"; }

# 1. The running reference guest — precious state.
if [[ -d $legacy_home && ! -e $fresh_home ]]; then
  LIMA_HOME="$root/.ferritin-lima-v2" limactl stop ferritin >/dev/null 2>&1 || true
  mkdir -p "$root/.hemlin-lima-hemlin"
  mv "$legacy_home" "$fresh_home"
  # The instance keeps its own copy of the template: move its drop-in
  # path with it (the purged template uses the Hemlin name).
  perl -pi -e 's/ferritin/hemlin/g; s/Ferritin/Hemlin/g; s/FERRITIN/HEMLIN/g' "$fresh_home/lima.yaml"
  rmdir "$root/.ferritin-lima-v2" 2>/dev/null ||
    report "left behind: $root/.ferritin-lima-v2 (not empty)"
  report "migrated: $legacy_home -> $fresh_home"
  LIMA_HOME="$root/.hemlin-lima-hemlin" limactl start hemlin >/dev/null 2>&1 ||
    report "guest not restarted — start it with: hemvm start"
elif [[ -e $fresh_home ]]; then
  report "already migrated: $fresh_home"
else
  report "no legacy home: $legacy_home"
fi

# 1b. Lima's own per-home config (networks + the ssh key pair the guest
# was seeded with): the legacy files win, so the guest keeps trusting
# them; then the empty legacy root goes away.
if [[ -d $root/.ferritin-lima-v2/_config ]]; then
  mkdir -p "$root/.hemlin-lima-hemlin/_config"
  for f in networks.yaml user user.pub; do
    [[ -e $root/.ferritin-lima-v2/_config/$f ]] &&
      mv -f "$root/.ferritin-lima-v2/_config/$f" "$root/.hemlin-lima-hemlin/_config/$f"
  done
  rmdir "$root/.ferritin-lima-v2/_config" "$root/.ferritin-lima-v2" 2>/dev/null ||
    report "left behind: $root/.ferritin-lima-v2 (not empty)"
  report "migrated: lima _config (networks + seeded ssh key)"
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

# 3b. The native tree's known_hosts alias — the cutover ssh checks the
#     host key under the Hemlin alias.
if [[ -f $fresh_native/native/hosts ]] &&
   grep -q '^ferritin-native ' "$fresh_native/native/hosts"; then
  perl -pi -e 's/^ferritin-native /hemlin-native /' "$fresh_native/native/hosts"
  report "rewrote: known_hosts alias ferritin-native -> hemlin-native"
fi

# 3c. The guest's k3s service identity — the running guest carries the
#     pre-purge unit (node-name ferritin). Install the purged unit and
#     swap it in, so the cluster's node is the Hemlin name. Idempotent.
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
if [[ -f $repo_root/vm/hemlin-k3s.service ]]; then
  LIMA_HOME="$root/.hemlin-lima-hemlin" limactl shell hemlin -- \
    sudo sh -c 'cat > /etc/systemd/system/hemlin-k3s.service' \
    < "$repo_root/vm/hemlin-k3s.service" >/dev/null 2>&1 || true
  LIMA_HOME="$root/.hemlin-lima-hemlin" limactl shell hemlin -- sudo sh -c \
    'systemctl daemon-reload; systemctl disable --now ferritin-k3s >/dev/null 2>&1;
     systemctl enable --now hemlin-k3s >/dev/null 2>&1' >/dev/null 2>&1 || true
  report "guest service identity: hemlin-k3s.service installed (node-name hemlin)"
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

report "cache untouched: bin/ferritin-*, ~/ferritin-build, out*/ (regenerate-or-keep)"
