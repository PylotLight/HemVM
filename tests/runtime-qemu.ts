// bun tests/runtime-qemu.ts /path/to/runtime
// No host forwards or external network. Only a fresh disk is writable.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { strict as assert } from "node:assert";

if (Bun.argv.length !== 3) throw Error("Expected runtime image directory");
const images = resolve(Bun.argv[2]);
const meta = readFileSync(join(images, "MANIFEST"), "utf8").trim().split("\n");
for (const field of ["arch=aarch64", "profile=runtime", "target=runtime", "product=hemlin-os", "format=ext2"]) {
  assert.deepEqual(meta.filter(line => line.startsWith(field.split("=")[0] + "=")), [field]);
}
assert.match(meta.filter(line => line.startsWith("payload=")).join("\n"), /^payload=kernel\+rootfs\+ssh\+docker\+k3s(\+thorn)?$/);
for (const name of ["Image", "rootfs.ext2"]) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(join(images, name)).stream()) hash.update(chunk);
  assert.deepEqual(meta.filter(line => line.startsWith("sha256 " + name + " ")), ["sha256 " + name + " " + hash.digest("hex")]);
}
const work = mkdtempSync(join(tmpdir(), "hemvm-runtime-"));
function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { cwd: work, env: { ...process.env, PATH: "/opt/homebrew/opt/e2fsprogs/sbin:" + process.env.PATH } });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}
try {
  const root = join(images, "rootfs.ext2");
  assert(!root.includes(","));
  for (const file of ["/usr/bin/hemlin-nasd", "/usr/share/hemlin/web", "/usr/libexec/hemlin-restore-nas"]) {
    assert(!run("debugfs", "-R", "stat " + file, root).includes("Inode:"), file);
  }
  mkdirSync(join(work, "seed"));
  writeFileSync(join(work, "seed/format"), "hemlin-host-v1\n");
  run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "client");
  writeFileSync(join(work, "seed/client.pub"), readFileSync(join(work, "client.pub")));
  run("mke2fs", "-q", "-t", "ext4", "-F", "-d", "seed", "state.ext4", "8G");
  let identity = "";
  for (const boot of [1, 2]) {
    const guest = Bun.spawn(["qemu-system-aarch64", "-machine", "virt,accel=tcg", "-cpu", "max", "-smp", "4", "-m", "4096",
      "-nodefaults", "-display", "none", "-monitor", "none", "-no-reboot", "-kernel", join(images, "Image"),
      "-append", "console=hvc0 root=/dev/vda ro rootwait panic=1 hemlin_host",
      "-device", "virtio-serial-pci", "-chardev", "stdio,id=console", "-device", "virtconsole,chardev=console",
      "-drive", "if=virtio,format=raw,readonly=on,file=" + root, "-drive", "if=virtio,format=raw,file=state.ext4",
      "-device", "virtio-rng-pci", "-nic", "user,model=virtio-net-pci,restrict=on"],
      { cwd: work, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const timer = setTimeout(() => guest.kill(), 600_000);
    let log = "", shutdown = false;
    try {
      for await (const bytes of guest.stdout) {
        const chunk = Buffer.from(bytes).toString().replaceAll("\r", "");
        log += chunk;
        process.stdout.write(chunk);
        if (!shutdown && /^HEMLIN_(BOOT_OK|WORKLOADS_FAILED)$/m.test(log)) {
          guest.stdin.write("poweroff\n");
          await guest.stdin.flush();
          shutdown = true;
        }
      }
      assert.equal(await guest.exited, 0);
      assert.match(log, /^HEMLIN_ROLE runtime$.*^HEMLIN_HOST_READY .*^HEMLIN_DOCKER_READY$.*^HEMLIN_K3S_READY$.*^HEMLIN_BOOT_OK$/ms);
      assert.doesNotMatch(log, /^HEMLIN_(PORTAL_READY|NAS_RESTORED|WORKLOADS_FAILED)/m);
      assert.match(log, /^HEMLIN_STATE_UNMOUNTED$/m);
      assert.doesNotMatch(log, /EXT4-fs \(vdb\): recovery complete/);
      const key = log.match(/^HEMLIN_HOSTKEY ssh-ed25519 (\S+)/m)?.[1];
      assert(key);
      if (boot === 2) assert.equal(key, identity);
      identity = key;
      console.log("Runtime boot " + boot + " passed");
    } finally {
      clearTimeout(timer);
      if (guest.exitCode === null) guest.kill();
      await guest.exited;
    }
  }
} finally {
  rmSync(work, { recursive: true });
}
