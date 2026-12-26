#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima"
if [[ ! -x bin/ferritin || cli/main.blood -nt bin/ferritin || cli/inventory.blood -nt bin/ferritin || cli/package.blood -nt bin/ferritin ]]; then
  mkdir -p bin
  (cd cli && blood build --release -o ../bin/ferritin) >&2
fi
exec bin/ferritin "$@"
