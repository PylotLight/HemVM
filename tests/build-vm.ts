// bun tests/build-vm.ts PATH_TO_HEMLIN_0.4.1_BOOTSTRAP
// Offline experiment. Only the fixed packaging job below is trusted to run.
import { strict as assert } from "node:assert";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

assert(Bun.argv.length === 3, "Expected the Hemlin 0.4.1 bootstrap directory");
const images = realpathSync(Bun.argv[2]);
const root = join(import.meta.dir, "..");
const source = "docs/lovablood.html";
const input = await Bun.file(join(root, source)).bytes();
assert(input.length > 0 && input.length <= 32768);
const digest = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
// Historical pins from HemVM 8ddfc8d. The normal CLI release pin stays unchanged.
const manifest = await Bun.file(join(images, "MANIFEST")).bytes();
assert.equal(digest(manifest), "3b949f78deed050acd7fe5651092b02888293554c7c4e06c06c19448c3c631aa");
for (const name of ["Image", "rootfs.ext2"]) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(join(images, name)).stream()) hash.update(chunk);
  assert(Buffer.from(manifest).toString().split("\n").includes(`sha256 ${name} ${hash.digest("hex")}`));
}
console.log("Verified Hemlin 0.4.1 kernel and root against pinned manifest");
console.log("Input", source, input.length, "bytes", digest(input));

// The guest receives only an archive of the deck. No host shares or state disk.
const job = `
set -e
mount -t proc proc /proc
mount -t sysfs sys /sys
mount -t tmpfs -o size=16m,mode=1777,nodev,nosuid,noexec tmpfs /tmp
test "$(cat /sys/block/vda/ro)" = 1
test "$(cat /sys/block/vdb/ro)" = 1
test ! -e /sys/block/vdc
test -z "$(awk 'NR>1' /proc/net/route)"
echo "VM kernel=$(uname -r) ro-disks=2 ipv4-routes=0"
tar -xOf /dev/vdb docs/lovablood.html > /tmp/input
chmod 444 /tmp/input
su -s /bin/sh nobody -c 'exec setpriv --nnp sh -es' <<'BUILD'
cd /tmp
test "$(id -u)" = 65534
test ! -e scratch
echo "JOB uid=$(id -u) fresh-scratch=yes"
echo transient > scratch
test -s scratch
if unshare -Urn true 2>/dev/null; then echo "USERNET available"; else echo "USERNET unavailable"; fi
gzip -9 -c < input > site.gz
echo "ARTIFACT"
base64 site.gz
echo "END"
BUILD
echo "DONE"
poweroff -f
`;

async function run(archive: string, index: number) {
  console.log(`Boot ${index} | 1 vCPU | 256 MiB | QEMU TCG | no NIC`);
  const start = performance.now();
  const vm = Bun.spawn(["qemu-system-aarch64", "-machine", "virt,accel=tcg", "-cpu", "max",
    "-smp", "1", "-m", "256", "-nodefaults", "-display", "none", "-monitor", "none",
    "-no-reboot", "-kernel", "Image", "-append", "console=hvc0 root=/dev/vda rootwait ro panic=1 quiet init=/bin/sh",
    "-device", "virtio-serial-pci", "-chardev", "stdio,id=serial", "-device", "virtconsole,chardev=serial",
    "-drive", "if=virtio,format=raw,readonly=on,file=rootfs.ext2", "-drive",
    "if=virtio,format=raw,readonly=on,file=" + archive, "-nic", "none"],
    { cwd: images, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const timer = setTimeout(() => vm.kill(), 30000);
  try {
    let log = "", sent = false;
    for await (const bytes of vm.stdout) {
      log += Buffer.from(bytes).toString().replaceAll("\r", "");
      assert(log.length <= 65536, "Serial output exceeded 64 KiB");
      if (!sent && log.includes("# ")) {
        sent = true;
        vm.stdin.write("stty -echo; PS1=''; PS2=''; echo\n" + job);
        await vm.stdin.flush();
      }
    }
    assert.equal(await vm.exited, 0, log.slice(-600));
    const elapsed = Math.round(performance.now() - start);
    const result = log.match(/^VM kernel=7\.3\.11 ro-disks=2 ipv4-routes=0\nJOB uid=65534 fresh-scratch=yes\nUSERNET (available|unavailable)\nARTIFACT\n([A-Za-z0-9+/=\n]+)\nEND\nDONE$/m);
    assert(result, log.split("ARTIFACT\n").at(-2)?.slice(-600) ?? log.slice(-600));
    console.log(result[0].split("\n").slice(0, 3).join("\n"));
    const payload = Buffer.from(result[2], "base64");
    const decoded = gunzipSync(payload, { maxOutputLength: input.length });
    assert(decoded.equals(Buffer.from(input)), "Guest output differs from the source");
    console.log(`Verified ${payload.length} gzip bytes | boot to exit ${elapsed} ms`);
    return digest(payload);
  } finally {
    clearTimeout(timer);
    if (vm.exitCode === null && vm.signalCode === null) vm.kill();
    await vm.exited;
  }
}

const dir = mkdtempSync(join(tmpdir(), "hemvm-build-"));
try {
  const archive = join(dir, "input.tar");
  assert(!archive.includes(","));
  const tar = Bun.spawnSync(["tar", "-cf", archive, source], { cwd: root,
    env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" } });
  assert.equal(tar.exitCode, 0, tar.stderr.toString());
  const a = await run(archive, 1);
  const b = await run(archive, 2);
  assert.equal(a, b);
  console.log("PASS  Two fresh guests returned identical gzip artifacts", a);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
