#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ ${HOME:-} == /* && $HOME != / ]] || exit 2
export LIMA_HOME="$HOME/.ferritin-lima-v2"
unset LIMA_INSTANCE
vm="$LIMA_HOME/ferritin"
for path in "$LIMA_HOME" "$vm" "$vm/lima.yaml" "$vm/sock" "$vm/ssh.config"; do
  if [[ -L $path ]]; then
    echo "Refusing redirected Ferritin path: $path" >&2
    exit 1
  fi
done
# Interactive SSH needs terminal ownership instead of captured process output.
if [[ $# == 1 && ( $1 == shell || $1 == ssh ) ]]; then
  cmp vm/lima.yaml "$vm/lima.yaml"
  [[ $(limactl list --format '{{.Status}}' ferritin) == Running ]] ||
    { echo 'Start the Ferritin guest first' >&2; exit 1; }
  exec limactl shell --workdir=/ ferritin
fi
case ${1:-} in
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
