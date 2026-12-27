#!/usr/bin/env bash
# Build before entering any test fixture that changes HOME or PATH.
set -euo pipefail
cd "$(dirname "$0")/.."
# The split checkouts each own half of the CLI (docs/repo-split.md):
# hemlin-os carries boot/ only, hemvm carries cli/ + boot/.
[[ -d cli ]] || exit 0
source scripts/lib-env.sh
flags=$(hemvm_env BLOOD_BUILD_FLAGS '--opt z --lto full')
# M2 (docs/package-management.md): the CLI links Thorn's library API.
# scripts/thorn-sdk.sh generates the vendored SDK (thorn/sdk) on demand;
# build-app then compiles the whole workspace — boot, cli and the staged
# Thorn sources — with the pinned Blood and links the native objects in.
# (build-app carries its own build settings; BLOOD_BUILD_FLAGS stays for
# the console app below.)
bash scripts/thorn-sdk.sh >&2
stale=1
if [[ -x bin/hemvm ]]; then
  stale=0
  for input in cli/*.blood cli/package.lock workspace.blood; do
    if [[ $input -nt bin/hemvm ]]; then stale=1; break; fi
  done
  if [[ $stale == 0 ]]; then
    newer=$(find thorn/sdk/src thorn/sdk/pkg thorn/sdk/psychoscript -type f -newer bin/hemvm 2>/dev/null | head -1)
    if [[ -n $newer ]]; then stale=1; fi
  fi
fi
if [[ $stale == 1 ]]; then
  mkdir -p bin
  BLOOD="${BLOOD:-$(command -v blood)}" thorn/sdk/build-app hemvm.cli.main bin/hemvm >&2
fi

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
