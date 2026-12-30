const version = thorn.version
const target = {
  "darwin-arm64": "macos-arm64",
  "linux-arm64": "linux-arm64",
  "linux-amd64": "linux-x86_64",
}[thorn.platform]

// Upstream's release archive, also used as the seed that blood compiles itself with.
const release = `https://github.com/anomalyco/blood/releases/download/v${version}`

export default thorn.build({
  name: "blood-bin",
  version,
  // libc is currently linux-amd64-only.
  requires: thorn.platform === "linux-amd64" ? [thorn.import("libc")] : [],
  source: {
    url: `${release}/blood-${version}-${target}.tar.gz`,
    checksums: `${release}/SHA256SUMS.txt`,
    strip: 0,
  },
  script: `
    mkdir -p "$out/bin" "$out/lib/blood" "$out/share/licenses/blood-bin"
    for f in blood blood-dev std-store share README.md THIRD-PARTY-NOTICES.md; do
      if [ -e "$f" ]; then cp -R "$f" "$out/lib/blood/"; fi
    done
    test -x "$out/lib/blood/blood"
    test -s "$out/lib/blood/std-store/sysroot.k2"
    cp LICENSE "$out/share/licenses/blood-bin/"
    if [ -f UNICODE-LICENSE.txt ]; then cp UNICODE-LICENSE.txt "$out/share/licenses/blood-bin/"; fi
    ln -s ../lib/blood/blood "$out/bin/blood"
  `,
})
