#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
# Interactive SSH needs terminal ownership instead of captured process output.
if [[ $# == 1 && $1 == shell ]]; then
  cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
  exec limactl shell --workdir=/ ferritin
fi
if [[ ! -x bin/ferritin || cli/main.blood -nt bin/ferritin || cli/inventory.blood -nt bin/ferritin || cli/package.blood -nt bin/ferritin ]]; then
  mkdir -p bin
  (cd cli && blood build --release ${FERRITIN_BLOOD_BUILD_FLAGS:---opt z --lto full} -o ../bin/ferritin) >&2
fi
exec bin/ferritin "$@"
