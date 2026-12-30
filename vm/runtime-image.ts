#!/usr/bin/env bun
// Build a minimal linux/arm64 OCI runtime image ("hemlin-runtime") directly from
// a verified Hemlin OS rootfs.ext2, without Ubuntu or apt.
//
// Usage:
//   bun vm/runtime-image.ts [build] [options]
//   hemvm runtime-image [build] [options]

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type RuntimeProfile = "minimal" | "distroless";

export interface RuntimeImageOptions {
  bootstrapDir?: string;
  rootfsPath?: string;
  manifestPath?: string;
  tag: string;
  profile: RuntimeProfile;
  tzdataDir?: string;
  noTzdata: boolean;
  outputPath?: string;
  load: boolean;
  dockerHost?: string;
  checkOnly: boolean;
}

const USAGE = `hemvm runtime-image — build a minimal linux/arm64 OCI runtime image from Hemlin OS

Usage:
  hemvm runtime-image [build] [options]

Options:
  --bootstrap DIR        Hemlin ARM64 bootstrap dir (rootfs.ext2 + MANIFEST)
  --rootfs PATH          Direct path to Hemlin rootfs.ext2
  --manifest PATH        Verify rootfs.ext2 SHA-256 against this MANIFEST
  --tag NAME[:TAG]       Image tag (default: hemlin-runtime:latest)
  --profile MODE         minimal (default: glibc + curl + TLS + tzdata + sh)
                         or distroless (glibc + curl + TLS + tzdata, no shell)
  --tzdata DIR           IANA zoneinfo directory (default: /usr/share/zoneinfo)
  --no-tzdata            Omit /usr/share/zoneinfo
  --output FILE.tar      Write Docker/OCI loadable tarball instead of docker load
  --load                 Import into Docker engine (default unless --output set)
  --docker-host URI      Explicit DOCKER_HOST for --load (e.g. unix:///.../docker.sock)
  --check                Verify inputs and print build plan without writing
  -h, --help             Show this help
`;

// Version-independent shared library SONAME prefixes to extract from /lib and /usr/lib.
const CORE_LIB_PREFIXES = [
  "ld-linux-aarch64.so",
  "libc.so",
  "libm.so",
  "libdl.so",
  "libpthread.so",
  "librt.so",
  "libresolv.so",
  "libnss_files.so",
  "libnss_dns.so",
  "libgcc_s.so",
  "libstdc++.so",
  "libatomic.so",
  "libcrypt.so",
  "libz.so",
  "libcurl.so",
  "libssl.so",
  "libcrypto.so",
];

const SHELL_LIB_PREFIXES = [
  "libtirpc.so",
  "libsmartcols.so",
];

const BUSYBOX_APPLETS = [
  "sh", "ash", "env", "cat", "ls", "rm", "mkdir", "chmod", "cp", "mv",
  "sleep", "true", "false", "uname", "id", "date", "head", "tail", "grep",
  "sed", "awk", "wc", "echo", "test", "[", "mktemp", "touch", "tar", "gzip", "gunzip",
];

const VALID_TAG = /^[a-z0-9]+([._/-][a-z0-9]+)*(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/;

export function parseRuntimeArgs(argv: string[]): RuntimeImageOptions | "help" {
  const args = [...argv];
  if (args[0] === "build") args.shift();
  const opts: RuntimeImageOptions = {
    tag: "hemlin-runtime:latest",
    profile: "minimal",
    noTzdata: false,
    load: true,
    checkOnly: false,
  };
  let explicitLoad = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw new Error(`Missing value for ${arg}`);
      return args[++i];
    };
    if (arg === "-h" || arg === "--help" || arg === "help") return "help";
    else if (arg === "--bootstrap") opts.bootstrapDir = next();
    else if (arg === "--rootfs") opts.rootfsPath = next();
    else if (arg === "--manifest") opts.manifestPath = next();
    else if (arg === "--tag" || arg === "-t") opts.tag = next();
    else if (arg === "--profile") {
      const value = next();
      if (value !== "minimal" && value !== "distroless") {
        throw new Error(`Invalid --profile '${value}': expected minimal or distroless`);
      }
      opts.profile = value;
    } else if (arg === "--tzdata") opts.tzdataDir = next();
    else if (arg === "--no-tzdata") opts.noTzdata = true;
    else if (arg === "--output" || arg === "-o") opts.outputPath = next();
    else if (arg === "--load") { opts.load = true; explicitLoad = true; }
    else if (arg === "--docker-host") opts.dockerHost = next();
    else if (arg === "--check") opts.checkOnly = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (opts.outputPath && !explicitLoad) opts.load = false;
  if (!VALID_TAG.test(opts.tag)) throw new Error(`Invalid OCI image tag: ${opts.tag}`);
  if (opts.bootstrapDir && opts.rootfsPath) {
    throw new Error("Pass either --bootstrap or --rootfs, not both");
  }
  if (opts.noTzdata && opts.tzdataDir) {
    throw new Error("Pass either --tzdata or --no-tzdata, not both");
  }
  return opts;
}

export function findDebugfs(): string {
  const candidates = [
    Bun.which("debugfs"),
    "/opt/homebrew/opt/e2fsprogs/sbin/debugfs",
    "/usr/local/opt/e2fsprogs/sbin/debugfs",
    "/sbin/debugfs",
    "/usr/sbin/debugfs",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("debugfs not found (install e2fsprogs: brew install e2fsprogs)");
}

export function discoverCachedBootstrap(home = homedir()): string | undefined {
  const cacheDir = join(home, ".hemvm", ".cache");
  if (!existsSync(cacheDir)) return undefined;
  const versions = readdirSync(cacheDir)
    .filter((name) => name.startsWith("v"))
    .sort()
    .reverse();
  for (const version of versions) {
    const verDir = join(cacheDir, version);
    let entries: string[];
    try { entries = readdirSync(verDir); } catch { continue; }
    for (const entry of entries) {
      if (!entry.endsWith("-aarch64-bootstrap")) continue;
      const dir = join(verDir, entry);
      if (existsSync(join(dir, "rootfs.ext2")) && existsSync(join(dir, "MANIFEST"))) {
        return dir;
      }
    }
  }
  return undefined;
}

export async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

export function sha256Buffer(data: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export async function verifyRootfsManifest(rootfsPath: string, manifestPath: string): Promise<string> {
  const manifest = readFileSync(manifestPath, "utf8");
  const lines = manifest.split("\n").map((line) => line.trim()).filter(Boolean);
  const matching = lines.filter((line) => /^sha256\s+rootfs\.ext2\s+[0-9a-f]{64}$/.test(line));
  if (matching.length !== 1) {
    throw new Error(`MANIFEST at ${manifestPath} does not declare a unique rootfs.ext2 sha256`);
  }
  const expected = matching[0].split(/\s+/)[2];
  const actual = await sha256File(rootfsPath);
  if (actual !== expected) {
    throw new Error(`rootfs.ext2 SHA-256 mismatch: expected ${expected}, got ${actual}`);
  }
  return actual;
}

function runDebugfs(debugfs: string, rootfs: string, command: string): string {
  const proc = Bun.spawnSync([debugfs, "-R", command, rootfs], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`debugfs failed (${command}): ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString();
}

interface Ext2Entry {
  name: string;
  isDir: boolean;
  isLink: boolean;
  modeOctal: number;
}

function listExt2Dir(debugfs: string, rootfs: string, dirPath: string): Ext2Entry[] {
  const out = runDebugfs(debugfs, rootfs, `ls -l ${dirPath}`);
  const entries: Ext2Entry[] = [];
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    // Format: <inode> <mode_octal> (<links>) <uid> <gid> <size> <date> <time> <name>
    const match = line.match(/^\d+\s+([0-7]+)\s+\(\d+\)\s+\d+\s+\d+\s+\d+\s+\S+\s+\S+\s+(.+)$/);
    if (!match) continue;
    const mode = parseInt(match[1], 8);
    const name = match[2].trim();
    if (name === "." || name === "..") continue;
    const fileType = mode & 0o170000;
    entries.push({
      name,
      isDir: fileType === 0o040000,
      isLink: fileType === 0o120000,
      modeOctal: mode & 0o7777,
    });
  }
  return entries;
}

function readExt2LinkTarget(debugfs: string, rootfs: string, filePath: string): string {
  const out = runDebugfs(debugfs, rootfs, `stat ${filePath}`);
  const fast = out.match(/Fast link dest:\s*"([^"]+)"/);
  if (fast) return fast[1];
  // Slow symlink: debugfs cat outputs target bytes.
  const cat = runDebugfs(debugfs, rootfs, `cat ${filePath}`).trim();
  if (!cat) throw new Error(`Could not read symlink target for ${filePath}`);
  return cat;
}

function dumpExt2File(debugfs: string, rootfs: string, srcPath: string, dstPath: string, mode: number): void {
  mkdirSync(dirname(dstPath), { recursive: true });
  const proc = Bun.spawnSync([debugfs, "-R", `dump ${srcPath} ${dstPath}`, rootfs], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0 || !existsSync(dstPath)) {
    throw new Error(`Failed to extract ${srcPath}: ${proc.stderr.toString().trim()}`);
  }
  // Always strip setuid/setgid bits from container runtime binaries.
  chmodSync(dstPath, mode & 0o0777);
}

function extractMatchingLibs(
  debugfs: string,
  rootfs: string,
  dirPath: string,
  prefixes: string[],
  stageRoot: string,
  alreadyInLib?: Set<string>,
): Set<string> {
  let entries: Ext2Entry[];
  try {
    entries = listExt2Dir(debugfs, rootfs, dirPath);
  } catch {
    return new Set();
  }
  const byName = new Map(entries.map((e) => [e.name, e]));
  const extracted = new Set<string>();
  const stageDir = join(stageRoot, dirPath.slice(1));
  mkdirSync(stageDir, { recursive: true });

  const extractOne = (name: string) => {
    if (extracted.has(name) || alreadyInLib?.has(name)) return;
    const entry = byName.get(name);
    if (!entry || entry.isDir || name.endsWith(".py") || name.endsWith(".a") || name.endsWith(".la")) return;
    extracted.add(name);
    const src = `${dirPath}/${name}`;
    const dst = join(stageDir, name);
    if (entry.isLink) {
      const target = readExt2LinkTarget(debugfs, rootfs, src);
      symlinkSync(target, dst);
      // Also follow same-directory symlink targets so no dangling SONAME links remain.
      if (!target.includes("/") && byName.has(target)) extractOne(target);
    } else {
      dumpExt2File(debugfs, rootfs, src, dst, entry.modeOctal || 0o755);
    }
  };

  for (const entry of entries) {
    if (prefixes.some((prefix) => entry.name === prefix || entry.name.startsWith(prefix + "."))) {
      extractOne(entry.name);
    }
  }
  return extracted;
}

function extractExt2OptionalFile(
  debugfs: string,
  rootfs: string,
  srcPath: string,
  stageRoot: string,
  mode: number,
): boolean {
  const dstPath = join(stageRoot, srcPath.slice(1));
  try {
    dumpExt2File(debugfs, rootfs, srcPath, dstPath, mode);
    return true;
  } catch {
    return false;
  }
}

function extractOsslModules(debugfs: string, rootfs: string, stageRoot: string): number {
  let entries: Ext2Entry[];
  try {
    entries = listExt2Dir(debugfs, rootfs, "/usr/lib/ossl-modules");
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isDir || entry.isLink) continue;
    dumpExt2File(
      debugfs,
      rootfs,
      `/usr/lib/ossl-modules/${entry.name}`,
      join(stageRoot, "usr/lib/ossl-modules", entry.name),
      entry.modeOctal || 0o755,
    );
    count++;
  }
  return count;
}

export interface BuildResult {
  tag: string;
  profile: RuntimeProfile;
  rootfsPath: string;
  rootfsSha256: string;
  manifestVerified: boolean;
  tzdataIncluded: boolean;
  libsExtracted: number;
  layerBytes: number;
  imageTarBytes: number;
  outputPath?: string;
  loaded: boolean;
}

export async function buildRuntimeImage(opts: RuntimeImageOptions): Promise<BuildResult> {
  const debugfs = findDebugfs();
  let bootstrapDir = opts.bootstrapDir ? resolve(opts.bootstrapDir) : undefined;
  let rootfsPath = opts.rootfsPath ? resolve(opts.rootfsPath) : undefined;
  let manifestPath = opts.manifestPath ? resolve(opts.manifestPath) : undefined;

  if (!bootstrapDir && !rootfsPath) {
    bootstrapDir = discoverCachedBootstrap();
    if (!bootstrapDir) {
      throw new Error(
        "No cached Hemlin ARM64 bootstrap found in ~/.hemvm/.cache. Pass --bootstrap DIR or --rootfs PATH.",
      );
    }
  }
  if (bootstrapDir) {
    rootfsPath = join(bootstrapDir, "rootfs.ext2");
    if (!manifestPath && existsSync(join(bootstrapDir, "MANIFEST"))) {
      manifestPath = join(bootstrapDir, "MANIFEST");
    }
  }
  if (!rootfsPath || !existsSync(rootfsPath)) {
    throw new Error(`rootfs.ext2 not found at ${rootfsPath ?? "(none)"}`);
  }

  let rootfsSha256: string;
  let manifestVerified = false;
  if (manifestPath) {
    rootfsSha256 = await verifyRootfsManifest(rootfsPath, manifestPath);
    manifestVerified = true;
  } else {
    rootfsSha256 = await sha256File(rootfsPath);
  }

  let tzdataSource: string | undefined;
  if (!opts.noTzdata) {
    const candidate = opts.tzdataDir ? resolve(opts.tzdataDir) : "/usr/share/zoneinfo";
    if (existsSync(candidate)) {
      const resolved = realpathSync(candidate);
      if (lstatSync(resolved).isDirectory()) tzdataSource = resolved;
    } else if (opts.tzdataDir) {
      throw new Error(`tzdata directory not found: ${candidate}`);
    }
  }

  if (opts.checkOnly) {
    return {
      tag: opts.tag,
      profile: opts.profile,
      rootfsPath,
      rootfsSha256,
      manifestVerified,
      tzdataIncluded: Boolean(tzdataSource),
      libsExtracted: 0,
      layerBytes: 0,
      imageTarBytes: 0,
      outputPath: opts.outputPath ? resolve(opts.outputPath) : undefined,
      loaded: false,
    };
  }

  const work = mkdtempSync(join(tmpdir(), "hemvm-runtime-image-"));
  try {
    const stage = join(work, "rootfs");
    for (const dir of ["bin", "lib", "usr/bin", "usr/lib", "etc/ssl/certs", "app", "tmp"]) {
      mkdirSync(join(stage, dir), { recursive: true });
    }
    chmodSync(join(stage, "tmp"), 0o1777);
    symlinkSync("lib", join(stage, "lib64"));
    symlinkSync("lib", join(stage, "usr/lib64"));

    const prefixes = opts.profile === "minimal"
      ? [...CORE_LIB_PREFIXES, ...SHELL_LIB_PREFIXES]
      : [...CORE_LIB_PREFIXES];
    const libFiles = extractMatchingLibs(debugfs, rootfsPath, "/lib", prefixes, stage);
    const usrLibFiles = extractMatchingLibs(debugfs, rootfsPath, "/usr/lib", prefixes, stage, libFiles);
    let libsExtracted = libFiles.size + usrLibFiles.size;
    libsExtracted += extractOsslModules(debugfs, rootfsPath, stage);

    // Core HTTP/TLS runtime (used by Blood/Lovablood apps for audited HTTPS).
    dumpExt2File(debugfs, rootfsPath, "/usr/bin/curl", join(stage, "usr/bin/curl"), 0o755);
    dumpExt2File(
      debugfs,
      rootfsPath,
      "/etc/ssl/certs/ca-certificates.crt",
      join(stage, "etc/ssl/certs/ca-certificates.crt"),
      0o644,
    );
    extractExt2OptionalFile(debugfs, rootfsPath, "/etc/ssl/openssl.cnf", stage, 0o644);
    extractExt2OptionalFile(debugfs, rootfsPath, "/etc/nsswitch.conf", stage, 0o644);
    extractExt2OptionalFile(debugfs, rootfsPath, "/etc/protocols", stage, 0o644);
    extractExt2OptionalFile(debugfs, rootfsPath, "/etc/services", stage, 0o644);

    if (opts.profile === "minimal") {
      // Strip setuid bit from busybox (rootfs.ext2 has 04755).
      dumpExt2File(debugfs, rootfsPath, "/bin/busybox", join(stage, "bin/busybox"), 0o755);
      for (const applet of BUSYBOX_APPLETS) {
        symlinkSync("busybox", join(stage, "bin", applet));
      }
      symlinkSync("/bin/env", join(stage, "usr/bin/env"));
      extractExt2OptionalFile(debugfs, rootfsPath, "/usr/bin/prlimit", stage, 0o755);
    }

    // Minimal container-only accounts (omit OS host accounts like probe/thorn).
    const rootShell = opts.profile === "minimal" ? "/bin/sh" : "/bin/false";
    writeFileSync(
      join(stage, "etc/passwd"),
      `root:x:0:0:root:/root:${rootShell}\nnobody:x:65534:65534:nobody:/nonexistent:/bin/false\n`,
      { mode: 0o644 },
    );
    writeFileSync(
      join(stage, "etc/group"),
      "root:x:0:\nnogroup:x:65534:\nnobody:x:65534:\n",
      { mode: 0o644 },
    );
    writeFileSync(
      join(stage, "etc/os-release"),
      [
        `NAME="Hemlin Runtime"`,
        `ID=hemlin-runtime`,
        `PRETTY_NAME="Hemlin Runtime (${opts.profile})"`,
        `HEMLIN_ROOTFS_SHA256="${rootfsSha256}"`,
        "",
      ].join("\n"),
      { mode: 0o644 },
    );

    if (tzdataSource) {
      const dstZone = join(stage, "usr/share/zoneinfo");
      mkdirSync(dirname(dstZone), { recursive: true });
      cpSync(tzdataSource, dstZone, { recursive: true, verbatimSymlinks: true });
    }

    // Build deterministic layer.tar using macOS/Linux tar with no AppleDouble files.
    const ociDir = join(work, "oci");
    mkdirSync(ociDir, { recursive: true });
    const layerPath = join(ociDir, "layer.tar");
    const tarEnv = { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" };
    const layerTar = Bun.spawnSync(
      ["tar", "-cf", layerPath, "--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root", "-C", stage, "."],
      { env: tarEnv, stdout: "pipe", stderr: "pipe" },
    );
    if (layerTar.exitCode !== 0) {
      throw new Error(`tar layer creation failed: ${layerTar.stderr.toString().trim()}`);
    }
    const layerBytes = Bun.file(layerPath).size;
    const layerSha = await sha256File(layerPath);

    const created = new Date().toISOString();
    const configObj = {
      architecture: "arm64",
      os: "linux",
      created,
      config: {
        User: "65534:65534",
        WorkingDir: "/app",
        Env: [
          "PATH=/usr/bin:/bin",
          "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt",
          "TZ=UTC",
        ],
        Cmd: opts.profile === "minimal" ? ["/bin/sh"] : undefined,
        Labels: {
          "org.opencontainers.image.title": "hemlin-runtime",
          "org.opencontainers.image.description": `Minimal Hemlin OS ${opts.profile} linux/arm64 app runtime`,
          "dev.hemvm.runtime.profile": opts.profile,
          "dev.hemvm.rootfs.sha256": rootfsSha256,
          "dev.hemvm.tzdata": tzdataSource ? "included" : "absent",
        },
      },
      rootfs: {
        type: "layers",
        diff_ids: [`sha256:${layerSha}`],
      },
      history: [
        {
          created,
          created_by: `hemvm runtime-image --profile ${opts.profile} (hemlin rootfs ${rootfsSha256.slice(0, 12)})`,
        },
      ],
    };
    const configText = JSON.stringify(configObj);
    const configSha = sha256Buffer(configText);
    const configFile = `${configSha}.json`;
    writeFileSync(join(ociDir, configFile), configText);

    const manifestObj = [
      {
        Config: configFile,
        RepoTags: [opts.tag],
        Layers: ["layer.tar"],
      },
    ];
    writeFileSync(join(ociDir, "manifest.json"), JSON.stringify(manifestObj));

    const imageTarPath = opts.outputPath ? resolve(opts.outputPath) : join(work, "image.tar");
    mkdirSync(dirname(imageTarPath), { recursive: true });
    const imageTar = Bun.spawnSync(
      ["tar", "-cf", imageTarPath, "-C", ociDir, "manifest.json", configFile, "layer.tar"],
      { env: tarEnv, stdout: "pipe", stderr: "pipe" },
    );
    if (imageTar.exitCode !== 0) {
      throw new Error(`tar image packaging failed: ${imageTar.stderr.toString().trim()}`);
    }
    const imageTarBytes = Bun.file(imageTarPath).size;

    let loaded = false;
    if (opts.load) {
      const dockerArgs = ["docker"];
      if (opts.dockerHost) dockerArgs.push("--host", opts.dockerHost);
      dockerArgs.push("load", "-i", imageTarPath);
      const loadProc = Bun.spawnSync(dockerArgs, {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (loadProc.exitCode !== 0) {
        throw new Error(`docker load failed: ${loadProc.stderr.toString().trim()}`);
      }
      loaded = true;
    }

    return {
      tag: opts.tag,
      profile: opts.profile,
      rootfsPath,
      rootfsSha256,
      manifestVerified,
      tzdataIncluded: Boolean(tzdataSource),
      libsExtracted,
      layerBytes,
      imageTarBytes,
      outputPath: opts.outputPath ? imageTarPath : undefined,
      loaded,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const parsed = parseRuntimeArgs(Bun.argv.slice(2));
    if (parsed === "help") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    const result = await buildRuntimeImage(parsed);
    const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
    if (parsed.checkOnly) {
      console.log(
        `OK  tag=${result.tag} profile=${result.profile} rootfs=${result.rootfsPath} sha256=${result.rootfsSha256.slice(0, 12)} manifest=${result.manifestVerified ? "verified" : "unverified"} tzdata=${result.tzdataIncluded ? "yes" : "no"}`,
      );
    } else {
      console.log(
        `Built ${result.tag} (${result.profile}, linux/arm64): layer=${mb(result.layerBytes)}, libs=${result.libsExtracted}, tzdata=${result.tzdataIncluded ? "yes" : "no"}, rootfs=${result.rootfsSha256.slice(0, 12)}${result.manifestVerified ? " (MANIFEST verified)" : ""}`,
      );
      if (result.outputPath) console.log(`Saved OCI tarball: ${result.outputPath} (${mb(result.imageTarBytes)})`);
      if (result.loaded) console.log(`Loaded into Docker: ${result.tag}`);
    }
  } catch (err: any) {
    console.error(`hemvm runtime-image: ${err?.message ?? err}`);
    process.exit(1);
  }
}
