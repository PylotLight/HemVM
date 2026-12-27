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
#   refresh-native   refresh the runtime artifacts, rewrite the native
#                    state disk and hosts alias, reset k3s/kubelet state
#                    only while the state disk still reads legacy, then
#                    restart and verify the native instance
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

native_dir="$fresh_native/native"
DEBUGFS=${HEMVM_DEBUGFS:-${HEMLIN_DEBUGFS:-}}
if [[ -z $DEBUGFS ]]; then
  DEBUGFS=$(command -v debugfs || echo /opt/homebrew/opt/e2fsprogs/sbin/debugfs)
fi
native() {
  local ip
  ip=$(grep 'HEMLIN_HOST_READY ' "$native_dir/supervisor.log" 2>/dev/null |
    tail -1 | awk '{print $2}')
  [[ -n $ip ]] || { report "native guest IP unknown"; return 1; }
  ssh -F /dev/null -i "$native_dir/client" \
    -o HostKeyAlias=hemlin-native -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$native_dir/hosts" \
    -o GlobalKnownHostsFile=/dev/null -o IdentitiesOnly=yes \
    -o IdentityAgent=none -o BatchMode=yes -o ConnectTimeout=5 \
    "probe@$ip" "${1:?}"
}
debugfs_exists() {
  "$DEBUGFS" -R "stat $1" "$native_dir/state.ext4" 2>/dev/null |
    grep -q 'Inode:'
}
debugfs_delete_tree() { # path
  local path=$1 entries line word mode name n=0 i
  entries=$("$DEBUGFS" -R "ls -l $path" "$native_dir/state.ext4" 2>/dev/null)
  while read -r line; do
    n=$((n + 1))
    (( n <= 2 )) && continue
    mode=""; name=""; i=0
    for word in $line; do
      i=$((i + 1))
      (( i == 2 )) && mode=$word
      name=$word
    done
    [[ -z $name || $name == . || $name == .. ]] && continue
    if [[ $mode == 4* ]]; then
      debugfs_delete_tree "$path/$name"
    else
      "$DEBUGFS" -w -R "rm $path/$name" "$native_dir/state.ext4" >/dev/null
    fi
  done <<<"$entries"
  "$DEBUGFS" -w -R "rmdir $path" "$native_dir/state.ext4" >/dev/null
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

# 4a. The native instance — refresh its release artifacts, migrate the
# state disk and reset only k3s/kubelet state. Docker volumes and the NAS
# data disk survive; the k3s datastore does not, so the node rejoins as
# hemlin rather than keeping its ferritin identity.
if [[ ! -d $native_dir ]]; then
  report "native refresh skipped: $native_dir is absent"
elif [[ ! -x $DEBUGFS ]]; then
  report "native refresh skipped: no debugfs at $DEBUGFS"
else
  runtime_images=bin/runtime
  sibling_images=../os/bin/runtime
  if [[ ! -x bin/hemlin-nasd && -f $sibling_images/hemlin-nasd ]]; then
    mkdir -p bin
    cp "$sibling_images/hemlin-nasd" bin/hemlin-nasd
    chmod 755 bin/hemlin-nasd
    report "seeded: $sibling_images/hemlin-nasd -> bin/hemlin-nasd"
  fi
  if [[ ! -f $runtime_images/MANIFEST ]] ||
    ! grep -qx 'profile=runtime' "$runtime_images/MANIFEST"; then
    [[ -f $sibling_images/MANIFEST ]] || {
      report "native refresh failed: build or fetch bin/runtime first"
      exit 1
    }
    mkdir -p "$runtime_images"
    cp "$sibling_images"/{Image,rootfs.ext2,MANIFEST} "$runtime_images/"
    report "seeded: $sibling_images -> $runtime_images"
  fi
  if [[ -f $sibling_images/Image ]]; then
    current_image_hash=$(shasum -a 256 -- "$runtime_images/Image" | awk '{print $1}')
    sibling_image_hash=$(shasum -a 256 -- "$sibling_images/Image" | awk '{print $1}')
    if [[ $current_image_hash != "$sibling_image_hash" ]]; then
      cp "$sibling_images/Image" "$runtime_images/Image"
      report "refreshed runtime kernel from $sibling_images/Image"
    fi
  fi

  inject() { # source image-path mode
    local src=$1 dst=$2 mode=$3
    {
      printf 'rm %s\n' "$dst"
      printf 'write %s %s\n' "$src" "$dst"
      printf 'set_inode_field %s mode %s\n' "$dst" "$mode"
    } | "$DEBUGFS" -w "$runtime_images/rootfs.ext2" >/dev/null
  }
  s99=../os/os/board/virt/S99hemlin
  if [[ ! -f $s99 ]]; then
    s99=$(mktemp -d "$root/.hemlin-s99.XXXXXXXX")/S99hemlin
    "$DEBUGFS" -R 'rdump /etc/init.d' \
      "$(dirname "$s99")" "$runtime_images/rootfs.ext2" >/dev/null 2>&1 || true
    cp "$(dirname "$s99")/etc/init.d/S99hemlin" "$s99"
    perl -pi -e 's/FERRITIN_/HEMLIN_/g' "$s99"
  fi
  inject os/board/virt/S96host /etc/init.d/S96host 0100755
  inject os/board/virt/S98qualify /etc/init.d/S98qualify 0100755
  inject "$s99" /etc/init.d/S99hemlin 0100755
  inject os/board/virt/workloads /usr/libexec/hemlin-workloads 0100755
  inject bin/hemlin-nasd /usr/bin/hemlin-nasd 0100755
  inject web/index.html /usr/share/hemlin/web/index.html 0100644
  "$DEBUGFS" -w -R 'rm /usr/libexec/ferritin-workloads' \
    "$runtime_images/rootfs.ext2" >/dev/null 2>&1 || true
  # The pre-purge image left empty ferritin web dirs behind; rmdir them,
  # then assert nothing ferritin-named survives anywhere under the
  # system trees (rmdir tolerating an already-clean image, the find
  # assertion catching anything else).
  "$DEBUGFS" -w -R 'rmdir /usr/share/ferritin/web' \
    "$runtime_images/rootfs.ext2" >/dev/null 2>&1 || true
  "$DEBUGFS" -w -R 'rmdir /usr/share/ferritin' \
    "$runtime_images/rootfs.ext2" >/dev/null 2>&1 || true
  sweep=$(mktemp -d "$root/.hemlin-ferritin-sweep.XXXXXXXX")
  for tree in /etc /usr /var/lib /opt /lib; do
    "$DEBUGFS" -R "rdump $tree $sweep$tree" "$runtime_images/rootfs.ext2" >/dev/null 2>&1 || true
  done
  if find "$sweep" -mindepth 1 -name '*ferritin*' | grep -q .; then
    report "ferritin-named paths survive the purge:"
    find "$sweep" -mindepth 1 -name '*ferritin*'
    rm -rf -- "$sweep"
    exit 1
  fi
  rm -rf -- "$sweep"
  report "native rootfs swept: no ferritin-named paths under /etc /usr /var/lib /opt /lib"
  image_hash=$(shasum -a 256 -- "$runtime_images/Image" | awk '{print $1}')
  rootfs_hash=$(shasum -a 256 -- "$runtime_images/rootfs.ext2" | awk '{print $1}')
  perl -pi -e \
    "s/^sha256 Image .*/sha256 Image $image_hash/; s/^sha256 rootfs\\.ext2 .*/sha256 rootfs.ext2 $rootfs_hash/" \
    "$runtime_images/MANIFEST"
  report "runtime artifacts refreshed: $runtime_images"

  mkdir -p "$native_dir"
  for name in Image rootfs.ext2; do
    cp "$runtime_images/$name" "$native_dir/$name.new"
    expected=$(awk -v n="$name" '$1 == "sha256" && $2 == n {print $3}' \
      "$runtime_images/MANIFEST")
    actual=$(shasum -a 256 -- "$native_dir/$name.new" | awk '{print $1}')
    [[ $actual == "$expected" ]] || {
      report "native manifest mismatch: $name"
      exit 1
    }
    chmod 644 "$native_dir/$name.new"
    mv -f "$native_dir/$name.new" "$native_dir/$name"
  done
  cp "$runtime_images/MANIFEST" "$native_dir/MANIFEST"
  chmod 644 "$native_dir/MANIFEST"
  report "native artifacts copied and manifest-verified: $native_dir"

  if [[ -f $native_dir/hosts ]]; then
    perl -pi -e 's/^ferritin-native /hemlin-native /' "$native_dir/hosts"
    report "native hosts alias rewritten, if it was legacy"
  fi

  # The k3s/kubelet reset below exists for exactly one reason: the
  # persisted datastore carries the pre-rename node identity, and k3s
  # keeps reusing it. So capture whether this state disk still reads
  # legacy *before* the migration rewrites those markers, and only reset
  # then. A second run therefore keeps the datastore — and with it the
  # deployed workloads — instead of silently dropping them again. The
  # verification at the end still demands node/hemlin, so a wrong guess
  # fails loudly rather than passing quietly.
  legacy_identity=0
  if debugfs_exists /lib/ferritin; then
    legacy_identity=1
  elif debugfs_exists /format &&
    "$DEBUGFS" -R 'cat /format' "$native_dir/state.ext4" 2>/dev/null |
    grep -qx 'ferritin-host-v1'; then
    legacy_identity=1
  fi

  if debugfs_exists /lib/ferritin; then
    tmp=$(mktemp -d "$root/.hemlin-native-state.XXXXXXXX")
    mkdir "$tmp/ferritin"
    "$DEBUGFS" -R "rdump /lib/ferritin $tmp/ferritin" \
      "$native_dir/state.ext4" >/dev/null 2>&1 || true
    debugfs_delete_tree /lib/ferritin
    {
      printf 'mkdir /lib/hemlin\n'
      printf 'set_inode_field /lib/hemlin mode 040755\nset_inode_field /lib/hemlin uid 65534\nset_inode_field /lib/hemlin gid 65534\n'
      printf 'mkdir /lib/hemlin/disks\n'
      printf 'set_inode_field /lib/hemlin/disks mode 040755\nset_inode_field /lib/hemlin/disks uid 65534\nset_inode_field /lib/hemlin/disks gid 65534\n'
      printf 'mkdir /lib/hemlin/exports\n'
      printf 'set_inode_field /lib/hemlin/exports mode 040755\nset_inode_field /lib/hemlin/exports uid 65534\nset_inode_field /lib/hemlin/exports gid 65534\n'
      if [[ -f $tmp/ferritin/state.json ]]; then
        cp "$tmp/ferritin/state.json" "$tmp/state.json"
        perl -pi -e 's|/var/lib/ferritin|/var/lib/hemlin|g' "$tmp/state.json"
        printf 'write %s /lib/hemlin/state.json\n' "$tmp/state.json"
        printf 'set_inode_field /lib/hemlin/state.json mode 0100644\nset_inode_field /lib/hemlin/state.json uid 65534\nset_inode_field /lib/hemlin/state.json gid 65534\n'
      fi
      if [[ -d $tmp/ferritin/disks ]]; then
        for disk in "$tmp/ferritin/disks"/*; do
          [[ -f $disk ]] || continue
          printf 'write %s /lib/hemlin/disks/%s\n' "$disk" "${disk##*/}"
          printf 'set_inode_field /lib/hemlin/disks/%s mode 0100644\nset_inode_field /lib/hemlin/disks/%s uid 65534\nset_inode_field /lib/hemlin/disks/%s gid 65534\n' "${disk##*/}" "${disk##*/}" "${disk##*/}"
        done
      fi
      if [[ -d $tmp/ferritin/exports ]]; then
        for export_file in "$tmp/ferritin/exports"/*; do
          [[ -f $export_file ]] || continue
          new=${export_file##*/}
          new=${new/ferritin/hemlin}
          sed 's/ferritin/hemlin/g' "$export_file" >"$tmp/$new"
          printf 'write %s /lib/hemlin/exports/%s\n' "$tmp/$new" "$new"
          printf 'set_inode_field /lib/hemlin/exports/%s mode 0100600\nset_inode_field /lib/hemlin/exports/%s uid 65534\nset_inode_field /lib/hemlin/exports/%s gid 65534\n' "$new" "$new" "$new"
        done
      fi
    } | "$DEBUGFS" -w "$native_dir/state.ext4" >/dev/null
    rm -rf -- "$tmp"
    report "native state migrated: /lib/ferritin -> /lib/hemlin"
  fi

  if debugfs_exists /format &&
    "$DEBUGFS" -R 'cat /format' "$native_dir/state.ext4" 2>/dev/null |
    grep -qx 'ferritin-host-v1'; then
    tmp=$(mktemp -d "$root/.hemlin-format.XXXXXXXX")
    printf 'hemlin-host-v1\n' >"$tmp/format"
    {
      printf 'rm /format\n'
      printf 'write %s /format\n' "$tmp/format"
      printf 'set_inode_field /format mode 0100600\n'
    } | "$DEBUGFS" -w "$native_dir/state.ext4" >/dev/null
    rm -rf -- "$tmp"
    report "native format rewritten: ferritin-host-v1 -> hemlin-host-v1"
  fi
  "$DEBUGFS" -R 'rm /boot-proof' "$native_dir/state.ext4" >/dev/null 2>&1 || true
  if [[ $legacy_identity == 1 ]]; then
    for path in /lib/rancher/k3s /lib/kubelet; do
      if debugfs_exists "$path"; then
        debugfs_delete_tree "$path"
        report "native k3s/kubelet state reset: $path"
      fi
    done
  else
    report "native k3s/kubelet state kept: no legacy identity on the state disk"
  fi

  HEMVM_CUTOVER_INSTANCE="$native_dir" bash scripts/cutover.sh restart
  native 'true'
  ps=$(native 'ps')
  grep -q '/usr/bin/hemlin-nasd' <<<"$ps" ||
    { report "native process list lacks /usr/bin/hemlin-nasd"; exit 1; }
  ! grep -qi ferritin <<<"$ps" ||
    { report "native process list still contains ferritin"; exit 1; }
  docker --context hemlin-native ps >/dev/null
  kubectl --kubeconfig "$native_dir/kubeconfig" \
    wait --for=condition=Ready node/hemlin --timeout=90s >/dev/null
  curl -q --noproxy '*' -fsS --max-time 5 \
    http://127.0.0.1:28199/api/health | grep -F '"name":"hemlin"' >/dev/null
  ! grep -q ferritin "$native_dir/hosts" ||
    { report "native hosts still contains ferritin"; exit 1; }
  report "native instance refreshed and verified: node hemlin, portal hemlin, no ferritin process"
fi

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
  curl -q -fsS --max-time 5 --unix-socket /run/hemlin-helper.sock \
    http://localhost/nfs >/dev/null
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
