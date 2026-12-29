import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, mkdtempSync, rmSync, copyFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("M1.6 inventory is current and the owner override clears the release gate", () => {
  const root = join(import.meta.dir, "..");
  const dir = mkdtempSync(join(tmpdir(), "hemvm-rights-"));
  const run = (cwd: string, ...args: string[]) => Bun.spawnSync([join(root, "bin/hemvm-tools"), ...args], {
    cwd, env: { ...process.env, HEMVM_CHECKOUT: cwd },
  });
  try {
    const inventory = run(root, "artifact", "inventory");
    expect(inventory.exitCode, inventory.stderr.toString()).toBe(0);
    expect(inventory.stdout.toString()).toContain("decision=approved");
    // Owner override (2026-12-29): a current committed inventory clears
    // the release gate; the clone checks below prove it still fails
    // closed on dirty, edited, missing or substituted reviews.
    expect(run(root, "artifact", "check-release").exitCode).toBe(0);
    // A disposable local clone: dirty changes, edited decision, missing
    // review and same-count vendor substitutions must all fail closed.
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
                              { cwd: dir, env: { HOME: dir, PATH: process.env.PATH } });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
    };
    git("clone", "-q", "--local", root, ".");
    const path = join(dir, "release/thorn.manifest");
    writeFileSync(path, inventory.stdout.toString().replace("approved", "blocked"));
    expect(run(dir, "artifact", "inventory").stderr.toString()).toContain("uncommitted");
    git("commit", "-qm", "downgraded decision", "--", "release/thorn.manifest");
    expect(run(dir, "artifact", "inventory").stderr.toString()).toContain("stale or invalid");
    expect(run(dir, "artifact", "check-release").exitCode).not.toBe(0);
    rmSync(path);
    git("commit", "-qm", "missing review", "--", "release/thorn.manifest");
    expect(run(dir, "artifact", "check-release").exitCode).not.toBe(0);
    writeFileSync(path, inventory.stdout);
    writeFileSync(join(dir, "thorn-packages/VENDORED"), "different source\n");
    git("add", "release/thorn.manifest", "thorn-packages/VENDORED");
    git("commit", "-qm", "same file count, new registry", "--", "release/thorn.manifest", "thorn-packages/VENDORED");
    expect(run(dir, "artifact", "inventory").stderr.toString()).toContain("stale or invalid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("signed image acquisition rejects substitution before installation", () => {
  const dir = mkdtempSync(join(tmpdir(), "hemvm-"));
  const run = (...args: string[]) => Bun.spawnSync([join(import.meta.dir, "../bin/hemvm-tools"), "artifact", ...args], { cwd: dir, env: { ...process.env, HEMVM_CHECKOUT: join(import.meta.dir, "..") } });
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
    writeFileSync(join(dir, "MANIFEST"), manifest.replace("+k3s", "+k3s+thorn"));
    for (const args of [["sign", ".", "private"], ["publish", ".", "private", "bad"]]) {
      const held = run(...args);
      expect(held.exitCode).not.toBe(0);
      expect(held.stderr.toString()).toContain("M1.6");
    }
    expect(existsSync(join(dir, "MANIFEST.sig"))).toBeFalse();
    expect(existsSync(join(dir, "bad"))).toBeFalse();
    writeFileSync(join(dir, "MANIFEST"), manifest);
    expect(run("publish", ".", "private", "release").exitCode).toBe(0);
    expect(existsSync(join(dir, "release/private"))).toBeFalse();
    expect(run("acquire", "http://invalid", "public", "runtime", "1", "unsafe").exitCode).not.toBe(0);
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

test("schema=2 bootstrap images sign, publish and acquire while rejecting malformed headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "hemvm-v2-"));
  const run = (...args: string[]) => Bun.spawnSync([join(import.meta.dir, "../bin/hemvm-tools"), "artifact", ...args],
    { cwd: dir, env: { ...process.env, HEMVM_CHECKOUT: join(import.meta.dir, "..") } });
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(join(dir, "private"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(join(dir, "public"), publicKey.export({ type: "spki", format: "pem" }));
    const hash = new Bun.CryptoHasher("sha256").update("bootstrap-fixture").digest("hex");
    const manifest = "schema=2\nproduct=hemlin-os\narch=aarch64\nplatform=virt\nformat=ext2\n" +
      "target=bootstrap\nprofile=bootstrap\npayload=kernel+rootfs+ssh+thorn-import\nbase_abi=1\n" +
      `version=0.3.0\nsource=${"a".repeat(40)}\nblood=0.0.26\nkernel=7.3.11\n` +
      `sha256 Image ${hash}\nsha256 rootfs.ext2 ${hash}\n`;
    for (const file of ["Image", "rootfs.ext2"]) writeFileSync(join(dir, file), "bootstrap-fixture");
    for (const bad of [
      manifest.replace("schema=2", "schema=1"),
      manifest.replace("platform=virt", "platform=sbc"),
      manifest.replace("base_abi=1", "base_abi=2"),
      manifest.replace("thorn-import", "thorn"),
    ]) {
      writeFileSync(join(dir, "MANIFEST"), bad);
      expect(run("publish", ".", "private", "bad").exitCode).not.toBe(0);
      expect(existsSync(join(dir, "bad"))).toBeFalse();
    }
    writeFileSync(join(dir, "MANIFEST"), manifest);
    expect(run("publish", ".", "private", "release").exitCode).toBe(0);
    expect(run("acquire", "release", "public", "bootstrap", "0.3.0", "verified").exitCode).toBe(0);
    expect(run("acquire", "release", "public", "runtime", "0.3.0", "wrong-profile").exitCode).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offline migration keeps the original ext4 disk and the data inode", () => {
  const dir = mkdtempSync(join(tmpdir(), "hemvm-state-"));
  try {
    const native = join(dir, ".ferritin-vm/native");
    const tree = join(dir, "tree");
    mkdirSync(native, {recursive: true});
    for (const sub of ["lib/ferritin/disks", "lib/ferritin/exports", "lib/rancher/k3s"])
      mkdirSync(join(tree, sub), {recursive: true});
    writeFileSync(join(tree, "format"), "ferritin-host-v1\n");
    writeFileSync(join(tree, "lib/ferritin/state.json"), '"/var/lib/ferritin/disks"\n');
    writeFileSync(join(tree, "lib/ferritin/disks/demo"), "precious");
    writeFileSync(join(tree, "lib/ferritin/exports/ferritin.conf"), "ferritin\n");
    writeFileSync(join(dir, "docker"), "#!/bin/sh\nexit 0\n", {mode: 0o700});
    const env = {HOME: dir, PATH: dir + ":/opt/homebrew/opt/e2fsprogs/sbin:/usr/local/opt/e2fsprogs/sbin:/usr/sbin:/usr/bin:/bin"};
    const command = (...argv: string[]) => {
      const result = Bun.spawnSync(argv, {env, cwd: join(import.meta.dir, "..")});
      expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    command("mke2fs", "-q", "-t", "ext4", "-d", tree, join(native, "state.ext4"), "16M");
    const disk = join(dir, ".hemlin-vm/native/state.ext4");
    command("bin/hemvm-tools", "migrate");
    expect(command("debugfs", "-R", "cat /lib/hemlin/disks/demo", disk)).toBe("precious");
    expect(command("debugfs", "-R", "cat /lib/hemlin/exports/hemlin.conf", disk)).toBe("hemlin");
    expect(command("debugfs", "-R", "cat /lib/hemlin/state.json", disk)).toBe('"/var/lib/hemlin/disks"');
    expect(command("debugfs", "-R", "cat /format", disk)).toBe("hemlin-host-v1");
    expect(command("debugfs", "-R", "cat /lib/ferritin/disks/demo", disk + ".pre-hemlin")).toBe("precious");
    command("bin/hemvm-tools", "migrate");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cutover preserves binary archives and publishes only complete backups", () => {
  const dir = mkdtempSync(join(tmpdir(), "hemvm-backup-"));
  try {
    for (const sub of ["bin", "nasd"]) mkdirSync(join(dir, sub));
    writeFileSync(join(dir, "nasd/main.blood"), "");
    const mock = (name: string, body: string) =>
      writeFileSync(join(dir, "bin", name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o700 });
    mock("hemvm", '[[ "$*" == "cluster connect" ]]');
    mock("kubectl", '[[ $fail != cluster ]] && echo "{}"');
    mock("limactl", `case "$*" in
      *"docker info"*) echo hemlin ;;
      *"ss -Htn"*) [[ $fail != sessions ]] ;;
      *"tar cf"*) [[ $fail != nas ]] && cat "$HOME/data" ;;
      *) exit 90 ;;
    esac`);
    mock("docker", `case "$3" in
      ps) [[ $fail != ps ]] ;;
      images) printf "demo:latest\\t123\\t2MB\\n" ;;
      save) [[ $4 == --output && $6 == demo:latest ]]; cat "$HOME/data" > "$5" ;;
      volume) if [[ $4 == ls ]]; then echo demo; fi ;;
      run) cat "$HOME/data" ;;
      *) exit 91 ;;
    esac`);
    const data = Buffer.from([0, 255, 1, 128, 10, 0, 42]);
    writeFileSync(join(dir, "data"), data);
    for (const fail of ["ps", "sessions", "nas", "cluster", "none"]) {
      const backup = join(dir, fail);
      const result = Bun.spawnSync([join(import.meta.dir, "../bin/hemvm-tools"), "cutover", "backup"], {
        cwd: dir, env: { PATH: dir + "/bin:/usr/bin:/bin", HOME: dir, HEMVM_CUTOVER_BACKUP: backup, fail },
      });
      if (fail !== "none") {
        expect(result.exitCode).not.toBe(0);
        expect(existsSync(join(backup, "MANIFEST"))).toBeFalse();
        continue;
      }
      expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
      for (const name of ["images/all.tar", "volumes/demo.tar", "nas/nas.tar"])
        expect(readFileSync(join(backup, name))).toEqual(data);
      expect(Bun.spawnSync(["shasum", "-a", "256", "-c", "MANIFEST"], {cwd: backup}).exitCode).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
