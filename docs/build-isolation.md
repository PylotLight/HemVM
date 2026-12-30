# One disposable guest per Lovablood build

**31 December 2026 · Engineering experiment · Apple silicon**

Keep Studio running in its own profile. Run each generated build in a
separate, disposable VM. This keeps credentials and project history out of
the environment that runs generated code. Deployment remains a separate
decision. The first useful target is one offline Blood example.

## What ran

[The experiment](../tests/build-vm.ts) packaged the actual [presentation](lovablood.html)
twice. It verified the Hemlin 0.4.1 manifest against the pin in HemVM
`8ddfc8d`, checked both image hashes, then cold-booted two independent
ARM64 guests under QEMU software emulation. Each guest used one vCPU,
256 MiB of configured memory, two read-only disks and no virtual NIC.
The second disk contained only the briefing. The packaging job ran as
UID 65534 with no new privileges and 16 MiB of temporary scratch space.

| Observation | Guest 1 | Guest 2 |
| --- | ---: | ---: |
| Host time from spawn to exit | 960 ms | 836 ms |
| Scratch marker present before job | No | No |
| IPv4 routes | 0 | 0 |
| Unprivileged user and network namespace probe | Passed | Passed |
| Compressed bytes returned over serial | 3,627 | 3,627 |
| Host verified all 8,421 original bytes | Yes | Yes |

Both artifacts had SHA-256
`d3718772fb458805f079be29d2e0af02c2b128c8a80527963771d86a24a2bd2d`.
Each job created a scratch marker after checking for its absence. The
host limited the run to 30 seconds, serial output to 64 KiB and decompression
to the expected input length. Times include boot, compression and shutdown.
Two observations are insufficient to estimate sustained performance.

To repeat with the historical bootstrap directory containing `MANIFEST`,
`Image` and `rootfs.ext2`, run

```sh
bun tests/build-vm.ts /path/to/hemlin-os-0.4.1-aarch64-bootstrap
```

The fixture uses a fixed trusted job and a console shell as guest init.
It accepts no user build command. It does not compile Blood, exercise
Docker, qualify VZ or prove containment of hostile code. The namespace
probe ran directly on the guest. Lovablood needs a separate test of
bubblewrap inside its container on 0.4.2.

## How to extend it

1. **Keep a trusted controller outside the worker.** Export only the
   files needed for compilation. Exclude Git history, environment files,
   app databases, session tokens and SSH keys. Reject path traversal,
   symlinks and device files before creating the input disk.
2. **Use a minimal build guest.** Add a separately pinned toolchain
   image for the Blood version required by the reviewed Lovablood revision.
   Keep it read-only. Replace the shell with a job runner accepting a
   small set of predefined operations. Enforce time, memory, process and
   scratch limits. Omit networking, Docker, k3s and writable host shares.
3. **Keep the return channel narrow.** Accept bounded diagnostics and
   expected artifact names and lengths. Treat results as untrusted.
   Validate them before preview, keep previews on an isolated origin and
   destroy the VM on success, cancellation, timeout or malformed output.
4. **Measure before choosing defaults.** Compare a real example with
   Studio's existing bubblewrap flow on the same Mac. Measure median and
   p95 cold and warm build time, peak resident memory and artifact hashes
   across at least 20 runs. Exercise failure, cancellation and two parallel
   builds. Check that a marker and a mock credential never cross jobs.

## Native Apple VZ disposable worker (`hemvm isolate`)

`hemvm isolate` implements the disposable worker model natively on Apple
Virtualization (`hemvm-vm --isolate`) with an offline QEMU TCG fallback
(`--backend qemu`):

- **Hardware boundary:** Boots the signed Hemlin ARM64 kernel and read-only
  `rootfs.ext2` directly with zero NIC (`networkDevices = []`), zero host
  directory shares, zero Rosetta share, zero vsock, and zero persistent state
  disk.
- **Host-side input gating:** Stages `--input` into a read-only `/dev/vdb` tar
  after rejecting symlinks, devices, `.git`, `.env*`, `.lovablood`, `.ssh`,
  private keys (`*.pem`, `*.key`), and inputs exceeding `--max-input-mb`.
- **Unprivileged execution:** Mounts bounded `tmpfs` scratch space (`--scratch-mb`),
  verifies read-only disks and zero IPv4 routes, drops to UID `65534` (`nobody`)
  with `setpriv --nnp` (`NoNewPrivs`) and `prlimit`, and returns a bounded,
  SHA-256-verified artifact over serial before powering off immediately.

```sh
# Package or checksum an input directory in a fresh ~215 ms Apple VZ microVM
hemvm isolate --input ./app --job package --output ./dist/app.tar.gz
hemvm isolate --input ./app --job checksum

# Run an explicit build script as UID 65534 (writes /run/work/out/artifact)
hemvm isolate --input ./app --script ./build-job.sh --output ./dist/out.bin
```

### Measured native Apple VZ vs. QEMU TCG (Hemlin 0.4.1, 1 vCPU, 256 MiB)

| Workload | Backend | Cold boot-to-exit | Isolation verified |
| --- | --- | ---: | --- |
| `package` (`docs/lovablood.html`) | Native Apple VZ (`--backend vz`) | **213–216 ms** | `ro=yes`, `routes=0`, UID 65534 |
| `package` (`docs/lovablood.html`) | QEMU TCG (`--backend qemu`) | **986 ms** | `ro=yes`, `routes=0`, UID 65534 |
| `checksum` (`docs/lovablood.html`) | Native Apple VZ (`--backend vz`) | **212 ms** | Matches host SHA-256 |
| Custom script (`NoNewPrivs` + RO `/run/work/in` + leak check) | Native Apple VZ (2 runs) | **214–217 ms** | `NoNewPrivs: 1`, zero state leak |
| Two parallel workers (`checksum`) | Native Apple VZ (concurrent) | **232 ms / 236 ms** | Identical verified output |

## Backend choice

| Option | Value | Cost or constraint |
| --- | --- | --- |
| Existing [Apple VZ launcher](../vm/hemvm-vm.m) | First choice for native Apple silicon. It already supports direct Linux boot, virtio disks and console. | Needs a dedicated launch mode omitting the current NAT adapter, persistent state, Rosetta and project shares. Requires real Mac validation. |
| [QEMU TCG](https://www.qemu.org/docs/master/system/introduction.html) | Repeatable offline reference that works here without hardware virtualization. | Emulated execution can be slow for compilation. Timings here do not predict VZ performance. |
| [Firecracker](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md) | Consider for a separate Linux build fleet with KVM and the same job protocol. | Requires a Linux KVM host and another deployment and supervision path. |

Start with the existing launcher and the narrowly scoped worker protocol.
Keep the regular authenticated VM for Studio. Reusing that VM for
untrusted builds would share the same kernel, disk and network access.
