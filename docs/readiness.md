# HemVM and Hemlin readiness

See the [31 December follow-up](next-stages.md) for the current AMD64
installer, Thorn coverage and measured seed sizes. The hardware write
restrictions below describe older builds. The newer Hemlin installer can
write to a confirmed blank physical disk.

Review date 2026-12-30. This covers the local work on top of HemVM
`3eb8e51` and Hemlin `c1fe8a0`. The [Hemlin delivery checklist](https://github.com/PylotLight/hemlin/blob/main/docs/delivery-checklist.md)
is the task tracker. Its local copy has 11 open media and installation
items (C) and 25 open NAS items (D). Several completed A and B items
cover source or fixtures with release and hardware tests still pending.

**Use HemVM for local development now. Keep the existing NAS bootable.**
The next milestone is a repeatable x86 VM test that starts at the live
ISO, reaches the portal from the Mac, installs to a blank virtual disk,
boots with the ISO removed and recovers from a failed update.

## Choose the test by what it needs to prove

| Goal | Environment | What remains outside the test |
| --- | --- | --- |
| Try NAS onboarding, Docker and k3s together | ARM64 Apple Virtualization (VZ), fresh `reference` profile | x86 kernel, physical storage and firmware |
| Build and schedule AMD64 applications | Rosetta inside the ARM64 guest, Docker and k3s | The node still advertises `arm64`. An AMD64 node selector will exclude it. |
| Test the actual AMD64 live OS, installer and UEFI | QEMU x86_64 with TCG and OVMF on the Mac, or an x86 Linux runner with KVM | Real controller, NIC, firmware and power behaviour |
| Test workloads against a NAS | Run the NAS VM beside the local cluster. Give test clients a private route to disposable shares. | Mac loopback belongs to the Mac. Pods need their own reachable endpoint. |
| Approve hardware | Read-only USB trial, then a separately approved spare-system-disk install | Production data and workload migration require a restore and rollback drill. |

Rosetta translates Linux user programs inside the ARM64 guest. It cannot
boot an AMD64 kernel or exercise x86 UEFI. Running the ISO inside a pod
would still require a full-system emulator on this Mac. Run QEMU alongside
VZ so the NAS can reboot independently while k3s clients keep running.

### Try the portal and translated workloads today

The installed Homebrew CLI and this checkout's binary both reported 0.5.6
at review time. The installed binary requests Hemlin 0.4.0. The local
[release pins](../cli/managed.blood) and rebuilt binary request
[0.4.1](https://github.com/PylotLight/hemlin/releases/tag/v0.4.1), the
release with the Rosetta fix. Use the matching local CLI and launcher
from the checkout root and choose an unused profile name.

```sh
bin/hemvm -p nas-lab start -k --preset reference --no-activate
bin/hemvm -p nas-lab doctor
HEMVM_INSTANCE=nas-lab blood run tools -- ci --strict k3s
```

Open the printed portal URL, normally `http://127.0.0.1:48199/`, and
check `/api/health`, login and the inventory. The managed path tunnels
to guest loopback over SSH. The [architecture test](../tools/k3s_tests.blood)
needs Docker CLI, kubectl, curl and BusyBox image access. Require an actual
pass for both Docker builds, scheduled pods and service responses. The
recorded A05 run used `runtime`. Running it alongside the portal on
`reference` is an additional check. Stop with `bin/hemvm -p nas-lab stop`.
The disk persists. Use synthetic data throughout.

## What the native replacement covers

**Mac runtime.** Blood manages profiles, signed enrollment, lifecycle,
contexts and forwarding. The [Objective-C launcher](../vm/hemvm-vm.m)
boots an ARM64 Linux kernel directly through VZ. This flow needs neither
Colima nor Lima. Hemlin also has a Docker-based ARM64 bootstrap build.
Some [x86 build and artifact transport](https://github.com/PylotLight/hemlin/blob/main/tools/build.blood)
and [CI stages](../tools/ci.blood) still call `limactl`. Move required
jobs to native HemVM or Linux runners and prove clean builds and tests
with both legacy tools absent. Retire or label the other jobs.

**Daily compatibility.** Before retiring a working setup, test its actual
Compose projects, published Docker ports, host DNS/VPN access, file
watching, permissions, volume restore and sleep/wake. The managed socket,
TCP ServiceLB forwards, [Docker IPv4 TCP forwarding](lovablood.md) in the
source build and one opt-in project mount cover narrower cases.
Keep unsupported networking and mount behaviour explicit.

**OS and language.** Hemlin is a custom Buildroot Linux system. Signed
Thorn generations supply services on a persistent state disk. Blood covers
the CLI, boot logic and parts of the management plane. The launcher, Go
importer, shell init, C host interfaces and Linux services remain separate.
Decide whether moving any of these to Blood has value independently of
shipping a working NAS.

**Cross-architecture updates.** The guest [lock verifier](https://github.com/PylotLight/hemlin/blob/main/os/thorn/lock.go)
and [catalog](https://github.com/PylotLight/hemlin/blob/main/os/thorn/catalog.go)
are ARM64-specific. For dynamic AMD64 services, build signed x86 packages
and validate platform, ABI, loader and dependencies for that target.
Reject cross-target packages. Test HTTPS staging, offline recovery,
interrupted activation, health confirmation and rollback with persistent
data. A baked x86 portal can unblock the first live test independently.

## Delivery order

### 1. Release a matched Mac and guest pair (A, B)

- Publish compatible guest, workload and portal packages with the CLI and
  Homebrew pins. Verify the installed pair in a clean home and exercise an
  existing profile upgrade with a restorable backup.
- Run the native tests for sharing, Docker-only boot, reset/delete, clone
  identity, sizing, two active profiles, port collisions and reclamation,
  DHCP renewal and SSH tunnel recovery. Require these live jobs in release
  CI. The [push matrix](../.github/workflows/ci.yml) omits the k3s test.
- Rebuild and test the static x86 package tool after the archive fix.
  Resolve the [distribution and corresponding source checks](https://github.com/PylotLight/hemlin/blob/main/docs/licensing-audit.md)
  for the exact binaries and publish evidence with each release.

### 2. Build an AMD64 NAS live image and prove the Mac portal (C02–C06)

- [0.3.0](https://github.com/PylotLight/hemlin/releases/tag/v0.3.0)
  provides older live media for console and SSH. The 0.4.0 x86
  `minimal-base` is a self-test. The 0.4.1 bootstrap is ARM64.
  None supplies the requested boot-to-portal NAS installer.
- Build the live and installed roots with compatible `hemlin-nasd`,
  portal assets and startup services. The opt-in `BR2_HEMLIN_X86_NAS`
  hook copies files. The existing live test injects a temporary daemon.
  Test the actual image without injected files. Keep live management
  read-only and require explicit enrollment.
- [`load iso`](../cli/load.blood) checks a manifest digest and forwards
  `--portal-port` to guest port 8199. The [daemon](https://github.com/PylotLight/hemlin/blob/main/nasd/hemlin_host.c)
  defaults to guest loopback, which that network forward cannot reach.
  Prefer an enrolled SSH tunnel to guest `127.0.0.1:8199`. Verify the
  page, WASM, health, authenticated reads and refused writes from the Mac.
- Boot the same authenticated hybrid ISO as optical and USB media. Require
  SATA, NVMe, networking and SSH. Restrict live root discovery to verified
  boot media. [S99live](https://github.com/PylotLight/hemlin/blob/main/os/x86_64/S99live)
  currently tries filesystems across devices. Test with a second disk
  containing a decoy root and verify no internal mounts, swap or imports.
- Check image size after adding the daemon and tools. The console build
  budgets 32 MiB for the USB EFI partition and 96 MiB for the ISO.
  Keep the media builder and boot-time partition discovery in sync.

### 3. Rehearse installation and recovery locally (C07–C09, C12)

- Start with [the H1.4 OVMF rehearsal](https://github.com/PylotLight/hemlin/blob/main/tests/h14-ovmf.ts).
  It constructs private FAT media, firmware variables and a 1 GiB target.
  The [installer](https://github.com/PylotLight/hemlin/blob/main/os/x86_64/hemlin-install)
  checks a specific QEMU product and disk serial. HemVM's `--disk` and
  `--nvram` attach existing files. They do not supply those identities,
  the installer payload or a subsequent disk-only boot.
- Add a disposable HemVM rehearsal that owns its scratch files, packages
  the installer payload on the actual hybrid ISO and persists private UEFI
  variables. Preserve the target checks. Attach unrelated disks and check
  their contents before and after. Boot again with the ISO detached.
- Verify GPT, EFI system partition, A/B read-only roots, persistent state
  and fallback `EFI/BOOT/BOOTX64.EFI`. Prove portal identity, accounts,
  shares and jobs survive reboot. The current init mounts tmpfs on
  `/var/lib` even on the installed path. Wire up durable state explicitly.
- Trial B once with UEFI BootNext. Exercise panic, corrupt root, power loss,
  lost firmware variables and failed service health. Verify fallback to A,
  successful promotion and reversal. Retain logs and disk identities.

### 4. Qualify NAS operations on disposable storage (D)

First prove the least-privilege worker, audited jobs across reboot, TLS,
authentication, roles and recovery access. Then use synthetic pools and
real clients to exercise stable disk identities, filesystem import, ZFS
module compatibility and recovery, SMART, SMB/NFS, ACLs and quotas. Restore
configuration, snapshots and off-host backups to a fresh target. Verify
file contents and permissions from a client after restart.

Deploy representative k3s clients against those test shares. Check DNS,
mounts, read/write ownership, persistence and recovery through a NAS reboot.
Separately restore workloads, secrets and persistent volumes on an isolated
AMD64 installation if the NAS will host k3s itself. Include network rollback,
alerts, scheduling, UPS shutdown and update recovery before unattended use.
Track optional features in the [NAS backlog](https://github.com/PylotLight/hemlin/blob/main/docs/nas-backlog.md).

### 5. Move from USB to hardware in separate trials (C10–C15)

1. Build a Mac USB writer. Verify the manifest signature against a trusted
   key and hash the ISO. Identify an external whole disk, exclude system,
   source and ambiguous devices, show model, serial and size, require
   confirmation, unmount and recheck identity. Write the hybrid ISO raw,
   read back the image-length bytes, compare the digest and eject.
2. Use one-time UEFI boot for a [read-only hardware trial](https://github.com/PylotLight/hemlin/blob/main/docs/nas-hardware-install.md).
   Inventory console, NIC, disks and SSH. Leave existing disks and boot
   order alone. Return to Debian and verify pool and service health.
3. Hardware writes are disabled today. Build a separate installer with a
   partition preview, capacity and sector checks, unique IDs, target
   revalidation and explicit serial confirmation. Reject boot, mounted,
   swap, pool and data disks. First install to a designated blank spare
   with production drives disconnected. Preserve the Debian fallback.
4. Prove signed unified kernel images and Secure Boot under OVMF and real
   firmware. Change the default boot only after recovery, data restore and
   workload parity pass. The existing single-vdev pool needs an independent
   verified backup before migration.

## Smaller k3s environments (independent experiment)

Start on VZ. The existing guest already uses direct kernel boot and virtio.
Compare the default 2 vCPU / 4 GiB runtime against a fresh 2 vCPU / 2 GiB
profile with `--disk 16`. Two GiB is the current CLI minimum. A smaller
sparse disk limits capacity and does little for memory.

```sh
bin/hemvm -p small-lab start -k --preset runtime --cpu 2 --memory 2 --disk 16 --no-activate
HEMVM_INSTANCE=small-lab blood run tools -- ci --strict k3s
bin/hemvm -p small-lab stop
```

Measure cold and warm time to Ready, idle and peak Mac memory footprint,
guest memory pressure and OOM events, CPU, disk blocks and workload latency.
Use the same builds, service requests, pod churn and restart test. Keep the
smaller profile only if the workload remains reliable.

Next try a signed k3s-only preset using bundled containerd. Adjust readiness,
image import and client setup because today's `k3s server --docker` shares
Docker's image store. Native VZ memory ballooning is available via
`--memory-min` (opt-in floor; fixed RAM remains the default). Firecracker needs
Linux KVM, so test it on a Linux host only if measurements justify another
backend. Keep UEFI and device testing on the full-system VM.

Each profile currently creates an independent single-node cluster. A shared
cluster needs server/agent roles, unique node identities, private networking,
secure joins, image distribution, drain and rejoin tests. Add this only
for workloads that need multiple nodes.
