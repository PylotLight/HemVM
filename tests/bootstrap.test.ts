import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const cli = process.env.HEMVM_TEST_CLI
  ? resolve(process.env.HEMVM_TEST_CLI)
  : join(import.meta.dir, "../bin/hemvm");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

test("native verifies the signed base and seed together without enrolling a disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-"));
  const put = (path: string, data: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  };
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ type: "spki", format: "der" });
    const header = "schema=2\nproduct=hemlin-os\narch=aarch64\nplatform=virt\nformat=ext2\n" +
      "target=bootstrap\nprofile=bootstrap\npayload=kernel+rootfs+ssh+thorn-import\nbase_abi=1\n" +
      "version=1\nsource=" + "a".repeat(40) + "\nblood=0.0.26\nkernel=7.3.11\n";
    put("key", der);
    put("Image", "kernel");
    put("root/usr/share/hemlin/release.der", der);
    put("root/usr/share/hemlin/MANIFEST", header);
    for (const path of ["etc/init.d/S96host", "etc/init.d/S99hemlin", "usr/libexec/hemlin-reconcile",
      "usr/libexec/thorn-import", "usr/libexec/hemlin-bootstrap", "usr/sbin/dropbear"]) put("root/" + path, "fixture");
    const image = () => {
      const mkfs = Bun.which("mke2fs") ?? "/opt/homebrew/opt/e2fsprogs/sbin/mke2fs";
      const result = Bun.spawnSync([mkfs, "-q", "-t", "ext2", "-d", "root", "-F", "rootfs.ext2", "12M"], { cwd: dir });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return header + "sha256 Image " + sha("kernel") + "\nsha256 rootfs.ext2 " +
        sha(readFileSync(join(dir, "rootfs.ext2"))) + "\n";
    };
    const manifest = image();
    const blob = sha("asset");
    put(blob, "asset");
    const lock = JSON.stringify({
      Schema: 1, Platform: "linux-arm64", Base: sha(header), Registry: "b".repeat(40),
      Project: sha("project"), ThornLock: sha("thorn"), CacheIndex: sha("index"),
      Packages: [{ Name: "portal", Version: "1.0", Record: sha("record"), Requires: [],
        Files: [{ Path: "web/index.html", SHA256: blob, Size: 5, Mode: 292 }] }],
    });
    const run = (base = manifest, seed = lock, badSig = "", expected = sha(seed)) => {
      put("MANIFEST", base);
      put("deployment.lock", seed);
      for (const [path, bytes] of [["MANIFEST.sig", base], ["deployment.sig", seed]]) {
        put(path, sign(null, Buffer.from(path === badSig ? "substitution" : bytes), privateKey));
      }
      return Bun.spawnSync([cli, "native", "verify-bootstrap", ".", ".", "key", sha(base), expected],
        { cwd: dir, env: { ...process.env, HOME: dir } });
    };
    const ok = run();
    expect(ok.exitCode, ok.stderr.toString()).toBe(0);
    // A valid signed asset-only generation must never grant an engine or NAS.
    for (const preset of ["runtime", "reference", "unknown"]) {
      for (const verb of ["qualify-bootstrap", "enroll-bootstrap"]) {
        const extra = verb === "enroll-bootstrap" ? ["--instance", join(dir, "inst-" + preset)] : [];
        const result = Bun.spawnSync([cli, "native", verb, preset, ".", ".", "key",
          sha(manifest), sha(lock), ...extra], { cwd: dir, env: { ...process.env, HOME: dir } });
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toMatch(/Unexpected package count|Unknown bootstrap preset/);
      }
    }
    // run-bootstrap refuses an unenrolled or missing instance directory.
    const uninit = Bun.spawnSync([cli, "native", "run-bootstrap", "--instance", join(dir, "empty-inst")],
      { cwd: dir, env: { ...process.env, HOME: dir } });
    expect(uninit.exitCode).not.toBe(0);
    expect(uninit.stderr.toString()).toContain("native enroll-bootstrap");
    expect(run(manifest, lock, "MANIFEST.sig").exitCode).not.toBe(0);
    expect(run(manifest, lock, "deployment.sig").exitCode).not.toBe(0);
    expect(run(manifest, lock, "", sha("other")).exitCode).not.toBe(0);
    for (const bad of [lock.replace(sha(header), sha("other")), lock.replace("linux-arm64", "linux-amd64"),
      lock.replace("1.0", "latest"), lock.replace("web/index", "/index"),
      lock.replace("web/index", "../index"), lock.replace('"Schema":1', '"Schema":1,"Schema":1'),
      lock.replace("[]", JSON.stringify([sha("missing")]))]) {
      expect(run(manifest, bad).exitCode).not.toBe(0);
    }
    expect(run(manifest.replace("schema=2", "schema=2\nschema=2")).exitCode).not.toBe(0);
    put("Image", "changed");
    expect(run().exitCode).not.toBe(0);
    put("Image", "kernel");
    put(blob, "wrong");
    expect(run().exitCode).not.toBe(0);
    put(blob, "asset");
    put("root/usr/share/hemlin/MANIFEST", header + "\n");
    expect(run(image()).exitCode).not.toBe(0);
    put("root/usr/share/hemlin/MANIFEST", header);
    put("root/usr/share/hemlin/release.der", Buffer.alloc(44));
    expect(run(image()).exitCode).not.toBe(0);
    put("root/usr/share/hemlin/release.der", der);
    put("root/usr/bin/dockerd", "baked");
    expect(run(image()).exitCode).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
