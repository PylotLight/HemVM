<div align="center">

# HemVM

**Containers and Kubernetes on your Mac — one command to a ready-to-use Linux VM.**

[![Latest release](https://img.shields.io/github/v/release/PylotLight/hemvm?style=flat-square&label=release)](https://github.com/PylotLight/hemvm/releases/latest)
[![Platform](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Apple%20silicon-111?style=flat-square&logo=apple)](#install)
[![License: MIT](https://img.shields.io/github/license/PylotLight/hemvm?style=flat-square)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/PylotLight/hemvm/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/PylotLight/hemvm/actions/workflows/ci.yml)
[![Native](https://img.shields.io/badge/native-Apple%20Virtualization-47848F?style=flat-square)](#how-it-works)

[![Install with Homebrew](https://img.shields.io/badge/Install-Homebrew-FBB040?style=for-the-badge&logo=homebrew&logoColor=black)](#install)
[![Download Hemlin OS](https://img.shields.io/badge/Download-Hemlin%20OS-0A84FF?style=for-the-badge)](https://github.com/PylotLight/hemlin/releases/latest)

[Quick start](#quick-start) · [Features](#what-it-does) · [How it works](#how-it-works) · [Install](#install) · [FAQ](#faq) · [Documentation](#documentation)

<br>

<img src="https://raw.githubusercontent.com/PylotLight/hemlin/main/docs/assets/live-iso-hemvm-window-purge-20261228.png" alt="HemVM running the Hemlin OS live ISO in its native window on a Mac" width="100%">

<sub>HemVM running the [Hemlin OS](https://github.com/PylotLight/hemlin) live ISO in its native window.</sub>

</div>

<br>

HemVM runs Linux on Apple silicon. Start a VM and use the Docker CLI on your Mac to build and run containers inside it. Kubernetes runs in the same VM and can use images you build there without a registry.

`hemvm start` boots a signed **Hemlin OS** ARM64 image using Apple Virtualization. Each profile has its own disk, settings, Docker context and Kubernetes cluster. For standalone images or x86_64 live media, use the [native image workflow](docs/native-images.md) or `hemvm load iso`.

## Quick start

```bash
brew tap pylotlight/tap
brew install hemvm e2fsprogs openssl@3
brew install docker          # the Docker CLI you talk to the guest with

hemvm start                  # boot the default guest, connect Docker
docker --context hemlin run hello-world
hemvm list                   # see your instances and their state
hemvm stop
```

For Kubernetes with automatic context switching, use a build that lists `-k` in `hemvm start --help`. Versions before 0.4.0 predate this feature. See [source tooling](#source-tooling) and the [user guide](https://github.com/PylotLight/hemlin/blob/main/docs/user-guide.md) for build instructions. Install `kubectl` first.

```bash
hemvm start -k
kubectl config current-context  # verify hemlin before deploying
kubectl get nodes
kubectl --context hemlin run web --image=nginx
```

`hemvm stop` restores the previous contexts. Use `hemvm start -k --no-activate` to keep your current selections. Docker and k3s share images within the same guest.

## Interactive mode

Run `hemvm i`. Homebrew 0.5.6 uses a two-column menu and a 32 GiB default
disk. The instructions below describe the source build. Use ←/→ to switch
tabs, ↑/↓ to move and Enter to select. Press `?` for shortcuts or `q` to
leave the VM running.

- **Virtual machine** lets you review settings, start, check status or stop. Try Stop first. Force stop cuts power and can lose unsaved changes.
- **Kubernetes** lets you start the VM and wait for the cluster, inspect it or connect kubectl. The first start asks about disk size and other resources. Later starts use the saved settings. Kubernetes runs in the VM even if you leave kubectl pointed elsewhere.
- **Profiles** lets you create a separate VM, switch the menu to another profile, compare profiles or delete one. Switching the menu leaves your current Docker and kubectl connections alone. Force stop and deletion require typing the action and profile name.

### Give a project its own disk

Choose **Profiles → Create profile** or use a new name with `-p`. To reuse settings, select the source profile and choose **Profiles → Use as template**. You can change the disk size before starting. The new VM gets a fresh disk and keys. Existing files, images and volumes stay with the original profile.

```bash
hemvm -p dev start                               # guided setup
hemvm -p build start --cpu 4 --memory 8 --disk 100
hemvm -p dev i --no-activate                     # keep current connections
```

The defaults are **2 shared virtual CPUs, 4 GiB of memory and a 50 GiB sparse disk**. CPU time is shared on demand. Guest memory is fixed at boot and released when you stop the VM. Disk space grows with writes and persists across stops. Choose capacity at creation. You can change CPU and memory on a stopped profile. See the [resource guide](docs/resource-model.md).

Both setups include Docker and Kubernetes. Choose the web portal if you want to manage network storage in a browser. For scripts use `--preset runtime` for the standard setup or `--preset reference` to include the portal.

After `hemvm start -k` or `hemvm cluster connect`, TCP LoadBalancer services
use their service port on Mac loopback. For example, access an HTTP service
on port 3080 at `http://localhost:3080`. Allow a few seconds for changes.
The VM supervisor manages these listeners until the VM stops.
If another app owns a port, use `hemvm cluster forward 3080 13080` for an explicit alternative.

### Copy a stopped VM (development builds)

Use `hemvm -p dev clone dev-copy` on APFS to copy the disk and its contents.
Choose an unused name. A booted source requires a guest with cluster controls.
The copy has its own disk UUID, ports, SSH keys, machine ID, Docker engine ID
and a fresh Kubernetes cluster. Start it once with `hemvm -p dev-copy start -k`.
The clone includes application data and stored secrets. For a clean environment
use **Profiles → Use as template** instead.

### Run Docker without k3s (development builds)

These commands need a newer guest and signed workload package than 0.4.1.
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

### Share one project with a VM (development builds)

Use a Hemlin guest built with project sharing support. The 0.4.1 candidate
predates this feature. HemVM refuses the request on older guests.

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

## What it does

| Feature | What you get |
|---|---|
| **One-command VMs** | `hemvm start` boots a managed ARM64 guest (2 CPUs, 4 GiB RAM, 50 GiB sparse disk by default) and connects Docker. `status`, `restart` and `stop` do exactly what they say. |
| **Docker, ready to use** | The `docker` CLI on your Mac talks straight to the guest — `docker run`, `docker build`, `docker ps`, no extra setup after start. |
| **Kubernetes (k3s)** | Docker and k3s share images. `hemvm cluster up` waits for the node and connects kubectl. `cluster status` shows nodes, pods and services. |
| **Multiple instances** | Run separate VMs with `-p NAME`. Each has its own disk, home and Docker context. `hemvm list` shows them all. |
| **A shell, when you want one** | `hemvm ssh` opens a key-only SSH session in the guest; `ssh-config` prints a ready-to-use config block. |
| **Try an OS image directly** | `hemvm load iso` boots a verified x86_64 live ISO to a console. On Apple silicon, run `hemvm load native --images /path/to/hemlin/bin/nas-full` with a fresh [Hemlin build](https://github.com/PylotLight/hemlin/blob/main/docs/targets.md). Open the printed portal URL after the SSH tunnel is ready. |
| **Health checks & logs** | `hemvm doctor` validates host prerequisites and guest health; `hemvm logs` collects launch logs and crash reports in one place. |
| **Sensible defaults, explicit deletes** | Stopping a guest keeps its disk and data. `delete` is a separate, deliberate step — uninstalling HemVM never touches guest data. |

## How it works

For the standalone ARM64 images, see [signed bundles and native boot](docs/native-images.md).
The runtime image starts Docker and k3s together. The separate nas-full image serves the portal.

```
your Mac
└── hemvm (this CLI)
    └── hemvm-vm (Apple Virtualization)
        └── Hemlin OS ARM64 (signed v2 bootstrap + Thorn seed)
            ├── Docker engine   ── your docker CLI talks to this
            ├── k3s cluster     ── connect kubectl via `hemvm start -k`
            └── Hemlin portal   ── optional, via `HEMVM_PRESET=reference`
```

- **Managed instances** boot signed Hemlin OS directly on Apple Virtualization (`~/.hemlin-vm/<instance>`), with zero Fedora or Lima dependency.
- **Standalone images** use the native launcher for ARM64 bundles and QEMU for x86_64 live media. These are separate from managed instances.
- **Your data persists on disk.** Each instance keeps its state disk across restarts. `stop` disconnects and powers off; nothing is thrown away until you run `delete`.
- **Local execution.** Setup can download guest images, tools and packages. The running guest needs no cloud control plane.

## Install

Install the Apple silicon CLI from the [PylotLight tap](https://github.com/PylotLight/homebrew-tap).

```bash
brew install pylotlight/tap/hemvm
hemvm --version
```

The binary formula verifies the download and installs the CLI, native launcher, shell completions and man page. Thorn is linked into the CLI. Running `hemvm pkg` needs no SDK setup. Recipes can still download or compile the packages you request.

Install `docker`, `openssl@3` and `e2fsprogs` for managed VMs and `kubectl` for Kubernetes. The first start downloads the guest image and services.

**Building from source** requires Blood 0.0.26, CMake and the native dependencies pinned in Thorn.

```bash
brew install anomalyco/tap/blood cmake openssl@3 xz zstd
blood toolchain install 0.0.26
blood run bootstrap.blood
blood run tools -- build cli
bin/hemvm native build
```

**Maintainers** can run `blood run tools -- clean-archive dist` from a committed checkout to build and verify the binary archive. Upload the archive and checksum together, check the release digest against the formula and test the actual Homebrew install before announcing the release.

## FAQ

<details>
<summary><b>Does it work on an Intel Mac?</b></summary>

<br>

Lifecycle guests are native arm64 VMs, so they need Apple silicon. On any Mac you can still try the guest OS itself: `hemvm load iso` boots the x86_64 Hemlin OS live ISO under QEMU (emulated, so slower) in a native window or headless.

</details>

<details>
<summary><b>Do I also need Docker Desktop?</b></summary>

<br>

No. HemVM provides the engine; you only need the `docker` CLI (`brew install docker`). No Docker Desktop subscription or background app required.

</details>

<details>
<summary><b>Is Kubernetes included?</b></summary>

<br>

Yes. Kubernetes runs on the same guest as Docker. `hemvm cluster up` waits for the cluster to be ready and connects kubectl. Images pulled or built locally are available to the cluster without pushing them to a registry.

</details>

<details>
<summary><b>Can I run more than one guest?</b></summary>

<br>

Yes. Select a profile with `-p NAME` or `HEMVM_INSTANCE`. Use `hemvm list` to compare profiles. In `hemvm i`, the Profiles tab lets you create a fresh VM or reuse another profile’s settings.

</details>

<details>
<summary><b>Where does my data live, and what does uninstall remove?</b></summary>

<br>

Each instance's disk and state live in that instance's own home folder under your home directory, outside the app. `brew uninstall hemvm` removes only the CLI and its launcher — guest files are never deleted by an uninstall. Deleting a guest is `hemvm delete NAME` after stopping it.

</details>

<details>
<summary><b>What if something won't start?</b></summary>

<br>

Run `hemvm doctor` first — it checks host prerequisites and guest health and reports what's wrong. `hemvm logs` gathers launch logs and macOS crash reports for the failing instance.

</details>

## Documentation

See the [HemVM and Hemlin readiness review](docs/readiness.md) for the Mac
portal test, smaller k3s profiles and the steps from an AMD64 ISO to a NAS install.

User-facing docs live with the OS in [PylotLight/hemlin](https://github.com/PylotLight/hemlin):

- **[Full User Guide (Hemlin & HemVM)](https://github.com/PylotLight/hemlin/blob/main/docs/user-guide.md)** — install, daily Docker/k3s workflow, context switching, Thorn packages, and dynamic OS presets
- [Hemlin OS](https://github.com/PylotLight/hemlin) — standalone guest images and bootstrap presets
- [How the stack fits together](https://github.com/PylotLight/hemlin/blob/main/docs/full-stack.md) and the [full-stack inventory](https://github.com/PylotLight/hemlin/blob/main/docs/full-stack-inventory.md)
- [End-to-end containers → Kubernetes proof](https://github.com/PylotLight/hemlin/blob/main/docs/e2e.md) · [Instances](https://github.com/PylotLight/hemlin/blob/main/docs/instances.md)
- [Status & open gates](https://github.com/PylotLight/hemlin/blob/main/docs/status.md) · [Blockers](https://github.com/PylotLight/hemlin/blob/main/docs/blockers.md)

### Source tooling

On a fresh checkout, run `blood run bootstrap.blood` to stage Thorn before loading the workspace. The vendor build needs its native dependency cache or network access. For an existing checkout, [refresh the SDK for Blood 0.0.26](docs/blood-0.0.26-upgrade.md).
Run `blood run tools -- --help` from the checkout root. For repeated use, run
`(cd tools && blood build -o ../bin/hemvm-tools)` and invoke
`bin/hemvm-tools` with the same arguments. The CI command builds this binary
for the offline fixtures. Run `blood run tools -- ci --strict blood-tools docker-mock workspace-mock lima-offline cli-lifecycle`
to test without a running guest. See [signed bundles](docs/native-images.md)
for the signing and acquisition commands.

Use Bun and TypeScript for new test harnesses. Keep the test suite free of Python dependencies.
Run `bun tests/pkg-store.ts bin/hemvm` to check the offline package lifecycle.
On hosts that cannot launch Thorn's build sandbox, append `--unpack` to run
the cache, sync, rollback and garbage collection checks using local archives.

### Verify Intel images on a native VM

Use a fresh profile and a guest release with Rosetta support. The live test
needs Docker, kubectl, curl and access to the BusyBox image. From the checkout,
run the following with an unused profile name.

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

<sub>Development: build from source with `blood run tools -- build cli` (needs Blood 0.0.26, see Install), run `bin/hemvm --help`, and see this repo's `cli/`, `vm/` and `tests/` for the implementation. The full developer docs — build matrices, qualification runbooks, naming and migration records — live in the [hemlin repo's docs](https://github.com/PylotLight/hemlin/tree/main/docs).</sub>

## License

MIT — see [LICENSE](LICENSE).
