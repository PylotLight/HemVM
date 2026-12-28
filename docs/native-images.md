# Signed ARM64 bundles and native boot

Build the matching profile in Hemlin with `blood run tools -- build runtime --target runtime`
or `--target nas-full` on a Linux ARM64 builder. The runtime starts Docker and
k3s on boot without NAS services. The NAS image starts the portal and restores
NAS state. Old combined images fail validation.

## Stage a release

Use OpenSSL 3 or newer on PATH and curl 8.4 or newer for HTTPS downloads.
On macOS, use the Homebrew versions of both tools.

Use an Ed25519 signing key in PEM format outside the release directory.
From the HemVM checkout, pass the complete build directory and a new output
directory. Keep the public verification key on an independently trusted path.

```sh
blood run tools -- artifact publish "$images" "$private_key" "$release"
```

The command creates a local directory with exactly `Image`, `rootfs.ext2`,
`MANIFEST` and `MANIFEST.sig`. It checks profile, payload and both file digests
before moving the directory into place. Upload those four files together
to a versioned HTTPS directory. The command itself performs no upload.

## Acquire and check

Set `source` to a local release directory or an HTTPS directory without
redirects. Pin the expected version and profile independently of the source.
Use a new destination under an existing private directory.

```sh
blood run tools -- artifact acquire "$source" "$public_key" runtime "$version" "$runtime"
bun tests/runtime-qemu.ts "$runtime"
bin/hemvm native qualify --images "$runtime"
```

The QEMU test uses an isolated network and an 8 GiB sparse temporary disk.
It checks Docker and k3s readiness, state unmount and the same SSH host key
across two boots. Apple virtualization qualification also checks client
forwarding, a Docker volume, Kubernetes state and a LoadBalancer route.

For NAS, select its own source and a distinct instance directory.

```sh
blood run tools -- artifact acquire "$nas_source" "$public_key" nas-full "$version" "$nas"
bin/hemvm native test-qemu --images "$nas"
bin/hemvm native test --images "$nas"
bin/hemvm native run --images "$nas" --instance "$HOME/.hemlin-vm/nas"
```

Acquisition verifies the Ed25519 signature. Direct `native` commands trust the
local manifest and check hashes and embedded metadata. Protect the acquired
directory from changes. Keep each verified version separately and test it
with a disposable disk before changing versions. Use a stopped, backed-up
instance for upgrades. Reusing an earlier bundle selects its kernel and
root filesystem only. It does not reverse writes to the state disk.

Use a separate private instance for the cluster, for example
`bin/hemvm native run --images "$runtime" --instance "$HOME/.hemlin-vm/cluster"`.
Keep the state disk, profile marker, client key and enrolled host key together.
An existing state disk without a matching marker is refused before image
replacement. Leave such an instance intact and use a fresh directory.
