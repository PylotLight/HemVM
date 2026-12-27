#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ ${HOME:-} == /* && $HOME != / ]] || exit 2
source scripts/lib-instance.sh
# One optional instance flag anywhere in argv. The flag stays in the
# positional stream — cli/main.blood owns its semantics (a `delete NAME`
# flag must agree) — while vm.sh mirrors it to resolve the dedicated home
# and dispatches its own lock/shell logic on the positional words only.
instance_arg=""
rest=()
pos=()
while [[ $# -gt 0 ]]; do
  case $1 in
    -p|--profile|--instance)
      [[ $# -ge 2 ]] || { echo "usage: bash scripts/vm.sh [-p NAME] <verb>" >&2; exit 2; }
      instance_arg=$2
      rest+=("$1" "$2")
      shift 2
      ;;
    -p=*|--profile=*|--instance=*)
      instance_arg=${1#*=}
      rest+=("$1")
      shift
      ;;
    *)
      rest+=("$1")
      pos+=("$1")
      shift
      ;;
  esac
done
if [[ ${#rest[@]} -gt 0 ]]; then set -- "${rest[@]}"; else set --; fi
instance=${instance_arg:-$(ferritin_instance)}
# `delete NAME` selects NAME itself: mirror that into the dedicated-home
# resolution so the symlink guard covers the target (the CLI scopes the
# verb to the named guest either way).
if [[ -z $instance_arg && ${pos[0]:-} == delete && ${#pos[@]} -ge 2 ]] && ferritin_valid_name "${pos[1]}"; then
  instance=${pos[1]}
fi
ferritin_valid_name "$instance" || { echo "Invalid Ferritin instance name: $instance" >&2; exit 2; }
export LIMA_HOME="$(ferritin_home "$instance")"
export FERRITIN_INSTANCE="$instance"
unset LIMA_INSTANCE
vm="$LIMA_HOME/$instance"
for path in "$LIMA_HOME" "$vm" "$vm/lima.yaml" "$vm/sock" "$vm/ssh.config"; do
  if [[ -L $path ]]; then
    echo "Refusing redirected Ferritin path: $path" >&2
    exit 1
  fi
done
# Interactive SSH needs terminal ownership instead of captured process output.
if [[ ${#pos[@]} -eq 1 && ( ${pos[0]} == shell || ${pos[0]} == ssh ) ]]; then
  cmp vm/lima.yaml "$vm/lima.yaml"
  [[ $(limactl list --format '{{.Status}}' "$instance") == Running ]] ||
    { echo 'Start the Ferritin guest first' >&2; exit 1; }
  exec limactl shell --workdir=/ "$instance"
fi
case ${pos[0]:-} in
  start|stop|delete|cluster-connect|cluster-up|onboard)
    # macOS shlock reclaims dead owners. Keep the owner alive until the
    # Blood controller exits, including deployment after limactl start.
    lock="$HOME/.ferritin-vm.lock"
    [[ ! -L $lock ]] || exit 1
    command -v shlock >/dev/null || { echo 'Ferritin lifecycle requires macOS shlock' >&2; exit 1; }
    shlock -f "$lock" -p "$$" || { echo "Another Ferritin operation is active" >&2; exit 1; }
    trap 'rm -f -- "$lock"' EXIT
    ;;
esac
if [[ ! -x bin/ferritin || cli/main.blood -nt bin/ferritin || cli/inventory.blood -nt bin/ferritin || cli/package.blood -nt bin/ferritin ]]; then
  mkdir -p bin
  (cd cli && blood build --release ${FERRITIN_BLOOD_BUILD_FLAGS:---opt z --lto full} -o ../bin/ferritin) >&2
fi
bin/ferritin "$@"
