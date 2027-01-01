# Android application builds

The source CLI runs a project's Gradle wrapper in a fresh Docker container and
prints one absolute output path per APK or Android App Bundle. Gradle and Docker
logs go to stderr. A failed build, missing artifact or failed signing step
returns a nonzero status and leaves the requested output directory unpublished.

## First build

Use a [source build](development.md#building-from-source), Bun, and the Docker
CLI. From the HemVM checkout, start a dedicated profile once.

```sh
bin/hemvm -p android start --docker-only --no-activate --cpu 4 --memory 8 --disk 64
bin/hemvm -p android android build /path/to/app
```

The profile stays running for later jobs. Stop it with
`bin/hemvm -p android stop`. The default Docker context for this command is
`hemlin`, or the name from `HEMVM_INSTANCE`. Use `-p NAME` or `--context NAME`
to target a running profile or another trusted Docker context. The job never
changes the active context. A remote context receives the sources and, for
signed builds, the signing credentials.

Docker pulls [Cirrus Labs' SDK image](https://github.com/cirruslabs/docker-images-android)
on demand. The default `ghcr.io/cirruslabs/android-sdk:36` includes OpenJDK 21,
API 36 and Build Tools 36.0.0. It uses `linux/amd64` by default for Cirrus's image (so Apple silicon needs
Rosetta enabled in the guest). Custom `--image` references omit `--platform`
unless requested, so a native `linux/arm64` image runs without emulation. Pass
`--platform linux/amd64` or `--platform linux/arm64` to override explicitly. The wrapper must run on
Java 21 (Gradle 8.5 or newer). The first build needs network access for the
Gradle distribution, plugins, dependencies and any additional SDK packages.
Use `--image REF` for a compatible trusted image, for example one with an NDK.
It needs Bash, tar, a JDK, the SDK and the same `ANDROID_HOME` and
`ANDROID_BUILD_TOOLS_VERSION` conventions. Review the SDK license before use.

## Job inputs and outputs

```sh
bin/hemvm android build ./mobile --context android \
  --task :app:assembleDebug --output ./artifacts/job-42
```

- The project defaults to the current directory. Include `gradlew`, its wrapper
  JAR and properties, settings, modules and all required source files. One task
  runs per job. The default is `assembleDebug`.
- HemVM copies regular files, including uncommitted and ignored files, via
  Docker stdin. No Mac directory mount is required. It skips symlinks, Git
  metadata, directories named `build`, common IDE and Gradle caches, previous
  `hemvm-android` results, `local.properties`, common signing properties,
  `.env` files and common private key extensions. Review the project before
  sending it. Other files such as `gradle.properties` can contain credentials.
- Only APKs and AABs under module `build/outputs` trees are exported. Paths
  retain module and variant names. Choose a new output directory for each job.
  The default is `PROJECT/hemvm-android/<job-id>/`.
- Two Docker volumes per project path retain the Gradle home and Android user
  state, including the debug key. Jobs sharing that path must trust one another.
  Pass `--cache-dir PATH` (repeatable, e.g. `--cache-dir /root/.blood`) to
  persist additional project-scoped toolchain caches. Use `--no-cache` for
  disposable jobs (cannot be combined with `--cache-dir`). This also creates a
  new debug identity.

## Script builds (non-Gradle projects)

Projects with their own build script (for example a shell script driving
`aapt2`, `javac`, `kotlinc` and the NDK directly) can use `--command` instead
of a Gradle task. The command runs with `bash -ec` in `/workspace` after the
same source staging, and `--artifact` globs (workspace-relative, repeatable)
select the APK/AAB files to export. `--command` and `--task` are mutually
exclusive, and `--artifact` requires `--command`.

```sh
bin/hemvm android build /path/to/project --context android \
  --image my-script-builder:local \
  --command 'ACTWIRE_SIGNING=deferred ./apps/android/build.sh' \
  --artifact 'apps/android/build/apk/*.apk'
```

Use `--image` for a trusted image that adds the extra toolchains the script
needs (for example SDK platform/build-tools versions, an NDK, Kotlin or
Blood) on top of the SDK image conventions above — the offline signer reuses
the same image, so keep `ANDROID_HOME` and `ANDROID_BUILD_TOOLS_VERSION`
working. Signing with `--keystore`/`--alias` applies to script jobs exactly
as it does to Gradle jobs.

## Release signing

Build an **unsigned** release variant. Supply a JKS or PKCS12 keystore outside
the project and inject `HEMVM_ANDROID_STORE_PASSWORD` from the job's secret
store. Set `HEMVM_ANDROID_KEY_PASSWORD` only if the key password differs.
Passwords must be nonempty single lines.

```sh
bin/hemvm android build ./mobile --context android \
  --task :app:bundleRelease --output ./artifacts/release-42 \
  --keystore "$HOME/.keys/upload.jks" --alias upload
```

With signing enabled the default task is `assembleRelease`. Select one module and
variant producing exactly one file. Split APKs require separate jobs. Configure
projects that load release secrets during Gradle configuration to allow unsigned
builds first.

HemVM starts a second container with networking disabled, a read-only root
filesystem, no build volumes and a 1 GiB temporary filesystem. It streams the
passwords, keystore and artifact over stdin. The signer aligns and signs APKs
with `zipalign` and `apksigner`, or signs AABs with `jarsigner`, then verifies
the result and prints the signing certificate fingerprints (`--print-certs`).
Only the signed file is published, with a `-signed` suffix.

Use trusted projects, engines and images. The signer has access to the key,
and a project controls the bytes you sign. Pin an audited image by digest with
`--image` for production. Keep the signing key outside all shared project
directories. The signer needs room in its temporary filesystem for the input,
aligned copy and signed output.

## Verification

```sh
ANDROID_TEST_CLI=bin/hemvm bun test tests/android.test.ts
bun tests/android-live.ts android
```

The first command runs offline fixtures. The second needs a running context
named `android` and network access. It creates a temporary Gradle project and
throwaway key, builds both release formats, checks the exported certificates
and removes the fixtures.
