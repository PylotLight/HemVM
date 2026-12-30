import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  discoverCachedBootstrap,
  parseIsolateArgs,
  runIsolatedJob,
  sha256File,
  stageInputTar,
  verifyBootstrapManifest,
} from "../vm/isolate.ts";

test("parseIsolateArgs validates bounds and mutually exclusive flags", () => {
  expect(parseIsolateArgs(["--help"])).toBe("help");
  expect(() => parseIsolateArgs([])).toThrow("Missing required --input");
  const parsed = parseIsolateArgs([
    "run",
    "--input", "/tmp/src",
    "--job", "checksum",
    "--backend", "vz",
    "--cpu", "2",
    "--memory-mb", "512",
    "--scratch-mb", "32",
    "--timeout", "45",
  ]);
  expect(parsed).not.toBe("help");
  if (parsed !== "help") {
    expect(parsed.job).toBe("checksum");
    expect(parsed.backend).toBe("vz");
    expect(parsed.cpus).toBe(2);
    expect(parsed.memoryMb).toBe(512);
    expect(parsed.scratchMb).toBe(32);
    expect(parsed.timeoutSec).toBe(45);
  }
  expect(() => parseIsolateArgs(["--input", "x", "--job", "bogus"])).toThrow("Invalid --job");
  expect(() => parseIsolateArgs(["--input", "x", "--backend", "firecracker"])).toThrow("Invalid --backend");
  expect(() => parseIsolateArgs(["--input", "x", "--cpu", "17"])).toThrow("--cpu must be between");
  expect(() => parseIsolateArgs(["--input", "x", "--memory-mb", "64"])).toThrow("--memory-mb must be between");
  expect(() => parseIsolateArgs(["--input", "x", "--job", "package", "--script", "s.sh"])).toThrow("not both");
  expect(() => parseIsolateArgs(["--input", "x", "--kernel", "Image"])).toThrow("must be passed together");
});

test("stageInputTar rejects symlinks, VCS/credential files, oversized inputs and empty dirs", () => {
  const work = mkdtempSync(join(tmpdir(), "hemvm-iso-stage-"));
  try {
    const clean = join(work, "clean");
    mkdirSync(join(clean, "sub"), { recursive: true });
    writeFileSync(join(clean, "hello.txt"), "hello world\n");
    writeFileSync(join(clean, "sub/data.json"), "{\"ok\":true}\n");
    const stage1 = join(work, "stage1");
    mkdirSync(stage1);
    const ok = stageInputTar(clean, stage1, 1024 * 1024);
    expect(ok.fileCount).toBe(2);
    expect(ok.totalBytes).toBeGreaterThan(10);
    expect(existsSync(ok.tarPath)).toBe(true);

    // Oversized input rejected before tar creation.
    const stageBig = join(work, "stageBig");
    mkdirSync(stageBig);
    expect(() => stageInputTar(clean, stageBig, 5)).toThrow("exceeds --max-input-mb");

    // Empty directory rejected.
    const empty = join(work, "empty");
    mkdirSync(empty);
    expect(() => stageInputTar(empty, stageBig, 1024)).toThrow("no files");

    // Symlink inside tree rejected.
    const withLink = join(work, "with-link");
    mkdirSync(withLink);
    writeFileSync(join(withLink, "a.txt"), "a");
    symlinkSync("/etc/passwd", join(withLink, "leak"));
    expect(() => stageInputTar(withLink, stageBig, 1024)).toThrow("Refusing symlink");

    // Top-level symlink rejected.
    const topLink = join(work, "top-link");
    symlinkSync(clean, topLink);
    expect(() => stageInputTar(topLink, stageBig, 1024)).toThrow("Refusing symlink");

    // Sensitive & VCS paths rejected.
    for (const forbidden of [".git", ".env", ".env.production", ".lovablood", ".ssh", "id_ed25519", "tls.pem", "api.key"]) {
      const badDir = join(work, "bad-" + forbidden.replace(/[^a-z0-9]/gi, "_"));
      mkdirSync(badDir, { recursive: true });
      writeFileSync(join(badDir, forbidden), "secret");
      expect(() => stageInputTar(badDir, stageBig, 1024)).toThrow("Refusing sensitive or VCS path");
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("verifyBootstrapManifest enforces Image and rootfs.ext2 digests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hemvm-iso-man-"));
  try {
    const img = join(dir, "Image");
    const rootfs = join(dir, "rootfs.ext2");
    writeFileSync(img, "kernel-bytes");
    writeFileSync(rootfs, "rootfs-bytes");
    const imgSha = await sha256File(img);
    const rootSha = await sha256File(rootfs);
    const manifest = join(dir, "MANIFEST");
    writeFileSync(manifest, `sha256 Image ${imgSha}\nsha256 rootfs.ext2 ${rootSha}\n`);
    const verified = await verifyBootstrapManifest(img, rootfs, manifest);
    expect(verified.kernelSha256).toBe(imgSha);
    expect(verified.rootfsSha256).toBe(rootSha);

    writeFileSync(img, "tampered");
    await expect(verifyBootstrapManifest(img, rootfs, manifest)).rejects.toThrow("SHA-256 mismatch");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hemvm-vm --isolate rejects malformed arguments before booting", () => {
  const launcher = resolve(import.meta.dir, "../bin/hemvm-vm");
  if (!existsSync(launcher)) return;
  const missing = Bun.spawnSync([launcher, "--isolate"]);
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain("usage: hemvm-vm --isolate");
});

test("runIsolatedJob executes a deterministic networkless job on native Apple VZ when bootstrap is cached", async () => {
  const cached = discoverCachedBootstrap() ??
    (existsSync("/private/tmp/hemlin-0.4.1-final.3rUFNvrq/hemlin-os-0.4.1-aarch64-bootstrap/rootfs.ext2")
      ? "/private/tmp/hemlin-0.4.1-final.3rUFNvrq/hemlin-os-0.4.1-aarch64-bootstrap"
      : undefined);
  const launcher = resolve(import.meta.dir, "../bin/hemvm-vm");
  if (!cached || !existsSync(launcher) || process.platform !== "darwin" || process.arch !== "arm64") return;

  const dir = mkdtempSync(join(tmpdir(), "hemvm-iso-vz-"));
  try {
    const sample = join(dir, "sample.txt");
    writeFileSync(sample, "hemvm isolated worker test\n");
    const expectedHash = await sha256File(sample);
    const out = join(dir, "sum.txt");
    const res = await runIsolatedJob({
      bootstrapDir: cached,
      inputPath: sample,
      job: "checksum",
      outputPath: out,
      backend: "vz",
      cpus: 1,
      memoryMb: 256,
      scratchMb: 16,
      timeoutSec: 20,
      maxInputMb: 4,
      maxOutputKb: 64,
      checkOnly: false,
    });
    expect(res.backend).toBe("vz");
    expect(res.manifestVerified).toBe(true);
    expect(readFileSync(out, "utf8").trim()).toBe(`${expectedHash}  ./sample.txt`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
