<div align="center">

# HemVM

**Docker and Kubernetes on Apple silicon, without Docker Desktop.**

[![Latest release](https://img.shields.io/github/v/release/PylotLight/hemvm?style=flat-square&label=release)](https://github.com/PylotLight/hemvm/releases/latest)
[![Platform](https://img.shields.io/badge/platform-macOS%2015%2B%20%C2%B7%20Apple%20silicon-111?style=flat-square&logo=apple)](#install)
[![License: MIT](https://img.shields.io/github/license/PylotLight/hemvm?style=flat-square)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/PylotLight/hemvm/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/PylotLight/hemvm/actions/workflows/ci.yml)
[![Native](https://img.shields.io/badge/native-Apple%20Virtualization-47848F?style=flat-square)](#how-it-works)

[![Install with Homebrew](https://img.shields.io/badge/Install-Homebrew-FBB040?style=for-the-badge&logo=homebrew&logoColor=black)](#install)
[![Hemlin OS](https://img.shields.io/badge/Guest-Hemlin%20OS-0A84FF?style=for-the-badge)](https://github.com/PylotLight/hemlin)

[Quick start](#quick-start) · [Why HemVM](#why-hemvm) · [Commands](#everyday-commands) · [Interactive demo](#interactive-mode) · [How it works](#how-it-works) · [Install](#install) · [FAQ](#faq) · [Status](#project-status)

</div>

HemVM is an open-source CLI that runs Docker and k3s in one Linux VM using
Apple's Virtualization framework. They share an image store, so you can
**build with `docker` and deploy with `kubectl`** without pushing to a registry.

## Quick start

On an Apple silicon Mac running macOS 15 or later, install HemVM and start the VM.

```bash
brew install pylotlight/tap/hemvm
brew install docker docker-buildx kubectl e2fsprogs openssl@3
hemvm start -k
```

The first start downloads and verifies [Hemlin OS](https://github.com/PylotLight/hemlin).
With `-k`, HemVM waits for Kubernetes to be ready and points both `docker`
and `kubectl` at the VM.

### Build locally, run in Kubernetes

This example assumes your project has a Dockerfile and the app listens on port 80.
Run these commands from the project directory.

```bash
docker build -t web:dev .
kubectl create deployment web --image=web:dev
kubectl rollout status deployment/web
kubectl expose deployment web --type=LoadBalancer --port=3080 --target-port=80
```

HemVM forwards TCP LoadBalancer services to your Mac automatically.
After a few seconds, try `curl http://localhost:3080`.

When you're done, `hemvm stop` restores your previous contexts and keeps
the VM's disk for next time.

## Why HemVM

| | |
|---|---|
| **Native and small** | A dedicated launcher boots the guest kernel directly through Apple Virtualization. There's no background desktop app. |
| **One image store** | Docker and k3s share images. Build with `docker`, deploy with `kubectl`, no `docker push`. |
| **Contexts follow the VM** | `start` switches your Docker and kubectl contexts to the VM. `stop` switches them back. Use `--no-activate` to leave them alone. |
| **Services on localhost** | TCP `LoadBalancer` services are forwarded to `127.0.0.1` automatically. `hemvm cluster forward` covers everything else. |
| **Isolated profiles** | Use `-p NAME` for a separate VM with its own disk, SSH keys, ports, Docker context and cluster. |
| **Signed, verified guest** | Guest images are Ed25519-signed and checked against SHA-256 manifests. HemVM won't boot a mismatched image. |
| **Your data stays put** | `stop` keeps the disk. `delete` is a separate step. `brew uninstall` never touches guest data. |
| **Optional NAS portal** | `--preset reference` adds Hemlin's web portal for users, disks and shares. |

## Everyday commands

| Command | What it does |
|---|---|
| `hemvm start [-k]` | Create or resume the VM and connect Docker (with `-k`, also wait for k3s and connect kubectl) |
| `hemvm i` | Interactive menu for VMs, Kubernetes and profiles |
| `hemvm status` · `hemvm list` | Show one instance or all of them |
| `hemvm ssh` · `hemvm shell` | Key-only SSH into the guest |
| `hemvm cluster status` | Nodes, pods and services |
| `hemvm cluster forward 8080 18080` | Forward a guest TCP port to Mac loopback |
| `hemvm doctor` · `hemvm logs` | Health checks, launch logs and crash reports |
| `hemvm stop [-f]` · `hemvm restart` | Graceful shutdown (or force power-off) and restart |
| `hemvm -p SRC clone DST` | Copy a stopped VM on APFS into a new profile with fresh keys |
| `hemvm delete NAME` | Remove a stopped instance and its disk |

Run `hemvm VERB -h` for help on any command.

The [Android builder](docs/android-builder.md) in the source CLI runs a
Gradle or script project in Docker, exports APKs and app bundles, and
optionally signs them in a separate offline container. With a running profile
named `android`, try `bin/hemvm android build ./mobile --context android`.

### Profiles and sizing

```bash
hemvm -p build start --cpu 4 --memory 8 --disk 100
hemvm -p build status
hemvm list
```

New VMs default to **2 shared vCPUs, 4 GiB of memory and a 50 GiB sparse
disk**. The disk only uses the space you write. You can change CPU and
memory while a VM is stopped. Disk size and preset are fixed when you
create the VM. See the [resource guide](docs/resource-model.md).

### Interactive mode

Run `hemvm i` to manage your VMs and Kubernetes clusters from the terminal.
To configure a separate development VM, run `hemvm -p dev i`, switch to
**Kubernetes** and select **Start**. You can review the settings before
HemVM creates the VM.

![HemVM's interactive setup for a dev VM with Kubernetes, 4 CPUs and 8 GiB of memory](docs/hemvm-interactive.gif)

Use ←/→ to switch tabs, ↑/↓ to move and Enter to select. Press `?` for
shortcuts or `q` to quit without stopping a running VM.

## How it works

```
your Mac
└── hemvm                    CLI: profiles, contexts, forwarding
    └── hemvm-vm             launcher on Apple Virtualization.framework
        └── Hemlin OS ARM64  signed bootstrap + persistent state disk
            ├── Docker engine   ← your docker CLI
            ├── k3s             ← your kubectl
            └── Hemlin portal   ← optional (--preset reference)
```

- **Signed boot chain.** HemVM downloads a signed Hemlin OS bootstrap,
  verifies it and writes the services to a per-profile state disk on the
  first boot. Later boots reuse that disk.
- **Per-profile everything.** Each profile has its own disk, SSH keys, port
  block, Docker context and kubeconfig entry. Run `hemvm profiles` to list them.
- **Runs locally.** Setup downloads images and packages. The running VM
  needs no cloud service or account.
- **Written in [Blood](https://blood-lang.org).** The CLI is written in
  Blood, the launcher in Objective-C. Guest packages come from the Thorn
  package manager.

## Install

```bash
brew install pylotlight/tap/hemvm
brew install docker docker-buildx kubectl e2fsprogs openssl@3
hemvm --version
```

You need **Apple silicon and macOS 15 or later**. The formula installs the
CLI, the native launcher, shell completions and a man page. To build from
source, see [docs/development.md](docs/development.md).

## FAQ

<details>
<summary><b>How is this different from Docker Desktop, OrbStack or Colima?</b></summary>

<br>

They all run Linux in a VM. HemVM differs in a few ways:

- **Purpose-built guest.** It boots its own small, signed, read-only OS
  image instead of a general-purpose distro.
- **Docker and Kubernetes together.** k3s is on by default and shares
  Docker's image store.
- **Open source, MIT.** It's a CLI only.

It's also much younger. OrbStack and Docker Desktop are polished,
mature products. If you need seamless Mac folder sharing today, use them
(see below).

</details>

<details>
<summary><b>Can I mount my Mac folders into containers?</b></summary>

<br>

Not yet by default for `docker run -v` — those paths refer to the VM's
filesystem. You can copy files in with `docker cp` or over `hemvm ssh`,
build images from a local context with `docker build`, or opt in to
sharing one project directory at `/run/project` via `HEMVM_PROJECT` on
Hemlin OS 0.4.2+ ([details](docs/development.md#share-one-project-with-a-vm)).

</details>

<details>
<summary><b>Can I run linux/amd64 images?</b></summary>

<br>

The guest is native ARM64 running **Hemlin OS 0.4.2**, which enables
Rosetta translation for `linux/amd64` containers. The Kubernetes node
still reports `arm64`, so an `amd64` node selector won't match it.

</details>

<details>
<summary><b>Does it work on an Intel Mac?</b></summary>

<br>

Managed VMs are native ARM64 and need Apple silicon. On any Mac you can
still boot the x86_64 Hemlin OS live ISO under QEMU with `hemvm load iso`,
but it's emulated and slower.

</details>

<details>
<summary><b>Do I need Docker Desktop?</b></summary>

<br>

No. HemVM provides the engine. You only need the `docker` CLI
(`brew install docker`).

</details>

<details>
<summary><b>Where does my data live, and what does uninstall remove?</b></summary>

<br>

Each profile keeps its disk and state in its own folder in your home
directory (`hemvm profiles` lists them). `brew uninstall hemvm` removes only
the CLI and launcher. To delete a VM, run `hemvm delete NAME` after stopping it.

</details>

<details>
<summary><b>Something won't start. What now?</b></summary>

<br>

Run `hemvm doctor` first. It checks host prerequisites and guest health.
Run `hemvm logs` to collect launch logs and macOS crash reports for the
instance. Then [open an issue](https://github.com/PylotLight/hemvm/issues)
with the output.

</details>

## Project status

HemVM is **early (0.x)**. It's used daily for local Docker and k3s
development, but expect rough edges and breaking changes between minor
versions. These areas are still being tested or built:

- Mac folder sharing
- Docker Compose projects with published ports
- Host DNS and VPN access
- Sleep and wake

See the [readiness review](docs/readiness.md) for details. Bug reports and
feedback are very welcome.

## Documentation

- [Hemlin & HemVM user guide](https://github.com/PylotLight/hemlin/blob/main/docs/user-guide.md):
  daily Docker and k3s workflow, contexts, Thorn packages and presets
- [Package management (`hemvm pkg`)](docs/package-management.md):
  Thorn package store, platform reports, offline cache packs and embedded provenance
- [Resource model](docs/resource-model.md) · [Signed bundles and native boot](docs/native-images.md)
- [Developing HemVM](docs/development.md): source builds, unreleased
  features, test harnesses and releases
- [Lovablood on HemVM](docs/lovablood.md) covers Docker TCP forwarding
  in the source build, test results and remaining live checks.
- [Hemlin OS](https://github.com/PylotLight/hemlin): the guest OS, x86_64
  images and the NAS portal

## License

MIT. See [LICENSE](LICENSE).
