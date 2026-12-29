#!/usr/bin/env bash
# Live multi-instance proof against real lima: clone a named guest, show
# the registry (list/profiles), scope a verb to it (-p status), delete it.
# Fast by design — no second boot; the state machine's Boot/Deploy paths
# are covered under the mock in tests/integration.blood, and the live start path is
# the overnight evidence in docs/instances.md.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f "$HOME/.hemlin-lima-hemlin/hemlin/lima.yaml" ]] ||
  { echo "No hemlin guest to clone" >&2; exit 1; }
name=citest-$$
home="$HOME/.hemlin-lima-$name"
[[ ! -e "$home" && ! -L "$home" ]] || exit 1
bin/hemvm-tools vm clone hemlin "$name"
[[ -f "$home/$name/lima.yaml" ]] ||
  { echo "Clone left no config behind" >&2; exit 1; }
cmp vm/lima.yaml "$home/$name/lima.yaml"
bin/hemvm-tools vm list | grep -q "^$name " ||
  { echo "list did not show the named guest" >&2; exit 1; }
bin/hemvm-tools vm profiles | grep -q "^$name " ||
  { echo "profiles did not show the named guest" >&2; exit 1; }
# A config-only clone is Stopped; the verb scopes to its dedicated home.
bin/hemvm-tools vm -p "$name" status | grep -q "$name" ||
  { echo "scoped status did not show the guest" >&2; exit 1; }
bin/hemvm-tools vm delete "$name" >/dev/null
[[ -d "$home" ]] ||
  { echo "Delete removed the whole home; the shared Lima state should remain" >&2; exit 1; }
rm -rf -- "$home"
echo "Live clone/list/profiles/scoped-status/delete passed"
