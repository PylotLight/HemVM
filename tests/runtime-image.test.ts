import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRuntimeImage,
  discoverCachedBootstrap,
  parseRuntimeArgs,
  sha256File,
  verifyRootfsManifest,
} from "../vm/runtime-image.ts";

test("parseRuntimeArgs validates profiles, tags and mutually exclusive flags", () => {
  expect(parseRuntimeArgs(["--help"])).toBe("help");
  const defaults = parseRuntimeArgs([]);
  expect(defaults).not.toBe("help");
  if (defaults !== "help") {
    expect(defaults.tag).toBe("hemlin-runtime:latest");
    expect(defaults.profile).toBe("minimal");
    expect(defaults.load).toBe(true);
    expect(defaults.noTzdata).toBe(false);
  }
  const tarOnly = parseRuntimeArgs([
    "build",
    "--profile", "distroless",
    "--tag", "ghcr.io/pylotlight/hemlin-runtime:0.1",
    "--output", "/tmp/out.tar",
    "--no-tzdata",
  ]);
  expect(tarOnly).not.toBe("help");
  if (tarOnly !== "help") {
    expect(tarOnly.profile).toBe("distroless");
    expect(tarOnly.tag).toBe("ghcr.io/pylotlight/hemlin-runtime:0.1");
    expect(tarOnly.load).toBe(false);
    expect(tarOnly.noTzdata).toBe(true);
  }
  expect(() => parseRuntimeArgs(["--profile", "ubuntu"])).toThrow("Invalid --profile");
  expect(() => parseRuntimeArgs(["--tag", "BAD TAG!"])).toThrow("Invalid OCI image tag");
  expect(() => parseRuntimeArgs(["--bootstrap", "/a", "--rootfs", "/b"])).toThrow("not both");
  expect(() => parseRuntimeArgs(["--tzdata", "/a", "--no-tzdata"])).toThrow("not both");
});

test("discoverCachedBootstrap finds newest cached ARM64 bootstrap and verifyRootfsManifest enforces digests", async () => {
  const home = mkdtempSync(join(tmpdir(), "hemvm-rt-unit-"));
  try {
    const oldDir = join(home, ".hemvm/.cache/v0.4.1/hemlin-os-0.4.1-aarch64-bootstrap");
    const newDir = join(home, ".hemvm/.cache/v0.4.2/hemlin-os-0.4.2-aarch64-bootstrap");
    for (const dir of [oldDir, newDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "rootfs.ext2"), "synthetic-rootfs-" + dir);
      const digest = await sha256File(join(dir, "rootfs.ext2"));
      writeFileSync(join(dir, "MANIFEST"), `sha256 rootfs.ext2 ${digest}\n`);
    }
    expect(discoverCachedBootstrap(home)).toBe(newDir);
    const verified = await verifyRootfsManifest(join(newDir, "rootfs.ext2"), join(newDir, "MANIFEST"));
    expect(verified.length).toBe(64);
    writeFileSync(join(newDir, "rootfs.ext2"), "tampered");
    await expect(
      verifyRootfsManifest(join(newDir, "rootfs.ext2"), join(newDir, "MANIFEST")),
    ).rejects.toThrow("SHA-256 mismatch");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("buildRuntimeImage builds valid minimal and distroless OCI tarballs from a Hemlin bootstrap when present", async () => {
  const cached = discoverCachedBootstrap() ??
    (existsSync("/private/tmp/hemlin-0.4.1-final.3rUFNvrq/hemlin-os-0.4.1-aarch64-bootstrap/rootfs.ext2")
      ? "/private/tmp/hemlin-0.4.1-final.3rUFNvrq/hemlin-os-0.4.1-aarch64-bootstrap"
      : undefined);
  if (!cached) return;

  const dir = mkdtempSync(join(tmpdir(), "hemvm-rt-build-"));
  try {
    const minimalTar = join(dir, "minimal.tar");
    const distrolessTar = join(dir, "distroless.tar");
    const minimal = await buildRuntimeImage({
      bootstrapDir: cached,
      tag: "hemlin-runtime:minimal-test",
      profile: "minimal",
      noTzdata: false,
      outputPath: minimalTar,
      load: false,
      checkOnly: false,
    });
    expect(minimal.manifestVerified).toBe(true);
    expect(minimal.libsExtracted).toBeGreaterThan(20);
    expect(minimal.layerBytes).toBeLessThan(30 * 1024 * 1024);

    const distroless = await buildRuntimeImage({
      bootstrapDir: cached,
      tag: "hemlin-runtime:distroless-test",
      profile: "distroless",
      noTzdata: true,
      outputPath: distrolessTar,
      load: false,
      checkOnly: false,
    });
    expect(distroless.layerBytes).toBeLessThan(minimal.layerBytes);
    const initial = await sha256File(distrolessTar);
    const options = {bootstrapDir: cached, tag: distroless.tag, profile: distroless.profile,
      outputPath: distrolessTar, load: false, checkOnly: false, noTzdata: true, cacheDir: join(dir, "cache")};
    expect((await buildRuntimeImage(options)).cacheHit).toBe(false);
    expect(await sha256File(distrolessTar)).toEqual(initial);
    expect((await buildRuntimeImage(options)).cacheHit).toBe(true);
    expect(await sha256File(distrolessTar)).toEqual(initial);

    // Inspect unpacked OCI metadata and security invariants (no setuid busybox, non-root User).
    const unpacked = join(dir, "unpacked");
    mkdirSync(unpacked);
    const untar = Bun.spawnSync(["tar", "-xf", minimalTar, "-C", unpacked]);
    expect(untar.exitCode).toBe(0);
    const manifest = JSON.parse(readFileSync(join(unpacked, "manifest.json"), "utf8"));
    expect(manifest[0].RepoTags).toEqual(["hemlin-runtime:minimal-test"]);
    const config = JSON.parse(readFileSync(join(unpacked, manifest[0].Config), "utf8"));
    expect(config.architecture).toBe("arm64");
    expect(config.os).toBe("linux");
    expect(config.config.User).toBe("65534:65534");
    expect(config.config.WorkingDir).toBe("/app");

    const listing = Bun.spawnSync(["tar", "-tvf", join(unpacked, "layer.tar")]).stdout.toString();
    expect(listing).toContain("./usr/bin/curl");
    expect(listing).toContain("./etc/ssl/certs/ca-certificates.crt");
    expect(listing).toContain("./lib/ld-linux-aarch64.so.1");
    expect(listing).toContain("./lib64 -> lib");
    expect(listing).toContain("./usr/lib64 -> lib");
    expect(listing).not.toContain("rws"); // No setuid binaries
    expect(listing).not.toContain("dropbear");

    const distroUnpacked = join(dir, "distroless-unpacked");
    mkdirSync(distroUnpacked);
    expect(Bun.spawnSync(["tar", "-xf", distrolessTar, "-C", distroUnpacked]).exitCode).toBe(0);
    const distroListing = Bun.spawnSync(["tar", "-tf", join(distroUnpacked, "layer.tar")]).stdout.toString();
    expect(distroListing).toContain("./usr/bin/curl");
    expect(distroListing).not.toContain("./bin/busybox");
    expect(distroListing).not.toContain("./bin/sh");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
