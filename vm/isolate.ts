#!/usr/bin/env bun
// Run a job inside a disposable, networkless Linux microVM (Apple VZ or QEMU TCG).
// Read-only OS + read-only input disk, zero NIC, zero host shares, unprivileged UID 65534,
// bounded serial return channel with SHA-256 verification.
//
// Usage:
//   bun vm/isolate.ts [run] --input PATH [options]
//   hemvm isolate [run] --input PATH [options]

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

export type IsolateBackend = "vz" | "qemu";
export type IsolateJob = "package" | "checksum" | "script";

export interface IsolateOptions {
  bootstrapDir?: string;
  kernelPath?: string;
  rootfsPath?: string;
  manifestPath?: string;
  inputPath: string;
  toolchainPath?: string;
  toolchainSha256?: string;
  job: IsolateJob;
  scriptPath?: string;
  outputPath?: string;
  backend: IsolateBackend;
  cpus: number;
  memoryMb: number;
  scratchMb: number;
  timeoutSec: number;
  maxInputMb: number;
  maxOutputKb: number;
  checkOnly: boolean;
}

const USAGE = `hemvm isolate — run a job in a disposable, networkless Linux microVM

Usage:
  hemvm isolate [run] --input PATH [options]

Options:
  --bootstrap DIR        Hemlin ARM64 bootstrap dir (Image + rootfs.ext2 + MANIFEST)
  --kernel PATH          Explicit kernel Image (pair with --rootfs)
  --rootfs PATH          Explicit rootfs.ext2
  --manifest PATH        Verify Image and rootfs.ext2 SHA-256 against MANIFEST
  --input PATH           Regular file or directory staged read-only at /run/work/in
  --toolchain-sha256 HEX Verify and mount ext4 at /run/toolchain (ro,nodev,nosuid)
  --toolchain PATH       Optional read-only raw disk image attached as /dev/vdc
  --job MODE             Predefined job: package (default: gzip tar) or checksum
  --script PATH          Explicit shell script run as UID 65534 (writes /run/work/out/artifact)
  --output PATH          Write verified artifact returned from the guest to PATH
  --backend MODE         vz (default on Apple silicon) or qemu (QEMU TCG fallback)
  --cpu N                vCPUs, 1-16 (default 1)
  --memory-mb M          Guest RAM in MiB, 128-8192 (default 256)
  --scratch-mb M         Writable tmpfs scratch cap in MiB, 4-2048 (default 64)
  --timeout S            Wall-clock timeout in seconds, 5-600 (default 30)
  --max-input-mb M       Max staged input size in MiB, 1-512 (default 64)
  --max-output-kb K      Max returned artifact size in KiB, 1-65536 (default 4096)
  --check                Validate MANIFEST, inputs, and launcher without booting
  -h, --help             Show this help
`;

const FORBIDDEN_NAMES = new Set([
  ".git",
  ".env",
  ".lovablood",
  ".ssh",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
]);

function isForbiddenName(name: string): boolean {
  if (FORBIDDEN_NAMES.has(name)) return true;
  if (name.startsWith(".env.")) return true;
  if (name.endsWith(".pem") || name.endsWith(".key")) return true;
  return false;
}

function parseIntBound(flag: string, value: string, min: number, max: number): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`Invalid ${flag}: ${value}`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be between ${min} and ${max}`);
  }
  return n;
}

export function parseIsolateArgs(argv: string[]): IsolateOptions | "help" {
  const args = [...argv];
  if (args[0] === "run") args.shift();
  const defaultBackend: IsolateBackend =
    process.platform === "darwin" && process.arch === "arm64" ? "vz" : "qemu";
  const opts: Partial<IsolateOptions> & { job: IsolateJob; backend: IsolateBackend } = {
    job: "package",
    backend: defaultBackend,
    cpus: 1,
    memoryMb: 256,
    scratchMb: 64,
    timeoutSec: 30,
    maxInputMb: 64,
    maxOutputKb: 4096,
    checkOnly: false,
  };
  let explicitJob = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw new Error(`Missing value for ${arg}`);
      return args[++i];
    };
    if (arg === "-h" || arg === "--help" || arg === "help") return "help";
    else if (arg === "--bootstrap") opts.bootstrapDir = next();
    else if (arg === "--kernel") opts.kernelPath = next();
    else if (arg === "--rootfs") opts.rootfsPath = next();
    else if (arg === "--manifest") opts.manifestPath = next();
    else if (arg === "--input" || arg === "-i") opts.inputPath = next();
    else if (arg === "--toolchain-sha256") opts.toolchainSha256 = next();
    else if (arg === "--toolchain") opts.toolchainPath = next();
    else if (arg === "--job") {
      const value = next();
      if (value !== "package" && value !== "checksum") {
        throw new Error(`Invalid --job '${value}': expected package or checksum`);
      }
      opts.job = value;
      explicitJob = true;
    } else if (arg === "--script") {
      opts.scriptPath = next();
      opts.job = "script";
    } else if (arg === "--output" || arg === "-o") opts.outputPath = next();
    else if (arg === "--backend") {
      const value = next();
      if (value !== "vz" && value !== "qemu") {
        throw new Error(`Invalid --backend '${value}': expected vz or qemu`);
      }
      opts.backend = value;
    } else if (arg === "--cpu") opts.cpus = parseIntBound("--cpu", next(), 1, 16);
    else if (arg === "--memory-mb") opts.memoryMb = parseIntBound("--memory-mb", next(), 128, 8192);
    else if (arg === "--scratch-mb") opts.scratchMb = parseIntBound("--scratch-mb", next(), 4, 2048);
    else if (arg === "--timeout") opts.timeoutSec = parseIntBound("--timeout", next(), 5, 600);
    else if (arg === "--max-input-mb") opts.maxInputMb = parseIntBound("--max-input-mb", next(), 1, 512);
    else if (arg === "--max-output-kb") opts.maxOutputKb = parseIntBound("--max-output-kb", next(), 1, 65536);
    else if (arg === "--check") opts.checkOnly = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!opts.inputPath) throw new Error("Missing required --input PATH");
  if (explicitJob && opts.scriptPath) throw new Error("Pass either --job or --script, not both");
  if (opts.bootstrapDir && (opts.kernelPath || opts.rootfsPath)) {
    throw new Error("Pass either --bootstrap or --kernel/--rootfs, not both");
  }
  if ((opts.kernelPath && !opts.rootfsPath) || (!opts.kernelPath && opts.rootfsPath)) {
    throw new Error("--kernel and --rootfs must be passed together");
  }
  return opts as IsolateOptions;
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
      if (
        existsSync(join(dir, "Image")) &&
        existsSync(join(dir, "rootfs.ext2")) &&
        existsSync(join(dir, "MANIFEST"))
      ) {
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

export function sha256Bytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export async function verifyBootstrapManifest(
  kernelPath: string,
  rootfsPath: string,
  manifestPath: string,
): Promise<{ kernelSha256: string; rootfsSha256: string }> {
  const lines = readFileSync(manifestPath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const check = async (name: string, filePath: string): Promise<string> => {
    const pattern = new RegExp(`^sha256\\s+${name.replace(".", "\\.")}\\s+([0-9a-f]{64})$`);
    const matches = lines.map((l) => l.match(pattern)).filter((m): m is RegExpMatchArray => Boolean(m));
    if (matches.length !== 1) {
      throw new Error(`MANIFEST at ${manifestPath} does not declare a unique ${name} sha256`);
    }
    const expected = matches[0][1];
    const actual = await sha256File(filePath);
    if (actual !== expected) {
      throw new Error(`${name} SHA-256 mismatch: expected ${expected}, got ${actual}`);
    }
    return actual;
  };
  return {
    kernelSha256: await check("Image", kernelPath),
    rootfsSha256: await check("rootfs.ext2", rootfsPath),
  };
}

export interface StagedInput {
  tarPath: string;
  fileCount: number;
  totalBytes: number;
}

// Validate input tree strictly before building the read-only input disk:
// reject symlinks, devices, FIFOs, secrets, git metadata, and oversized trees.
export function stageInputTar(
  inputPath: string,
  stageDir: string,
  maxBytes: number,
  scriptPath?: string,
): StagedInput {
  const resolved = resolve(inputPath);
  const topStat = lstatSync(resolved);
  if (topStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink input: ${inputPath}`);
  }
  const treeDir = join(stageDir, "tree");
  const inDir = join(treeDir, "in");
  mkdirSync(inDir, { recursive: true });
  let fileCount = 0;
  let totalBytes = 0;

  const visit = (src: string, relDst: string) => {
    const st = lstatSync(src);
    const name = basename(src);
    if (name === ".." || name.includes("\0")) {
      throw new Error(`Unsafe path name: ${src}`);
    }
    if (isForbiddenName(name)) {
      throw new Error(`Refusing sensitive or VCS path inside isolated input: ${relDst || name}`);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink inside isolated input: ${relDst || name}`);
    }
    if (st.isDirectory()) {
      const dstDir = relDst ? join(inDir, relDst) : inDir;
      mkdirSync(dstDir, { recursive: true });
      const children = readdirSync(src).sort();
      for (const child of children) {
        visit(join(src, child), relDst ? join(relDst, child) : child);
      }
      return;
    }
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file inside isolated input: ${relDst || name}`);
    }
    totalBytes += st.size;
    if (totalBytes > maxBytes) {
      throw new Error(`Input exceeds --max-input-mb limit (${maxBytes} bytes)`);
    }
    const dst = join(inDir, relDst || name);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    chmodSync(dst, 0o444);
    fileCount++;
  };

  if (topStat.isFile()) {
    visit(resolved, basename(resolved));
  } else if (topStat.isDirectory()) {
    visit(resolved, "");
  } else {
    throw new Error(`Input must be a regular file or directory: ${inputPath}`);
  }
  if (fileCount === 0) throw new Error(`Input contains no files: ${inputPath}`);

  if (scriptPath) {
    const sp = resolve(scriptPath);
    const sst = lstatSync(sp);
    if (!sst.isFile() || sst.isSymbolicLink()) {
      throw new Error(`--script must be a regular file: ${scriptPath}`);
    }
    if (sst.size === 0 || sst.size > 256 * 1024) {
      throw new Error(`--script must be 1 byte to 256 KiB: ${scriptPath}`);
    }
    const dstScript = join(treeDir, "job.sh");
    copyFileSync(sp, dstScript);
    chmodSync(dstScript, 0o555);
  }

  const tarPath = join(stageDir, "input.tar");
  const tar = Bun.spawnSync(
    ["tar", "-cf", tarPath, "--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root", "-C", treeDir, "."],
    { env: { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" }, stdout: "pipe", stderr: "pipe" },
  );
  if (tar.exitCode !== 0) {
    throw new Error(`Failed to pack input tar: ${tar.stderr.toString().trim()}`);
  }
  return { tarPath, fileCount, totalBytes };
}

export function findVzLauncher(): string {
  const candidates = [
    process.env.HEMVM_LAUNCHER,
    resolve(import.meta.dir, "../bin/hemvm-vm"),
    Bun.which("hemvm-vm"),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  throw new Error("hemvm-vm launcher not found (run: bin/hemvm native build)");
}

function buildGuestCommand(opts: IsolateOptions, hasToolchain: boolean): string {
  const fsizeLimit = opts.maxOutputKb * 2048;
  const cpuLimit = Math.max(5, opts.timeoutSec);
  const vdcCheck = hasToolchain
    ? `test "$(cat /sys/block/vdc/ro)" = 1${opts.toolchainSha256 ? `
mkdir /run/toolchain
mount -t ext4 -o ro,noload,nodev,nosuid /dev/vdc /run/toolchain` : ""}`
    : `test ! -e /sys/block/vdc`;
  let body: string;
  if (opts.job === "package") {
    body = `cd /run/work/in && find . -type f | LC_ALL=C sort | tar -cf - -T - | gzip -9 -c > /run/work/out/artifact`;
  } else if (opts.job === "checksum") {
    body = `cd /run/work/in && find . -type f | LC_ALL=C sort | while IFS= read -r f; do sha256sum "$f"; done > /run/work/out/artifact`;
  } else {
    body = `sh -e /run/work/job.sh`;
  }

  return `
sh -eu <<'HEMLIN_ISO_MAIN'
mount -t proc proc /proc
mount -t sysfs sys /sys
mount -t tmpfs -o size=16m,mode=1777,nodev,nosuid,noexec tmpfs /tmp
mount -t tmpfs -o size=${opts.scratchMb}m,mode=0755,nodev,nosuid tmpfs /run
test "$(cat /sys/block/vda/ro)" = 1
test "$(cat /sys/block/vdb/ro)" = 1
${vdcCheck}
test -z "$(awk 'NR>1' /proc/net/route)"
mkdir -p /run/work/in /run/work/out
tar -xf /dev/vdb -C /run/work
find /run/work/in -exec touch -t 197001010000 {} +
chmod -R a-w /run/work/in
if [ -f /run/work/job.sh ]; then chmod 0555 /run/work/job.sh; fi
chown 65534:65534 /run/work/out
chmod 0700 /run/work/out
echo "HEMLIN_ISO_VM kernel=$(uname -r) ro=yes routes=0"
su -s /bin/sh nobody -c 'exec setpriv --nnp prlimit --cpu=${cpuLimit} --fsize=${fsizeLimit} --core=0 sh -eu' <<'ISOLATED_JOB'
export HOME=/tmp
export TMPDIR=/tmp
export PATH=/usr/bin:/bin
test "$(id -u)" = 65534
test ! -e /run/work/out/artifact
${body}
test -f /run/work/out/artifact
ISOLATED_JOB
BYTES=$(wc -c < /run/work/out/artifact | tr -d ' ')
DIGEST=$(sha256sum /run/work/out/artifact | awk '{print $1}')
echo "HEMLIN_ISO_START $DIGEST $BYTES"
base64 /run/work/out/artifact
echo "HEMLIN_ISO_END"
HEMLIN_ISO_MAIN
rc=$?
if [ "$rc" != 0 ]; then echo "HEMLIN_ISO_FAIL rc=$rc"; fi
poweroff -f
`;
}

export interface IsolateResult {
  backend: IsolateBackend;
  job: IsolateJob;
  kernel: string;
  manifestVerified: boolean;
  inputFiles: number;
  inputBytes: number;
  artifactBytes: number;
  artifactSha256: string;
  elapsedMs: number;
  outputPath?: string;
}

export async function runIsolatedJob(opts: IsolateOptions): Promise<IsolateResult> {
  let bootstrapDir = opts.bootstrapDir ? resolve(opts.bootstrapDir) : undefined;
  let kernelPath = opts.kernelPath ? resolve(opts.kernelPath) : undefined;
  let rootfsPath = opts.rootfsPath ? resolve(opts.rootfsPath) : undefined;
  let manifestPath = opts.manifestPath ? resolve(opts.manifestPath) : undefined;

  if (!bootstrapDir && !kernelPath) {
    bootstrapDir = discoverCachedBootstrap();
    if (!bootstrapDir) {
      throw new Error(
        "No cached Hemlin ARM64 bootstrap found in ~/.hemvm/.cache. Pass --bootstrap DIR or --kernel/--rootfs.",
      );
    }
  }
  if (bootstrapDir) {
    kernelPath = join(bootstrapDir, "Image");
    rootfsPath = join(bootstrapDir, "rootfs.ext2");
    if (!manifestPath && existsSync(join(bootstrapDir, "MANIFEST"))) {
      manifestPath = join(bootstrapDir, "MANIFEST");
    }
  }
  if (!kernelPath || !existsSync(kernelPath)) throw new Error(`Kernel Image not found: ${kernelPath ?? "(none)"}`);
  if (!rootfsPath || !existsSync(rootfsPath)) throw new Error(`rootfs.ext2 not found: ${rootfsPath ?? "(none)"}`);

  let manifestVerified = false;
  if (manifestPath) {
    await verifyBootstrapManifest(kernelPath, rootfsPath, manifestPath);
    manifestVerified = true;
  }

  if (opts.toolchainSha256 !== undefined && (!opts.toolchainPath || !/^[a-f0-9]{64}$/.test(opts.toolchainSha256))) {
    throw new Error("--toolchain-sha256 requires --toolchain and a lowercase SHA-256");
  }
  let toolchainPath: string | undefined;
  if (opts.toolchainPath) {
    toolchainPath = resolve(opts.toolchainPath);
    const tst = lstatSync(toolchainPath);
    if (!tst.isFile() || tst.isSymbolicLink() || tst.size === 0) {
      throw new Error(`--toolchain must be a non-empty regular file: ${opts.toolchainPath}`);
    }
  }

  const launcher = opts.backend === "vz" ? findVzLauncher() : (Bun.which("qemu-system-aarch64") ?? "");
  if (!launcher) throw new Error(`Backend '${opts.backend}' binary not found`);

  const stageDir = mkdtempSync(join(tmpdir(), "hemvm-isolate-"));
  try {
    if (toolchainPath && opts.toolchainSha256) {
      const snapshot = join(stageDir, "toolchain.raw");
      copyFileSync(toolchainPath, snapshot);
      if (await sha256File(snapshot) !== opts.toolchainSha256) throw new Error("Toolchain SHA-256 mismatch");
      toolchainPath = snapshot;
    }
    const staged = stageInputTar(
      opts.inputPath,
      stageDir,
      opts.maxInputMb * 1024 * 1024,
      opts.scriptPath,
    );

    if (opts.checkOnly) {
      return {
        backend: opts.backend,
        job: opts.job,
        kernel: kernelPath,
        manifestVerified,
        inputFiles: staged.fileCount,
        inputBytes: staged.totalBytes,
        artifactBytes: 0,
        artifactSha256: "",
        elapsedMs: 0,
        outputPath: opts.outputPath ? resolve(opts.outputPath) : undefined,
      };
    }

    let argv: string[];
    if (opts.backend === "vz") {
      argv = [
        launcher,
        "--isolate",
        kernelPath,
        rootfsPath,
        "--input",
        staged.tarPath,
        "--cpu",
        String(opts.cpus),
        "--memory-mb",
        String(opts.memoryMb),
      ];
      if (toolchainPath) argv.push("--toolchain", toolchainPath);
    } else {
      argv = [
        launcher,
        "-machine", "virt,accel=tcg",
        "-cpu", "max",
        "-smp", String(opts.cpus),
        "-m", String(opts.memoryMb),
        "-nodefaults",
        "-display", "none",
        "-monitor", "none",
        "-no-reboot",
        "-kernel", kernelPath,
        "-append", "console=hvc0 root=/dev/vda rootwait ro panic=1 quiet init=/bin/sh",
        "-device", "virtio-serial-pci",
        "-chardev", "stdio,id=serial",
        "-device", "virtconsole,chardev=serial",
        "-drive", `if=virtio,format=raw,readonly=on,file=${rootfsPath}`,
        "-drive", `if=virtio,format=raw,readonly=on,file=${staged.tarPath}`,
        "-nic", "none",
      ];
      if (toolchainPath) {
        argv.push("-drive", `if=virtio,format=raw,readonly=on,file=${toolchainPath}`);
      }
    }

    const guestScript = buildGuestCommand(opts, Boolean(toolchainPath));
    const maxSerialBytes = Math.ceil(opts.maxOutputKb * 1024 * 1.45) + 65536;
    const start = performance.now();
    const vm = Bun.spawn(argv, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      vm.kill("SIGKILL");
    }, opts.timeoutSec * 1000);

    let log = "";
    let stderrText = "";
    const stderrTask = new Response(vm.stderr).text().then((t) => { stderrText = t; });
    try {
      let sent = false;
      for await (const chunk of vm.stdout) {
        log += Buffer.from(chunk).toString("utf8").replaceAll("\r", "");
        if (log.length > maxSerialBytes) {
          vm.kill("SIGKILL");
          throw new Error(`Guest serial output exceeded limit (${maxSerialBytes} bytes)`);
        }
        if (!sent && log.includes("# ")) {
          sent = true;
          vm.stdin.write("stty -echo; PS1=''; PS2=''; echo\n" + guestScript);
          await vm.stdin.flush();
        }
      }
      const exitCode = await vm.exited;
      await stderrTask;
      if (timedOut) {
        throw new Error(`Isolated VM timed out after ${opts.timeoutSec}s\n${log.slice(-600)}`.trim());
      }
      if (exitCode !== 0) {
        throw new Error(
          `Isolated VM exited with status ${exitCode}\n${stderrText.trim()}\n${log.slice(-600)}`.trim(),
        );
      }
    } finally {
      clearTimeout(timer);
      if (vm.exitCode === null && vm.signalCode === null) vm.kill("SIGKILL");
      await vm.exited;
    }
    const elapsedMs = Math.round(performance.now() - start);

    const vmMatch = log.match(/^HEMLIN_ISO_VM kernel=(\S+) ro=yes routes=0$/m);
    if (!vmMatch) {
      throw new Error(`Guest did not confirm read-only networkless isolation:\n${log.slice(-600)}`);
    }
    const artMatch = log.match(
      /^HEMLIN_ISO_START ([0-9a-f]{64}) ([0-9]+)\n([A-Za-z0-9+/=\n]*)HEMLIN_ISO_END$/m,
    );
    if (!artMatch) {
      throw new Error(`Guest did not return a valid bounded artifact:\n${log.slice(-600)}`);
    }
    const expectedSha = artMatch[1];
    const expectedBytes = Number(artMatch[2]);
    if (expectedBytes > opts.maxOutputKb * 1024) {
      throw new Error(`Returned artifact (${expectedBytes} B) exceeds --max-output-kb (${opts.maxOutputKb} KiB)`);
    }
    const payload = Buffer.from(artMatch[3].replace(/\s+/g, ""), "base64");
    if (payload.length !== expectedBytes) {
      throw new Error(`Artifact length mismatch: declared ${expectedBytes}, decoded ${payload.length}`);
    }
    const actualSha = sha256Bytes(payload);
    if (actualSha !== expectedSha) {
      throw new Error(`Artifact SHA-256 mismatch: declared ${expectedSha}, decoded ${actualSha}`);
    }

    let outputPath: string | undefined;
    if (opts.outputPath) {
      outputPath = resolve(opts.outputPath);
      mkdirSync(dirname(outputPath), { recursive: true });
      const tmpOut = `${outputPath}.tmp.${process.pid}`;
      writeFileSync(tmpOut, payload);
      const mv = Bun.spawnSync(["mv", "-f", tmpOut, outputPath]);
      if (mv.exitCode !== 0) {
        rmSync(tmpOut, { force: true });
        throw new Error(`Failed to move artifact into place: ${outputPath}`);
      }
    }

    return {
      backend: opts.backend,
      job: opts.job,
      kernel: vmMatch[1],
      manifestVerified,
      inputFiles: staged.fileCount,
      inputBytes: staged.totalBytes,
      artifactBytes: payload.length,
      artifactSha256: actualSha,
      elapsedMs,
      outputPath,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const parsed = parseIsolateArgs(Bun.argv.slice(2));
    if (parsed === "help") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    const result = await runIsolatedJob(parsed);
    if (parsed.checkOnly) {
      console.log(
        `OK  backend=${result.backend} job=${result.job} files=${result.inputFiles} bytes=${result.inputBytes} manifest=${result.manifestVerified ? "verified" : "unverified"}`,
      );
    } else {
      console.log(
        `Isolated ${result.job} via ${result.backend} (kernel ${result.kernel}, ro=yes, routes=0): ${result.artifactBytes} B, sha256=${result.artifactSha256}, ${result.elapsedMs} ms`,
      );
      if (result.outputPath) console.log(`Artifact saved: ${result.outputPath}`);
    }
  } catch (err: any) {
    console.error(`hemvm isolate: ${err?.message ?? err}`);
    process.exit(1);
  }
}
