# Local x86_64 Linux VMs (`hemvm vm`)

Use the source build on Apple silicon. `hemvm vm` runs any x86_64 UEFI Linux
ISO under QEMU/TCG with its own disks and persistent OVMF variable store in
`~/.hemvm-vms/<name>` (override with `HEMVM_VM_HOME`).

## Boot any Linux ISO

```sh
bin/hemvm vm create my-vm --disk 20 --cpu 4 --memory 4 --iso ~/Downloads/linux.iso
bin/hemvm vm disk add my-vm --type sata --size 8
bin/hemvm vm disk add my-vm --type nvme --size 4
bin/hemvm vm disk add my-vm --type virtio --size 8
bin/hemvm vm disk list my-vm

# Boot the ISO (USB by default, or --media cd; add --online for outbound networking)
bin/hemvm vm boot my-vm --iso --media usb --window --ssh 22220 --online

# Or boot any ISO directly without recreating the VM
bin/hemvm vm boot my-vm --iso ~/Downloads/other.iso --media cd --window

# After installing and powering off, boot from the installed disk (no ISO)
bin/hemvm vm boot my-vm --window --ssh 22221

# Forward any guest TCP port to loopback over SSH
bin/hemvm vm key my-vm
bin/hemvm vm forward my-vm --ssh 22221 --guest-port 8080 --host-port 18080

# List or remove VMs
bin/hemvm vm list
bin/hemvm vm delete my-vm --yes
```

Firmware is discovered from `--firmware-code`/`--firmware-vars` (or
`HEMVM_OVMF_CODE`/`HEMVM_OVMF_VARS`), falling back to `bin/nas-deps` or
`bin/nas-image`.

## Example: installing a Hemlin OS x86_64 image bundle

The optional `nas/build.sh` script builds a local Hemlin OS x86_64 development
image bundle (`bin/nas-image`) with Limine, an Alpine x86_64 LTS kernel,
OpenZFS, `hemlin-nasd`, portal assets and `hemlin-install`. Do not flash this
development bundle to real hardware — its initramfs checks for the `HemVM-NAS`
VM identity.

```sh
bin/hemvm vm build --out bin/nas-image
bin/hemvm vm create hemlin-test --disk 16 --cpu 2 --memory 4 --image bin/nas-image \
  --smbios-product HemVM-NAS --system-serial HEMVM-SYSTEM
bin/hemvm vm disk add hemlin-test --type sata --size 8
bin/hemvm vm disk add hemlin-test --type sata --size 8
bin/hemvm vm disk add hemlin-test --type nvme --size 4
bin/hemvm vm boot hemlin-test --iso --media usb --window --ssh 22220
```

`hemvm vm build` runs quietly by default (printing only progress lines and
showing the log tail on failure). Pass `--verbose` for full Docker/tar/xorriso
output, or `--recipe PATH` to build with a different image script.

Log in as `root` on the serial console, run `hemlin-install plan` and
`hemlin-install` (or pick the second Limine entry), power off after
`HEMLIN_STAGED`, and boot from the installed disk:

```sh
bin/hemvm vm boot hemlin-test --window --ssh 22221
bin/hemvm vm forward hemlin-test --ssh 22221 --guest-port 8199 --host-port 18199
```

For each fresh guest, enroll the public key printed by `bin/hemvm vm key hemlin-test`
via `enroll <pubkey>` at the console, then open http://127.0.0.1:18199/.

From installed slot A, `hemlin-slot trial` tries B on the next boot. From B,
`hemlin-slot promote` makes B the default after health checks;
`hemlin-slot rollback` returns to A.

## Tests

```sh
bun test tests/vm.test.ts
bun tests/nas-install.ts
```

`tests/nas-install.ts` exercises the full USB → install → disk-only A/B boot →
ZFS mirror → rollback flow using the generic `hemvm vm` CLI and deletes its
temporary VM.
