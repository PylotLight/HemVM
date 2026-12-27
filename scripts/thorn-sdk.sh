#!/usr/bin/env bash
# Build the vendored Thorn SDK the CLI links against (M2 in
# docs/package-management.md).
#
# thorn/sdk/ is generated and gitignored: build.sh --library stages the
# Blood sources (src, pkg, psychoscript) plus the native objects
# (host.o, assets.o, lib/*.a) and the link/build-app scripts.
# workspace.blood consumes thorn/sdk/{src,pkg/*,psychoscript} as
# workspace members, and cli/package.blood's `thorn` dependency resolves
# to the staged src member.
#
# The vendored thorn.lock pins Blood 0.0.25 — the workspace toolchain —
# because Thorn's sources compile cleanly under it (M1.6's embed
# experiment; upstream pins 0.0.19 for its own maintainer build only).
# The SDK therefore records 0.0.25 and build-app's version gate passes
# with the same Blood that builds the workspace. BLOOD selects the
# compiler (the brew binary dispatches to the pinned toolchain).
#
# Rebuilds only when the vendored sources are newer than the stamp. The
# pre-seeded thorn/.cache (native libraries, the psychoscript/casket/
# blood bare repos) keeps a rebuild offline; XDG_CACHE_HOME points
# psychoscript's deps.sh at the seeded blood repo.
set -euo pipefail
cd "$(dirname "$0")/.."
sdk=thorn/sdk
stamp=$sdk/.stamp
blood=${BLOOD:-$(command -v blood)}
# The stamp records the build host: the mac and the linux guest builder
# share the tree (and the sdk path) but never each other's native
# objects — a host stamp mismatch rebuilds the SDK.
host_stamp=$(uname -sm)

stale=0
if [[ ! -f $stamp || $(cat "$stamp") != $host_stamp ]]; then stale=1; fi
if [[ $stale == 0 ]]; then
  while IFS= read -r f; do
    if [[ $f -nt $stamp ]]; then stale=1; break; fi
  done < <(find thorn/src thorn/pkg thorn/psychoscript thorn/native thorn/scripts \
            thorn/build.sh thorn/thorn.lock thorn/project.js thorn/workspace.blood -type f 2>/dev/null)
fi
[[ $stale == 0 ]] && exit 0

# Serialize concurrent SDK builds: cutover.sh restart calls
# build-cli.sh, which calls this, and a parallel run raced the rm -rf
# below (a32's restoration report, 2026-12-28). Waiters block; a lock
# older than 30 minutes is stale (a crashed holder) and is taken over.
lock=thorn/sdk.lock
waited=0
while ! mkdir "$lock" 2>/dev/null; do
  sleep 5
  waited=$((waited + 5))
  if (( waited >= 1800 )); then
    rm -rf "$lock"
    mkdir "$lock" 2>/dev/null || true
    break
  fi
done
trap 'rmdir "$lock" 2>/dev/null || rm -rf "$lock"' EXIT

rm -rf "$sdk"
export XDG_CACHE_HOME="$PWD/thorn/.cache"
# Absolute before the cd: build.sh resolves its own directory first, so a
# relative argument would land under thorn/ twice.
sdk_abs="$PWD/$sdk"
(cd thorn && BLOOD="$blood" ./build.sh --library "$sdk_abs") >&2
# The workspace toolchain pin is the single source for the recorded
# version; build-app compares it against $BLOOD --version.
toolchain=$(sed -n 's/.*toolchain: *"\([0-9.]*\)".*/\1/p' workspace.blood | head -1)
[[ -n $toolchain ]] || { echo "no toolchain pin in workspace.blood" >&2; exit 1; }
echo "$toolchain" > "$sdk/BLOOD_VERSION"
echo "$host_stamp" > "$stamp"