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

HemVM runs a real Linux guest natively on Apple silicon — no heavyweight desktop app, no account, nothing to configure. One small CLI manages the whole lifecycle: start a guest, and your `docker` command talks to it. Bring up Kubernetes on the same guest when you need it, with the images on your Mac already available to the cluster.

`hemvm start` manages a Fedora guest through Lima. Each instance has its own disk and Docker context. To boot [Hemlin OS](https://github.com/PylotLight/hemlin), use the [native image workflow](docs/native-images.md) or `hemvm load iso`.

## Quick start

```bash
brew tap pylotlight/tap
brew install anomalyco/tap/blood && blood toolchain install 0.0.26
brew install hemvm lima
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

From a current source build, run `bin/hemvm interactive` for the default instance or
`bin/hemvm -p dev interactive --no-activate` to manage `dev` without activating its contexts.
Enter `4` to start with k3s, then `6` for cluster status. Use `?` for the menu or `q` to leave the VM running.
Reset and delete require a second prompt with the action and profile name.

## What it does

| Feature | What you get |
|---|---|
| **One-command VMs** | `hemvm start` boots a managed ARM64 guest (2 CPUs, 2 GiB RAM, 32 GiB disk by default) and connects Docker. `status`, `restart` and `stop` do exactly what they say. |
| **Docker, ready to use** | The `docker` CLI on your Mac talks straight to the guest — `docker run`, `docker build`, `docker ps`, no extra setup after start. |
| **Kubernetes (k3s)** | `hemvm cluster up` brings up a local cluster on the guest; `cluster status` and `cluster connect` wire up `kubectl`. Locally built or pulled images are shared with the cluster — no registry round-trip. |
| **Multiple instances** | Run several guests side by side with `-p NAME` profiles, each with its own disk, home and Docker context. `list` shows them all; `clone` copies a configuration (add `--disk` to copy the disk too). |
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
    └── Lima (Apple Virtualization)
        └── Fedora ARM64
            ├── Docker engine  ── your docker CLI talks to this
            └── k3s cluster    ── optional, via `hemvm cluster up`
```

- **Managed instances** use Lima for lifecycle operations, SSH and Docker socket forwarding.
- **Standalone images** use the native launcher for ARM64 bundles and QEMU for x86_64 live media. These are separate from managed instances.
- **Your data persists on disk.** Each instance keeps its state disk across restarts. `stop` disconnects and powers off; nothing is thrown away until you run `delete`.
- **Local execution.** Setup can download guest images, tools and packages. The running guest needs no cloud control plane.

## Install

HemVM needs an Apple silicon Mac. It installs from the shared [PylotLight tap](https://github.com/PylotLight/homebrew-tap):

```bash
brew tap pylotlight/tap
brew install anomalyco/tap/blood && blood toolchain install 0.0.26   # build prerequisite
brew install hemvm
```

The Blood toolchain is a build-time prerequisite (HemVM is built from source by the formula); if it's missing, the install stops and tells you exactly what to run. For everyday use you'll also want the Docker CLI (`brew install docker`) and, for Kubernetes, `kubectl` (`brew install kubectl`).

**Manual:** download the release tarball from the [latest release](https://github.com/PylotLight/hemvm/releases/latest), unpack it, stage the Thorn SDK, then build — same prerequisites as above:

```bash
export BLOOD_TOOLCHAIN=0.0.26
(cd thorn && ./build.sh --library "$PWD/sdk")   # generates thorn/sdk/* (workspace members)
sed -n 's/.*toolchain: *"\([0-9.]*\)".*/\1/p' workspace.blood | head -1 > thorn/sdk/BLOOD_VERSION
uname -sm > thorn/sdk/.stamp
blood run bootstrap.blood
blood run tools -- build cli
```

(The staging step matters on a clean tarball/checkout: `workspace.blood` lists `thorn/sdk/*` as members, so any `blood run` verb fails to load the workspace — `member thorn/sdk/src is not a directory` — until the SDK is generated. The Homebrew formula does this for you.)

Then: `hemvm start`, `docker run hello-world`, done. Remove it any time with `brew uninstall hemvm` — your guest disks and data are left untouched.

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

Yes, as an opt-in on the same guest: `hemvm cluster up` starts a single-node k3s cluster and `hemvm cluster connect` points your `kubectl` at it. Images pulled or built locally are available to the cluster with no registry and no push.

</details>

<details>
<summary><b>Can I run more than one guest?</b></summary>

<br>

Yes. Everything is scoped per instance: select one with `-p NAME` (or `HEMVM_INSTANCE`), and each instance gets its own disk, home folder and Docker context. `hemvm list` shows all of them; `hemvm clone SRC DST` copies a setup.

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

<sub>Development: build from source with `blood run tools -- build cli` (needs Blood 0.0.26, see Install), run `bin/hemvm --help`, and see this repo's `cli/`, `vm/` and `tests/` for the implementation. The full developer docs — build matrices, qualification runbooks, naming and migration records — live in the [hemlin repo's docs](https://github.com/PylotLight/hemlin/tree/main/docs).</sub>

## License

MIT — see [LICENSE](LICENSE).
