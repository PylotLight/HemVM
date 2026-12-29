#!/usr/bin/env bash
# Release gate: build the CLI from a freshly extracted `git archive`
# of HEAD — the exact bytes a release tarball ships — with no
# generated thorn/sdk, thorn/.cache or bin/ carried over from the
# working checkout. With an output directory, also produce and smoke
# test the binary distribution consumed by the Homebrew tap.
#
# Optional: THORN_CACHE_SEED=/path/to/cache copies a pre-fetched
# thorn/.cache (the .deb/.tar.xz archives build.sh would otherwise
# download) into the extract, for offline machines.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out=""
if [[ $# == 1 ]]; then
  mkdir -p "$1"
  out="$(cd "$1" && pwd)"
elif [[ $# != 0 ]]; then
  echo "Usage: $0 [output-directory]" >&2
  exit 2
fi
tmp="$(mktemp -d)"
cache="$(mktemp -d)"
cleanup() {
  # Thorn makes extracted registry directories read-only. Restore owner
  # access only on directories in this test home, without following links.
  if [[ -d "$tmp/verify/home" ]]; then
    find "$tmp/verify/home" -type d -exec chmod u+w {} +
  fi
  rm -rf "$tmp" "$cache"
}
trap cleanup EXIT

commit="$(git -C "$root" rev-parse HEAD)"
git -C "$root" archive "$commit" | tar -x -C "$tmp"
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
export MACOSX_DEPLOYMENT_TARGET=15.0
blood run bootstrap.blood
blood run tools -- build cli
bin/hemvm native build
got="$(bin/hemvm --version)"
test "$got" = "hemvm $version"
bin/hemvm --help | grep interactive
echo "clean-archive OK: $got"

[[ -n "$out" ]] || exit 0
[[ "$(uname -sm)" == "Darwin arm64" ]]
name="hemvm-$version-macos-arm64"
mkdir -p "$name/bin" "$name/completions" verify/home
cp bin/hemvm bin/hemvm-vm "$name/bin/"
cp cli/completions/hemvm.{fish,zsh} "$name/completions/"
cp cli/man/hemvm.1 LICENSE thorn/THIRD_PARTY.md "$name/"
printf '%s\n' "$commit" > "$name/REVISION"
COPYFILE_DISABLE=1 tar -czf "$name.tar.gz" "$name"
tar -xzf "$name.tar.gz" -C verify
(
  cd "verify/$name"
  for exe in bin/hemvm bin/hemvm-vm; do
    codesign --verify --strict "$exe"
    [[ "$(lipo -archs "$exe")" == arm64 ]]
    otool -L "$exe" | awk 'NR > 1 && $1 !~ /^\/(usr\/lib|System\/Library)\// {print "Unexpected dependency:", $1; exit 1}'
    [[ "$(otool -l "$exe" | awk '$1 == "minos" {print $2}')" == 15.0 ]]
  done
  codesign -d --entitlements - --xml bin/hemvm-vm |
    plutil -extract 'com\.apple\.security\.virtualization' raw - -o - | grep -x true
  export HOME="$tmp/verify/home" PATH=/usr/bin:/bin
  unset BLOOD BLOOD_DIR BLOOD_CACHE_DIR HEMVM_CHECKOUT HEMVM_VM_LAUNCHER
  [[ "$(bin/hemvm --version)" == "$got" ]]
  bin/hemvm interactive --help | grep 'cluster status'
  env -i HOME="$HOME" PATH="$PATH" bin/hemvm pkg --offline list
)
shasum -a 256 "$name.tar.gz" > "$name.tar.gz.sha256"
mv "$name.tar.gz" "$name.tar.gz.sha256" "$out/"
echo "Verified $out/$name.tar.gz ($commit)"
