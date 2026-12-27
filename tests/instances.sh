#!/usr/bin/env bash
# Live multi-instance proof against real lima: clone a named guest, show
# the registry (list/profiles), scope a verb to it (-p status), delete it.
# Fast by design — no second boot; the state machine's Boot/Deploy paths
# are covered under the mock in tests/integration.blood, and the live start path is
# the overnight evidence in docs/instances.md.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f "$HOME/.ferritin-lima-v2/ferritin/lima.yaml" ]] ||
  { echo "No ferritin guest to clone" >&2; exit 1; }
name=citest
# Idempotent pre-clean: an absent guest deletes with a message, rc 0.
bash scripts/vm.sh delete "$name" >/dev/null
rm -rf -- "$HOME/.ferritin-lima-$name"
bash scripts/vm.sh clone ferritin "$name"
[[ -f "$HOME/.ferritin-lima-$name/$name/lima.yaml" ]] ||
  { echo "Clone left no config behind" >&2; exit 1; }
cmp vm/lima.yaml "$HOME/.ferritin-lima-$name/$name/lima.yaml"
bash scripts/vm.sh list | grep -q "^$name " ||
  { echo "list did not show the named guest" >&2; exit 1; }
bash scripts/vm.sh profiles | grep -q "^$name " ||
  { echo "profiles did not show the named guest" >&2; exit 1; }
# A config-only clone is Stopped; the verb scopes to its dedicated home.
bash scripts/vm.sh -p "$name" status | grep -q "$name" ||
  { echo "scoped status did not show the guest" >&2; exit 1; }
bash scripts/vm.sh delete "$name" >/dev/null
[[ -d "$HOME/.ferritin-lima-$name" ]] ||
  { echo "Delete removed the whole home; the shared Lima state should remain" >&2; exit 1; }
rm -rf -- "$HOME/.ferritin-lima-$name"
echo "Live clone/list/profiles/scoped-status/delete passed"
