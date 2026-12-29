#!/usr/bin/env bash
# Release gate: build the CLI from a freshly extracted `git archive`
# of HEAD — the exact bytes a release tarball ships — with no
# generated thorn/sdk, thorn/.cache or bin/ carried over from the
# working checkout. This is the distribution path the Homebrew
# formula takes; a dirty dev checkout masks missing staging steps
# (the 0.4.0 formula failure: workspace members did not exist).
#
# Optional: THORN_CACHE_SEED=/path/to/cache copies a pre-fetched
# thorn/.cache (the .deb/.tar.xz archives build.sh would otherwise
# download) into the extract, for offline machines.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
cache="$(mktemp -d)"
trap 'rm -rf "$tmp" "$cache"' EXIT

git -C "$root" archive HEAD | tar -x -C "$tmp"
cd "$tmp"

if [[ -n ${THORN_CACHE_SEED:-} ]]; then
  mkdir -p thorn/.cache
  cp -R "$THORN_CACHE_SEED"/. thorn/.cache/
fi

version="$(sed -n 's/.*CLI_VERSION: str = "\([0-9.]*\)".*/\1/p' cli/main.blood | head -1)"
test -n "$version"

# Blood refuses its object cache inside the checkout (the extract is
# one), so the cache must live in a separate temp dir.
export BLOOD_CACHE_DIR="$cache"
blood run bootstrap.blood
blood run tools -- build cli
bin/hemvm native build
got="$(bin/hemvm --version)"
test "$got" = "hemvm $version"
bin/hemvm --help | grep -q interactive
echo "clean-archive OK: $got"
