// Hemlin OS x86_64 VM integration test using the generic `hemvm vm` CLI.
import { session, temporary, type Console } from "../../hemlin/tests/vm-fixture";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { openSync, readSync, closeSync } from "node:fs";

const cli = "bin/hemvm";
const token = randomUUID();
const image = process.argv[2] || "bin/nas-image";
await temporary(async home => {
  const env = { ...process.env, HEMVM_VM_HOME: home };
  function run(...args: string[]) {
    console.log(execFileSync(cli, ["vm", ...args], { env, encoding: "utf8" }).trim());
  }
  run("create", "test", "--disk", "4", "--image", image,
    "--smbios-product", "HemVM-NAS", "--system-serial", "HEMVM-SYSTEM");
  run("disk", "add", "test", "--type", "sata", "--size", "2");
  run("disk", "add", "test", "--type", "sata", "--size", "2");
  run("disk", "add", "test", "--type", "nvme", "--size", "2");
  run("disk", "list", "test");
  async function check(vm: Console, cmd: string) {
    await vm.send(`(set -e; ${cmd}) && echo TEST_OK || echo TEST_FAILED`);
    const match = await vm.expect(/^(?:# )?TEST_(OK|FAILED)$/m, 240);
    assert.equal(match[1], "OK", cmd);
  }
  async function boot(slot: string, action: (vm: Console) => Promise<void>) {
    const live = slot === "live";
    const bootArgs = ["boot", "test", ...(live ? ["--iso", "--media", "usb"] : [])];
    await session(["env", "HEMVM_VM_HOME=" + home, cli, "vm", ...bootArgs], async vm => {
      await vm.expect(new RegExp(live ? "^HEMVM_NAS_BOOT live" : "^HEMLIN_INSTALLED_ROOT " + slot, "m"), 180);
      await vm.expect(/^HEMLIN_PORTAL_READY /m, 100);
      await vm.expect(/hemlin login:/);
      await vm.send("root"); await vm.expect(/^# /m, 15);
      await vm.send("stty -echo"); await vm.expect(/^# /m, 10);
      await check(vm, "test \"$(uname -m)\" = x86_64; test -b /dev/nvme0n1; test -e /dev/zfs; wget -qO- http://127.0.0.1:8199/ | grep -q /portal/assets/");
      console.log("Boot and portal passed:", slot);
      await action(vm);
      await vm.send("sync && poweroff");
      await vm.finish(70);
    });
  }
  await boot("live", async vm => {
    await vm.send("hemlin-install");
    await vm.expect(/partition this virtual SSD:/, 120);
    await vm.send("cancel");
    await vm.expect(/Refusing install: cancelled/m);
    await vm.expect(/^# /m, 15);
    await check(vm, "test ! -b /dev/vda1");
    await vm.send("hemlin-install");
    await vm.expect(/partition this virtual SSD:/, 120);
    await vm.send("INSTALL HEMVM-SYSTEM");
    await vm.expect(/^HEMLIN_STAGED/m, 360);
    await check(vm, "test -b /dev/vda4; if hemlin-install plan; then exit 1; fi");
  });
  for (const file of ["sata-1", "sata-2", "nvme-1"]) {
    const fd = openSync(join(home, "test", file + ".raw"), "r");
    try {
      const buf = Buffer.alloc(1024 * 1024);
      for (const start of [0, 2 * 1024 ** 3 - buf.length]) {
        assert.equal(readSync(fd, buf, 0, buf.length, start), buf.length);
        assert(!buf.some(n => n !== 0), file);
      }
    } finally { closeSync(fd); }
  }
  const z = "/usr/local/bin/zpool";
  await boot("A", async vm => {
    await check(vm, `echo ${token} >/var/lib/probe; ${z} create -m /var/lib/lab lab mirror /dev/sda /dev/sdb; echo ${token} >/var/lib/lab/probe; ${z} status lab; ${z} export lab; hemlin-slot trial`);
  });
  await boot("B", async vm => {
    await check(vm, `grep -qx ${token} /var/lib/probe; ${z} import -d /dev lab; grep -qx ${token} /var/lib/lab/probe; ${z} export lab; hemlin-slot promote`);
  });
  await boot("B", vm => check(vm, "hemlin-slot rollback"));
  await boot("A", vm => check(vm, `grep -qx ${token} /var/lib/probe`));
  run("delete", "test", "--yes");
  console.log("PASS: USB, installation, disk-only A/B boots, ZFS mirror, rollback");
});
