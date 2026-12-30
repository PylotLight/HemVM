// Linux-only seed: Debian 12 x86-64 -> aarch64-linux-gnu cross-compiler seed for
// bootstrapping linux-arm64 builds from linux-amd64 (breaks the cross-toolchain
// cycle). Includes gcc/g++/cpp/binutils targeting aarch64-linux-gnu, the arm64
// glibc/kernel/libgcc/libstdc++ cross sysroot under /usr/aarch64-linux-gnu, and
// the host runtime libraries the seed itself links against (matching gcc-bootstrap).
const version = thorn.version
const cxxruntime = thorn.import("cxxruntime")
const libc = thorn.import("libc")

const snap = path => `https://snapshot.debian.org/archive/debian/${version}/${path}`

// Host-side x86-64 compiler, binutils, and runtime libraries (unpacked into
// bin/, lib/, share/ via prefix: "deb").
const host = thorn.unpack({
  name: "gcc-aarch64-bootstrap-host",
  version,
  sysroot: true,
  links: {
    "bin/aarch64-linux-gnu-cc": "aarch64-linux-gnu-gcc",
    "bin/aarch64-linux-gnu-c++": "aarch64-linux-gnu-g++",
  },
  requires: [libc, cxxruntime],
  archives: [
    // Host runtime libraries for gcc/binutils (same Debian 12 builds as gcc-bootstrap).
    { url: snap("pool/main/g/gmp/libgmp10_6.2.1+dfsg1-1.1_amd64.deb"), sha256: "187aedef2ed763f425c1e523753b9719677633c7eede660401739e9c893482bd", prefix: "deb" },
    { url: snap("pool/main/libz/libzstd/libzstd1_1.5.4+dfsg2-5_amd64.deb"), sha256: "6315b5ac38b724a710fb96bf1042019398cb656718b1522279a5185ed39318fa", prefix: "deb" },
    { url: snap("pool/main/z/zlib/zlib1g_1.2.13.dfsg-1_amd64.deb"), sha256: "d7dd1d1411fedf27f5e27650a6eff20ef294077b568f4c8c5e51466dc7c08ce4", prefix: "deb" },
    { url: snap("pool/main/b/binutils/binutils-common_2.40-2_amd64.deb"), sha256: "ab314134f43a0891a48f69a9bc33d825da748fa5e0ba2bebb7a5c491b026f1a0", prefix: "deb" },
    { url: snap("pool/main/b/binutils/libbinutils_2.40-2_amd64.deb"), sha256: "fcf55b99e5f8a78f3c8ce9b6957f1024f394cf20c196b100d308a57e43547710", prefix: "deb" },
    { url: snap("pool/main/b/binutils/libctf0_2.40-2_amd64.deb"), sha256: "3fb7b6f326be3fae4a87a3d33b9269bd06c1e4346a24bd737f265067e3b7427f", prefix: "deb" },
    { url: snap("pool/main/b/binutils/libctf-nobfd0_2.40-2_amd64.deb"), sha256: "ef1dfcf22de41ea90ebd3d505447ccccd999e96b85aa777a1d7d981dc3b347aa", prefix: "deb" },
    { url: snap("pool/main/j/jansson/libjansson4_2.14-2_amd64.deb"), sha256: "3fc9742f9f1a37bcb9931df6074b4d1483419ef832ad5349f47323e75fc27864", prefix: "deb" },
    { url: snap("pool/main/i/isl/libisl23_0.25-1.1_amd64.deb"), sha256: "ebff0b2f8b220c74224197523019366e97ee4770d464bebc48e4865114e4da0e", prefix: "deb" },
    { url: snap("pool/main/m/mpclib3/libmpc3_1.3.1-1_amd64.deb"), sha256: "d7f79544790e44f9b0c8cb9034a18c58d37f8702a15f32539050718679e52f80", prefix: "deb" },
    { url: snap("pool/main/m/mpfr4/libmpfr6_4.2.0-1_amd64.deb"), sha256: "37b7a2b4e78890b6a074777f27b96c84f58e81558ba08410c2b6c0ca4a4ad77b", prefix: "deb" },
    // Cross binutils and GCC 12 targeting aarch64-linux-gnu.
    { url: snap("pool/main/b/binutils/binutils-aarch64-linux-gnu_2.40-2_amd64.deb"), sha256: "3d6f64a7a4ed6d73719f8fa2e85fd896f58ff7f211a6683942ba93de690aaa66", prefix: "deb" },
    { url: snap("pool/main/g/gcc-12-cross/gcc-12-cross-base_12.2.0-14cross1_all.deb"), sha256: "8dcb9dc293df9069f09dbe68d73f4a8ec2d4e3da4dcfbfe14a821d94e257e9d5", prefix: "deb" },
    { url: snap("pool/main/g/gcc-12-cross/gcc-12-aarch64-linux-gnu-base_12.2.0-14cross1_amd64.deb"), sha256: "6ede94430fde75ca023be50b3f5a94aa4a063b2d5c3a359bee169a934930f130", prefix: "deb" },
    { url: snap("pool/main/g/gcc-defaults/cpp-aarch64-linux-gnu_12.2.0-3_amd64.deb"), sha256: "03764ecc22d39c4fb3232b237240a685aa781a82c58152e17b9407722ba9ccb4", prefix: "deb" },
    { url: snap("pool/main/g/gcc-12-cross/cpp-12-aarch64-linux-gnu_12.2.0-14cross1_amd64.deb"), sha256: "5921df4ad56e34e6257a1caf862474845aab6548ba7ae7852e8cdd7cb622394e", prefix: "deb" },
    { url: snap("pool/main/g/gcc-defaults/gcc-aarch64-linux-gnu_12.2.0-3_amd64.deb"), sha256: "4456013f03831e2cd58e3114d797b1a9a4b2b5f95130a15d3dc8a14499861163", prefix: "deb" },
    { url: snap("pool/main/g/gcc-12-cross/gcc-12-aarch64-linux-gnu_12.2.0-14cross1_amd64.deb"), sha256: "43747bbcd46a4062e66e855090b8ed9c2e06a93ae5a69fb304beebbc8c36d11f", prefix: "deb" },
    { url: snap("pool/main/g/gcc-defaults/g++-aarch64-linux-gnu_12.2.0-3_amd64.deb"), sha256: "755dfb3555bc94d9bce99060489a276c67576172d5b6ede57e4272d17d80f2d3", prefix: "deb" },
    { url: snap("pool/main/g/gcc-12-cross/g++-12-aarch64-linux-gnu_12.2.0-14cross1_amd64.deb"), sha256: "3693e31fe2b42fcbdd92fef3e5578e91dd86af30e3d2c5fff3f9821e34a1cb91", prefix: "deb" },
    // libgcc-12-dev-arm64-cross and libstdc++-12-dev-arm64-cross also put target
    // crt/libgcc/libstdc++ files under usr/lib/gcc-cross/aarch64-linux-gnu/12/.
    { url: snap("pool/main/g/gcc-12-cross/libgcc-12-dev-arm64-cross_12.2.0-14cross1_all.deb"), sha256: "ff1324e262bae2c3aad685c2ed52bd531ab0a2a337a0fe35c3b720947d55b2ba", prefix: "deb" },
    { url: snap("pool/main/g/gcc-12-cross/libstdc++-12-dev-arm64-cross_12.2.0-14cross1_all.deb"), sha256: "942b5710c6b9792578dfa64f7a4633bc0d3cb205b56ded11297e240ff824f5da", prefix: "deb" },
  ],
})

// Thorn's UNPACK_DEB (prefix: "deb") only keeps bin/, lib/, lib64/, include/,
// and share/, dropping usr/aarch64-linux-gnu/. Extract the cross sysroot tree
// from the pinned *-arm64-cross .debs using the sandbox's built-in busybox.
// All ELFs inside are EM_AARCH64, so host RPATH rewriting/audit skips them.
const crossDebs = [
  ["binutils_cross", "pool/main/b/binutils/binutils-aarch64-linux-gnu_2.40-2_amd64.deb", "3d6f64a7a4ed6d73719f8fa2e85fd896f58ff7f211a6683942ba93de690aaa66"],
  ["linux_libc_dev", "pool/main/c/cross-toolchain-base/linux-libc-dev-arm64-cross_6.1.4-1cross1_all.deb", "66457f015d16b7d372db6591cff38db0da928362ff2ea1fa75491e28f6904d81"],
  ["libc6", "pool/main/c/cross-toolchain-base/libc6-arm64-cross_2.36-8cross1_all.deb", "91936cbbee75771c360ed16513f6e734a25ca5517fe7c3e13dfd7835d7553186"],
  ["libc6_dev", "pool/main/c/cross-toolchain-base/libc6-dev-arm64-cross_2.36-8cross1_all.deb", "5e4cf6abf0e89e89c4b3006bb8b7dc47aa831df25d94df9134929b8b968cacb4"],
  ["libgcc_s1", "pool/main/g/gcc-12-cross/libgcc-s1-arm64-cross_12.2.0-14cross1_all.deb", "af1e686fc6a416228222e7bfb68317dd2fa2685236301ae29141fc6108a66cac"],
  ["libatomic1", "pool/main/g/gcc-12-cross/libatomic1-arm64-cross_12.2.0-14cross1_all.deb", "15c1baededd89ad388f6ea527aa25140364b2867332e3e815d67cba09d179bf6"],
  ["libgomp1", "pool/main/g/gcc-12-cross/libgomp1-arm64-cross_12.2.0-14cross1_all.deb", "9abdd1a77691a1fa5de1d142236194d690a040c953ef032ce78a8c6bde7ffca5"],
  ["libitm1", "pool/main/g/gcc-12-cross/libitm1-arm64-cross_12.2.0-14cross1_all.deb", "d1b41cfcbf835ad970717b022de79526fce3837d076c0f15c52a14930155edc6"],
  ["libasan8", "pool/main/g/gcc-12-cross/libasan8-arm64-cross_12.2.0-14cross1_all.deb", "bf00a5bb8de76c68bb5e710b3734808286e1e9ca86c0bd136ed3a5077c46d949"],
  ["liblsan0", "pool/main/g/gcc-12-cross/liblsan0-arm64-cross_12.2.0-14cross1_all.deb", "6711ed147338b929e45c9e3c1b3b0655c98c0d0e7877d8cd1ff57183dfc7dea7"],
  ["libtsan2", "pool/main/g/gcc-12-cross/libtsan2-arm64-cross_12.2.0-14cross1_all.deb", "5c21f8753b5c73ffeb8a505b083f9695bd72a0bce416f8910daf4a03e23ccc0b"],
  ["libubsan1", "pool/main/g/gcc-12-cross/libubsan1-arm64-cross_12.2.0-14cross1_all.deb", "f293ec2cb6d40acb1ab1715d8a248bd0aa64ca3104168bc095c973cde5e2e395"],
  ["libhwasan0", "pool/main/g/gcc-12-cross/libhwasan0-arm64-cross_12.2.0-14cross1_all.deb", "eda088253ed14ded10d8311131d97f500e257d4cb7bf36334367d781ba3eb939"],
  ["libstdc6", "pool/main/g/gcc-12-cross/libstdc++6-arm64-cross_12.2.0-14cross1_all.deb", "9cba984b64d0cf11698978fc5e0fe93c7441d29b9f42f70f1c6c734cc9e2ea41"],
  ["libstdc_dev", "pool/main/g/gcc-12-cross/libstdc++-12-dev-arm64-cross_12.2.0-14cross1_all.deb", "942b5710c6b9792578dfa64f7a4633bc0d3cb205b56ded11297e240ff824f5da"],
]

const env = {}
const vars = []
for (const [key, path, sha256] of crossDebs) {
  const pkg = thorn.build({
    name: `gcc-aarch64-deb-${key.replace(/_/g, "-")}`,
    source: { url: snap(path), sha256, file: "pkg.deb" },
    script: `mkdir -p "$out" && cp pkg.deb "$out/pkg.deb"`,
  })
  env[`deb_${key}`] = pkg.path()
  vars.push(`"$deb_${key}/pkg.deb"`)
}

export default thorn.build({
  name: "gcc-aarch64-bootstrap",
  version,
  sysroot: true,
  requires: [libc, cxxruntime, host],
  env,
  script: `
    mkdir -p stage "$out/aarch64-linux-gnu"
    for deb in ${vars.join(" ")}; do
      busybox ar p "$deb" data.tar.xz | busybox unxz | busybox tar -x -C stage
    done
    cp -a stage/usr/aarch64-linux-gnu/. "$out/aarch64-linux-gnu/"
  `,
})
