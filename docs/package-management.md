# Package management (`hemvm pkg`)

`hemvm pkg` drives the embedded [Thorn](https://github.com/anomalyco/thorn)
package engine directly through its Blood library API. It shares the same
default store (`~/.local/share/thorn`) and profile bin directory
(`~/.local/bin`) as the standalone `thorn` CLI, so packages installed with
either tool interoperate cleanly.

## Verbs

| Verb | Purpose |
|---|---|
| `hemvm pkg list` | List packages installed in the active profile |
| `hemvm pkg install NAME...` | Install packages (`name` or `name@version`) |
| `hemvm pkg uninstall NAME...` | Remove packages from the active profile |
| `hemvm pkg rollback` | Atomically swap back to the previous profile generation |
| `hemvm pkg search TERM` | Search the active registry |
| `hemvm pkg info NAME` | Inspect metadata, build kind, and declared platforms |
| `hemvm pkg versions NAME` | List indexed releases and aliases for a package |
| `hemvm pkg platforms [NAME...\|PROJECT]` | Report declared targets, unfiltered recipes, locked dependency steps, local cache records, and Hemlin guest-service eligibility (JSON) |
| `hemvm pkg refresh` | Fetch and verify a new registry snapshot from `THORN_REGISTRY_URL` |
| `hemvm pkg plan PROJECT` | Resolve a locked project's dependency graph and build platforms (JSON) |
| `hemvm pkg lock PROJECT` | Pin `project.js` inputs into `thorn.lock` |
| `hemvm pkg update PROJECT` | Refresh locked project pins |
| `hemvm pkg build PROJECT` | Build locked outputs in Thorn's sandbox (JSON) |
| `hemvm pkg sync PROJECT` | Replace the local profile from a locked project |
| `hemvm pkg pack PROJECT CACHE` | Export a locked closure and signed-digest index to `CACHE` (JSON) |
| `hemvm pkg restore CACHE SHA256` | Verify and import a packed cache from a directory or HTTPS URL (JSON) |
| `hemvm pkg gc [--apply]` | Preview unreferenced store/source records; `--apply` deletes them |

Exit codes mirror Thorn: `2` usage error, `3` build failure, `130` cancelled,
`1` other errors.

## Store paths and environment precedence

Every setting checks `HEMVM_THORN_*` first, then the legacy `HEMLIN_THORN_*`
alias, then Thorn's `THORN_*` variable, and finally the documented default.
If both `HEMVM_THORN_*` and `HEMLIN_THORN_*` are set to different values,
`hemvm pkg` fails closed with exit code `2` instead of guessing.

| Setting | Flag | Env precedence | Default |
|---|---|---|---|
| Store directory | `--home DIR` | `HEMVM_THORN_HOME`, `HEMLIN_THORN_HOME`, `THORN_HOME` | `~/.local/share/thorn` |
| Profile bin directory | `--bin DIR` | `HEMVM_THORN_BIN`, `HEMLIN_THORN_BIN` | `~/.local/bin` |
| Local registry checkout | `--registry DIR` | `HEMVM_THORN_REGISTRY`, `HEMLIN_THORN_REGISTRY`, `THORN_REGISTRY` | embedded snapshot (or refreshed mirror) |
| Registry remote URL | — | `HEMVM_THORN_REGISTRY_URL`, `HEMLIN_THORN_REGISTRY_URL`, `THORN_REGISTRY_URL` | `https://github.com/anomalyco/thorn-packages.git` |
| Offline mode | `--offline` | `HEMVM_THORN_OFFLINE=1`, `HEMLIN_THORN_OFFLINE=1`, `THORN_OFFLINE=1` | off |
| Build parallelism | — | `HEMVM_THORN_CORES`, `HEMLIN_THORN_CORES`, `THORN_CORES` | `4` (`1`–`16`) |

## Three separate promises

A Thorn recipe can make three independent claims that `hemvm pkg platforms`
keeps separate (see [next-stages.md](next-stages.md)):

1. **Host build support:** whether the recipe and its entire build closure
   compile on the current host (`host_platform`).
2. **Target output declaration:** the `platforms` array in `package.json`
   (for example `linux-amd64`, `linux-arm64`, `darwin-arm64`). A declared
   platform is a recipe claim, not proof of an already-built binary; recipes
   without a `platforms` array are reported separately under `unfiltered` and
   must be checked with `hemvm pkg plan`.
3. **Hemlin guest-service eligibility (`guest_service_abi: 1`):** Hemlin OS
   ships signed ABI 1 system deployments (`docker`, `k3s`, `runtime`, `nas`)
   verified by the guest importer independently of Thorn user packages.
   `hemvm pkg platforms` classifies every package into one of four classes:
   - `cli-only`: client CLI tools (`docker`, `docker-compose`, `kubectl`, `helm`,
     `kustomize`, `kind`, `minikube`); Hemlin ships the signed engine separately.
   - `guest-service-required`: system daemons or OS-owned services (`k3s`,
     `containerd`, `runc`, `samba`, `nfs-utils`, `zfs`, `openzfs`, `hemlin-nasd`)
     that must come from a signed Hemlin OS release or deployment, not a bare
     user package.
   - `guest-service-candidate`: portable user-space NAS/storage utilities
     (`smartmontools`, `nut`, `wireguard-tools`, `rsync`) that can be built via
     Thorn and paired with Hemlin OS supervision/rules.
   - `user-package`: standard user-space CLI/library packages.

### Examples

```sh
# Inspect declared Linux ARM64 packages vs unfiltered recipes and store count
hemvm pkg platforms --platform linux-arm64

# Inspect one package's metadata and available releases
hemvm pkg info blood
hemvm pkg versions blood

# Inspect a locked project's resolved dependency steps and platforms
hemvm pkg platforms ./my-project --platform linux-arm64
hemvm pkg plan ./my-project --platform linux-arm64 --offline
```

## Cross targets and air-gapped / mirror workflow

Use `--platform TARGET` with `platforms`, `plan`, `lock`, `update`, `build`,
or `pack` (supported targets: `linux-amd64`, `linux-arm64`, `darwin-arm64`,
`darwin-amd64`, `ios-arm64`, `ios-sim-arm64`, `windows-amd64`, `android-arm64`).

To transfer a locked project to an offline host or air-gapped CI runner:

```sh
# 1. On a connected machine: lock, build, and pack the closure
hemvm pkg lock ./project
hemvm pkg pack ./project ./cache-out
# -> prints {"digest":"<sha256>","total":...,"added":...}

# 2. On an offline machine: restore with the pinned index digest and build with zero downloads
hemvm pkg restore ./cache-out <sha256> --offline
hemvm pkg build ./project --offline
hemvm pkg sync ./project --offline
```

To point at a local mirror checkout instead of the embedded registry, pass
`--registry /path/to/thorn-packages` (or set `HEMVM_THORN_REGISTRY`).

## Embedded registry provenance

HemVM vendors `thorn/` and `thorn-packages/` with exact upstream revisions,
tree hashes, and file counts pinned in [release/thorn.manifest](../release/thorn.manifest).
During builds:

- `thorn/scripts/registry-digest` hashes every staged recipe, `package.json`,
  `.index/*.json`, and `VENDORED` (including additions and removals).
- `tools/build.blood` and `bootstrap.blood` include that digest in the SDK
  `.stamp` so any registry-only edit invalidates a warm SDK build.
- `thorn/build.sh` stages `thorn-packages/` (excluding discovery-only
  `resolve.js`) into the embedded runtime archive alongside `.revision`,
  `.revision-time`, and `.digest`. When an embedded snapshot is newer than a
  previously refreshed `~/.local/share/thorn/registry` mirror, Thorn selects
  the newer embedded snapshot automatically.
