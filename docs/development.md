# Developing HemVM

This page collects source-build features, test harnesses and maintainer
steps that used to live in the README. The [README](../README.md)
describes the released Homebrew build.

## Building from source

Building requires Blood 0.0.26, CMake and the native dependencies pinned in Thorn.

```bash
brew install anomalyco/tap/blood cmake openssl@3 xz zstd
blood toolchain install 0.0.26
blood run bootstrap.blood
blood run tools -- build cli
bin/hemvm native build
```

On a fresh checkout, run `blood run bootstrap.blood` to stage Thorn before
loading the workspace. The vendor build needs its native dependency cache or
network access. For an existing checkout, [refresh the SDK for Blood 0.0.26](blood-0.0.26-upgrade.md).

Run `blood run tools -- --help` from the checkout root. For repeated use, run
`(cd tools && blood build -o ../bin/hemvm-tools)` and invoke
`bin/hemvm-tools` with the same arguments. The CI command builds this binary
for the offline fixtures. Run `blood run tools -- ci --strict blood-tools docker-mock workspace-mock lima-offline cli-lifecycle`
to test without a running guest. See [signed bundles](native-images.md)
for the signing and acquisition commands.

Use Bun and TypeScript for new test harnesses. Keep the test suite free of Python dependencies.
Run `bun tests/pkg-store.ts bin/hemvm` to check the offline package lifecycle.
On hosts that cannot launch Thorn's build sandbox, append `--unpack` to run
the cache, sync, rollback and garbage collection checks using local archives.

## Additional features and source builds

`hemvm clone`, `--docker-only`, `cluster reset|delete`, and
`HEMVM_PROJECT` sharing work on HemVM 0.6.1 with Hemlin OS 0.4.2.
`hemvm vm` requires a source build with Bun. Check `hemvm --help` for
what your build supports.

### Copy a stopped VM

Use `hemvm -p dev clone dev-copy` on APFS to copy the disk and its contents.
Choose an unused name. A booted source requires a guest with cluster controls.
The copy has its own disk UUID, ports, SSH keys, machine ID, Docker engine ID
and a fresh Kubernetes cluster. Start it once with `hemvm -p dev-copy start -k`.
The clone includes application data and stored secrets. For a clean environment
use **Profiles → Use as template** in `hemvm i` instead.

### Run Docker without k3s

Requires Hemlin OS 0.4.2 or later (pinned by HemVM 0.6.1+).
Use `hemvm -p dev start --docker-only` to skip Kubernetes for one boot.
Use `hemvm -p dev restart -k` to bring Kubernetes back. The standard startup
continues to run both services.

To erase a cluster, stop the VM first and repeat the profile name to confirm.
`hemvm -p dev cluster reset dev` starts a fresh cluster. `hemvm -p dev cluster delete dev`
starts Docker alone. Both remove Kubernetes containers, objects and credentials
from the guest. They keep the VM disk, Docker images and Docker volumes. The guest
moves local-path storage to a separate directory under `/var/lib` and reports
the path as `HEMLIN_RETAINED_STORAGE` in the supervisor log. Back up workloads
first. The new cluster does not reclaim these volumes automatically.

### Reach a Docker service from the Mac

The supervisor watches the profile's Docker events socket (with periodic
15-second reconciliation) for IPv4 TCP publications on guest `127.0.0.1` and
`0.0.0.0`. It requests the same ports on Mac `127.0.0.1` over the VM's
authenticated SSH connection (typically under 200 ms). This works independently
of the selected Docker context. Restart a running profile with the rebuilt CLI
to pick up the new supervisor.

For example, after `bin/hemvm -p studio start --docker-only --no-activate`,
publish `-p 127.0.0.1:4600:8080` with `docker --context studio run`.
Use `http://127.0.0.1:4600/` on the Mac. To use a different local port,
keep `bin/hemvm -p studio forward 4600 14600` running in a terminal.
The existing `cluster forward` command targets the guest interface.

See the [Lovablood report](lovablood.md) for limits, the live harness
and the current verification status.

### Share one project with a VM

Requires Hemlin OS 0.4.2 or later (pinned by HemVM 0.6.1+). HemVM refuses
the request on older guests.

```sh
HEMVM_PROJECT="$PWD" hemvm -p dev start -k
docker run --rm --mount type=bind,src=/run/project,dst=/src,readonly busybox ls /src
```

The selected directory appears at `/run/project` for this boot. The default
is read-only. Kubernetes pods can use the same path as a `hostPath` volume.
Stop the VM and start it without the variable to detach the directory.
Set `HEMVM_PROJECT_MODE=rw` alongside `HEMVM_PROJECT` only if you trust
the guest and its workloads to change or delete files on the Mac. Share
a dedicated project directory without credentials. HemVM leaves ownership
and file modes unchanged. Run `bun tests/project-vz.ts` with a compatible
image to exercise both access modes on a disposable profile.

### Generic x86_64 UEFI VMs

Use `hemvm vm` to create and run [generic x86_64 UEFI VMs](nas-lab.md)
from any Linux ISO with USB/CD boot and SATA/NVMe/virtio data disks
(`bin/hemvm vm --help`).

## Verify Intel images on a native VM

Use a fresh profile and a guest release with Rosetta support (Hemlin 0.4.1
or later). The live test needs Docker, kubectl, curl and access to the
BusyBox image. From the checkout, run the following with an unused profile name.

```bash
bin/hemvm -p arch-check start -k --no-activate
HEMVM_INSTANCE=arch-check blood run tools -- ci --strict k3s
bin/hemvm -p arch-check stop
```

The test uses the profile's Docker socket and kubeconfig. It builds ARM64 and
AMD64 images, checks each architecture in Docker and deploys each image to
Kubernetes without pulling it again. Each service must return the run's unique
identifier and the expected architecture over Mac loopback. The test removes
its own namespace and tagged images unless you set `K3S_KEEP=1`. Stopping the
VM keeps its profile and disk.

## Releasing

Run `blood run tools -- clean-archive dist` from a committed checkout to
build and verify the binary archive. Upload the archive and checksum
together, check the release digest against the formula and test the actual
Homebrew install before announcing the release.

## Further reading

- [Package management (`hemvm pkg`)](package-management.md)
- [HemVM and Hemlin readiness review](readiness.md)
- [Next stages roadmap & verified benchmarks](next-stages.md)
- [Signed bundles and native boot](native-images.md)
- [Resource model](resource-model.md)
- The full developer docs (build matrices, qualification runbooks, naming
  and migration records) live in the [Hemlin repo's docs](https://github.com/PylotLight/hemlin/tree/main/docs).
