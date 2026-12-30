// Build a private read-only compiler disk from local Go sources. No downloaded binaries.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { runIsolatedJob, sha256File, type IsolateOptions } from "../vm/isolate";

const dir = mkdtempSync(join(tmpdir(), "hemvm-compile-"));
const root = join(dir, "tools");
const disk = join(dir, "tools.ext4");
const script = join(dir, "build.sh");
const source = join(dir, "main.go");
const output = join(dir, "output");
function go(os: string, arch: string, ...args: string[]) {
  return execFileSync("go", args, { encoding: "utf8", env: {
    ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: "0", GOENV: "off",
    GOWORK: "off", GOTOOLCHAIN: "local", GOPROXY: "off", GOCACHE: join(tmpdir(), "hemvm-go"),
  } });
}
try {
  mkdirSync(root);
  console.log(go("linux", "arm64", "version").trim());
  for (const name of ["compile", "link"]) go("linux", "arm64", "build", "-o", join(root, name), "cmd/" + name);
  for (const [os, arch] of [["linux", "arm64"], ["wasip1", "wasm"]]) {
    const imports: string[] = [];
    const records = go(os, arch, "list", "-deps", "-export", "-f", "{{if .Export}}{{.ImportPath}}={{.Export}}{{end}}", "runtime");
    for (const row of records.trim().split("\n").filter(Boolean)) {
      const [name, path] = row.split("=");
      const dest = arch + "-" + imports.length + ".a";
      copyFileSync(path, join(root, dest));
      imports.push("packagefile " + name + "=/run/toolchain/" + dest);
    }
    writeFileSync(join(root, arch + ".cfg"), imports.join("\n") + "\n");
  }
  const mkfs = Bun.which("mkfs.ext4") || "/opt/homebrew/opt/e2fsprogs/sbin/mkfs.ext4";
  execFileSync(mkfs, ["-q", "-d", root, disk, "256M"]);
  writeFileSync(source, 'package main\nfunc main() { println("offline") }\n');
  const requestedBackend = process.argv.includes("--qemu") ? "qemu" : process.argv.includes("--vz") ? "vz" : (process.platform === "darwin" && process.arch === "arm64" ? "vz" : "qemu");
  const opts: IsolateOptions = {
    backend: requestedBackend, job: "script", scriptPath: script, inputPath: source, outputPath: output,
    cpus: 2, memoryMb: 1024, scratchMb: 192, maxInputMb: 4, maxOutputKb: 8192,
    timeoutSec: 120, checkOnly: false, toolchainPath: disk, toolchainSha256: await sha256File(disk),
  };
  console.log("Backend:", requestedBackend, "Toolchain SHA-256", opts.toolchainSha256);
  await assert.rejects(runIsolatedJob({...opts, toolchainSha256: "0".repeat(64)}), /Toolchain SHA-256 mismatch/);
  const digests = new Map<string, string>();
  for (const [os, arch] of [["linux", "arm64"], ["wasip1", "wasm"]]) {
    writeFileSync(script, `cd /run/work/out
export GOOS=${os} GOARCH=${arch} GOROOT=/run/toolchain GOMAXPROCS=2
/run/toolchain/compile -p main -o main.a /run/work/in/main.go
/run/toolchain/link -buildid= -s -w -importcfg /run/toolchain/${arch}.cfg -o artifact main.a
${arch === "arm64" ? 'test "$(./artifact 2>&1)" = offline' : ""}
`);
    let digest = "";
    for (let i = 0; i < 2; i++) {
      const result = await runIsolatedJob(opts);
      const bytes = readFileSync(output);
      assert.equal(bytes.subarray(0, 4).toString("hex"), arch === "arm64" ? "7f454c46" : "0061736d");
      if (arch === "wasm") assert(WebAssembly.validate(bytes));
      const hash = await sha256File(output);
      if (digest) assert.equal(hash, digest);
      digest = hash;
      console.log(arch, result.elapsedMs, "ms", digest);
    }
    digests.set(arch, digest);
  }
  // Concurrent isolated builds (two parallel VMs sharing the same read-only toolchain).
  const outA = join(dir, "parallel-a");
  const outB = join(dir, "parallel-b");
  const [resA, resB] = await Promise.all([
    runIsolatedJob({ ...opts, outputPath: outA }),
    runIsolatedJob({ ...opts, outputPath: outB }),
  ]);
  assert.equal(await sha256File(outA), digests.get("wasm"));
  assert.equal(await sha256File(outB), digests.get("wasm"));
  console.log("parallel wasm", resA.elapsedMs, "ms /", resB.elapsedMs, "ms", digests.get("wasm"));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
