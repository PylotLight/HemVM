#!/usr/bin/env bash
# Run the host scripts and their guest shell bodies with synthetic command
# output. BASH_ENV supplies functions even to the nested bash invocations.
if [[ ${BASH_ENV:-} == "${BASH_SOURCE[0]}" ]]; then
  limactl() (
    set -euo pipefail
    if [[ $1 == list ]]; then echo Running; exit; fi
    [[ $1 == shell && $2 == --workdir=/ && $3 == hemlin ]]
    shift 3
    case "$1" in
      env)
        export "$2" "$3"
        code=$6 ;;
      nice)
        shift 6
        code=$(cat) ;;
      sudo)
        if [[ $3 == unshare ]]; then
          # Stop before the separate mount namespace and Unix RPC probe.
          code=$(sed '/^mount -t tmpfs/,$d')
          if [[ $scenario == truncated-rpc ]]; then
            code+=$'\necho HEMLIN_GUESTAGENT_FRAME 000000000d0a0b'
          elif [[ $scenario != missing-rpc ]]; then
            code+=$'\necho HEMLIN_GUESTAGENT_FRAME 000000000d0a0b12093132372e302e302e31'
          fi
        else
          export "$4"
          code=$7
        fi ;;
      *) exit 99 ;;
    esac
    code=${code//source \/etc\/os-release/ID=fedora VERSION_ID=45 PRETTY_NAME=Fedora}
    code=${code//\/run\/hemlin-agent.lock/$HOME\/agent.lock}
    code=${code//\/usr\/local\/bin\/lima-guestagent/$HOME\/agent}
    bash -c "$code" mock "$@"
  )
  # The M2 SDK stamp probes `uname -sm` (thorn-sdk.sh); pass it through so
  # the fixture's architecture fiction does not force a spurious SDK rebuild
  # under the fixture's HOME-less blood dispatcher.
  uname() { if [[ ${1:-} == -sm ]]; then command uname -sm; else echo aarch64; fi; }
  flock() { : > "$HOME/locked"; }
  file() { echo 'EFI handoff entry point x86-64 statically linked'; }
  mkfs.fat() { :; }
  mcopy() { :; }
  mmd() { :; }
  truncate() { :; }
  mkfs.ext4() { :; }
  dd() { :; }
  ssh-keygen() { :; }
  nice() { shift 2; "$@"; }
  qemu-system-aarch64() { echo QEMU; }
  tar() {
    if [[ $1 == -xf ]]; then [[ -f $HOME/locked ]] || return 1; fi
    command tar "$@"
  }
  sha256sum() {
    case $1 in
      -c) shasum -a 256 -c - ;;
      /proc/42/exe)
        if [[ $scenario == stuck || ( $scenario == stale && ! -e $HOME/restarted ) ]]; then
          echo stale
        else
          echo "$mock_digest"
        fi ;;
      "$HOME"/agent.*)
        if [[ $scenario == bad-archive ]]; then echo bad; else echo "$mock_digest"; fi ;;
      *) echo "$mock_digest" ;;
    esac
  }
  systemctl() {
    case $1 in
      show) echo 42 ;;
      restart) : > "$HOME/restarted" ;;
      is-active) return 0 ;;
      *) return 1 ;;
    esac
  }
  ss() {
    [[ $1 == -H ]] || return 0
    local owner=42 cid=2
    [[ $scenario != wrong-owner ]] || owner=420
    [[ $scenario != wrong-peer ]] || cid=20
    echo 'v_str LISTEN 0 4096 3:2222 *:* users:(("agent",pid=42,fd=3))'
    echo "v_str ESTAB 0 0 3:2222 $cid:5000 users:((agent,pid=$owner,fd=4))"
  }
  timeout() {
    case "$*" in
      *qemu-system-x86_64*)
        [[ -f $HOME/locked ]] || return 1
        # Boot counter: the whole boot writes the S98storage tokens, the
        # persistence boot verifies them (tests/x86_64.sh, 5c821fc).
        n=$(cat "$HOME/x86count" 2>/dev/null || echo 0)
        n=$((n + 1))
        echo "$n" > "$HOME/x86count"
        if [[ $scenario == legacy ]]; then
          echo "Hemlin OS $xpin x86_64 UEFI64 pid1=init"
        else
          echo "Hemlin OS $xpin x86_64 UEFI64 pid1=init"
        fi
        echo 'vda serial=hemlin-efi sectors=32768 ro=1'
        echo 'vdb serial=hemlin-data-a sectors=65536 ro=0'
        if [[ $* != *hemlin-data-b* ]]; then
          [[ $scenario != early ]] || return 0
          return 124
        fi
        if [[ $scenario != bad-iso || $* != *hemlin-x86_64.img* ]]; then
          echo 'vdc serial=hemlin-data-b sectors=98304 ro=0'
        fi
        echo HEMLIN_X86_64_UEFI_OK
        case $n in
          1)
            echo 'vdb1 serial=hemlin-data-a sectors=63488 fs=ext2 token=written'
            echo 'vdc1 serial=hemlin-data-b sectors=96256 fs=ext2 token=written'
            echo HEMLIN_X86_64_FS_OK ;;
          3|4)
            echo 'vdb1 serial=hemlin-data-a sectors=63488 fs=ext2 token=verified'
            echo 'vdc1 serial=hemlin-data-b sectors=96256 fs=ext2 token=verified'
            echo HEMLIN_X86_64_PERSIST_OK ;;
        esac ;;
      *qemu-system-aarch64*)
        echo "Linux version $apin (mock)"
        echo '[ 0.1] Run /sbin/init as init process'
        if [[ $* == *hemlin_qualify* ]]; then
          echo 'UEFI firmware'
          echo 'HEMLIN_HOSTKEY ssh-ed25519 AAAA'
          echo HEMLIN_EFI_SSH_OK
          [[ $scenario != missing-blood ]] || { echo HEMLIN_BOOT_OK; return; }
        fi
        echo HEMLIN_BLOOD_OK
        [[ $scenario != partial ]] || { echo HEMLIN_BOOT_OK_EXTRA; return; }
        printf 'HEMLIN_BOOT_OK\r\n' ;;
      *ssh*)
        local host=hemlin
        [[ $scenario != legacy ]] || host=hemlin
        printf 'probe\n%s\nLinux %s aarch64 GNU/Linux\n' "$host" "$apin" ;;
      *) return 99 ;;
    esac
  }
  return
fi

set -euo pipefail
cd "$(dirname "$0")/.."
bin/hemvm-tools build cli
HOME=$(mktemp -d)
export HOME
trap 'rm -rf -- "$HOME"' EXIT
export BASH_ENV="$PWD/tests/lima-offline.sh" IMAGES="$HOME/images" HEMVM_CI_STRICT=1
mkdir "$HOME/tools"
printf '#!/bin/bash\nlimactl "$@"\n' > "$HOME/tools/limactl"
chmod +x "$HOME/tools/limactl"
export PATH="$HOME/tools:$PATH"
export HEMVM_GUESTAGENT="$HOME/archive.gz"
export mock_digest=30f2bce92655d0b1115bde2f4ff1a7b052d75459762c13b65ae4692162a8bc3c
kernel_pin() { sed -n 's/^BR2_LINUX_KERNEL_CUSTOM_VERSION_VALUE="\([0-9.]*\)"$/\1/p' "$1"; }
export apin=$(kernel_pin os/configs/hemlin_virt_defconfig)
export xpin=$(kernel_pin os/x86_64/configs/hemlin_x86_64_defconfig)
out=$HOME/hemlin-x86_64/out/images
mkdir -p "$HOME/.hemlin-lima-hemlin/hemlin" "$IMAGES" "$out"
ln -s "$PWD/vm/lima.yaml" "$HOME/.hemlin-lima-hemlin/hemlin/lima.yaml"
for name in Image rootfs.ext2 QEMU_EFI.fd QEMU_VARS.fd; do echo mock > "$IMAGES/$name"; done
echo mock > "$out/bzImage"
echo mock > "$out/hemlin-x86_64.img"
echo mock > "$HOME/agent"
chmod +x "$HOME/agent"
gzip -c "$HOME/agent" > "$HEMVM_GUESTAGENT"
run_case() {
  local rc=0
  rm -f "$HOME/locked" "$HOME/x86count"
  if [[ $2 == guestagent ]]; then
    scenario=$1 bin/hemvm-tools guestagent > "$HOME/result" 2>&1 || rc=$?
  else
    scenario=$1 bash "$2" > "$HOME/result" 2>&1 || rc=$?
  fi
  if [[ $rc != "$3" ]]; then
    cat "$HOME/result" >&2
    echo "$2 $1 returned $rc, expected $3" >&2
    exit 1
  fi
  echo "PASS $2 $1"
}
run_case good tests/hemlin-in-hemlin.sh 0
run_case legacy tests/hemlin-in-hemlin.sh 0
# The default deployment splits the daemon image and EDK II firmware.
# Exercise the actual tar stream without relying on the checkout's bin/.
(
  unset IMAGES
  mkdir -p "$HOME/checkout"/{bin/os,bin/os-daemon,nasd,tests,vm,os/configs}
  touch "$HOME/checkout/nasd/main.blood"
  ln -s "$PWD/bin/hemvm-tools" "$HOME/checkout/bin/hemvm-tools"
  cp tests/hemlin-in-hemlin.sh "$HOME/checkout/tests/"
  cp vm/lima.yaml "$HOME/checkout/vm/"
  cp os/configs/hemlin_virt_defconfig "$HOME/checkout/os/configs/"
  cd "$HOME/checkout"
  for name in Image rootfs.ext2; do echo "$name" > "bin/os-daemon/$name"; done
  for name in QEMU_EFI.fd QEMU_VARS.fd; do echo "$name" > "bin/os/$name"; done
  run_case good tests/hemlin-in-hemlin.sh 0
)
run_case missing-blood tests/hemlin-in-hemlin.sh 1
run_case partial tests/hemlin-in-hemlin.sh 1
run_case good tests/x86_64.sh 0
run_case legacy tests/x86_64.sh 0
run_case early tests/x86_64.sh 1
run_case bad-iso tests/x86_64.sh 1
run_case good tests/guestagent-vz.sh 0
grep -q '^HEMLIN_GUESTAGENT_VSOCK_CONNECTED ' "$HOME/result"
run_case wrong-owner tests/guestagent-vz.sh 1
run_case wrong-peer tests/guestagent-vz.sh 1
run_case missing-rpc tests/guestagent-vz.sh 1
run_case truncated-rpc tests/guestagent-vz.sh 1
run_case stale tests/guestagent-vz.sh 1
run_case bad-archive guestagent 1
run_case good guestagent 0
[[ ! -e $HOME/restarted ]]
run_case stale guestagent 0
[[ -e $HOME/restarted ]]
run_case stuck guestagent 1
