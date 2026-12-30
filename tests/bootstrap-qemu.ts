// bun tests/bootstrap-qemu.ts runtime|reference IMAGES SEED DER MANIFEST_SHA256 GENERATION_SHA256
// Use the same independent pins as native enroll-bootstrap. Keep both boots
// offline and change the DHCP range while retaining the enrolled state disk.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = Bun.argv.slice(2);
const clone = args[0] === "--clone";
if (clone) args.shift();
const clusters = args[0] === "--cluster";
if (clusters) args.shift();
const [preset, , , , , generation] = args;
assert(args.length === 6 && ["runtime", "reference"].includes(preset), "Expected preset, images, seed, trusted DER and two pins");
const cli = process.env.HEMVM_TEST_CLI || join(import.meta.dir, "../bin/hemvm");
const home = mkdtempSync(join(tmpdir(), "hemvm-dhcp-"));
const source = join(home, ".hemlin-vm", "source");

async function boot(work: string, seed: boolean, subnet: string, mode = "") {
  const device = readFileSync(join(work, "device"), "utf8").trim();
  const ip = subnet + ".15";
  const cmdline = "console=hvc0 root=/dev/vda rootwait ro panic=1 hemlin_host" +
    ` hemlin_device=${device} hemlin_generation=${generation} hemlin_preset=${preset}` +
    (seed ? " hemlin_seed=1" : "") + (mode ? " hemlin_cluster=" + mode : "");
  const guest = Bun.spawn(["qemu-system-aarch64", "-machine", "virt,accel=tcg", "-cpu", "max",
    "-smp", "4", "-m", "4096", "-nodefaults", "-display", "none", "-monitor", "none", "-no-reboot",
    "-kernel", "Image", "-append", cmdline, "-device", "virtio-serial-pci", "-chardev", "stdio,id=console",
    "-device", "virtconsole,chardev=console", "-drive", "if=virtio,format=raw,readonly=on,file=rootfs.ext2",
    "-drive", "if=virtio,format=raw,file=state.ext4",
    ...(seed ? ["-drive", "if=virtio,format=raw,readonly=on,file=seed.ext4"] : []),
    "-device", "virtio-rng-pci", "-nic", `user,model=virtio-net-pci,restrict=on,net=${subnet}.0/24,dhcpstart=${ip}`],
    { cwd: work, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const timeout = setTimeout(() => guest.kill(), 900_000);
  let log = "", stopping = false;
  try {
    for await (const bytes of guest.stdout) {
      const chunk = Buffer.from(bytes).toString().replaceAll("\r", "");
      process.stdout.write(chunk);
      log += chunk;
      if (!stopping && /^HEMLIN_(BOOT_OK|WORKLOADS_FAILED)\n/m.test(log)) {
        stopping = true;
        guest.stdin.write("poweroff\n");
        await guest.stdin.flush();
      }
    }
    assert.equal(await guest.exited, 0);
    const lines = log.split("\n");
    assert.deepEqual(lines.filter(line => line.startsWith("HEMLIN_HOST_READY ")), ["HEMLIN_HOST_READY " + ip]);
    assert(log.includes("lease of " + ip + " obtained"));
    assert.equal(lines.includes("HEMLIN_PORTAL_READY"), preset === "reference");
    assert.doesNotMatch(log, /HEMLIN_WORKLOADS_FAILED|EXT4-fs \(vdb\): recovery complete/);
    let previous = -1;
    const kube = mode !== "off" && mode !== "delete";
    assert.equal(lines.includes("HEMLIN_K3S_READY"), kube);
    for (const marker of ["HEMLIN_DOCKER_READY", ...(mode ? ["HEMLIN_CLUSTER_MODE " + mode] : []),
      ...(kube ? ["HEMLIN_K3S_READY"] : []), `HEMLIN_GENERATION ${generation} ${preset}`,
      "HEMLIN_BOOT_OK", "HEMLIN_STATE_UNMOUNTED"]) {
      const index = lines.indexOf(marker);
      assert(index > previous, "Missing or out of order: " + marker);
      previous = index;
    }
    const key = log.match(/^HEMLIN_HOSTKEY ssh-ed25519 (\S+)$/m)?.[1];
    assert(key, "Missing SSH host identity");
    return key;
  } finally {
    clearTimeout(timeout);
    if (guest.exitCode === null) guest.kill();
    await guest.exited;
  }
}

try {
  const result = Bun.spawnSync([cli, "native", "enroll-bootstrap", ...args, "--instance", source],
    { env: { ...process.env, HOME: home }, stdout: "inherit", stderr: "inherit" });
  assert.equal(result.exitCode, 0);
  const first = await boot(source, true, "10.0.2");
  unlinkSync(join(source, "seed.ext4"));
  if (clone) {
    const copy = join(home, ".hemlin-vm", "copy");
    const debugfs = Bun.which("debugfs") || "/opt/homebrew/opt/e2fsprogs/sbin/debugfs";
    function inspect(dir: string, command: string, write = false) {
      const result = Bun.spawnSync([debugfs, ...(write ? ["-w"] : []), "-R", command, "state.ext4"], { cwd: dir });
      assert.equal(result.exitCode, 0);
      return result.stdout.toString().trim();
    }
    inspect(source, "write device /lib/clone-proof", true);
    const proof = readFileSync(join(source, "device"), "utf8").trim();
    assert.equal(inspect(source, "cat /lib/clone-proof"), proof);
    const result = Bun.spawnSync([cli, "-p", "source", "clone", "copy"], { env: { ...process.env, HOME: home } });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.notEqual(readFileSync(join(copy, "device"), "utf8").trim(), proof);
    assert.equal(readFileSync(join(copy, "clone-pending"), "utf8"), "reset\n");
    assert.notEqual(await boot(copy, false, "10.0.4", "reset"), first);
    assert.equal(inspect(copy, "cat /lib/clone-proof"), proof);
    for (const file of ["/lib/machine-id", "/lib/docker/engine-id", "/lib/rancher/k3s/server/tls/server-ca.crt"]) {
      const original = inspect(source, "cat " + file);
      const cloned = inspect(copy, "cat " + file);
      assert(original && cloned && original !== cloned, "Expected fresh " + file);
    }
    console.log("Clone retained guest data and regenerated identities");
  }
  assert.equal(await boot(source, false, "10.0.3"), first, "SSH identity changed on reboot");
  console.log(preset + " passed seedless restart with a different DHCP lease");
  if (clusters) {
    for (const mode of ["off", "reset", "delete", ""]) {
      assert.equal(await boot(source, false, "10.0.3", mode), first);
      console.log("Cluster boot passed", mode || "recreate");
    }
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
