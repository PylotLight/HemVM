# HemVM and Hemlin next stages

31 December 2026 · HemVM 0.7.0 (`b3c1f98`), Hemlin 0.4.2 ([`147ce0d`](https://github.com/PylotLight/hemlin/tree/147ce0d)). Recommendations for the next releases. No production migration is implied.

**Start with smaller signed downloads in HemVM and a hardware compatibility report in Hemlin.** The first can ship independently. The second tells us whether an installer can safely support an existing NAS before trying it on that machine.

## 1. Split the seed download first

[Managed startup](../cli/managed.blood) downloads and extracts one archive for either preset. The 0.4.2 archive includes both deployments and the builder cache. All ten runtime payloads recur by SHA-256 in reference, a second 285,323,237 bytes before compression. The reference preset adds just 658,402 bytes of unique NAS payload. The [host enrollment path](../cli/bootstrap.blood) reads the selected deployment and its blobs.

| Sample | Bytes | Interpretation |
|---|---:|---|
| Published seed bundle | 413,748,077 | Verified against HemVM's SHA-256 pin |
| Whole tree repacked | 413,760,071 | Same compression settings as the next rows |
| Runtime directory | 137,654,543 | Includes its existing lock and signature |
| Reference directory | 137,945,611 | Includes its existing lock and signature |
| Docker blobs only | 69,102,703 | Lower bound for a future preset, lacks a valid deployment |

These are measured archive sizes. The runtime split would save about 263 MiB (67%) on first download. The separate bootstrap archive remains unchanged. Boot time and warm starts were not measured. To reproduce the comparison with a populated cache on macOS, stream each tree without modifying it.

```sh
cd "$HOME/.hemvm/.cache/v0.4.2/hemlin-os-0.4.2-thorn-seeds"
for part in . runtime-seed reference-seed; do
  echo "$part"
  COPYFILE_DISABLE=1 tar -cf - "$part" | zstd -q -3 -c | wc -c
done
```

1. **Hemlin release tooling** should publish each preset separately, keeping the cache as an optional developer download. Preserve the existing combined artifact for pinned clients. Start with two self-contained files to keep offline installation simple.
2. **HemVM** should select the pinned digest per preset, verify the archive, then stage and verify the signed lock and files in a temporary directory before atomic publication. Test two simultaneous first starts, interrupted extraction, a missing blob, wrong preset, damaged signature, offline replay and a seedless second boot. Measure bytes, time to Docker ping and time to Kubernetes Ready separately.
3. **Later**, prefer shared content-addressed blobs if switching presets is frequent. A dedicated Docker deployment requires its own signed generation and compatible policies on both ends. Today `--docker-only` skips starting k3s but still delivers it. Preserve the ability to enable Kubernetes later, including an explicit offline option.

## 2. Refresh Thorn and make package support visible

There are three different promises. A Thorn recipe may build on the **host**, produce files for a **target**, or supply a **service** Hemlin accepts. A positive answer to one says little about the others. For example, the [Docker recipe](../thorn-packages/docker/package.json) supplies a CLI. Hemlin ships the engine separately.

| Finding | Next change and acceptance test |
|---|---|
| The [bundled registry](../thorn-packages/VENDORED) contains 157 package manifests. 143 explicitly list Linux AMD64, none explicitly list Linux ARM64 and 14 omit the platform filter. | Add a platform report to `hemvm pkg` showing declared targets, unfiltered recipes, resolved dependencies, available cache records and guest eligibility separately. Confirm a real executable runs on each claimed target. |
| [Upstream recipes](https://github.com/anomalyco/thorn-packages/compare/0c082ef8197c261b6ac26d124c9446b540372205...0d818e3b2e87abb4a9ee49b55310185be87aba42) are 15 commits ahead. Five explicitly list Linux ARM64 after that update — blood-bin, bun-bin, go-bin, argon2 and awslc. The new gcc-aarch64-bootstrap runs on Linux AMD64. | Refresh the SDK and registry together in a trial branch. Verify host support, lock output and source pins before changing production generations. A cross-compiler for Linux AMD64 cannot directly run on Apple silicon. |
| Both SDKs report 0.3.12. The [local API](../thorn/src/api.blood) recognizes ARM64 Linux as a target but excludes it as a host. The [lock writer](../thorn/src/resolve.blood) omits it from secondary platforms. [Upstream](https://github.com/anomalyco/thorn/tree/495057a4337ec8c5060f48488cee2eac86d5a32b/src) addresses both. | Pin exact revisions and test a Mac-generated project lock with ARM64-specific sources, followed by a cold offline Linux replay. Include the Blood compiler, staged native dependencies and registry digest in build provenance. |
| [SDK rebuild detection](../tools/build.blood) omits thorn-packages. [Embedding](../thorn/build.sh) writes registry revision metadata only for a clean standalone Git checkout. The vendored copy has no nested Git metadata. | Hash the actual staged recipe, manifest and index inputs, including removals. Carry a verified source revision and content digest. Test a registry-only edit after a warm build, plus selection with an older user mirror. |
| [The package store test](../tests/pkg-store.ts) passed with `--unpack`, including corrupt cache rejection, offline replay with zero builds, GC and rollback. Its source-build run failed twice at Darwin sandbox stage 51 here. | Keep both tests. [Stage 51](../thorn/pkg/casket/darwin.blood) means macOS sandbox initialization failed. Reproduce on the macOS release runner and report the policy error. Keep sandbox enforcement. Add both jobs to release CI and distinguish cache replay from source compilation. |

### Contributions worth pursuing

* **First upstream candidates** are versioned IANA tzdata and Mozilla CA certificates with source provenance, license files, explicit update cadence and offline tests. Test legacy zone aliases, DST transitions and TLS trust. Use a pinned zoneinfo directory in the interim. The runtime already extracts trust roots from the guest.
* **Next** cover ARM64 libc and compiler dependencies, then source Blood, Clang/LLD with a working wasm-ld, OpenSSL, zlib, zstd and curl. [Curl](../thorn-packages/curl/default.js) hardcodes x86 library paths. [Blood](../thorn-packages/blood/default.js) imports libc, clang-bootstrap and coreutils. Test the dependency chain before widening platform declarations. Use upstream discovery and source builds with bootstrap seeds only where needed.
* **For NAS** start with user-space tools that can be tested independently. Validate existing rsync with ACLs and xattrs. Prioritize smartmontools, NUT and WireGuard tools with matching devices, rules and service supervision in Hemlin. Keep kernel, firmware, OpenZFS module and compatible utilities in a qualified OS release. Treat Samba and kernel NFS as managed services with persistent identities and client tests. Recreating the Debian/OMV package list would duplicate many services the OS or workloads already provide.

## 3. Qualify the actual AMD64 installer

The [local NAS lab](nas-lab.md) and current [Hemlin installer](https://github.com/PylotLight/hemlin/tree/147ce0d/os/x86_64/installer) differ. The former checks a VM identity. The latter offers a confirmed blank-disk installation on physical hardware. The older readiness checklist predates this path. **Do not assume that a live session disables writes.**

1. **Identify the artifact.** The inspected local 0.4.2 installer ISO matched its local manifest (`324c98c86391d7b1e573cbc0efb8fc0863053e842c24b5e8d7e4af31a5b7c675`). This checks integrity only. Its kernel is 6.12.123-0-lts and the initrd contains ZFS 2.3.9-1. The module list includes virtio_net, AHCI and NVMe. It lacks igc, i915, xe and vmd modules. Check built-ins, PCI IDs and firmware before declaring support. Publish a signed machine-readable capability list for every image.
2. **Add an offline comparison.** Extend the [disk audit](../cli/inventory.blood) with a separate optional import of sanitized host metadata. Map PCI IDs to drivers, ZFS feature states to supported features, services to dependencies, and PVs to backing mounts. Report supported, blocked and unknown with evidence. Avoid reading credentials. An unknown result must remain visible.
3. **Test the shipping ISO under UEFI.** Extend [the rehearsal](../tests/nas-install.ts) to consume the current Hemlin ISO rather than assuming the legacy boot markers and installer arguments. Include a decoy disk, unrelated filesystem signatures, missing firmware variables, disk-order changes, a failed update and a disconnected boot. Compare hashes on all unrelated disks. Prove that two different root versions can be verified and rolled back. The current initrd uses one root hash for both slots.
4. **Prove storage recovery.** Use disposable pools with representative features. Restore from independent backups and verify contents, ownership, ACLs, xattrs, SMB/NFS access, SMART, scrub alerts and UPS shutdown. Verify a reboot and rollback from real clients. A successful mirror test alone cannot establish compatibility with an existing pool.
5. **Separate workload migration.** Rehearse an AMD64 k3s restore with matching versions, embedded containerd, local volumes, node affinity and host devices. Disable external integrations during rehearsals. Keep Docker optional. The current [guest policy](https://github.com/PylotLight/hemlin/blob/147ce0d/os/thorn/policy.go) requires Docker for k3s. The [catalog](https://github.com/PylotLight/hemlin/blob/147ce0d/os/thorn/catalog.go), [ELF checks](https://github.com/PylotLight/hemlin/blob/147ce0d/os/thorn/lock.go) and host policy are ARM64-specific. Define a signed AMD64 service policy with its own ABI, loader, file and digest rules. Test cross-architecture rejection and power-loss recovery. A baked AMD64 installer can be tested independently.

## 4. Measure the next performance improvements

| Priority | Experiment | Keep it if |
|---|---|---|
| Forwarding latency and idle cost | [The supervisor](../cli/native.blood) runs serial Docker, optional SSH memory and Kubernetes polls on a five-second schedule. Try Docker events and a Kubernetes watch with bounded reconnects and periodic reconciliation. Keep memory sampling independent. | Publication and cleanup p95 fall below one second on an idle test host, idle CPU and process launches fall, and stale connections, sleep/wake and port collisions recover correctly. |
| Repeated runtime builds | [The builder](../vm/runtime-image.ts) invokes debugfs per file, copies host zoneinfo and sets the current creation time. Batch extraction, normalize tar order and timestamps and cache by authenticated rootfs, recipe, profile and zoneinfo digest. | Two clean builds produce identical layer and config digests, changed inputs invalidate the cache, and warm rebuilds are faster. |
| Smaller Kubernetes profiles | Test bundled containerd on a dedicated signed k3s preset. Compare with Docker-backed k3s using identical pods, CPU and memory limits. | Ready time or idle memory improves without losing image import, port publishing, volume persistence or restart reliability. |
| Real isolated builds | Use a pinned, read-only toolchain and dependency disk in [isolate](../vm/isolate.ts). Bind its digest to trusted metadata. Measure a real offline native and WASM compile, artifact verification and concurrent jobs. | Builds work without network access, output is reproducible, and total latency and peak memory suit the workload. The earlier ~213 ms packaging run only measured a small job. |

For each trial record architecture, versions, cache state and workload. Separate first download, enrollment, warm boot, engine readiness and HTTP readiness. Report median and p95 over repeated runs. The [earlier runtime benchmark](runtime-image.md) timed the application layer on prepared bases with a sidecar probe. It supports the smaller-image finding. It did not establish faster application startup or lower application memory.

## 5. Implemented progress & verified measurements

All HemVM-side and Hemlin-side roadmap foundations above are implemented and live-verified on Apple Silicon (`darwin/arm64`) and QEMU UEFI (`x86_64`):

- **Split seed delivery (`tools/split-seeds.sh`, `cli/managed.blood`, `cli/native.blood`, `tests/seed-mirror.ts`):**
  - Exclusive download lock, atomic staging + signature verification before publication, `native cache-bootstrap runtime|reference`, `HEMVM_SEED_MIRROR` + pinned per-preset digests, and faster macOS SHA-256 via `/usr/bin/openssl`.
  - Verified live across both `runtime` and `reference` presets: digest mismatch rejection, concurrent first starts, missing blob repair, offline replay, and bad signature rejection.
- **Thorn refresh, vendored provenance & platform reporting (`thorn/`, `thorn-packages/`, `cli/pkg.blood`, `tests/pkg-store.ts`):**
  - Refreshed `thorn` (`495057a4...`) and `thorn-packages` (`0d818e3b...`, 161 verified package indexes; 5 explicit `linux-arm64` recipes + 14 unfiltered).
  - Embedded vendored `.revision`, `.revision-time`, and content `.digest` (`thorn/scripts/registry-digest`) into SDK builds and `.stamp` invalidation.
  - Added `hemvm pkg plan` and `hemvm pkg platforms [NAME...|PROJECT]` (separating declared targets, unfiltered recipes, locked dependency plans, store records, and Hemlin ABI 1 guest service policy).
  - Verified both `tests/pkg-store.ts --unpack` and full sandboxed source builds (`tests/pkg-store.ts`), including embedded registry precedence over an older user mirror.
- **AMD64 installer qualification & offline migration audit (`../hemlin/os/x86_64/installer/image.sh`, `../hemlin/os/thorn/`, `vm/migration.ts`, `tools/nas-inventory.sh`, `tests/nas-install.ts`):**
  - Added `igc` and `vmd` initrd modules plus machine-readable `capabilities.json` (included in `SHA256SUMS`) to Hemlin's x86_64 installer build.
  - Generalized Hemlin's signed service importer and verifier (`os/thorn`) to enforce target platform binding across `linux-arm64` and `linux-amd64` (all Go tests passing).
  - Added `hemvm audit migration INVENTORY.tsv CAPABILITIES.json` (`vm/migration.ts`, `tests/migration.test.ts`, `tools/nas-inventory.sh`).
  - Rehearsed the shipping `hemlin-os-0.4.2-x86_64-installer.iso` end-to-end under UEFI: live portal → cancelled install → confirmed install to `/dev/vda` → ISO eject → byte-for-byte zero check on all 3 unused disks (`sata-1`, `sata-2`, `nvme-1`) → slot A boot + ZFS mirror + snapshot → slot B trial + snapshot rollback + promote → rollback to slot A.
- **Performance measurements (Apple Silicon native VZ, Hemlin 0.4.2):**
  - **Event-driven forwarding (`cli/native.blood`):** Docker loopback port publish median **`131 ms`** (max `132 ms`), cleanup median **`79 ms`** (max `80 ms`) across 5 cycles (down from `1–5 s` polling), with **zero** leaked watcher processes after `hemvm stop`.
  - **Batched & cached runtime images (`vm/runtime-image.ts`):** Batched `debugfs -f` extraction + deterministic `stableTar` + `--cache DIR`: `minimal` cold `1362 ms` → warm **`158–170 ms`** (**8.4× faster**); `distroless` cold `1058 ms` → warm **`154–156 ms`** (**6.8× faster**), byte-for-byte identical SHA-256 across all runs.
  - **Offline isolated compilation (`vm/isolate.ts`, `tests/isolate-compile.ts`):** Native Apple VZ with SHA-256-verified read-only Go toolchain disk: `linux/arm64` **`863–1217 ms`**, `wasip1/wasm` **`1150–1186 ms`**, two concurrent parallel VMs **`1449–1477 ms`**, bit-for-bit reproducible outputs.
  - **Smaller k3s profiles:** `2 vCPU / 2 GiB` (`--disk 16`) verified live on native Apple VZ (`27.6 s` cold enroll → Ready, `19.3 s` warm boot → Ready). Experimental `docker-only` and `containerd` presets wired across both Hemlin (`os/board/virt/*`, `os/thorn/policy.go`, `tests/thorn-arm64.ts`) and HemVM (`vm/hemvm-vm.m`, `cli/{bootstrap,managed,native}.blood`) ready for the next Hemlin OS release build.
