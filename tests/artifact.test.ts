import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, copyFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("signed image acquisition rejects substitution before installation", () => {
  const dir = mkdtempSync(join(tmpdir(), "hemvm-"));
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/artifact.ts"), ...args], { cwd: dir });
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(join(dir, "private"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(join(dir, "public"), publicKey.export({ type: "spki", format: "pem" }));
    const hash = new Bun.CryptoHasher("sha256").update("fixture").digest("hex");
    const manifest = "product=hemlin-os\narch=aarch64\nformat=ext2\nprofile=runtime\nversion=1\ntarget=runtime\npayload=kernel+rootfs+ssh+docker+k3s\n" +
      `sha256 Image ${hash}\nsha256 rootfs.ext2 ${hash}\n`;
    writeFileSync(join(dir, "MANIFEST"), manifest);
    for (const file of ["Image", "rootfs.ext2"]) writeFileSync(join(dir, file), "fixture");
    writeFileSync(join(dir, "MANIFEST"), manifest.replace("target=runtime", "target=nas-full"));
    expect(run("publish", ".", "private", "bad").stderr.toString()).toContain("Unexpected target or payload");
    expect(existsSync(join(dir, "bad"))).toBeFalse();
    writeFileSync(join(dir, "MANIFEST"), manifest);
    expect(run("publish", ".", "private", "release").exitCode).toBe(0);
    expect(existsSync(join(dir, "release/private"))).toBeFalse();
    expect(run("acquire", "release", "public", "runtime", "1", "verified").exitCode).toBe(0);
    expect(run("sign", ".", "private").exitCode).toBe(0);
    const acquire = (version = "1") => run("acquire", ".", "public", "runtime", version, "installed");
    expect(acquire("2").stderr.toString()).toContain("Unexpected image identity");
    writeFileSync(join(dir, "MANIFEST"), manifest + "\n");
    expect(acquire().stderr.toString()).toContain("Invalid signature");
    writeFileSync(join(dir, "MANIFEST"), manifest);
    writeFileSync(join(dir, "Image"), "changed");
    expect(acquire().stderr.toString()).toContain("Digest mismatch");
    expect(existsSync(join(dir, "installed"))).toBeFalse();
    copyFileSync(join(dir, "rootfs.ext2"), join(dir, "Image"));
    expect(acquire().exitCode).toBe(0);
    expect(acquire().stderr.toString()).toContain("Destination already exists");
  } finally {
    rmSync(dir, { recursive: true });
  }
});
