#!/usr/bin/env bash
# One disposable VZ VM per invocation. The command runs on the Mac.
set -euo pipefail
fail() { echo "workspace: $*" >&2; exit 1; }
if [[ $# -lt 4 || $1 != --writable || -z $2 || $3 != -- ]]; then
  echo 'usage: bash scripts/workspace.sh --writable PROJECT -- COMMAND [ARG ...]' >&2
  exit 2
fi

unset CDPATH
[[ $2 != - ]] || fail "specify a project directory"
cd -P -- "$2" || fail "cannot open project"
project=$PWD
shift 3
# Resolve aliases before checking the boundary. Restrict mount flag syntax,
# Lima templates, and paths that could alias a system directory in the guest.
home=$(cd -P -- "$HOME" && pwd)
case "$project" in
  "$home"/*|/private/tmp/*) ;;
  *) fail "choose a project below your home or /private/tmp" ;;
esac
[[ ! . -ef "$home" && ! . -ef /private/tmp && ! . -ef / ]] || fail "refusing broad mount"
[[ $project =~ ^/[a-zA-Z0-9_./+@\ -]+$ ]] || fail "unsupported project path"
[[ -w . ]] || fail "project is not writable"
[[ $(uname -sm) == 'Darwin arm64' ]] || fail "requires Apple Silicon"
command -v docker >/dev/null && command -v limactl >/dev/null || fail "install Docker CLI and Lima"

unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
unset BUILDX_BUILDER BUILDKIT_HOST DOCKER_DEFAULT_PLATFORM
LIMA_HOME=$(mktemp -d /private/tmp/fw.XXXXXXXX)
readonly LIMA_HOME
export LIMA_HOME LIMA_INSTANCE=dev
export BUILDX_CONFIG="$LIMA_HOME/_buildx"
identity() { stat -f '%d:%i' "$1"; }
home_id=$(identity "$LIMA_HOME")
guest_id=
check_home() {
  [[ -d $LIMA_HOME && ! -L $LIMA_HOME && -O $LIMA_HOME &&
     $(identity "$LIMA_HOME") == "$home_id" ]] ||
    fail "private directory changed, inspect LIMA_HOME=$LIMA_HOME"
}
check_guest() {
  check_home
  [[ -d $LIMA_HOME/dev && ! -L $LIMA_HOME/dev && -O $LIMA_HOME/dev &&
     $(identity "$LIMA_HOME/dev") == "$guest_id" ]] ||
    fail "guest directory changed, inspect LIMA_HOME=$LIMA_HOME"
}
cleanup() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  check_home
  if [[ -n $guest_id ]]; then
    check_guest
    limactl stop dev </dev/null || echo "workspace: attempting forced cleanup" >&2
    check_guest
    limactl delete --force dev </dev/null ||
      fail "inspect remaining guest in LIMA_HOME=$LIMA_HOME"
  fi
  check_home
  [[ ! -e $LIMA_HOME/dev && ! -L $LIMA_HOME/dev ]] ||
    fail "inspect incomplete cleanup in LIMA_HOME=$LIMA_HOME"
  rm -rf -- "$LIMA_HOME" || fail "inspect leftover LIMA_HOME=$LIMA_HOME"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "Disposable guest dev in LIMA_HOME=$LIMA_HOME, writable project: $project" >&2
# Lima resolves the pinned URL through its local download cache. Keep this
# independent of the appliance template and its services and port mappings.
limactl create --tty=false --name=dev --mount-only="$project:w" - <<'YAML'
minimumLimaVersion: 2.3.2
vmType: vz
arch: aarch64
cpus: 1
memory: 2GiB
disk: 12GiB
images:
  - location: "https://download.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/aarch64/images/Fedora-Cloud-Base-Generic-45-1.4.aarch64.qcow2"
    arch: aarch64
    digest: sha256:1632acc8bc14d45b6c9596a0acc71b070d3748d1abdcf1a519be5c983bb0286c
mounts: []
mountType: virtiofs
propagateProxyEnv: false
ssh:
  loadDotSSHPubKeys: false
  forwardAgent: false
containerd:
  system: false
  user: false
provision:
  - mode: data
    path: /etc/systemd/system/docker.socket.d/workspace.conf
    content: |
      [Socket]
      SocketUser={{.User}}
      SocketMode=0600
  - mode: system
    script: |
      #!/bin/bash
      set -eu
      dnf -y --setopt=install_weak_deps=False install moby-engine docker-cli container-selinux policycoreutils
      restorecon -RF /etc/systemd/system/docker.socket.d
      systemctl daemon-reload
      systemctl enable --now docker.socket docker.service
portForwards:
  - guestSocket: /var/run/docker.sock
    hostSocket: "{{.Dir}}/sock/docker.sock"
  - guestPortRange: [1, 65535]
    guestIP: "0.0.0.0"
    guestIPMustBeZero: false
    proto: any
    ignore: true
YAML

check_home
guest_id=$(identity "$LIMA_HOME/dev")
check_guest
config="$LIMA_HOME/dev/lima.yaml"
fingerprint() {
  [[ -f $config && ! -L $config ]] && shasum -a 256 "$config"
}
created=$(fingerprint) || fail "missing workspace configuration"
check_config() {
  local actual
  check_guest
  actual=$(limactl list --format '{{.Status}} {{.Config.MountType}}{{range .Config.Mounts}} {{.Location}}:{{.MountPoint}}:{{.Writable}}{{end}}' dev </dev/null)
  [[ $actual == "$1 virtiofs $project:$project:true" ]] ||
    fail "unexpected workspace state or mounts: $actual"
  [[ . -ef $project && ! -L $project && $(fingerprint) == "$created" ]] ||
    fail "workspace project or configuration changed"
}
check_config Stopped
limactl start --tty=false dev </dev/null
check_config Running
mounts=$(limactl shell --workdir=/ dev -- findmnt -rn -t virtiofs,9p,fuse.sshfs -o TARGET,VFS-OPTIONS,FSTYPE </dev/null)
target=${project// /\\x20}
[[ $mounts != *$'\n'* && ( $mounts == "$target rw virtiofs" ||
   $mounts == "$target rw,"*' virtiofs' ) ]] ||
  fail "unexpected guest shares: $mounts"
socket="$LIMA_HOME/dev/sock/docker.sock"
[[ $(curl -q --noproxy '*' -fsS --unix-socket "$socket" --max-time 3 \
  --retry 10 --retry-delay 1 --retry-all-errors http://localhost/_ping) == OK ]] ||
  fail "workspace Docker engine unavailable"
export DOCKER_HOST="unix://$socket"
check_config Running
("$@")
