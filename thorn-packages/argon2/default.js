// Static, position-independent reference Argon2 library.
// Pass `config: { prefix: "my_argon2" }` to prefix all public and internal
// symbols (used by `awslc` with `anomaly_argon2`).
const version = thorn.version
const platform = thorn.platform
const apple = platform === "darwin-arm64" || platform === "darwin-amd64" || platform === "ios-arm64" || platform === "ios-sim-arm64"
const win = platform === "windows-amd64"
const arm64Linux = platform === "linux-arm64"
const android = platform === "android-arm64"
const builder = win ? "windows-amd64" : (apple ? "darwin-arm64" : "linux-amd64")
const host = platform === builder ? {} : { platform: builder }

const prefix = thorn.config.prefix || ""
if (prefix && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
  throw new Error("argon2 config.prefix must be a valid C identifier: " + prefix)
}
const libName = prefix || "argon2"
const guard = prefix ? prefix.toUpperCase() : ""

const tools = []
const env = {}

if (!win) {
  tools.push(
    thorn.import("cmake", host),
    thorn.import("ninja", host),
    thorn.import("coreutils", host),
  )
  if (platform === "linux-amd64") {
    tools.push(thorn.import("gcc"))
  } else if (arm64Linux) {
    tools.push(thorn.import("gcc-aarch64-bootstrap", { platform: "linux-amd64" }))
  } else if (android) {
    const ndk = thorn.import("android-ndk-bin", { platform: "linux-amd64" })
    tools.push(ndk)
    env.ANDROID_NDK_HOME = ndk.path()
  }
}

const publicPrefixHeader = prefix ? [
  `/* Public symbol-prefix map for ${prefix} (P-H-C/phc-winner-argon2).`,
  ` * Included automatically by the packaged <argon2.h>.`,
  ` */`,
  `#ifndef ${guard}_PREFIX_H`,
  `#define ${guard}_PREFIX_H`,
  ``,
  `#define ${guard}_PREFIX ${prefix}`,
  ``,
  `#define argon2_type2string    ${prefix}_type2string`,
  `#define argon2_ctx            ${prefix}_ctx`,
  `#define argon2i_hash_encoded  ${prefix}_i_hash_encoded`,
  `#define argon2i_hash_raw      ${prefix}_i_hash_raw`,
  `#define argon2d_hash_encoded  ${prefix}_d_hash_encoded`,
  `#define argon2d_hash_raw      ${prefix}_d_hash_raw`,
  `#define argon2id_hash_encoded ${prefix}_id_hash_encoded`,
  `#define argon2id_hash_raw     ${prefix}_id_hash_raw`,
  `#define argon2_hash           ${prefix}_hash`,
  `#define argon2i_verify        ${prefix}_i_verify`,
  `#define argon2d_verify        ${prefix}_d_verify`,
  `#define argon2id_verify       ${prefix}_id_verify`,
  `#define argon2_verify         ${prefix}_verify`,
  `#define argon2d_ctx           ${prefix}_d_ctx`,
  `#define argon2i_ctx           ${prefix}_i_ctx`,
  `#define argon2id_ctx          ${prefix}_id_ctx`,
  `#define argon2d_verify_ctx    ${prefix}_d_verify_ctx`,
  `#define argon2i_verify_ctx    ${prefix}_i_verify_ctx`,
  `#define argon2id_verify_ctx   ${prefix}_id_verify_ctx`,
  `#define argon2_verify_ctx     ${prefix}_verify_ctx`,
  `#define argon2_error_message  ${prefix}_error_message`,
  `#define argon2_encodedlen     ${prefix}_encodedlen`,
  ``,
  `#endif /* ${guard}_PREFIX_H */`,
  ``,
].join("\n") : ""

const internalPrefixHeader = prefix ? [
  `/* Internal symbol-prefix map used only while compiling lib${prefix}.`,
  ` * Not installed in the public include/ directory so generic names like`,
  ` * initialize and finalize do not leak into consumer translation units.`,
  ` */`,
  `#ifndef ${guard}_INTERNAL_PREFIX_H`,
  `#define ${guard}_INTERNAL_PREFIX_H`,
  ``,
  `#include "${prefix}_prefix.h"`,
  ``,
  `/* src/core.h & src/core.c */`,
  `#define FLAG_clear_internal_memory ${prefix}_FLAG_clear_internal_memory`,
  `#define init_block_value           ${prefix}_init_block_value`,
  `#define copy_block                 ${prefix}_copy_block`,
  `#define xor_block                  ${prefix}_xor_block`,
  `#define allocate_memory            ${prefix}_allocate_memory`,
  `#define free_memory                ${prefix}_free_memory`,
  `#define secure_wipe_memory         ${prefix}_secure_wipe_memory`,
  `#define clear_internal_memory      ${prefix}_clear_internal_memory`,
  `#define index_alpha                ${prefix}_index_alpha`,
  `#define validate_inputs            ${prefix}_validate_inputs`,
  `#define initial_hash               ${prefix}_initial_hash`,
  `#define fill_first_blocks          ${prefix}_fill_first_blocks`,
  `#define initialize                 ${prefix}_initialize`,
  `#define finalize                   ${prefix}_finalize`,
  `#define fill_segment               ${prefix}_fill_segment`,
  `#define fill_memory_blocks         ${prefix}_fill_memory_blocks`,
  ``,
  `/* src/encoding.h */`,
  `#define encode_string              ${prefix}_encode_string`,
  `#define decode_string              ${prefix}_decode_string`,
  `#define b64len                     ${prefix}_b64len`,
  `#define numlen                     ${prefix}_numlen`,
  ``,
  `/* src/thread.h */`,
  `#define argon2_thread_create       ${prefix}_thread_create`,
  `#define argon2_thread_join         ${prefix}_thread_join`,
  `#define argon2_thread_exit         ${prefix}_thread_exit`,
  ``,
  `/* src/blake2/blake2.h */`,
  `#define blake2b_init               ${prefix}_blake2b_init`,
  `#define blake2b_init_key           ${prefix}_blake2b_init_key`,
  `#define blake2b_init_param         ${prefix}_blake2b_init_param`,
  `#define blake2b_update             ${prefix}_blake2b_update`,
  `#define blake2b_final              ${prefix}_blake2b_final`,
  `#define blake2b                    ${prefix}_blake2b`,
  `#define blake2b_long               ${prefix}_blake2b_long`,
  ``,
  `#endif /* ${guard}_INTERNAL_PREFIX_H */`,
  ``,
].join("\n") : ""

const cmakeLists = [
  `cmake_minimum_required(VERSION 3.16)`,
  `if(POLICY CMP0091)`,
  `  cmake_policy(SET CMP0091 NEW)`,
  `endif()`,
  ``,
  `project(${libName} C)`,
  ``,
  `set(ARGON2_SRC_DIR "" CACHE PATH "Path to P-H-C/phc-winner-argon2 source")`,
  `set(ARGON2_GEN_INCLUDE_DIR "" CACHE PATH "Path to generated argon2.h directory")`,
  `if(NOT ARGON2_SRC_DIR OR NOT EXISTS "\${ARGON2_SRC_DIR}/src/argon2.c")`,
  `  message(FATAL_ERROR "ARGON2_SRC_DIR must point to phc-winner-argon2")`,
  `endif()`,
  `if(NOT ARGON2_GEN_INCLUDE_DIR OR NOT EXISTS "\${ARGON2_GEN_INCLUDE_DIR}/argon2.h")`,
  `  message(FATAL_ERROR "ARGON2_GEN_INCLUDE_DIR must contain the generated argon2.h")`,
  `endif()`,
  ``,
  `set(ARGON2_SOURCES`,
  `  "\${ARGON2_SRC_DIR}/src/argon2.c"`,
  `  "\${ARGON2_SRC_DIR}/src/core.c"`,
  `  "\${ARGON2_SRC_DIR}/src/blake2/blake2b.c"`,
  `  "\${ARGON2_SRC_DIR}/src/thread.c"`,
  `  "\${ARGON2_SRC_DIR}/src/encoding.c"`,
  `)`,
  ``,
  `# Use SSE2-only opt.c on x86_64 (baseline x86-64, no -march=native); ref.c elsewhere.`,
  `set(_argon2_arch "\${CMAKE_SYSTEM_PROCESSOR}")`,
  `if(CMAKE_OSX_ARCHITECTURES)`,
  `  list(GET CMAKE_OSX_ARCHITECTURES 0 _argon2_arch)`,
  `endif()`,
  `if(_argon2_arch MATCHES "^(x86_64|AMD64|amd64)$")`,
  `  list(APPEND ARGON2_SOURCES "\${ARGON2_SRC_DIR}/src/opt.c")`,
  `else()`,
  `  list(APPEND ARGON2_SOURCES "\${ARGON2_SRC_DIR}/src/ref.c")`,
  `endif()`,
  ``,
  `add_library(${libName} STATIC \${ARGON2_SOURCES})`,
  `set_target_properties(${libName} PROPERTIES`,
  `  POSITION_INDEPENDENT_CODE ON`,
  `  C_VISIBILITY_PRESET hidden`,
  `  OUTPUT_NAME ${libName}`,
  `)`,
  ``,
  `target_include_directories(${libName} PRIVATE`,
  `  "\${ARGON2_GEN_INCLUDE_DIR}"`,
  `  "\${CMAKE_CURRENT_SOURCE_DIR}"`,
  `  "\${ARGON2_SRC_DIR}/src"`,
  `)`,
  ``,
  `if(MSVC)`,
  `  target_compile_options(${libName} PRIVATE /O2 /W3${prefix ? ` /FI "\${CMAKE_CURRENT_SOURCE_DIR}/${prefix}_internal_prefix.h"` : ""})`,
  `  target_compile_definitions(${libName} PRIVATE _CRT_SECURE_NO_WARNINGS)`,
  `else()`,
  `  target_compile_options(${libName} PRIVATE`,
  `    -O3 -Wall -ffunction-sections -fdata-sections`,
  ...(prefix ? [`    -include "\${CMAKE_CURRENT_SOURCE_DIR}/${prefix}_internal_prefix.h"`] : []),
  `  )`,
  `  if(NOT ANDROID)`,
  `    target_compile_options(${libName} PRIVATE -pthread)`,
  `  endif()`,
  `endif()`,
  ``,
].join("\n")

const prefixSetup = prefix ? `
cat <<'ARGON2_PUB_EOF' > "$work/inc/${prefix}_prefix.h"
${publicPrefixHeader}ARGON2_PUB_EOF
cat <<'ARGON2_INT_EOF' > "$work/cmake/${prefix}_internal_prefix.h"
${internalPrefixHeader}ARGON2_INT_EOF
` : ""

const winJs = [
  `'use strict';`,
  `const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');`,
  `const src = process.cwd(), work = path.join(src, '.thorn-build'), outDir = process.env.out;`,
  `const jobs = process.env.THORN_CORES || '4';`,
  `const prefix = ${JSON.stringify(prefix)}, libName = ${JSON.stringify(libName)};`,
  `for (const d of ['cmake','inc','build']) fs.mkdirSync(path.join(work, d), { recursive: true });`,
  `fs.writeFileSync(path.join(work, 'cmake', 'CMakeLists.txt'), process.env.ARGON2_CMAKE);`,
  `if (prefix) {`,
  `  fs.writeFileSync(path.join(work, 'inc', prefix + '_prefix.h'), process.env.ARGON2_PUB);`,
  `  fs.writeFileSync(path.join(work, 'cmake', prefix + '_internal_prefix.h'), process.env.ARGON2_INT);`,
  `}`,
  `for (const k of ['THORN_JS','ARGON2_CMAKE','ARGON2_PUB','ARGON2_INT','MAKEFLAGS','CMAKE_BUILD_PARALLEL_LEVEL']) delete process.env[k];`,
  `let hdr = fs.readFileSync(path.join(src, 'include', 'argon2.h'), 'utf8').replace(/\\r\\n/g, '\\n');`,
  `const oldM = '#elif _MSC_VER\\n#define ARGON2_PUBLIC __declspec(dllexport)\\n#define ARGON2_LOCAL';`,
  `const newM = '#elif defined(_MSC_VER)\\n#define ARGON2_PUBLIC\\n#define ARGON2_LOCAL';`,
  `if (!hdr.includes(oldM)) throw Error('unexpected ARGON2_PUBLIC MSVC block in argon2.h');`,
  `hdr = hdr.replace(oldM, newM);`,
  `if (prefix) {`,
  `  const g = '#define ARGON2_H', i = hdr.indexOf(g);`,
  `  if (i < 0) throw Error('missing ARGON2_H guard');`,
  `  hdr = hdr.slice(0, i + g.length) + '\\n\\n#include "' + prefix + '_prefix.h"' + hdr.slice(i + g.length);`,
  `}`,
  `fs.writeFileSync(path.join(work, 'inc', 'argon2.h'), hdr);`,
  `const latest = (dir, re) => fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => (!re || re.test(n)) && fs.statSync(path.join(dir, n)).isDirectory()).sort().reverse()[0] : null;`,
  `let msvc = null;`,
  `for (const pf of ['C:\\\\Program Files', 'C:\\\\Program Files (x86)']) {`,
  `  const vs = path.join(pf, 'Microsoft Visual Studio');`,
  `  const yr = latest(vs, /^\\d+$/); if (!yr) continue;`,
  `  for (const ed of ['Enterprise','Professional','Community','BuildTools']) {`,
  `    const md = path.join(vs, yr, ed, 'VC', 'Tools', 'MSVC');`,
  `    const v = latest(md, /^\\d/); if (v) { msvc = path.join(md, v); break; }`,
  `  }`,
  `  if (msvc) break;`,
  `}`,
  `if (!msvc) throw Error('MSVC not found');`,
  `const kits = 'C:\\\\Program Files (x86)\\\\Windows Kits\\\\10';`,
  `const sdk = latest(path.join(kits, 'Include'), /^10\\./);`,
  `if (!sdk) throw Error('Windows 10/11 SDK not found');`,
  `const sr = process.env.SystemRoot || 'C:\\\\Windows';`,
  `process.env.SystemDrive = 'C:'; process.env.windir = sr;`,
  `process.env.ComSpec = path.join(sr, 'System32', 'cmd.exe');`,
  `process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD'; process.env.PROCESSOR_ARCHITECTURE = 'AMD64'; process.env.CMAKE_MSVC_DEBUG_INFORMATION_FORMAT = 'Embedded';`,
  `process.env.INCLUDE = [path.join(msvc,'include'), path.join(kits,'Include',sdk,'ucrt'), path.join(kits,'Include',sdk,'shared'), path.join(kits,'Include',sdk,'um')].join(';');`,
  `process.env.LIB = [path.join(msvc,'lib','x64'), path.join(kits,'Lib',sdk,'ucrt','x64'), path.join(kits,'Lib',sdk,'um','x64')].join(';');`,
  `process.env.PATH = [path.join(msvc,'bin','Hostx64','x64'), path.join(kits,'bin',sdk,'x64'), 'C:\\\\Program Files\\\\CMake\\\\bin', 'C:\\\\ProgramData\\\\chocolatey\\\\bin', path.join(sr,'System32'), sr].join(';');`,
  `const empty = path.join(work, 'empty'); fs.writeFileSync(empty, '');`,
  `const efd = fs.openSync(empty, 'r');`,
  `const run = (cmd, args) => {`,
  `  const r = spawnSync(cmd, args, { stdio: [efd, 'inherit', 'inherit'], env: process.env });`,
  `  if (r.error) throw r.error;`,
  `  if (r.status !== 0) throw Error(cmd + ' exited ' + r.status);`,
  `};`,
  `run('cmake', ['-S', path.join(work,'cmake'), '-B', path.join(work,'build'), '-G', 'NMake Makefiles', '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_POSITION_INDEPENDENT_CODE=ON', '-DCMAKE_SYSTEM_PROCESSOR=AMD64', '-DCMAKE_C_COMPILER=cl', '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreadedDLL', '-DCMAKE_POLICY_DEFAULT_CMP0141=NEW','-DCMAKE_MSVC_DEBUG_INFORMATION_FORMAT=Embedded','-DCMAKE_TRY_COMPILE_CONFIGURATION=Release','-DCMAKE_C_FLAGS_DEBUG=/Z7 /Od','-DCMAKE_CXX_FLAGS_DEBUG=/Z7 /Od','-DCMAKE_TRY_COMPILE_PLATFORM_VARIABLES=CMAKE_POLICY_DEFAULT_CMP0141;CMAKE_MSVC_DEBUG_INFORMATION_FORMAT;CMAKE_C_FLAGS_DEBUG;CMAKE_CXX_FLAGS_DEBUG', '-DARGON2_SRC_DIR=' + src, '-DARGON2_GEN_INCLUDE_DIR=' + path.join(work,'inc')]);`,
  `run('cmake', ['--build', path.join(work,'build'), '--target', libName]);`,
  `fs.closeSync(efd);`,
  `for (const d of ['lib','include',path.join('share','licenses','argon2')]) fs.mkdirSync(path.join(outDir, d), { recursive: true });`,
  `fs.copyFileSync(path.join(work,'build',libName+'.lib'), path.join(outDir,'lib',libName+'.lib'));`,
  `fs.copyFileSync(path.join(work,'inc','argon2.h'), path.join(outDir,'include','argon2.h'));`,
  `if (prefix) fs.copyFileSync(path.join(work,'inc',prefix+'_prefix.h'), path.join(outDir,'include',prefix+'_prefix.h'));`,
  `fs.copyFileSync(path.join(src,'LICENSE'), path.join(outDir,'share','licenses','argon2','LICENSE'));`,
].join("\n")

export default win ? thorn.build({
  name: "argon2",
  version,
  runsOn: "windows-amd64",
  source: {
    url: `https://github.com/P-H-C/phc-winner-argon2/archive/refs/tags/${version}.tar.gz`,
  },
  env: {
    THORN_JS: winJs,
    ARGON2_CMAKE: cmakeLists,
    ...(prefix ? { ARGON2_PUB: publicPrefixHeader, ARGON2_INT: internalPrefixHeader } : {}),
  },
  run: ["cmd.exe", "/d", "/c", "echo.>%TMP%\\e& set PATH=C:\\Program Files\\nodejs&& node.exe -e eval(process.env.THORN_JS) <%TMP%\\e"],
}) : thorn.build({
  name: "argon2",
  version,
  runsOn: builder,
  source: {
    url: `https://github.com/P-H-C/phc-winner-argon2/archive/refs/tags/${version}.tar.gz`,
  },
  tools,
  env,
  script: `
    set -eu
    src="$PWD"
    work="$PWD/.thorn-build"
    jobs="\${THORN_CORES:-4}"
    mkdir -p "$work/cmake" "$work/inc" "$work/build"

    cat <<'ARGON2_CMAKE_EOF' > "$work/cmake/CMakeLists.txt"
${cmakeLists}ARGON2_CMAKE_EOF
${prefixSetup}
    # Strip __declspec(dllexport) from the MSVC block so static-library
    # consumers on Windows never re-export Argon2 symbols, and auto-include
    # the public prefix header when configured.
    awk -v prefix="${prefix}" '
      { lines[NR] = $0 }
      END {
        msvc = 0
        guard = 0
        for (i = 1; i <= NR; i++) {
          if (!msvc && i + 2 <= NR &&
              lines[i] == "#elif _MSC_VER" &&
              lines[i+1] == "#define ARGON2_PUBLIC __declspec(dllexport)" &&
              lines[i+2] == "#define ARGON2_LOCAL") {
            print "#elif defined(_MSC_VER)"
            print "#define ARGON2_PUBLIC"
            print "#define ARGON2_LOCAL"
            msvc = 1
            i += 2
            continue
          }
          print lines[i]
          if (!guard && lines[i] == "#define ARGON2_H") {
            if (prefix != "") {
              print ""
              print "#include \\"" prefix "_prefix.h\\""
            }
            guard = 1
          }
        }
        if (!msvc) { print "unexpected ARGON2_PUBLIC MSVC block in argon2.h" > "/dev/stderr"; exit 1 }
        if (!guard) { print "missing ARGON2_H guard in argon2.h" > "/dev/stderr"; exit 1 }
      }
    ' "$src/include/argon2.h" > "$work/inc/argon2.h"

    set --
    case "${platform}" in
      linux-amd64)
        ;;
      linux-arm64)
        set -- \\
          -DCMAKE_SYSTEM_NAME=Linux \\
          -DCMAKE_SYSTEM_PROCESSOR=aarch64 \\
          -DCMAKE_C_COMPILER="$(command -v aarch64-linux-gnu-gcc)" \\
          -DCMAKE_AR="$(command -v aarch64-linux-gnu-ar)" \\
          -DCMAKE_RANLIB="$(command -v aarch64-linux-gnu-ranlib)"
        ;;
      android-arm64)
        set -- \\
          -DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake" \\
          -DANDROID_ABI=arm64-v8a \\
          -DANDROID_PLATFORM=android-28
        ;;
      darwin-arm64)
        export MACOSX_DEPLOYMENT_TARGET=14.4
        set -- \\
          -DCMAKE_OSX_ARCHITECTURES=arm64 \\
          -DCMAKE_OSX_DEPLOYMENT_TARGET=14.4
        ;;
      darwin-amd64)
        export MACOSX_DEPLOYMENT_TARGET=14.4
        set -- \\
          -DCMAKE_OSX_ARCHITECTURES=x86_64 \\
          -DCMAKE_OSX_DEPLOYMENT_TARGET=14.4
        ;;
      ios-arm64|ios-sim-arm64)
        set -- \\
          -DCMAKE_SYSTEM_NAME=iOS \\
          -DCMAKE_OSX_SYSROOT="$SDKROOT" \\
          -DCMAKE_OSX_ARCHITECTURES=arm64 \\
          -DCMAKE_OSX_DEPLOYMENT_TARGET=17.4 \\
          -DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY \\
          -DCMAKE_C_COMPILER=clang \\
          -DCMAKE_C_FLAGS="-ffile-prefix-map=$src=."
        ;;
    esac

    cmake -S "$work/cmake" -B "$work/build" \\
      -G Ninja \\
      -DCMAKE_BUILD_TYPE=Release \\
      -DCMAKE_POSITION_INDEPENDENT_CODE=ON \\
      -DARGON2_SRC_DIR="$src" \\
      -DARGON2_GEN_INCLUDE_DIR="$work/inc" \\
      "$@"
    cmake --build "$work/build" --target "${libName}" -j "$jobs"

    mkdir -p "$out/lib" "$out/include" "$out/share/licenses/argon2"
    cp "$work/build/lib${libName}.a" "$out/lib/lib${libName}.a"
    if [ "${platform}" = "android-arm64" ]; then
      # android.toolchain.cmake passes -g even in Release, embedding the NDK store path in DWARF.
      "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip" --strip-debug "$out/lib/lib${libName}.a"
    fi
    cp "$work/inc/argon2.h" "$out/include/argon2.h"
    ${prefix ? `cp "$work/inc/${prefix}_prefix.h" "$out/include/${prefix}_prefix.h"` : ":"}
    cp "$src/LICENSE" "$out/share/licenses/argon2/LICENSE"
  `,
})
