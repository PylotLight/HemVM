#!/usr/bin/env bash
# Gate 4 — the Fedora-free cutover: the hemlin-os runtime guest becomes
# the reference guest. The legacy Fedora guest keeps serving (and its disk
# stays) until the replacement passes every check; rollback is the hemlin
# docker context + the lima home.
#
# The checklist (docs/native-vm.md "Cutover gates"):
#   A1 AMD64 execution            verify separately; the profile supplies no
#                                 qemu-user/binfmt today — record the gap.
#   A2 mounts                     the state disk must mount rw; host/project
#                                 mounts are lima-only (no virtiofs device).
#   A3 NAS accounts + storage     check the live admin identity and data0
#                                 mount. a3-restart repeats after a new boot.
#   A4 NFS/Samba clients          no nfsd/smbd/mount.nfs/smbclient in the
#                                 profile — record the gap.
#   B  inventory + backup         legacy images, volumes, databases, cluster
#                                 resources and NAS state -> backup tree.
#   C  restore + compare          replay the backup on the native instance.
#   D  workloads, explicit end-  docker socket, kubeconfig, ServiceLB and
#      points                     portal before any default switches.
#   E  quiesce + checksums        no writers during the final sync; data0,
#                                 state.json and every volume compare byte-
#                                 for-byte; applications ready.
#   F  switch clients             the native Docker context + the
#                                 endpoint record.
#   G  rollback                   the old guest + disk stay.
#
# Verbs:
#   start    seed + start the reference instance (~/.hemlin-vm/native)
#   gates    the four profile checks (A1-A4), recorded pass/fail
#   backup   legacy inventory -> $BACKUP tree + MANIFEST (verb B)
#   replay   restore the backup on the native instance, then restart it
#            once so nasd loads the state (verb C + the persistence proof)
#   verify   endpoints, checksums and readiness (verbs D + E)
#   switch   docker context + endpoint record (verb F)
#   status   both guests + endpoints + backup summary
#
# HEMVM_CUTOVER_INSTANCE and HEMVM_CUTOVER_BACKUP override the instance
# and backup paths; HEMLIN_CUTOVER_* is the single compatibility alias.
# Existing default paths remain in use.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib-instance.sh
source scripts/lib-env.sh

NATIVE=$(hemvm_env CUTOVER_INSTANCE "$HOME/.hemlin-vm/native")
BACKUP=$(hemvm_env CUTOVER_BACKUP "$HOME/.hemlin-vm/backup-20261227")
REFERENCE_HOME=$HOME/.hemlin-lima-hemlin
REFERENCE=$REFERENCE_HOME/hemlin
LSOCK=$REFERENCE/sock/docker.sock
LKUBE=$REFERENCE/kubeconfig
NSOCK=$NATIVE/docker.sock
NKUBE=$NATIVE/kubeconfig
SUPERVISOR_LOG=$NATIVE/supervisor.log
SUPERVISOR_PID=$NATIVE/supervisor.pid
ROOTFS=bin/runtime/rootfs.ext2
DEBUGFS=$(hemvm_env DEBUGFS)
if [[ -z $DEBUGFS ]]; then
  DEBUGFS=$(command -v debugfs || echo /opt/homebrew/opt/e2fsprogs/sbin/debugfs)
fi

fail() { echo "cutover: $*" >&2; exit 1; }
# limactl shell quotes each argument as one remote word — hand the guest a
# real shell so pipes, quotes and redirects in the script survive.
reference() { LIMA_HOME=$REFERENCE_HOME limactl shell --workdir=/ hemlin sh -ec "${1:?}"; }
ldocker() { docker --host "unix://$LSOCK" "$@"; }
lkubectl() { kubectl --kubeconfig "$LKUBE" "$@"; }
ndocker() { docker --host "unix://$NSOCK" "$@"; }
nkubectl() { kubectl --kubeconfig "$NKUBE" "$@"; }

# The guest IP rides the supervisor's console and its forwarding tunnels.
native_ip() {
  local ip=""
  if [[ -f $SUPERVISOR_LOG ]]; then
    ip=$(grep 'HEMLIN_HOST_READY ' "$SUPERVISOR_LOG" 2>/dev/null |
      tail -1 | awk '{print $2}') || true
  fi
  if [[ -z $ip ]]; then
    ip=$(ps -axo command 2>/dev/null | grep -o 'probe@[0-9.]*' |
      tail -1 | cut -d@ -f2) || true
  fi
  [[ -n $ip ]] || fail "native guest IP unknown — run 'cutover.sh start'"
  echo "$ip"
}
nssh() {
  ssh -F /dev/null -i "$NATIVE/client" -o HostKeyAlias=hemlin-native \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$NATIVE/hosts" \
    -o ConnectTimeout=5 -o BatchMode=yes "probe@$(native_ip)" "$@"
}
pid_alive() { [[ -n ${1:-} ]] && kill -0 "$1" 2>/dev/null; }
portal_up() {
  curl -q --noproxy '*' -fsS --max-time 4 http://127.0.0.1:28199/api/health 2>/dev/null |
    grep -E '"name":"hemlin"' >/dev/null
}
require_native() {
  portal_up || fail "the reference instance is not serving — run 'cutover.sh start'"
  [[ -S $NSOCK && -f $NKUBE ]] || fail "native docker.sock/kubeconfig missing"
}
require_backup() {
  [[ -s $BACKUP/MANIFEST ]] || fail "no complete backup at $BACKUP — run 'cutover.sh backup'"
  (cd "$BACKUP" && shasum -a 256 --strict --quiet -c MANIFEST) ||
    fail "backup checksum verification failed at $BACKUP"
}

# wait_ready <console-offset> — the boot marker, the portal, the Docker
# socket and a stable Kubernetes API (the warm-boot pattern: three
# consecutive healthz answers before asserting anything).
wait_ready() {
  local offset=$1 i stable=0 attempt=0
  for i in $(seq 1 240); do
    tail -c +"$((offset + 1))" "$SUPERVISOR_LOG" 2>/dev/null |
      grep -q 'HEMLIN_HOST_READY ' && break
    sleep 1
  done
  tail -c +"$((offset + 1))" "$SUPERVISOR_LOG" 2>/dev/null |
    grep -q 'HEMLIN_HOST_READY ' || fail "guest never reported ready"
  curl -q --noproxy '*' -fsS --max-time 4 --retry 30 --retry-delay 2 \
    --retry-all-errors http://127.0.0.1:28199/api/health 2>/dev/null |
    grep -E '"name":"hemlin"' >/dev/null
  local ok=
  for i in $(seq 1 90); do
    [[ -S $NSOCK ]] || { sleep 1; continue; }
    ok=$(curl -q --noproxy '*' -fsS --max-time 3 --unix-socket "$NSOCK" \
      http://localhost/_ping 2>/dev/null) || true
    [[ $ok == OK ]] && break
    sleep 1
  done
  [[ $ok == OK ]] || fail "Docker never answered on $NSOCK"
  while (( attempt < 45 )); do
    attempt=$((attempt + 1))
    if nkubectl --request-timeout=5s get --raw=/healthz >/dev/null 2>&1; then
      stable=$((stable + 1))
      (( stable >= 3 )) && break
    else
      stable=0
    fi
    sleep 2
  done
  (( stable >= 3 )) || fail "Kubernetes API never became stable"
  nkubectl wait --for=condition=Ready node/hemlin --timeout=90s >/dev/null
}

cmd_start() {
  mkdir -p -m 700 "$NATIVE"
  # Claim the directory before the first run: a nonempty instance needs
  # its lock, and the supervisor log + pid live beside it.
  : >"$NATIVE/lock"
  if portal_up && pid_alive "$(cat "$SUPERVISOR_PID" 2>/dev/null || true)"; then
    echo "Reference instance already running (pid $(cat "$SUPERVISOR_PID"), guest $(native_ip))"
    return 0
  fi
  local stale
  stale=$(cat "$SUPERVISOR_PID" 2>/dev/null || true)
  if pid_alive "$stale"; then
    kill -TERM "$stale"
    for i in $(seq 1 60); do pid_alive "$stale" || break; sleep 1; done
    pid_alive "$stale" && fail "supervisor $stale did not exit"
  fi
  bash scripts/build-cli.sh
  # The CLI and VZ launcher are separate builds. A cached launcher can
  # still pass a retired boot flag and silently disable S96host.
  if [[ -z ${HEMVM_VM_LAUNCHER:-} ]]; then
    bin/hemvm native build
  fi
  local offset=0
  [[ -f $SUPERVISOR_LOG ]] && offset=$(stat -f%z "$SUPERVISOR_LOG")
  printf 'cutover cwd=%s launcher=%s images=%s\n' "$PWD" \
    "${HEMVM_VM_LAUNCHER:-$PWD/bin/hemvm-vm}" "$PWD/bin/runtime" >>"$SUPERVISOR_LOG"
  # A new session: the supervisor must outlive the calling shell's
  # process group (a completing background command TERMs its stragglers,
  # and nohup only covers SIGHUP).
  uv run --no-project --offline python -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' \
    bin/hemvm native run --instance "$NATIVE" >>"$SUPERVISOR_LOG" 2>&1 &
  echo $! >"$SUPERVISOR_PID"
  wait_ready "$offset"
  echo "Reference instance ready: pid $(cat "$SUPERVISOR_PID"), guest $(native_ip)"
}

cmd_restart() {
  local pid
  pid=$(cat "$SUPERVISOR_PID" 2>/dev/null || true)
  if pid_alive "$pid"; then
    echo "Stopping the reference guest (pid $pid) — it powers off cleanly"
    kill -TERM "$pid"
    for i in $(seq 1 75); do pid_alive "$pid" || break; sleep 1; done
    pid_alive "$pid" && fail "supervisor $pid did not exit"
  fi
  cmd_start
}

check_a3() {
  local url=http://127.0.0.1:28199/api
  curl -q --noproxy '*' -fsS --max-time 5 "$url/users" |
    jq -e '[.users[] | select(.name == "admin")] |
      length == 1 and .[0].exists == true and .[0].uid == 2000 and .[0].shell == "/bin/false"' >/dev/null ||
    fail "A3 admin missing or unexpected account identity"
  curl -q --noproxy '*' -fsS --max-time 5 "$url/disks" |
    jq -e '[.disks[] | select(.name == "data0")] |
      length == 1 and .[0].mounted == true and .[0].fs == "ext4" and
      .[0].mountpoint == "/var/lib/hemlin/mnt/data0"' >/dev/null ||
    fail "A3 data0 is not mounted at the managed ext4 path"
  echo "A3 admin reconciled, data0 mounted"
}

cmd_a3_restart() {
  require_native
  local before after
  before=$(nssh 'cat /proc/sys/kernel/random/boot_id')
  [[ -n $before ]] || fail "A3 missing boot ID"
  check_a3
  cmd_restart
  require_native
  after=$(nssh 'cat /proc/sys/kernel/random/boot_id')
  [[ -n $after && $before != "$after" ]] || fail "A3 boot ID did not change"
  check_a3
  echo "A3 restart passed ($before -> $after)"
}

rootfs_has() {
  "$DEBUGFS" -R "stat $1" "$ROOTFS" 2>/dev/null | head -1 | grep -q 'Inode:'
}

# A1-A4, recorded separately. Absent capabilities are findings, not
# failures: the profile documents what the legacy guest still supplies.
cmd_gates() {
  require_native
  rootfs_has / || fail "cannot inspect $ROOTFS with $DEBUGFS"
  echo "== Gate 4 — cutover gates (reference instance $(cat "$SUPERVISOR_PID" 2>/dev/null)) =="

  echo "-- A1 AMD64 execution"
  if rootfs_has /usr/bin/qemu-x86_64; then
    echo "A1 profile: qemu-x86_64 present in the rootfs"
  else
    echo "A1 profile: no qemu-x86_64 in the runtime rootfs"
  fi
  local binfmt
  binfmt=$(nssh 'if [ -d /proc/sys/fs/binfmt_misc ]; then ls /proc/sys/fs/binfmt_misc/; fi' |
    awk '$0 != "status" && $0 != "register" {printf "%s ", $0}')
  if [[ -n ${binfmt// /} ]]; then
    echo "A1 runtime: binfmt handlers: $binfmt"
  else
    echo "A1 runtime: no binfmt handlers registered"
  fi
  local amd64
  if amd64=$(ndocker run --rm --platform linux/amd64 busybox:1.37.0-musl uname -m 2>&1); then
    [[ $(tail -1 <<<"$amd64") == x86_64 ]] || fail "unexpected AMD64 uname result ($amd64)"
    echo "A1 verdict: PASS — AMD64 container executed as x86_64"
  elif [[ $amd64 == *'exec format error'* ]]; then
    echo "A1 verdict: ABSENT — AMD64 container refused ($(tail -1 <<<"$amd64"))"
  else
    fail "AMD64 probe could not run ($amd64)"
  fi
  local legacy_binfmt
  legacy_binfmt=$(reference 'ls /proc/sys/fs/binfmt_misc/ 2>/dev/null | grep -c qemu' || true)
  echo "A1 legacy contrast: $legacy_binfmt qemu binfmt handlers on the Fedora guest"

  echo "-- A2 mounts"
  local state_mount
  state_mount=$(nssh 'cat /proc/mounts') || fail "cannot read native mounts"
  local host_mounts
  host_mounts=$(awk '$3 ~ /^(virtiofs|9p|fuse($|\.))/ {count++} END {print count+0}' <<<"$state_mount")
  state_mount=$(awk '$1 == "/dev/vdb" && $2 == "/run/state" && $3 == "ext4" && $4 ~ /(^|,)rw(,|$)/' <<<"$state_mount")
  [[ -n $state_mount ]] || fail "A2 requires a read-write /dev/vdb ext4 mount at /run/state"
  echo "A2 state disk: $state_mount"
  echo "A2 host/project mounts: $host_mounts"
  echo "A2 verdict: PASS — state disk mounted read-write"

  echo "-- A3 NAS accounts + storage privileges"
  local tools="useradd:"
  rootfs_has /sbin/useradd && tools+="present" || tools+="absent"
  tools+=" adduser:"
  rootfs_has /usr/sbin/adduser && tools+="present" || tools+="absent"
  tools+=" losetup:"
  rootfs_has /sbin/losetup && tools+="present" || tools+="absent"
  tools+=" mkfs.ext4:"
  rootfs_has /sbin/mkfs.ext4 && tools+="present" || tools+="absent"
  echo "A3 image tools: $tools"
  local nasd_user
  nasd_user=$(nssh 'ps' | awk '$0 ~ /[h]emlin-nasd/')
  [[ -n $nasd_user ]] || fail "A3 NAS daemon is missing from the process list"
  echo "A3 daemon: $nasd_user"
  check_a3

  echo "-- A4 NFS/Samba clients"
  local srv="nfsd:"
  rootfs_has /usr/sbin/nfsd && srv+="present" || srv+="absent"
  srv+=" smbd:"
  rootfs_has /usr/sbin/smbd && srv+="present" || srv+="absent"
  srv+=" exportfs:"
  rootfs_has /usr/sbin/exportfs && srv+="present" || srv+="absent"
  srv+=" mount.nfs:"
  { rootfs_has /usr/bin/mount.nfs || rootfs_has /sbin/mount.nfs; } && srv+="present" || srv+="absent"
  echo "A4 image services: $srv"
  # busybox has no netstat/ss — /proc/net/tcp is the kernel truth (the
  # listening sockets: 0801=2049 NFS, 01BB=445 and 008B=139 SMB).
  local listeners
  listeners=$(nssh 'cat /proc/net/tcp /proc/net/tcp6' |
    awk '$2 ~ /:(0801|01BB|008B)$/ && $4 == "0A" {count++} END {print count+0}')
  echo "A4 runtime: $listeners share listeners in the guest"
  local legacy_share
  legacy_share=$(reference 'ss -tln 2>/dev/null | grep -cE ":(2049|445|139) "' || true)
  echo "A4 legacy contrast: $legacy_share share listeners on the Fedora guest"
  if (( listeners == 0 )); then
    echo "A4 verdict: ABSENT — no native NFS/Samba listeners"
  else
    echo "A4 verdict: PARTIAL — listeners observed; client access requires separate qualification"
  fi
  echo "== gates recorded =="
}

# Verb B — inventory + backup of the legacy state.
cmd_backup() {
  reference 'docker info --format "{{.Name}}"' >/dev/null || fail "legacy Docker is down"
  echo "== Backup of the legacy guest state -> $BACKUP =="

  # Quiesce: only k3s-served containers may run, and no share client may
  # hold an established write session. The database probes are the writers
  # to check.
  local writers
  writers=$(ldocker ps --format '{{.Names}}' | awk '!/^k8s_/ {count++} END {print count+0}')
  local sessions
  sessions=$(reference 'ss -Htn state established' |
    awk '/:(2049|445|139)([[:space:]]|$)/ {count++} END {print count+0}')
  echo "B quiesce: $writers non-k3s containers running, $sessions share sessions"
  (( writers == 0 && sessions == 0 )) || fail "quiesce legacy containers and share clients before taking the backup"

  mkdir -p "$(dirname "$BACKUP")"
  mkdir "$BACKUP" || fail "choose a fresh HEMVM_CUTOVER_BACKUP directory"
  mkdir "$BACKUP"/{volumes,images,cluster,nas}
  bash scripts/k3s.sh connect >/dev/null

  echo "B images"
  ldocker images --format '{{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.Size}}' |
    sort >"$BACKUP/images/list.txt"
  wc -l <"$BACKUP/images/list.txt" | tr -d ' ' | xargs echo "B   refs:"
  # Save by repo:tag so the tags survive the load; a dangling image has
  # no tag to carry and goes by ID.
  local refs dangling
  refs=$(awk -F'\t' '$1 !~ /:<none>$/ {print $1}' "$BACKUP/images/list.txt" | sort -u)
  dangling=$(awk -F'\t' '$1 ~ /:<none>$/ {print $2}' "$BACKUP/images/list.txt" | sort -u)
  if [[ -n $refs || -n $dangling ]]; then
    ldocker save $refs $dangling >"$BACKUP/images/all.tar"
  fi

  echo "B volumes"
  ldocker volume ls -q | sort >"$BACKUP/volumes/list.txt"
  wc -l <"$BACKUP/volumes/list.txt" | tr -d ' ' | xargs echo "B   volumes:"
  local v
  while read -r v; do
    ldocker volume inspect "$v" >/dev/null
    ldocker run --rm -v "$v":/v:ro busybox:latest tar cf - -C /v . >"$BACKUP/volumes/$v.tar"
  done <"$BACKUP/volumes/list.txt"

  echo "B cluster"
  lkubectl get deploy,svc,job,cm,pv,pvc -A -o wide >"$BACKUP/cluster/inventory.txt"
  lkubectl -n default get deploy,svc -o yaml >"$BACKUP/cluster/workloads.yaml"
  # JSON, not YAML: the restore strips the volatile metadata with one
  # JSON pass and applies the result.
  lkubectl get crd -o json >"$BACKUP/cluster/crds.json"

  echo "B NAS state"
  # The export fragments are 0600 hemlin-owned; the socket helper's
  # reloads keep them that way, so read them through sudo.
  reference 'sudo -n tar cf - -C /var/lib/hemlin state.json disks exports' >"$BACKUP/nas/nas.tar"

  ( cd "$BACKUP" && find volumes images cluster nas -type f -print0 | sort -z |
    xargs -0 shasum -a 256 ) >"$BACKUP/MANIFEST.pending"
  mv "$BACKUP/MANIFEST.pending" "$BACKUP/MANIFEST"
  echo "B done: $(find "$BACKUP" -type f | wc -l | tr -d ' ') files, $(du -sh "$BACKUP" | cut -f1)"
}

# Verb C — restore + compare on the new instance.
cmd_replay() {
  require_backup
  cmd_start
  echo "== Replay $BACKUP -> $NATIVE =="

  echo "C images"
  if [[ -s $BACKUP/images/list.txt ]]; then
    ndocker load <"$BACKUP/images/all.tar"
  fi

  echo "C volumes"
  local v
  while read -r v; do
    ndocker volume inspect "$v" >/dev/null 2>&1 || ndocker volume create "$v" >/dev/null
    ndocker run --rm -i -v "$v":/v busybox:1.37.0-musl tar xf - -C /v <"$BACKUP/volumes/$v.tar"
    echo "C   $v restored"
  done <"$BACKUP/volumes/list.txt"

  echo "C cluster"
  nkubectl apply -f deploy/nginx.yaml
  # The export carries the legacy resourceVersion/status — strip the
  # volatile metadata so the restore cannot race the live objects.
  jq '.items |= map(del(.metadata.resourceVersion, .metadata.uid,
    .metadata.creationTimestamp, .metadata.generation, .metadata.managedFields,
    .status))' "$BACKUP/cluster/crds.json" | nkubectl apply -f -
  nkubectl -n default rollout status deployment/nginx --timeout=180s

  echo "C NAS state"
  # The backup stores one archive of state.json + disks + exports; feed it
  # straight into the guest's state directory through a root container.
  ndocker run --rm -i -v /var/lib/hemlin:/state busybox:1.37.0-musl \
    sh -ec 'rm -f /state/nas.tar && tar xf - -C /state && chown -R 65534:65534 /state' \
    <"$BACKUP/nas/nas.tar"

  echo "C restart — nasd loads the state on the next boot (the gate-3 pattern)"
  cmd_restart
  echo "C done"
}

digest_list() { # digest_list <docker-host-argv...> <volume>
  local host=$1 v=$2
  docker --host "$host" volume inspect "$v" >/dev/null || return 1
  docker --host "$host" run --rm -v "$v":/v:ro busybox:1.37.0-musl \
    sh -ec 'find /v -type f -exec sha256sum {} + | sort'
}

# Verbs D + E — endpoints, checksums, readiness.
cmd_verify() {
  require_backup
  require_native
  echo "== Verify $NATIVE =="

  echo "D docker"
  ndocker info --format 'engine={{.Name}} arch={{.Architecture}} version={{.ServerVersion}}'
  local arch
  arch=$(ndocker run --rm --network none busybox:1.37.0-musl uname -m)
  [[ $arch == aarch64 ]] || fail "workload arch is $arch"
  echo "D   workload container: $arch"

  echo "D kubernetes + ServiceLB"
  nkubectl wait --for=condition=Ready node/hemlin --timeout=60s
  nkubectl -n default rollout status deployment/nginx --timeout=120s
  local page
  page=$(curl -q --noproxy '*' --retry 15 --retry-delay 2 --retry-all-errors \
    -fsS --max-time 5 http://127.0.0.1:28081/)
  grep -F 'Welcome to nginx!' <<<"$page" >/dev/null
  echo "D   nginx served behind the pure ServiceLB (127.0.0.1:28081)"

  echo "D portal + NAS state"
  curl -q --noproxy '*' -fsS --max-time 4 http://127.0.0.1:28199/api/health |
    grep -E '"name":"hemlin"' >/dev/null
  curl -q --noproxy '*' -fsS --max-time 4 http://127.0.0.1:28199/ |
    grep -E '<title>Hemlin — Blood NAS</title>' >/dev/null
  curl -q --noproxy '*' -fsS --max-time 4 http://127.0.0.1:28199/api/users | grep -F '"name":"admin"' >/dev/null
  curl -q --noproxy '*' -fsS --max-time 4 http://127.0.0.1:28199/api/shares | grep -F '"name":"data"' >/dev/null
  curl -q --noproxy '*' -fsS --max-time 4 http://127.0.0.1:28199/api/shares | grep -F '"name":"team"' >/dev/null
  local disk_state
  disk_state=$(curl -q --noproxy '*' -fsS --max-time 4 http://127.0.0.1:28199/api/disks |
    grep -F '"name":"data0"')
  echo "D   portal serves admin + data0 + shares data/team (data0: $(grep -o '"mounted":[a-z]*' <<<"$disk_state" || echo mounted unknown))"

  echo "E checksums"
  local l n
  l=$(reference 'sha256sum /var/lib/hemlin/disks/data0.img' | cut -d' ' -f1)
  n=$(nssh 'sha256sum /var/lib/hemlin/disks/data0.img' | cut -d' ' -f1)
  [[ $l == "$n" && -n $l ]] || fail "data0.img differs (reference $l, native $n)"
  echo "E   data0.img $l"
  l=$(reference 'sha256sum /var/lib/hemlin/state.json' | cut -d' ' -f1)
  n=$(nssh 'sha256sum /var/lib/hemlin/state.json' | cut -d' ' -f1)
  [[ $l == "$n" && -n $l ]] || fail "state.json differs (reference $l, native $n)"
  echo "E   state.json $l"
  local v a b bad=0
  while read -r v; do
    a=$(digest_list "unix://$LSOCK" "$v")
    b=$(digest_list "unix://$NSOCK" "$v")
    if [[ $a == "$b" ]]; then
      echo "E   volume $v identical ($(grep -c . <<<"$a" || true) files)"
    else
      echo "E   volume $v DIFFERS"
      bad=$((bad + 1))
    fi
  done <"$BACKUP/volumes/list.txt"
  (( bad == 0 )) || fail "$bad volumes differ"

  echo "E images"
  local images image_ids missing=0 repo id
  images=$(ndocker images -a --format '{{.Repository}}:{{.Tag}}\t{{.ID}}' |
    awk 'BEGIN {FS = OFS = "\t"} {sub(/^sha256:/, "", $2); print}')
  image_ids=$(cut -f2 <<<"$images")
  while IFS=$'\t' read -r repo id _; do
    if [[ $repo == *':<none>' ]]; then
      grep -Fxq "${id#sha256:}" <<<"$image_ids" && continue
    else
      grep -Fxq "$repo"$'\t'"${id#sha256:}" <<<"$images" && continue
    fi
    echo "E   MISSING $repo ($id)"
    missing=$((missing + 1))
  done <"$BACKUP/images/list.txt"
  (( missing == 0 )) || fail "$missing backup images are missing on the native instance"

  echo "E readiness: docker, k3s, ServiceLB, portal, NAS state, volumes, images — all green"
}

# Verb F — switch the clients. The legacy context + guest stay for rollback.
cmd_switch() {
  require_native
  local ok
  ok=$(curl -q --noproxy '*' -fsS --max-time 3 --unix-socket "$NSOCK" http://localhost/_ping) || true
  [[ $ok == OK ]] || fail "Docker socket not answering"
  ndocker info --format 'engine={{.Name}}' | grep -xEq 'engine=hemlin' ||
    fail "wrong engine behind the new context"
  local names context endpoint host
  endpoint="unix://$NSOCK"
  context=$(hemvm_native_context "$endpoint")
  names=$(docker context ls --format '{{.Name}}')
  if ! grep -Fxq "$context" <<<"$names"; then
    docker context create "$context" --docker "host=$endpoint" >/dev/null
  fi
  host=$(docker context inspect "$context" --format '{{.Endpoints.docker.Host}}')
  [[ $host == "$endpoint" ]] || fail "the $context context points elsewhere ($host)"
  docker context use "$context" >/dev/null
  cat <<EOF
== Clients switched ==
Portal        http://127.0.0.1:28199        (reference; legacy 18199 stays for rollback)
Docker        context $context -> $endpoint
Kubernetes    KUBECONFIG=$NKUBE            (https://127.0.0.1:26443)
ServiceLB     http://127.0.0.1:28081/  http://127.0.0.1:28082/
Rollback      context hemlin -> unix://$LSOCK  (guest $REFERENCE stays defined)
Tunnels       the supervisor's SSH forwards are the native tunnels;
              bash scripts/k3s.sh connect re-establishes the legacy ones
EOF
}

cmd_status() {
  echo "== Hemlin fleet =="
  local name status
  name=$(LIMA_HOME=$REFERENCE_HOME limactl list --format '{{.Name}} {{.Status}}' 2>/dev/null | head -1) || true
  echo "legacy guest : ${name:-not listed}"
  local lp
  lp=$(curl -q --noproxy '*' -fsS --max-time 3 http://127.0.0.1:18199/api/health 2>/dev/null | head -c 60) || true
  echo "legacy portal: ${lp:-down} (127.0.0.1:18199)"
  local pid
  pid=$(cat "$SUPERVISOR_PID" 2>/dev/null || true)
  if pid_alive "$pid"; then
    echo "native guest : running (supervisor pid $pid, instance $NATIVE)"
    echo "native portal: up (127.0.0.1:28199)"
    ndocker info --format 'native engine: {{.Name}} {{.ServerVersion}} ({{.Architecture}})' 2>/dev/null || true
    nkubectl get nodes --no-headers 2>/dev/null | awk '{print "native node : "$1" "$2}' || true
  else
    echo "native guest : stopped (start with 'bash scripts/cutover.sh start')"
  fi
  if [[ -f $BACKUP/MANIFEST ]]; then
    echo "backup       : $BACKUP ($(find "$BACKUP" -type f | wc -l | tr -d ' ') files, $(du -sh "$BACKUP" | cut -f1))"
  else
    echo "backup       : none ($BACKUP)"
  fi
  echo "docker ctx   : $(docker context show) (current)"
}

case ${1:-} in
  start) cmd_start ;;
  restart) cmd_restart ;;
  a3-restart) cmd_a3_restart ;;
  gates) cmd_gates ;;
  backup) cmd_backup ;;
  replay) cmd_replay ;;
  verify) cmd_verify ;;
  switch) cmd_switch ;;
  status) cmd_status ;;
  *) echo "usage: bash scripts/cutover.sh start|restart|a3-restart|gates|backup|replay|verify|switch|status" >&2; exit 2 ;;
esac
