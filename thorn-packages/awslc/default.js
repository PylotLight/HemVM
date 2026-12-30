// Reproducible, symbol-prefixed static AWS-LC (libcrypto + libssl) and Argon2
// libraries built from upstream source (two-pass BORINGSSL_PREFIX=anomaly_awslc,
// plus argon2 configured with prefix anomaly_argon2), audited for leaked
// unprefixed global symbols, and verified with a C11 smoke test.
//
const version = thorn.version
const platform = thorn.platform
const apple = platform === "darwin-arm64" || platform === "darwin-amd64" || platform === "ios-arm64" || platform === "ios-sim-arm64"
const win = platform === "windows-amd64"
const arm64Linux = platform === "linux-arm64"
const android = platform === "android-arm64"
const builder = win ? "windows-amd64" : (apple ? "darwin-arm64" : "linux-amd64")
const host = platform === builder ? {} : { platform: builder }

const helpers = thorn.import("./helpers.js")
const argon2 = thorn.import("argon2", { config: { prefix: "anomaly_argon2" } })

const tools = []
const env = {
  ARGON2: argon2.path(),
  GOTOOLCHAIN: "local",
  GOPROXY: "off",
  GOWORK: "off",
  CGO_ENABLED: "0",
}

if (!win) {
  const cmake = thorn.import("cmake", host)
  const ninja = thorn.import("ninja", host)
  const go = thorn.import("go", host)
  const perl = thorn.import("perl", host)
  const coreutils = thorn.import("coreutils", host)
  tools.push(cmake, ninja, go, coreutils)
  env.GOROOT = go.path()

  if (platform === "linux-amd64") {
    tools.push(perl, thorn.import("gcc"))
  } else if (arm64Linux) {
    // Keep native gcc and perl's sysroot zlib out of tools so they do not
    // collide with gcc-aarch64-bootstrap's bundled /usr/lib/x86_64-linux-gnu/libz.so.1.
    tools.push(
      thorn.import("gcc-aarch64-bootstrap", { platform: "linux-amd64" }),
      thorn.import("libcrypt", { platform: "linux-amd64" }),
    )
    env.PERL_DIR = perl.path()
  } else if (android) {
    const ndk = thorn.import("android-ndk-bin", { platform: "linux-amd64" })
    tools.push(perl, ndk)
    env.ANDROID_NDK_HOME = ndk.path()
  } else {
    tools.push(perl)
  }
}

const winJs = [
  `'use strict';`,
  `const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');`,
  `const src = process.cwd(), work = path.join(src, '.thorn-build'), outDir = process.env.out, argon2 = process.env.ARGON2;`,
  `const jobs = process.env.THORN_CORES || '4';`,
  `for (const d of ['gocache','gopath']) fs.mkdirSync(path.join(work, d), { recursive: true });`,
  `fs.writeFileSync(path.join(work, 'smoke.c'), process.env.SMOKE_C);`,
  `for (const k of ['THORN_JS','SMOKE_C','MAKEFLAGS','CMAKE_BUILD_PARALLEL_LEVEL']) delete process.env[k];`,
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
  `const goTc = 'C:\\\\hostedtoolcache\\\\windows\\\\go';`,
  `const goVer = latest(goTc, /^\\d/);`,
  `const goBin = goVer ? path.join(goTc, goVer, 'x64', 'bin') : 'C:\\\\Program Files\\\\Go\\\\bin';`,
  `const sr = process.env.SystemRoot || 'C:\\\\Windows';`,
  `process.env.SystemDrive = 'C:'; process.env.windir = sr;`,
  `process.env.ComSpec = path.join(sr, 'System32', 'cmd.exe');`,
  `process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD'; process.env.PROCESSOR_ARCHITECTURE = 'AMD64'; process.env.CMAKE_MSVC_DEBUG_INFORMATION_FORMAT = 'Embedded';`,
  `process.env.GOCACHE = path.join(work, 'gocache');`,
  `process.env.GOPATH = path.join(work, 'gopath');`,
  `process.env.GOTELEMETRY = 'off';`,
  `process.env.INCLUDE = [path.join(msvc,'include'), path.join(kits,'Include',sdk,'ucrt'), path.join(kits,'Include',sdk,'shared'), path.join(kits,'Include',sdk,'um')].join(';');`,
  `process.env.LIB = [path.join(msvc,'lib','x64'), path.join(kits,'Lib',sdk,'ucrt','x64'), path.join(kits,'Lib',sdk,'um','x64')].join(';');`,
  `process.env.PATH = [path.join(msvc,'bin','Hostx64','x64'), path.join(kits,'bin',sdk,'x64'), 'C:\\\\Program Files\\\\CMake\\\\bin', 'C:\\\\ProgramData\\\\chocolatey\\\\bin', 'C:\\\\Program Files\\\\NASM', goBin, 'C:\\\\Program Files\\\\LLVM\\\\bin', path.join(sr,'System32'), sr].filter(d => fs.existsSync(d)).join(';');`,
  `const empty = path.join(work, 'empty'); fs.writeFileSync(empty, '');`,
  `const efd = fs.openSync(empty, 'r');`,
  `const run = (cmd, args, timeout = 180000) => {`,
  `  console.log('[step ' + new Date().toISOString() + '] ' + cmd + ' ' + args.slice(0, 4).join(' '));`,
  `  const r = spawnSync(cmd, args, { cwd: src, stdio: [efd, 'inherit', 'inherit'], env: process.env, timeout });`,
  `  if (r.error) throw Error(cmd + ' failed: ' + r.error.message);`,
  `  if (r.status !== 0) throw Error(cmd + ' exited ' + r.status + (r.signal ? ' (' + r.signal + ')' : ''));`,
  `};`,
  `const EXACT = new Set('sdallocx _xmm _fltused __security_check_cookie __chkstk ___chkstk_ms __GSHandlerCheck __C_specific_handler __isa_available_default __isa_available __favor RtlSecureZeroMemory __local_stdio_printf_options __local_stdio_scanf_options printf fprintf sprintf snprintf vprintf vfprintf vsprintf vsnprintf printf_s fprintf_s sprintf_s vprintf_s vfprintf_s vsprintf_s vsnprintf_s scanf fscanf sscanf vscanf vfscanf vsscanf scanf_s fscanf_s sscanf_s vscanf_s vfscanf_s vsscanf_s _snprintf _snprintf_l _snprintf_s _snprintf_s_l _snprintf_c _snprintf_c_l _vsnprintf _vsnprintf_l _vsnprintf_s _vsnprintf_s_l _vsnprintf_c _vsnprintf_c_l _scprintf _scprintf_l _scprintf_p _scprintf_p_l _vscprintf _vscprintf_l _vscprintf_p _vscprintf_p_l _sprintf_l _sprintf_s_l _sprintf_p _sprintf_p_l _vsprintf_l _vsprintf_s_l _vsprintf_p _vsprintf_p_l _fprintf_l _fprintf_s_l _vfprintf_l _vfprintf_s_l _printf_l _printf_s_l _vprintf_l _vprintf_s_l _sscanf_l _sscanf_s_l _vsscanf_l _vsscanf_s_l _fscanf_l _fscanf_s_l _vfscanf_l _vfscanf_s_l _scanf_l _scanf_s_l _vscanf_l _vscanf_s_l _snscanf _snscanf_l _snscanf_s _snscanf_s_l wprintf fwprintf swprintf vwprintf vfwprintf vswprintf _snwprintf _snwprintf_l _snwprintf_s _vsnwprintf _vsnwprintf_l _vsnwprintf_s _scwprintf _vscwprintf _vscwprintf_l swscanf vswscanf time gmtime localtime mktime difftime ctime stat fstat _stat _fstat strtof strtold fpclassify signbit isnan isinf isfinite isnormal'.split(' '));`,
  `const PREF = ['__x86.get_pc_thunk.','__real@','__xmm@','__ymm@','__zmm@','__mask@','__@@_PchSym_','__imp_','__local_stdio_','??_C@','?_OptionsStorage@?1??__local_stdio_','__stdio_common_','DW.','GCC_except_table','OUTLINED_FUNCTION_','ltmp','lTMP','.refptr.','$LN','$pdata$','$unwind$','$chain$','__guard_','__aarch64_'];`,
  `const EXTRA = 'ssl_st ssl_ctx_st ssl_session_st ssl_ech_keys_st ssl_x509_persist_peer_ca_names tls_print_all_supported_cipher_suites lh_SSL_SESSION_call_cmp_key lh_SSL_SESSION_call_cmp_func lh_SSL_SESSION_call_doall_arg lh_SSL_SESSION_call_hash_func lh_SSL_SESSION_free lh_SSL_SESSION_num_items sk_SSL_CUSTOM_EXTENSION_call_free_func sk_SSL_CUSTOM_EXTENSION_free sk_SSL_CUSTOM_EXTENSION_new_null sk_SSL_CUSTOM_EXTENSION_num sk_SSL_CUSTOM_EXTENSION_pop_free sk_SSL_CUSTOM_EXTENSION_push sk_SSL_CUSTOM_EXTENSION_value is_a_tty tty_in tty_new tty_orig tty_out'.split(' ');`,
  `const FORBID = /^(?:SSL|CRYPTO|EVP|OPENSSL|BORINGSSL|AWSLC|SHA|AES|BIO|BN|EC|ECDSA|ECDH|RSA|DSA|DH|X509|PEM|ASN1|HMAC|HKDF|RAND|ERR|TLS|DTLS|ED25519|X25519|CHACHA|POLY1305|MD4|MD5|DES|RC4|PKCS|CMS|OCSP|OBJ|NID|ENGINE|CONF|UI|argon2|blake2b)(?:_|$)/;`,
  `const common = ['-G','NMake Makefiles','-DCMAKE_BUILD_TYPE=Release','-DBUILD_SHARED_LIBS=OFF','-DCMAKE_POSITION_INDEPENDENT_CODE=ON','-DBUILD_TESTING=OFF','-DBUILD_TOOL=OFF','-DBUILD_LIBSSL=ON','-DDISABLE_CPU_JITTER_ENTROPY=ON','-DGENERATE_RUST_BINDINGS=OFF','-DDISABLE_PERL=ON','-DDISABLE_GO=ON','-DCMAKE_SYSTEM_PROCESSOR=AMD64','-DCMAKE_C_COMPILER=cl','-DCMAKE_CXX_COMPILER=cl','-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreadedDLL','-DCMAKE_POLICY_DEFAULT_CMP0141=NEW','-DCMAKE_MSVC_DEBUG_INFORMATION_FORMAT=Embedded','-DCMAKE_TRY_COMPILE_CONFIGURATION=Release','-DCMAKE_C_FLAGS_DEBUG=/Z7 /Od','-DCMAKE_CXX_FLAGS_DEBUG=/Z7 /Od','-DCMAKE_TRY_COMPILE_PLATFORM_VARIABLES=CMAKE_POLICY_DEFAULT_CMP0141;CMAKE_MSVC_DEBUG_INFORMATION_FORMAT;CMAKE_C_FLAGS_DEBUG;CMAKE_CXX_FLAGS_DEBUG'];`,
  `const pat = /^[0-9A-Fa-f]+\\s+[0-9A-Fa-f]+\\s+(SECT[0-9A-Fa-f]+|ABS)\\s+.*\\bExternal\\b.*\\|\\s*(\\S+)/;`,
  `const dumpSyms = (libPath, tag) => {`,
  `  const df = path.join(work, tag + '.sym');`,
  `  const dfd = fs.openSync(df, 'w');`,
  `  const r = spawnSync('dumpbin.exe', ['/NOLOGO','/SYMBOLS', libPath], { stdio: [efd, dfd, 'inherit'], env: process.env, timeout: 180000 });`,
  `  fs.closeSync(dfd);`,
  `  if (r.error || r.status !== 0) throw Error('dumpbin failed for ' + tag + ': ' + (r.error ? r.error.message : r.status));`,
  `  const out = [];`,
  `  for (const line of fs.readFileSync(df,'utf8').split(/\\r?\\n/)) { const m = pat.exec(line); if (m) out.push([m[2], m[1]]); }`,
  `  return out;`,
  `};`,
  `const p1 = path.join(work,'awslc-noprefix'), p2 = path.join(work,'awslc-prefixed'), inst = path.join(work,'install-awslc');`,
  `const hdrRoot = path.join(work,'prefix-headers'), hdrDir = path.join(hdrRoot,'openssl');`,
  `run('cmake', ['-S', src, '-B', p1, ...common]);`,
  `run('cmake', ['--build', p1, '--target', 'crypto', 'ssl'], 1200000);`,
  `const keep = new Set(EXTRA);`,
  `for (const [s] of [...dumpSyms(path.join(p1,'crypto','crypto.lib'),'p1-crypto'), ...dumpSyms(path.join(p1,'ssl','ssl.lib'),'p1-ssl')]) {`,
  `  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !EXACT.has(s) && !PREF.some(p => s.startsWith(p))) keep.add(s);`,
  `}`,
  `const syms = [...keep].sort();`,
  `if (syms.length < 100) throw Error('too few symbols extracted: ' + syms.length);`,
  `fs.mkdirSync(hdrDir, { recursive: true });`,
  `const pfx = 'anomaly_awslc';`,
  `fs.writeFileSync(path.join(hdrDir,'boringssl_prefix_symbols.h'), ['// Copyright (c) 2018, Google Inc.','// SPDX-License-Identifier: ISC','','#ifndef BORINGSSL_PREFIX_SYMBOLS_H','#define BORINGSSL_PREFIX_SYMBOLS_H','','#ifndef BORINGSSL_PREFIX','#define BORINGSSL_PREFIX ' + pfx,'#endif','','#define BORINGSSL_ADD_PREFIX(a, b) BORINGSSL_ADD_PREFIX_INNER(a, b)','#define BORINGSSL_ADD_PREFIX_INNER(a, b) a ## _ ## b','', ...syms.map(s => '#define ' + s + ' BORINGSSL_ADD_PREFIX(BORINGSSL_PREFIX, ' + s + ')'), '','#endif // BORINGSSL_PREFIX_SYMBOLS_H',''].join('\\n'));`,
  `fs.writeFileSync(path.join(hdrDir,'boringssl_prefix_symbols_asm.h'), ['// Copyright (c) 2018, Google Inc.','// SPDX-License-Identifier: ISC','','#if !defined(__APPLE__)','#include <openssl/boringssl_prefix_symbols.h>','#else','#ifndef BORINGSSL_PREFIX_SYMBOLS_ASM_H','#define BORINGSSL_PREFIX_SYMBOLS_ASM_H','#ifndef BORINGSSL_PREFIX','#define BORINGSSL_PREFIX ' + pfx,'#endif','#define BORINGSSL_ADD_PREFIX_MAC_ASM(a, b) BORINGSSL_ADD_PREFIX_INNER_MAC_ASM(a, b)','#define BORINGSSL_ADD_PREFIX_INNER_MAC_ASM(a, b) _ ## a ## _ ## b', ...syms.map(s => '#define _' + s + ' BORINGSSL_ADD_PREFIX_MAC_ASM(BORINGSSL_PREFIX, ' + s + ')'), '#endif','#endif',''].join('\\n'));`,
  `fs.writeFileSync(path.join(hdrDir,'boringssl_prefix_symbols_nasm.inc'), ['; Copyright (c) 2018, Google Inc.','; SPDX-License-Identifier: ISC','','%ifndef BORINGSSL_PREFIX_SYMBOLS_NASM_INC','%define BORINGSSL_PREFIX_SYMBOLS_NASM_INC','%ifndef BORINGSSL_PREFIX','%define BORINGSSL_PREFIX ' + pfx,'%endif','%ifidn __OUTPUT_FORMAT__, win32', ...syms.map(s => '%xdefine _' + s + ' _ %+ BORINGSSL_PREFIX %+ _' + s), '%else', ...syms.map(s => '%xdefine ' + s + ' BORINGSSL_PREFIX %+ _' + s), '%endif','%endif',''].join('\\n'));`,
  `console.log('[build] extracted ' + syms.length + ' AWS-LC symbols and wrote prefix headers');`,
  `run('cmake', ['-S', src, '-B', p2, ...common, '-DBORINGSSL_PREFIX=' + pfx, '-DBORINGSSL_PREFIX_HEADERS=' + hdrRoot.replace(/\\\\/g,'/'), '-DCMAKE_INSTALL_PREFIX=' + inst.replace(/\\\\/g,'/'), '-DCMAKE_INSTALL_LIBDIR=lib']);`,
  `run('cmake', ['--build', p2, '--target', 'crypto', 'ssl'], 1200000);`,
  `run('cmake', ['--install', p2]);`,
  `for (const d of ['lib','include',path.join('share','licenses','awslc')]) fs.mkdirSync(path.join(outDir, d), { recursive: true });`,
  `fs.copyFileSync(path.join(inst,'lib','crypto.lib'), path.join(outDir,'lib','anomaly_awslc_crypto.lib'));`,
  `fs.copyFileSync(path.join(inst,'lib','ssl.lib'), path.join(outDir,'lib','anomaly_awslc_ssl.lib'));`,
  `fs.copyFileSync(path.join(argon2,'lib','anomaly_argon2.lib'), path.join(outDir,'lib','anomaly_argon2.lib'));`,
  `fs.cpSync(path.join(inst,'include','openssl'), path.join(outDir,'include','openssl'), { recursive: true });`,
  `if (!fs.existsSync(path.join(outDir,'include','openssl','boringssl_prefix_symbols.h'))) throw Error('missing boringssl_prefix_symbols.h');`,
  `fs.copyFileSync(path.join(argon2,'include','argon2.h'), path.join(outDir,'include','argon2.h'));`,
  `fs.copyFileSync(path.join(argon2,'include','anomaly_argon2_prefix.h'), path.join(outDir,'include','anomaly_argon2_prefix.h'));`,
  `fs.copyFileSync(path.join(src,'LICENSE'), path.join(outDir,'share','licenses','awslc','LICENSE.aws-lc'));`,
  `if (fs.existsSync(path.join(src,'NOTICE'))) fs.copyFileSync(path.join(src,'NOTICE'), path.join(outDir,'share','licenses','awslc','NOTICE.aws-lc'));`,
  `fs.copyFileSync(path.join(argon2,'share','licenses','argon2','LICENSE'), path.join(outDir,'share','licenses','awslc','LICENSE.argon2'));`,
  `const allowCxx = (s, p) => {`,
  `  if (!s.startsWith('?')) return false;`,
  `  if (['??_C@','??__F','??__E','?_OptionsStorage@?1??__local_stdio_','?__empty_global_delete@@'].some(x => s.startsWith(x))) return true;`,
  `  if (/<lambda_[0-9a-f]{32}>/.test(s)) return true;`,
  `  if (['??2@YAPEAX_KPEAX@Z','??3@YAXPEAX0@Z','??_U@YAPEAX_KPEAX@Z','??_V@YAXPEAX0@Z'].includes(s)) return true;`,
  `  return s.includes('@'+p+'@bssl@') || s.includes(p+'_') || s.includes('@std@@') || s.includes('@std@');`,
  `};`,
  `const allowed = (s, p, cxx) => s.startsWith(p+'_') || (cxx && allowCxx(s, p)) || (!FORBID.test(s) && (EXACT.has(s) || PREF.some(x => s.startsWith(x))));`,
  `for (const [fn, p, cxx] of [['anomaly_awslc_crypto.lib','anomaly_awslc',true],['anomaly_awslc_ssl.lib','anomaly_awslc',true],['anomaly_argon2.lib','anomaly_argon2',false]]) {`,
  `  const seen = new Set(), bad = [];`,
  `  for (const [name, sec] of dumpSyms(path.join(outDir,'lib',fn), 'audit-' + fn)) {`,
  `    if (seen.has(name)) continue;`,
  `    seen.add(name); if (!allowed(name, p, cxx)) bad.push(sec + ' ' + name);`,
  `  }`,
  `  if (!seen.size) throw Error('no defined global symbols in ' + fn);`,
  `  console.log('[audit] ' + fn + ': ' + seen.size + ' unique, ' + bad.length + ' unprefixed');`,
  `  if (bad.length) throw Error('unprefixed symbols in ' + fn + ': ' + bad.slice(0, 40).join(', '));`,
  `}`,
  `run('cl.exe', ['/nologo','/std:c11','/MD','/O2','/W3','/I'+path.join(outDir,'include'),'/Fo'+path.join(work,'smoke.obj'),'/Fe'+path.join(work,'smoke.exe'),path.join(work,'smoke.c'),'/link','/NODEFAULTLIB:libcmt',path.join(outDir,'lib','anomaly_awslc_ssl.lib'),path.join(outDir,'lib','anomaly_awslc_crypto.lib'),path.join(outDir,'lib','anomaly_argon2.lib'),'ws2_32.lib','advapi32.lib','bcrypt.lib','user32.lib']);`,
  `run(path.join(work,'smoke.exe'), []);`,
  `fs.closeSync(efd);`,
].join("\n")

export default win ? thorn.build({
  name: "awslc",
  version,
  runsOn: "windows-amd64",
  source: {
    url: `https://github.com/aws/aws-lc/archive/refs/tags/v${version}.tar.gz`,
  },
  env: {
    ...env,
    THORN_JS: winJs,
    SMOKE_C: helpers.smokeC,
  },
  run: ["cmd.exe", "/d", "/c", "echo.>%TMP%\\e& set PATH=C:\\Program Files\\nodejs&& node.exe -e eval(process.env.THORN_JS) <%TMP%\\e"],
}) : thorn.build({
  name: "awslc",
  version,
  runsOn: builder,
  source: {
    url: `https://github.com/aws/aws-lc/archive/refs/tags/v${version}.tar.gz`,
  },
  tools,
  env,
  script: `
    set -eu
    src="$PWD"
    work="$PWD/.thorn-build"
    jobs="\${THORN_CORES:-4}"
    mkdir -p "$work/gocache" "$work/gopath"
    export GOCACHE="$work/gocache"
    export GOPATH="$work/gopath"
    if [ -n "\${PERL_DIR:-}" ]; then
      export PATH="$PERL_DIR/bin:$PATH"
    fi

    cat <<'AWSLC_SYMBOLS_PL_EOF' > "$work/symbols.pl"
${helpers.symbolsPl}AWSLC_SYMBOLS_PL_EOF
    cat <<'AWSLC_SMOKE_C_EOF' > "$work/smoke.c"
${helpers.smokeC}AWSLC_SMOKE_C_EOF

    obj_fmt="elf"
    run_smoke="0"
    set --
    case "${platform}" in
      linux-amd64)
        nm_bin="$(command -v nm)"
        smoke_cc="cc"
        run_smoke="1"
        ;;
      linux-arm64)
        nm_bin="$(command -v aarch64-linux-gnu-nm)"
        smoke_cc="$(command -v aarch64-linux-gnu-gcc)"
        set -- \\
          -DCMAKE_SYSTEM_NAME=Linux \\
          -DCMAKE_SYSTEM_PROCESSOR=aarch64 \\
          -DCMAKE_C_COMPILER="$(command -v aarch64-linux-gnu-gcc)" \\
          -DCMAKE_CXX_COMPILER="$(command -v aarch64-linux-gnu-g++)" \\
          -DCMAKE_ASM_COMPILER="$(command -v aarch64-linux-gnu-gcc)" \\
          -DCMAKE_AR="$(command -v aarch64-linux-gnu-ar)" \\
          -DCMAKE_RANLIB="$(command -v aarch64-linux-gnu-ranlib)"
        ;;
      android-arm64)
        nm_bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-nm"
        smoke_cc="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android28-clang"
        set -- \\
          -DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake" \\
          -DANDROID_ABI=arm64-v8a \\
          -DANDROID_PLATFORM=android-28
        ;;
      darwin-arm64)
        export MACOSX_DEPLOYMENT_TARGET=14.4
        obj_fmt="macho"
        nm_bin="$(command -v nm)"
        smoke_cc="clang"
        run_smoke="1"
        # macOS has no mount-namespace chroot, so remap __FILE__ away from the
        # per-run sandbox work directory for reproducible archives.
        set -- \\
          -DCMAKE_OSX_ARCHITECTURES=arm64 \\
          -DCMAKE_OSX_DEPLOYMENT_TARGET=14.4 \\
          -DCMAKE_C_FLAGS="-ffile-prefix-map=$src=." \\
          -DCMAKE_CXX_FLAGS="-ffile-prefix-map=$src=."
        ;;
      darwin-amd64)
        export MACOSX_DEPLOYMENT_TARGET=14.4
        obj_fmt="macho"
        nm_bin="$(command -v nm)"
        smoke_cc="clang"
        set -- \\
          -DCMAKE_OSX_ARCHITECTURES=x86_64 \\
          -DCMAKE_OSX_DEPLOYMENT_TARGET=14.4 \\
          -DCMAKE_C_FLAGS="-ffile-prefix-map=$src=." \\
          -DCMAKE_CXX_FLAGS="-ffile-prefix-map=$src=."
        ;;
      ios-arm64|ios-sim-arm64)
        obj_fmt="macho"
        nm_bin="$(command -v nm)"
        smoke_cc="clang"
        set -- \\
          -DCMAKE_SYSTEM_NAME=iOS \\
          -DCMAKE_OSX_SYSROOT="$SDKROOT" \\
          -DCMAKE_OSX_ARCHITECTURES=arm64 \\
          -DCMAKE_OSX_DEPLOYMENT_TARGET=17.4 \\
          -DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY \\
          -DCMAKE_C_COMPILER=clang \\
          -DCMAKE_CXX_COMPILER=clang++ \\
          -DCMAKE_C_FLAGS="-ffile-prefix-map=$src=." \\
          -DCMAKE_CXX_FLAGS="-ffile-prefix-map=$src=."
        ;;
    esac

    # Pass 1: unprefixed build to discover exact target-specific C/asm symbols.
    cmake -S "$src" -B "$work/awslc-noprefix" \\
      -G Ninja \\
      -DCMAKE_BUILD_TYPE=Release \\
      -DBUILD_SHARED_LIBS=OFF \\
      -DCMAKE_POSITION_INDEPENDENT_CODE=ON \\
      -DBUILD_TESTING=OFF \\
      -DBUILD_TOOL=OFF \\
      -DBUILD_LIBSSL=ON \\
      -DDISABLE_CPU_JITTER_ENTROPY=ON \\
      -DGENERATE_RUST_BINDINGS=OFF \\
      "$@"
    cmake --build "$work/awslc-noprefix" --target crypto ssl -j "$jobs"

    (
      cd "$src"
      go run ./util/read_symbols.go \\
        -obj-file-format "$obj_fmt" \\
        -out "$work/symbols.txt" \\
        "$work/awslc-noprefix/crypto/libcrypto.a" \\
        "$work/awslc-noprefix/ssl/libssl.a"
    )
    perl "$work/symbols.pl" filter "$work/symbols.txt"

    # Pass 2: prefixed build installed into a scratch directory so no $out paths
    # or CMake export metadata leak into the final package.
    cmake -S "$src" -B "$work/awslc-prefixed" \\
      -G Ninja \\
      -DCMAKE_BUILD_TYPE=Release \\
      -DBUILD_SHARED_LIBS=OFF \\
      -DCMAKE_POSITION_INDEPENDENT_CODE=ON \\
      -DBUILD_TESTING=OFF \\
      -DBUILD_TOOL=OFF \\
      -DBUILD_LIBSSL=ON \\
      -DDISABLE_CPU_JITTER_ENTROPY=ON \\
      -DGENERATE_RUST_BINDINGS=OFF \\
      "$@" \\
      -DBORINGSSL_PREFIX=anomaly_awslc \\
      -DBORINGSSL_PREFIX_SYMBOLS="$work/symbols.txt" \\
      -DCMAKE_INSTALL_PREFIX="$work/install-awslc" \\
      -DCMAKE_INSTALL_LIBDIR=lib
    cmake --build "$work/awslc-prefixed" --target crypto ssl -j "$jobs"
    cmake --install "$work/awslc-prefixed"

    # Stage final output layout.
    mkdir -p "$out/lib" "$out/include" "$out/share/licenses/awslc"
    cp "$work/install-awslc/lib/libcrypto.a" "$out/lib/libanomaly_awslc_crypto.a"
    cp "$work/install-awslc/lib/libssl.a" "$out/lib/libanomaly_awslc_ssl.a"
    cp "$ARGON2/lib/libanomaly_argon2.a" "$out/lib/libanomaly_argon2.a"
    if [ "${platform}" = "android-arm64" ]; then
      # android.toolchain.cmake passes -g even in Release, embedding the NDK store path in DWARF.
      "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip" --strip-debug \
        "$out/lib/libanomaly_awslc_crypto.a" \
        "$out/lib/libanomaly_awslc_ssl.a"
    fi

    cp -R "$work/install-awslc/include/openssl" "$out/include/openssl"
    test -f "$out/include/openssl/boringssl_prefix_symbols.h"
    cp "$ARGON2/include/argon2.h" "$out/include/argon2.h"
    cp "$ARGON2/include/anomaly_argon2_prefix.h" "$out/include/anomaly_argon2_prefix.h"

    cp "$src/LICENSE" "$out/share/licenses/awslc/LICENSE.aws-lc"
    if [ -f "$src/NOTICE" ]; then
      cp "$src/NOTICE" "$out/share/licenses/awslc/NOTICE.aws-lc"
    fi
    cp "$ARGON2/share/licenses/argon2/LICENSE" "$out/share/licenses/awslc/LICENSE.argon2"
    chmod -R u+w "$out"

    # Audit every defined global symbol across all three archives.
    perl "$work/symbols.pl" audit "${platform}" "$out/lib" "$nm_bin" anomaly_awslc anomaly_argon2

    # Compile, link, and (on native targets) execute the C11 smoke test.
    case "${platform}" in
      linux-amd64|linux-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -lpthread -ldl -o "$work/smoke"
        ;;
      android-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -ldl -o "$work/smoke"
        ;;
      darwin-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -arch arm64 -mmacosx-version-min=14.4 \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -lpthread -o "$work/smoke"
        ;;
      darwin-amd64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -arch x86_64 -mmacosx-version-min=14.4 \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -lpthread -o "$work/smoke"
        ;;
      ios-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -target arm64-apple-ios17.4 -isysroot "$SDKROOT" \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -o "$work/smoke"
        ;;
      ios-sim-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -target arm64-apple-ios17.4-simulator -isysroot "$SDKROOT" \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -o "$work/smoke"
        ;;
    esac
    if [ "$run_smoke" = "1" ]; then
      "$work/smoke"
    else
      echo "[smoke] link-only OK for ${platform} (not runnable on ${builder})"
    fi
  `,
})
