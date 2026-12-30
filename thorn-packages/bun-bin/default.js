// Bun's source build needs Zig plus a custom LLVM/WebKit build (Bun's build
// scripts fetch prebuilt Zig, patched LLVM and WebKit artifacts over the
// network). Thorn has no Zig/LLVM/WebKit bootstrap toolchain and sandbox builds
// cannot download them, so Bun is distributed as a prebuilt binary.
const version = thorn.version
const archive = {
  "darwin-arm64": "bun-darwin-aarch64.zip",
  "linux-arm64": "bun-linux-aarch64.zip",
  // The baseline (non-AVX2) build, so OpenCode's linux-x64-baseline target matches.
  "linux-amd64": "bun-linux-x64-baseline.zip",
}[thorn.platform]

export default thorn.build({
  name: "bun-bin",
  version,
  // libc and cxxruntime are currently linux-amd64-only.
  requires: thorn.platform === "linux-amd64" ? [thorn.import("libc"), thorn.import("cxxruntime")] : [],
  source: {
    url: `https://github.com/oven-sh/bun/releases/download/bun-v${version}/${archive}`,
  },
  script: `
    mkdir -p "$out/bin"
    cp bun "$out/bin/"
    chmod +x "$out/bin/bun"
    ln -s bun "$out/bin/bunx"
  `,
})
