// Upstream prebuilt Android NDK used as the cross-compilation seed for android-arm64
// (building the NDK's LLVM/Bionic sysroot from source requires an existing NDK/AOSP tree).
// Uses thorn.build rather than thorn.unpack so arbitrary versions can be fetched via
// thorn.version without a hardcoded per-release SHA-256 table, and so $out/bin can
// hold relative symlinks into toolchains/. Consumers pass ANDROID_NDK_HOME: ndk.path().
const version = thorn.version

export default thorn.build({
  name: "android-ndk-bin",
  version,
  requires: [
    thorn.import("libc"),
    thorn.import("cxxruntime"),
    thorn.import("zlib"),
    thorn.import("bzip2"),
    thorn.import("libcrypt"),
  ],
  tools: [thorn.import("coreutils")],
  source: {
    url: `https://dl.google.com/android/repository/android-ndk-${version}-linux.zip`,
  },
  script: `
    mkdir -p "$out/bin" "$out/share/licenses/android-ndk-bin"
    cp -a . "$out/"
    # Drop x86_64 Android/musl target artifacts: Thorn's Linux ELF audit checks
    # every EM_X86_64 binary as a host glibc ELF and rejects Bionic's
    # /system/bin/linker64 and musl/Android libc.so. This seed targets android-arm64.
    # Also drop unused bundled-Python extension modules linked against legacy
    # ncurses5/libnsl1 sonames not packaged in Thorn.
    prebuilt="$out/toolchains/llvm/prebuilt/linux-x86_64"
    rm -rf \
      "$out/simpleperf/bin/android/x86_64" \
      "$prebuilt/sysroot/usr/lib/x86_64-linux-android" \
      "$prebuilt/lib/clang"/*/lib/linux/x86_64 \
      "$prebuilt/lib/clang"/*/lib/linux/*x86_64* \
      "$prebuilt/musl" \
      "$prebuilt/lib/x86_64-unknown-linux-musl" \
      "$prebuilt/python3/lib"/python*/lib-dynload/_curses*.so \
      "$prebuilt/python3/lib"/python*/lib-dynload/nis*.so
    # Upstream clang is BOLT-optimized with a trailing R E PT_LOAD segment;
    # bundle libgcc_s.so.1 and libz.so.1 from requires into $prebuilt/lib so its
    # existing $ORIGIN/../lib RUNPATH is satisfied and flipped to DT_RPATH in
    # place instead of relocating PT_DYNAMIC into a non-writable segment.
    cp -L "$deps/lib/libgcc_s.so.1" "$deps/lib/libz.so.1" "$prebuilt/lib/"
    for f in NOTICE NOTICE.toolchain; do
      if [ -f "$f" ]; then cp "$f" "$out/share/licenses/android-ndk-bin/"; fi
    done
    # The NDK's target clang wrappers use #!/usr/bin/env bash (missing from
    # layered /usr/bin without coreutils) and dirname "$0" (which breaks when
    # invoked through a symlink in $out/bin).
    for w in "$prebuilt/bin"/*-linux-android*-clang "$prebuilt/bin"/*-linux-android*-clang++; do
      if [ -f "$w" ] && [ ! -L "$w" ]; then
        sed -i -e '1s|^#!/usr/bin/env bash$|#!/bin/bash|' -e 's|dirname "$0"|dirname "$(realpath "$0")"|' "$w"
      fi
    done
    llvm=../toolchains/llvm/prebuilt/linux-x86_64/bin
    for tool in aarch64-linux-android28-clang aarch64-linux-android28-clang++ llvm-ar llvm-ranlib llvm-strip llvm-nm; do
      test -e "$out/bin/$llvm/$tool"
      ln -s "$llvm/$tool" "$out/bin/$tool"
    done
  `,
})
