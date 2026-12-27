# HemVM

**HemVM — the macOS VM manager that runs Hemlin OS. CLI: `hemvm`.**

HemVM is the Blood-native virtualisation + VM-management layer for
macOS: lifecycle, profiles, networking/port-forwarding, Docker/k3s
integration, key-only SSH, and the native Apple Virtualization
launcher. It runs [Hemlin OS](https://github.com/PylotLight/hemlin-os)
by default; Hemlin also runs on other hypervisors and bare metal.
This repo was `hemlin-vm` until the N1b rename (the old slug
redirects).

```sh
brew tap pylotlight/tap && brew install hemvm   # tap once per machine, then install by name
hemvm start && hemvm status && hemvm ssh && hemvm stop
# Load/try an OS image without a lifecycle guest:
hemvm load iso --check                                   # x86_64 live ISO, verify + print QEMU argv
hemvm load iso --media usb-storage                       # …or the stick/ESP path
hemvm load native --images bin/runtime --instance ~/.hemlin-vm/native
```

On a Mac desktop session, `hemvm load iso` prefers a native **HemVM**
window: QEMU runs the simulated machine behind it while the app owns
display, resizing and keyboard/mouse input over a private connection.
Use `--display cocoa` for the stock QEMU window, `--display windowed`
for its resizable variant, or `--headless` for serial only. Host launch
diagnostics and Apple crash reports are collected by `hemvm logs`.

From a source checkout, build and run `bin/hemvm` (below), or use
`bash scripts/vm.sh` for the guest lifecycle and SSH.

## What this repo owns

| Path | Role |
|---|---|
| `cli/` | the `hemvm.cli` Blood package: lifecycle verbs, instance registry, native VZ supervisor/qualification, inventory audit, doctor. Completions + man page under `cli/completions/`, `cli/man/`. |
| `boot/` | path dependency only: the OS-owned `hemlin.boot` image contract, consumed so there is one source for it (canonical copy lives in hemlin-os). |
| `vm/` | guest template (`lima.yaml`), the native VZ launcher (`hemvm-vm.m`), the native x86 ISO console (`vm/console/`), guest service units and in-guest installer. |
| `scripts/` | build, lifecycle, docker/k3s connect, cutover, CI matrix (`scripts/ci.sh`). |
| `tests/` | mocked lifecycle/instance/docker suites + live-instance drills. |
| `deploy/`, `web/` | the nginx workload fixture and portal page used by the VM stages. |

The OS image build, `nasd/`, and boot qualification live in
[hemlin-os](https://github.com/PylotLight/hemlin-os); cross-repo
docs, the naming authority and integration runbooks live in the
[hemlin umbrella](https://github.com/PylotLight/hemlin)
(compatibility matrix, `docs/hemlin-rename.md` §9,
`docs/nas-hardware-install.md` §7.1, `docs/formula-plan.md`).

## Build and test

Tested on Apple Silicon with Blood 0.0.25 and Clang. The workspace
pin (`workspace.blood`) pins `toolchain: "0.0.25"`, so run
`blood toolchain install 0.0.25` once per machine.

```sh
mkdir -p bin
bash scripts/build-cli.sh            # bin/hemvm + bin/HemVM.app
bin/hemvm --help && bin/hemvm --version
(cd cli && blood test hemvm.cli && blood lint)
(cd vm/console && blood check && blood test && blood lint)
bash scripts/ci.sh                   # full matrix; stages skip cleanly
bash scripts/ci.sh blood-cli native-vm cli-lifecycle cutover docker-mock
```

Every CI stage degrades to SKIPPED with a reason when a dependency or
artifact is missing (no live guest, no OS image); `--strict` makes
skips fatal. The mocked suites never connect to a Docker engine or a
real transport.

## Identity and home scheme

- **Env:** `HEMVM_INSTANCE` is primary; `HEMLIN_INSTANCE` is its single
  compatibility alias. Disagreeing keys are reported (exit 2), never
  guessed. The same rule applies to the other VM-side keys
  (`HEMVM_SEED`, `HEMVM_BLOOD_BUILD_FLAGS`, …).
- **Lima homes:** every instance, including the default `hemlin` guest,
  uses `~/.hemlin-lima-<name>`; the default is
  `~/.hemlin-lima-hemlin`.
- **Native state:** the VZ instance tree is `~/.hemlin-vm`, and the
  lifecycle lock is `~/.hemlin-vm.lock`.
- **Docker contexts:** the instance context is `hemlin`; the native VZ
  endpoint context is `hemlin-native`.
- **Sentinels:** boot/ready markers use `HEMLIN_*`, and the seed format
  is `hemlin-host-v1`.

The former `~/.ferritin-lima-v2/ferritin` reference guest is not
discovered or moved by the CLI. `scripts/migrate-legacy-state.sh` performs
the separate on-disk migration: `migrate-on-disk` moves the Lima and native
trees, `redeploy-guest` republishes the purged guest state and units,
`recreate-fresh` establishes the Hemlin Docker contexts and lock, and
`refresh-native` refreshes the runtime artifacts, migrates the native state
disk, resets k3s/kubelet state, then restarts and verifies the native
instance.

## License

MIT — see [LICENSE](LICENSE).
