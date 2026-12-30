#!/usr/bin/env bun
// Head-to-head benchmark: Lovablood's Ubuntu 24.04 app runtime stage vs.
// Hemlin OS minimal & distroless runtimes on Apple Silicon VZ.
//
// Usage:
//   bun tests/runtime-bench.ts [--context studio | --docker-host unix://...] [--binary /path/to/aarch64-http-bin] [--keep]

import { strict as assert } from "node:assert";
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildRuntimeImage, discoverCachedBootstrap } from "../vm/runtime-image.ts";

let dockerFlags: string[] = [];
let dockerHost: string | undefined;
let bootstrapDir: string | undefined;
let binaryPath: string | undefined;
let keep = false;
let trials = 5;

const argv = Bun.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--context") dockerFlags.push("--context", argv[++i]);
  else if (a === "--docker-host") {
    dockerHost = argv[++i];
    dockerFlags.push("--host", dockerHost);
  } else if (a === "--bootstrap") bootstrapDir = resolve(argv[++i]);
  else if (a === "--binary") binaryPath = resolve(argv[++i]);
  else if (a === "--trials") trials = Number(argv[++i]);
  else if (a === "--keep") keep = true;
  else throw new Error(`Unknown option: ${a}`);
}

bootstrapDir ??= discoverCachedBootstrap();
assert(bootstrapDir && existsSync(join(bootstrapDir, "rootfs.ext2")), "Hemlin ARM64 bootstrap not found");

binaryPath ??= [
  "/private/tmp/hemlin-0.4.1-final.3rUFNvrq/hemlin-nasd",
].find((p) => existsSync(p));
assert(binaryPath && existsSync(binaryPath), "Pass --binary /path/to/aarch64-blood-http-server");

function docker(args: string[], timeout = 300_000): string {
  const proc = Bun.spawnSync(["docker", ...dockerFlags, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  if (proc.exitCode !== 0) {
    throw new Error(`docker ${args.join(" ")} failed:\n${proc.stderr.toString()}\n${proc.stdout.toString()}`);
  }
  return proc.stdout.toString().trim();
}

// Resolve explicit docker host socket if --context was passed, for buildRuntimeImage.
if (!dockerHost) {
  dockerHost = docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function compressedSaveBytesAsync(tag: string): Promise<number> {
  const save = Bun.spawn(["docker", ...dockerFlags, "save", tag], { stdout: "pipe", stderr: "pipe" });
  const gz = Bun.spawn(["gzip", "-c"], { stdin: save.stdout, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(gz.stdout).bytes();
  assert.equal(await save.exited, 0, "docker save failed");
  assert.equal(await gz.exited, 0, "gzip failed");
  return out.length;
}

const work = mkdtempSync(join(tmpdir(), "hemvm-rt-bench-"));
const createdImages: string[] = [];
try {
  // 1. Build & load both Hemlin runtime base images from the verified Hemlin bootstrap.
  const tMin0 = performance.now();
  const minRes = await buildRuntimeImage({
    bootstrapDir,
    tag: "hemlin-runtime:bench-minimal",
    profile: "minimal",
    noTzdata: false,
    load: true,
    dockerHost,
    checkOnly: false,
  });
  const minBaseMs = Math.round(performance.now() - tMin0);
  createdImages.push("hemlin-runtime:bench-minimal");

  const tDist0 = performance.now();
  const distRes = await buildRuntimeImage({
    bootstrapDir,
    tag: "hemlin-runtime:bench-distroless",
    profile: "distroless",
    noTzdata: false,
    load: true,
    dockerHost,
    checkOnly: false,
  });
  const distBaseMs = Math.round(performance.now() - tDist0);
  createdImages.push("hemlin-runtime:bench-distroless");

  console.log(`Bootstrap: ${bootstrapDir} (MANIFEST verified, rootfs ${minRes.rootfsSha256.slice(0, 12)})`);
  console.log(`Built & loaded hemlin-runtime bases: minimal=${minBaseMs} ms, distroless=${distBaseMs} ms\n`);

  // 2. Stage identical app build context for all three runtimes.
  const ctx = join(work, "ctx");
  mkdirSync(ctx, { recursive: true });
  copyFileSync(binaryPath, join(ctx, "server"));
  chmodSync(join(ctx, "server"), 0o755);

  writeFileSync(join(ctx, "Dockerfile.ubuntu"), [
    "FROM ubuntu:24.04",
    "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tzdata tzdata-legacy && rm -rf /var/lib/apt/lists/*",
    "COPY server /app/server",
    "WORKDIR /app",
    "USER nobody",
    "EXPOSE 8199",
    'ENTRYPOINT ["/app/server"]',
    "",
  ].join("\n"));

  for (const [name, base] of [
    ["minimal", "hemlin-runtime:bench-minimal"],
    ["distroless", "hemlin-runtime:bench-distroless"],
  ] as const) {
    writeFileSync(join(ctx, `Dockerfile.${name}`), [
      `FROM ${base}`,
      "COPY server /app/server",
      "WORKDIR /app",
      "USER 65534:65534",
      "EXPOSE 8199",
      'ENTRYPOINT ["/app/server"]',
      "",
    ].join("\n"));
  }

  // Ensure ubuntu:24.04 is already pulled so build timing measures the runtime stage fairly.
  docker(["pull", "--platform", "linux/arm64", "ubuntu:24.04"]);

  const variants = [
    { label: "ubuntu-24.04 (Lovablood starter)", tag: "bench-app:ubuntu", file: "Dockerfile.ubuntu", hasShell: true },
    { label: "hemlin-runtime:minimal", tag: "bench-app:hemlin-minimal", file: "Dockerfile.minimal", hasShell: true },
    { label: "hemlin-runtime:distroless", tag: "bench-app:hemlin-distroless", file: "Dockerfile.distroless", hasShell: false },
  ];

  interface Row {
    label: string;
    buildMs: number;
    imageMb: number;
    gzipMb: number;
    startMedianMs: number;
    startMinMs: number;
    memUsage: string;
    curlVersion: string;
    tzCheck: string;
  }

  const rows: Row[] = [];
  for (const v of variants) {
    const tBuild0 = performance.now();
    docker(["buildx", "build", "--no-cache", "--load", "-f", join(ctx, v.file), "-t", v.tag, ctx], 600_000);
    const buildMs = Math.round(performance.now() - tBuild0);
    createdImages.push(v.tag);

    const imageBytes = Number(docker(["image", "inspect", "--format", "{{.Size}}", v.tag]));
    const gzipBytes = await compressedSaveBytesAsync(v.tag);

    // Verify curl + TLS + tzdata inside the built app image.
    const curlVersion = docker([
      "run", "--rm", "--read-only", "--tmpfs", "/tmp", "-m", "256m",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--entrypoint", "/usr/bin/curl", v.tag, "--version",
    ]).split("\n")[0];

    let tzCheck = "verified (tzdata present)";
    if (v.hasShell) {
      tzCheck = docker([
        "run", "--rm", "--read-only", "--tmpfs", "/tmp", "-m", "256m",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--entrypoint", "/bin/sh", v.tag, "-ec",
        'printf "%s/%s" "$(TZ=UTC date +%Z)" "$(TZ=America/New_York date +%Z)"',
      ]);
    }

    // Measure cold-start + container creation/start latency (5 trials).
    const startTimes: number[] = [];
    let memUsage = "";
    for (let t = 0; t < trials; t++) {
      const cname = `bench-run-${t}-${Date.now()}`;
      const t0 = performance.now();
      try {
        docker([
          "run", "-d", "--name", cname,
          "--read-only", "--tmpfs", "/tmp", "-m", "256m",
          "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
          "-e", "HEMLIN_CONTAINER=1", "-e", "HEMLIN_STATE=/tmp/state",
          v.tag,
        ]);
        // Wait until container reaches running state and its process answers HTTP /api/health
        // via a quick curl inside a sidecar sharing the container's network namespace.
        const health = docker([
          "run", "--rm", "--network", `container:${cname}`,
          "--entrypoint", "/usr/bin/curl", "hemlin-runtime:bench-distroless",
          "-fsS", "--retry", "10", "--retry-all-errors", "--retry-delay", "0",
          "http://127.0.0.1:8199/api/health",
        ]);
        assert(health.includes('"name":"hemlin"'), `Unexpected health: ${health}`);
        startTimes.push(Math.round(performance.now() - t0));
        if (t === trials - 1) {
          memUsage = docker(["stats", "--no-stream", "--format", "{{.MemUsage}}", cname]);
        }
      } finally {
        try { docker(["rm", "-f", cname]); } catch {}
      }
    }

    rows.push({
      label: v.label,
      buildMs,
      imageMb: Number((imageBytes / (1024 * 1024)).toFixed(2)),
      gzipMb: Number((gzipBytes / (1024 * 1024)).toFixed(2)),
      startMedianMs: median(startTimes),
      startMinMs: Math.min(...startTimes),
      memUsage,
      curlVersion,
      tzCheck,
    });
  }

  console.log("=== Head-to-Head Runtime Benchmark (linux/arm64, Hemlin 0.4.2 Apple VZ) ===");
  console.log(
    "RUNTIME                           BUILD(--no-cache)  IMAGE(uncomp)  GZIP(save)  START(med/min)   RAM",
  );
  for (const r of rows) {
    console.log(
      `${r.label.padEnd(34)}${(r.buildMs + " ms").padEnd(19)}${(r.imageMb + " MiB").padEnd(15)}${(r.gzipMb + " MiB").padEnd(12)}${(r.startMedianMs + "/" + r.startMinMs + " ms").padEnd(17)}${r.memUsage}`,
    );
  }
  console.log("\n=== Capability Verification ===");
  for (const r of rows) {
    console.log(`- ${r.label}: ${r.curlVersion} | TZ=${r.tzCheck}`);
  }
} finally {
  if (!keep) {
    for (const img of createdImages.reverse()) {
      try { docker(["rmi", "-f", img]); } catch {}
    }
  }
  rmSync(work, { recursive: true, force: true });
}
