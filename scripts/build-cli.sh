#!/usr/bin/env bash
# Build before entering any test fixture that changes HOME or PATH.
set -euo pipefail
cd "$(dirname "$0")/.."
# The split checkouts each own half of the CLI (docs/repo-split.md):
# hemlin-os carries boot/ only, hemvm carries cli/ + boot/.
[[ -d cli ]] || exit 0
source scripts/lib-env.sh
flags=$(hemlin_env BLOOD_BUILD_FLAGS '--opt z --lto full')
for input in cli/*.blood cli/package.lock; do
  if [[ ! -x bin/hemvm || $input -nt bin/hemvm ]]; then
    mkdir -p bin
    (cd cli && blood build --release $flags -o ../bin/hemvm) >&2
    break
  fi
done

if [[ $(uname -s) == Darwin ]]; then
  contents=bin/HemVM.app/Contents
  mkdir -p "$contents/MacOS"
  sign=false
  for input in vm/console/*.{blood,m,lock} workspace.blood; do
    if [[ ! -x $contents/MacOS/HemVM || $input -nt $contents/MacOS/HemVM ]]; then
      (cd vm/console && blood build --release $flags -o "../../$contents/MacOS/HemVM") >&2
      sign=true
      break
    fi
  done
  if [[ vm/console/Info.plist -nt $contents/Info.plist ]]; then
    install -m 644 vm/console/Info.plist "$contents/Info.plist"
    sign=true
  fi
  if $sign || [[ ! -f $contents/_CodeSignature/CodeResources ]]; then
    codesign --force --sign - bin/HemVM.app >&2
  fi
fi
