import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isQemuUserNetIp, machine, parseGuestPortalIp, parseOciRef, sparse, verifySha256Sums, vmRoot } from "../vm/iso-vm";
import { homedir } from "node:os";

test("generic VM boot handles arbitrary ISO, usb/cd, disk-only, smbios and guards", () => {
  const dir = mkdtempSync(join(tmpdir(), "vm,"));
  try {
    const iso = join(dir, "linux.iso");
    for (const f of ["OVMF_CODE_4M.fd", "vars.fd", "linux.iso"])
      writeFileSync(join(dir, f), "", { flag: "wx" });
    for (const f of ["system.raw", "sata-1.raw", "sata-2.raw", "nvme-1.raw", "virtio-1.raw"])
      sparse(join(dir, f), "2");

    // Generic VM defaults have no Hemlin/NAS SMBIOS or hardcoded serial.
    const generic = machine(dir, { isoPath: iso, media: "usb", sshPort: 22222 }).join(" ");
    expect(generic).not.toContain("HemVM-NAS");
    expect(generic).not.toContain("HEMVM-SYSTEM");
    expect(generic).toContain("vm,,");
    expect(generic).toContain("usb-storage,drive=bootiso,bootindex=1");
    expect(generic).toContain("ide-hd,bus=ide.2");
    expect(generic).toContain("nvme,drive=nvme-1");
    expect(generic).toContain("virtio-blk-pci,drive=virtio-1");
    expect(generic).toContain("restrict=on,hostfwd=tcp:127.0.0.1:22222-:22");
    expect(generic).toContain("vars.fd");

    // Optical + online mode.
    const cd = machine(dir, { isoPath: iso, media: "cd", online: true }).join(" ");
    expect(cd).toContain("media=cdrom");
    expect(cd).toContain("ide-cd,bus=ide.0,drive=bootiso,bootindex=1");
    expect(cd).toContain("restrict=off");

    // Headless boot with portal + SSH forwarding logs serial and exposes both hostfwds.
    const portal = machine(dir, { isoPath: iso, sshPort: 22222, portalPort: 18199, online: true, serialLog: true });
    expect(portal.join(" ")).toContain("-display none");
    expect(portal.join(" ")).toContain("hostfwd=tcp:127.0.0.1:22222-:22,hostfwd=tcp:127.0.0.1:18199-:8199");
    expect(portal.join(" ")).toContain("serial.log");
    expect(portal.join(" ")).not.toContain("-serial stdio");

    // Windowed boot sets a clear title, Cocoa zoom-to-fit, and logs serial to disk.
    const windowed = machine(dir, { isoPath: iso, window: true, name: "hemlinNas" });
    expect(windowed.join(" ")).toContain("-display cocoa,zoom-to-fit=on");
    expect(windowed.join(" ")).toContain("-name HemVM (hemlinNas)");
    expect(windowed.join(" ")).toContain("serial.log");
    expect(windowed.join(" ")).not.toContain("-serial stdio");

    // Installed disk boot omits the ISO and promotes the OS disk to bootindex=1.
    const disk = machine(dir, {}).join(" ");
    expect(disk).toContain("drive=os,bootindex=1");
    expect(disk).not.toMatch(/bootiso|linux\.iso|hostfwd/);

    // Explicit config supplies optional SMBIOS / serial (e.g. for Hemlin bundles).
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      cpus: 4, memoryGiB: 6, smbiosProduct: "Custom-Board", systemSerial: "SYS-001",
    }));
    const custom = machine(dir, {}).join(" ");
    expect(custom).toContain("-smp 4 -m 6144");
    expect(custom).toContain("product=Custom-Board");
    expect(custom).toContain("serial=SYS-001,bootindex=1");

    // Read-only firmware fallback omits vars.fd when persistentVars is false.
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      cpus: 2, memoryGiB: 4, persistentVars: false,
    }));
    const roFw = machine(dir, { isoPath: iso }).join(" ");
    expect(roFw).toContain("OVMF_CODE_4M.fd");
    expect(roFw).not.toContain("vars.fd");

    // Guards.
    expect(() => machine(dir, { sshPort: 0 })).toThrow();
    expect(() => sparse(join(dir, "system.raw"), "4")).toThrow();
    expect(() => sparse(join(dir, "small.raw"), "1")).toThrow();
    symlinkSync("system.raw", join(dir, "sata-3.raw"));
    expect(() => machine(dir, {})).toThrow();
    writeFileSync(join(dir, "system.raw"), "changed");
    expect(() => machine(dir, {})).toThrow(/resized/);
  } finally { rmSync(dir, { recursive: true }); }
});

test("parseOciRef, vmRoot and verifySha256Sums handle GHCR refs cleanly", async () => {
  expect(parseOciRef("ghcr.io/pylotlight/hemlin-os-x86_64-installer")).toEqual({
    registry: "ghcr.io",
    repository: "pylotlight/hemlin-os-x86_64-installer",
    tag: "latest",
    canonical: "ghcr.io/pylotlight/hemlin-os-x86_64-installer:latest",
  });
  expect(parseOciRef("GHCR.IO/PylotLight/hemlin-os-x86_64-installer:0.4.1").canonical)
    .toBe("ghcr.io/pylotlight/hemlin-os-x86_64-installer:0.4.1");
  expect(() => parseOciRef("not-a-ref")).toThrow();
  expect(() => parseOciRef("ghcr.io/../bad:latest")).toThrow();

  const saved = process.env.HEMVM_VM_HOME;
  delete process.env.HEMVM_VM_HOME;
  expect(vmRoot()).toBe(join(homedir(), ".hemvm"));
  if (saved !== undefined) process.env.HEMVM_VM_HOME = saved;

  const dir = mkdtempSync(join(tmpdir(), "sums-"));
  try {
    const content = "hello iso\n";
    writeFileSync(join(dir, "test.iso"), content);
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(content);
    const digest = hasher.digest("hex");
    writeFileSync(join(dir, "SHA256SUMS"), `${digest}  test.iso\n`);
    await verifySha256Sums(dir);
    writeFileSync(join(dir, "test.iso"), "tampered\n");
    await expect(verifySha256Sums(dir)).rejects.toThrow(/Digest mismatch/);
  } finally { rmSync(dir, { recursive: true }); }
});

test("guest portal IP is parsed from the serial Portal line, falling back to the DHCP lease", () => {
  expect(parseGuestPortalIp("Portal: http://10.0.2.15:8199/\n")).toBe("10.0.2.15");
  expect(parseGuestPortalIp("udhcpc: lease of 192.168.1.50 obtained\n")).toBe("192.168.1.50");
  // Last Portal line wins if the lease changed.
  expect(parseGuestPortalIp("Portal: http://10.0.2.15:8199/\nPortal: http://10.0.2.16:8199/\n")).toBe("10.0.2.16");
  expect(parseGuestPortalIp("still booting...\n")).toBeNull();
  // QEMU user-net NAT addresses are host-only; real LAN addresses (bridged
  // or bare-metal/USB boot) are reachable from other devices.
  expect(isQemuUserNetIp("10.0.2.15")).toBe(true);
  expect(isQemuUserNetIp("10.0.3.15")).toBe(false);
  expect(isQemuUserNetIp("192.168.1.50")).toBe(false);
});
