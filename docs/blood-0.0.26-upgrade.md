# HemVM on Blood 0.0.26

Install the [release](https://github.com/anomalyco/blood/releases/tag/v0.0.26)
once. From a clean source checkout, stage the generated workspace members
before invoking the tools package:

```sh
blood toolchain install 0.0.26
blood run bootstrap.blood
cd tools
blood run -- build sdk
blood run -- build cli
blood run -- build boot
```

`build sdk` refreshes an earlier SDK. Its `thorn/sdk/BLOOD_VERSION` must
agree with `thorn/scripts/blood-version` and the version printed by the
compiler in `thorn/sdk/BLOOD`. The SDK is generated and ignored. The
committed inputs are `thorn/project.js`, `thorn/thorn.lock` (including
both archive SHA-256s), the workspace manifests and vendored sources.
The library build uses the checked-in dependencies so an upstream refresh
cannot undo `verify`'s `Storable` bounds.

The root `package.blood` selects `hemlin.boot.main` because `hemlin.boot`
also supplies helpers to `hemvm.cli` and `hemvm.tools`. Since 0.0.26 a
dependency's own `entry` cannot grant `std.sys.Host` to its program.
The CLI and tools retain their own entry points.

When invoking another `blood` launcher from `blood run`, remove the
parent's `BLOOD_TOOLCHAIN_ACTIVE` marker so the child resolves its own
pin. Otherwise the Homebrew launcher can compile boot and the Mac console
with its bundled compiler (0.0.19 on the upgrade host). On 0.0.26 the
original `Fs.lock_path` and all four `@export` callbacks work.

For the workspace suite run `blood test` from the root. The slots test
needs QEMU, e2fsprogs, `bin/hemlin-boot` and `bin/os-daemon`. For the full
matrix run `(cd tools && blood run -- ci)`. Set `HEMVM_NATIVE_IMAGES` to
the absolute path of Hemlin's `bin/nas-full` if the native boot fixture
is in the sibling checkout. See the [cross-repository upgrade record](https://github.com/PylotLight/hemlin/blob/main/docs/blood-0.0.26-upgrade.md)
for release verification and gate results.
