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
  readlinkSync,
  renameSync,
  lutimesSync,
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
  cacheDir?: string;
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
  --cache DIR            Reuse verified runtime layers in a private local cache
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
    else if (arg === "--cache") opts.cacheDir = resolve(next());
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

function runDebugfsBatch(debugfs: string, rootfs: string, commands: string[], workDir: string): string {
  if (commands.length === 0) return "";
  const scriptPath = join(workDir, "debugfs.cmd");
  writeFileSync(scriptPath, commands.join("\n") + "\n", { mode: 0o600 });
  try {
    const proc = Bun.spawnSync([debugfs, "-f", scriptPath, rootfs], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(`debugfs batch failed: ${proc.stderr.toString().trim()}`);
    }
    return proc.stdout.toString();
  } finally {
    rmSync(scriptPath, { force: true });
  }
}

function quoteDebugfsArg(value: string): string {
  if (/[\r\n\x00"]/.test(value)) {
    throw new Error(`Unsupported character in debugfs path: ${value}`);
  }
  return `"${value}"`;
}

interface Ext2Entry {
  name: string;
  isDir: boolean;
  isLink: boolean;
  modeOctal: number;
}

interface PlannedDump {
  src: string;
  dst: string;
  mode: number;
  required: boolean;
}

function parseExt2DirListing(out: string): Ext2Entry[] {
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

function listExt2Dir(debugfs: string, rootfs: string, dirPath: string): Ext2Entry[] {
  return parseExt2DirListing(runDebugfs(debugfs, rootfs, `ls -l ${quoteDebugfsArg(dirPath)}`));
}

function readExt2LinkTarget(debugfs: string, rootfs: string, filePath: string): string {
  const out = runDebugfs(debugfs, rootfs, `stat ${quoteDebugfsArg(filePath)}`);
  const fast = out.match(/Fast link dest:\s*"([^"]+)"/);
  if (fast) return fast[1];
  // Slow symlink: debugfs cat outputs target bytes.
  const cat = runDebugfs(debugfs, rootfs, `cat ${quoteDebugfsArg(filePath)}`).trim();
  if (!cat) throw new Error(`Could not read symlink target for ${filePath}`);
  return cat;
}

function readExt2LinkTargetsBatch(
  debugfs: string,
  rootfs: string,
  pathsList: string[],
  workDir: string,
): Map<string, string> {
  const targets = new Map<string, string>();
  if (pathsList.length === 0) return targets;
  const commands = pathsList.map((p) => `stat ${quoteDebugfsArg(p)}`);
  const out = runDebugfsBatch(debugfs, rootfs, commands, workDir);
  // debugfs outputs one "Inode: ..." block per stat command in order.
  const blocks = out.split(/(?=^Inode:\s+\d+)/m).filter((b) => b.trim().startsWith("Inode:"));
  if (blocks.length === pathsList.length) {
    for (let i = 0; i < pathsList.length; i++) {
      const fast = blocks[i].match(/Fast link dest:\s*"([^"]+)"/);
      if (fast) targets.set(pathsList[i], fast[1]);
    }
  }
  for (const p of pathsList) {
    if (!targets.has(p)) targets.set(p, readExt2LinkTarget(debugfs, rootfs, p));
  }
  return targets;
}

function executePlannedDumps(
  debugfs: string,
  rootfs: string,
  dumps: PlannedDump[],
  workDir: string,
): void {
  if (dumps.length === 0) return;
  const commands: string[] = [];
  for (const item of dumps) {
    mkdirSync(dirname(item.dst), { recursive: true });
    commands.push(`dump ${quoteDebugfsArg(item.src)} ${quoteDebugfsArg(item.dst)}`);
  }
  // Ignore exit code here only for optional entries; verify every required file below.
  const scriptPath = join(workDir, "debugfs-dump.cmd");
  writeFileSync(scriptPath, commands.join("\n") + "\n", { mode: 0o600 });
  try {
    const proc = Bun.spawnSync([debugfs, "-f", scriptPath, rootfs], {
      stdout: "pipe",
      stderr: "pipe",
    });
    for (const item of dumps) {
      if (existsSync(item.dst)) {
        // Always strip setuid/setgid bits from container runtime binaries.
        chmodSync(item.dst, item.mode & 0o0777);
      } else if (item.required) {
        throw new Error(`Failed to extract ${item.src}: ${proc.stderr.toString().trim()}`);
      }
    }
  } finally {
    rmSync(scriptPath, { force: true });
  }
}

function planMatchingLibs(
  debugfs: string,
  rootfs: string,
  dirPath: string,
  prefixes: string[],
  stageRoot: string,
  workDir: string,
  dumps: PlannedDump[],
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

  // Collect all reachable symlink targets in batches before planning file dumps.
  const queue: string[] = [];
  for (const entry of entries) {
    if (prefixes.some((prefix) => entry.name === prefix || entry.name.startsWith(prefix + "."))) {
      queue.push(entry.name);
    }
  }

  while (queue.length > 0) {
    const batch = queue.splice(0, queue.length);
    const linkPaths: Array<{ name: string; src: string; dst: string }> = [];
    for (const name of batch) {
      if (extracted.has(name) || alreadyInLib?.has(name)) continue;
      const entry = byName.get(name);
      if (!entry || entry.isDir || name.endsWith(".py") || name.endsWith(".a") || name.endsWith(".la")) continue;
      extracted.add(name);
      const src = `${dirPath}/${name}`;
      const dst = join(stageDir, name);
      if (entry.isLink) {
        linkPaths.push({ name, src, dst });
      } else {
        dumps.push({ src, dst, mode: entry.modeOctal || 0o755, required: true });
      }
    }
    if (linkPaths.length > 0) {
      const targets = readExt2LinkTargetsBatch(debugfs, rootfs, linkPaths.map((l) => l.src), workDir);
      for (const link of linkPaths) {
        const target = targets.get(link.src)!;
        symlinkSync(target, link.dst);
        if (!target.includes("/") && byName.has(target)) queue.push(target);
      }
    }
  }
  return extracted;
}

function planOsslModules(debugfs: string, rootfs: string, stageRoot: string, dumps: PlannedDump[]): number {
  let entries: Ext2Entry[];
  try {
    entries = listExt2Dir(debugfs, rootfs, "/usr/lib/ossl-modules");
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isDir || entry.isLink) continue;
    dumps.push({
      src: `/usr/lib/ossl-modules/${entry.name}`,
      dst: join(stageRoot, "usr/lib/ossl-modules", entry.name),
      mode: entry.modeOctal || 0o755,
      required: true,
    });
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
  cacheHit?: boolean;
  layerBytes: number;
  imageTarBytes: number;
  outputPath?: string;
  loaded: boolean;
}

function paths(root: string, prefix = "."): string[] {
  const result = [prefix];
  for (const name of readdirSync(join(root, prefix)).sort()) {
    const rel = prefix + "/" + name;
    const st = lstatSync(join(root, rel));
    if (st.isDirectory()) result.push(...paths(root, rel));
    else if (st.isFile() || st.isSymbolicLink()) result.push(rel);
    else throw Error("Unexpected runtime file: " + rel);
  }
  return result;
}

function treeDigest(root: string) {
  const hash = new Bun.CryptoHasher("sha256");
  for (const rel of paths(root)) {
    const file = join(root, rel);
    const st = lstatSync(file);
    hash.update(JSON.stringify([rel, st.mode, st.isSymbolicLink() ? readlinkSync(file) :
      st.isFile() ? sha256Buffer(readFileSync(file)) : null]));
  }
  return hash.digest("hex");
}

function stableTar(root: string, dest: string) {
  const entries = paths(root);
  for (const rel of entries) lutimesSync(join(root, rel), 0, 0);
  const owners = process.platform === "darwin" ? ["--uid","0","--gid","0","--uname","root","--gname","root"] :
    ["--owner=root:0","--group=root:0"];
  const tar = Bun.spawnSync(["tar", "-cf", dest, "--format=ustar", ...owners, "--no-recursion",
    "-C", root, "--null", "-T", "-"], {
    stdin: Buffer.from(entries.join("\0") + "\0"), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" },
  });
  if (tar.exitCode !== 0) throw Error("tar failed: " + tar.stderr.toString().trim());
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
    const ociDir = join(work, "oci");
    mkdirSync(ociDir);
    const layerPath = join(ociDir, "layer.tar");
    let cacheHit = false;
    let libsExtracted = 0;
    let cache: string | undefined;
    if (opts.cacheDir) {
      const key = sha256Buffer(JSON.stringify([await sha256File(import.meta.path), rootfsSha256,
        opts.profile, tzdataSource && treeDigest(tzdataSource), process.umask()]));
      mkdirSync(opts.cacheDir, {recursive: true, mode: 0o700});
      const st = lstatSync(opts.cacheDir);
      if (!st.isDirectory() || st.uid !== process.getuid!() || st.mode & 0o077) {
        throw Error("Runtime cache must be a private directory owned by this user");
      }
      cache = join(opts.cacheDir, key);
      if (existsSync(cache)) {
        const meta = JSON.parse(readFileSync(join(cache, "meta.json"), "utf8"));
        copyFileSync(join(cache, "layer.tar"), layerPath);
        if (await sha256File(layerPath) !== meta.digest) throw Error("Corrupt runtime layer cache");
        libsExtracted = meta.libs;
        cacheHit = true;
      }
    }
    if (!cacheHit) {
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
      const dumps: PlannedDump[] = [];
      const libFiles = planMatchingLibs(debugfs, rootfsPath, "/lib", prefixes, stage, work, dumps);
      const usrLibFiles = planMatchingLibs(debugfs, rootfsPath, "/usr/lib", prefixes, stage, work, dumps, libFiles);
      libsExtracted = libFiles.size + usrLibFiles.size;
      libsExtracted += planOsslModules(debugfs, rootfsPath, stage, dumps);

      // Core HTTP/TLS runtime (used by Blood/Lovablood apps for audited HTTPS).
      dumps.push(
        { src: "/usr/bin/curl", dst: join(stage, "usr/bin/curl"), mode: 0o755, required: true },
        { src: "/etc/ssl/certs/ca-certificates.crt", dst: join(stage, "etc/ssl/certs/ca-certificates.crt"), mode: 0o644, required: true },
        { src: "/etc/ssl/openssl.cnf", dst: join(stage, "etc/ssl/openssl.cnf"), mode: 0o644, required: false },
        { src: "/etc/nsswitch.conf", dst: join(stage, "etc/nsswitch.conf"), mode: 0o644, required: false },
        { src: "/etc/protocols", dst: join(stage, "etc/protocols"), mode: 0o644, required: false },
        { src: "/etc/services", dst: join(stage, "etc/services"), mode: 0o644, required: false },
      );

      if (opts.profile === "minimal") {
        // Strip setuid bit from busybox (rootfs.ext2 has 04755).
        dumps.push(
          { src: "/bin/busybox", dst: join(stage, "bin/busybox"), mode: 0o755, required: true },
          { src: "/usr/bin/prlimit", dst: join(stage, "usr/bin/prlimit"), mode: 0o755, required: false },
        );
        for (const applet of BUSYBOX_APPLETS) {
          symlinkSync("busybox", join(stage, "bin", applet));
        }
        symlinkSync("/bin/env", join(stage, "usr/bin/env"));
      }
      executePlannedDumps(debugfs, rootfsPath, dumps, work);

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

      stableTar(stage, layerPath);
      if (cache && !existsSync(cache)) {
        const pending = mkdtempSync(cache + ".");
        try {
          copyFileSync(layerPath, join(pending, "layer.tar"));
          writeFileSync(join(pending, "meta.json"), JSON.stringify({digest: await sha256File(layerPath), libs: libsExtracted}));
          try { renameSync(pending, cache); } catch (err) { if (!existsSync(cache)) throw err; }
        } finally { rmSync(pending, { force: true, recursive: true }); }
      }
    }
    const layerBytes = Bun.file(layerPath).size;
    const layerSha = await sha256File(layerPath);

    const created = new Date(0).toISOString();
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
    stableTar(ociDir, imageTarPath);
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
      cacheHit,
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
        `Built ${result.tag} (${result.profile}, linux/arm64): cache=${result.cacheHit ? "hit" : "miss"} layer=${mb(result.layerBytes)}, libs=${result.libsExtracted}, tzdata=${result.tzdataIncluded ? "yes" : "no"}, rootfs=${result.rootfsSha256.slice(0, 12)}${result.manifestVerified ? " (MANIFEST verified)" : ""}`,
      );
      if (result.outputPath) console.log(`Saved OCI tarball: ${result.outputPath} (${mb(result.imageTarBytes)})`);
      if (result.loaded) console.log(`Loaded into Docker: ${result.tag}`);
    }
  } catch (err: any) {
    console.error(`hemvm runtime-image: ${err?.message ?? err}`);
    process.exit(1);
  }
}
