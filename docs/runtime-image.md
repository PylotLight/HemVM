# Minimal Hemlin App Runtime Image

`hemvm runtime-image` builds a minimal `linux/arm64` OCI container runtime
directly from a verified Hemlin OS `rootfs.ext2` — without `ubuntu:24.04` or
`apt`. It is generic for any compiled Blood, C, C++, Rust, or Go Linux service
that needs glibc, `curl` + OpenSSL TLS, Mozilla root CAs, and IANA time zones.

## Quick start

```sh
# Build and load hemlin-runtime:latest into the active Docker engine
hemvm runtime-image

# Or write a loadable OCI tarball from a specific Hemlin bootstrap
hemvm runtime-image \
  --bootstrap ~/.hemvm/.cache/v0.4.2/hemlin-os-0.4.2-aarch64-bootstrap \
  --tag hemlin-runtime:latest \
  --output dist/hemlin-runtime.tar

# Distroless variant (omits busybox/sh and prlimit; keeps glibc, curl, TLS, tzdata)
hemvm runtime-image --profile distroless --tag hemlin-runtime:distroless
```

## Profiles and defaults

| Profile | Included | Default user | Typical uncompressed layer |
|---|---|---|---|
| `minimal` (default) | Hemlin glibc + `libstdc++`/`libgcc_s`/`libatomic`, `curl`, OpenSSL 3, Mozilla CA bundle (`/etc/ssl/certs/ca-certificates.crt`), IANA `tzdata` (`/usr/share/zoneinfo`), BusyBox (`0755`, setuid stripped) + `sh` + `prlimit` | `65534:65534` (`nobody`) | 16.54 MiB |
| `distroless` | Same glibc, `curl`, OpenSSL 3, CA bundle, and `tzdata`, with no shell or BusyBox | `65534:65534` (`nobody`) | 15.15 MiB (~12.6 MiB with `--no-tzdata`) |

Compare with `ubuntu:24.04` + `apt install ca-certificates curl tzdata tzdata-legacy` (~95–115 MiB uncompressed).

Security defaults applied on every build:
- Verifies `rootfs.ext2` against `MANIFEST` SHA-256 whenever a bootstrap directory or `--manifest` is supplied.
- Strips setuid/setgid bits (`04755` → `0755` on BusyBox).
- Omits kernel modules, Dropbear SSH, init scripts, iptables/conntrack tools, and host accounts (`probe`, `thorn`).
- Runs as non-root `65534:65534` (`nobody`), compatible with `docker run --read-only --tmpfs /tmp`.

## Optional runtime base in multi-stage app Dockerfiles

Keep `ubuntu:24.04` and `hemlin-runtime` interchangeable via a single build
argument (for example in exported Blood / Lovablood web app Dockerfiles):

```dockerfile
ARG RUNTIME_IMAGE=hemlin-runtime:latest

FROM ubuntu:24.04 AS build
# ... compile your Blood/native linux/arm64 server into /src/dist ...

FROM ${RUNTIME_IMAGE}
COPY --from=build /src/dist /app
WORKDIR /app
USER 65534:65534
EXPOSE 8080
CMD ["./server", "--public"]
```

Switch back to Ubuntu at any time without editing the Dockerfile:

```sh
docker build --build-arg RUNTIME_IMAGE=ubuntu:24.04 -t myapp:ubuntu .
```

## Thorn package gaps & interim strategy

HemVM's vendored `thorn-packages` snapshot (from `anomalyco/thorn-packages`)
covers many developer tools, but still has specific gaps for a pure-Thorn
`linux-arm64` app/builder stack:

| Gap in `anomalyco/thorn-packages` | Needed for | Interim solution in HemVM |
|---|---|---|
| `tzdata` (IANA zoneinfo) | Timezone-aware scheduled jobs (`America/New_York`, etc.) | `hemvm runtime-image` bundles host `/usr/share/zoneinfo` (or `--tzdata DIR`) until Hemlin OS enables `BR2_PACKAGE_TZDATA=y` or Thorn adds `tzdata`. |
| `ca-certificates` | Outbound HTTPS verification | Extracted directly from Hemlin OS's signed `rootfs.ext2` (`/etc/ssl/certs/ca-certificates.crt`). |
| `linux-arm64` targets in `openssl`, `curl`, `clang-bootstrap` (plus `wasm-ld` link) | Pure-Thorn Linux ARM64 app builds & disposable Blood build workers | Runtime glibc/`curl`/`openssl` come directly from Hemlin's signed `rootfs.ext2`. Studio's full toolchain container remains on `ubuntu:24.04` as the zero-friction default. |
| `bubblewrap` and `procps-ng` (`pgrep`) | Only needed if replacing Ubuntu inside Lovablood's Studio container | Not needed for `hemlin-runtime` app containers or disposable VZ build workers (where the VM itself is the sandbox). |

Worth opening upstream on `anomalyco/thorn-packages`:
1. **`tzdata` and `ca-certificates` packages** (small, arch-independent data packages useful across every Linux target).
2. **`linux-arm64` support** in `openssl`, `curl`, and `clang-bootstrap` (with `bin/wasm-ld` linked alongside `ld.lld` for Blood WebAssembly builds).

## Verified Apple VZ benchmark (Hemlin 0.4.1)

Measured on Apple silicon VZ with a compiled ARM64 Blood HTTP server
(`hemlin-nasd`, 213 KiB) packaged `FROM hemlin-runtime:distroless` and run with
`--read-only --tmpfs /tmp -m 256m --cap-drop ALL --security-opt no-new-privileges`:

| Metric | Observed |
|---|---|
| `hemlin-runtime:minimal` layer | `16.54 MiB` (34 libs, `curl 8.23.0`, OpenSSL `3.5.10`, CA bundle, `tzdata`, BusyBox) |
| `hemlin-runtime:distroless` layer | `15.15 MiB` (28 libs, zero shell) |
| Offline `docker build` (`blood-app:hemlin`) | `2.0 s` |
| Container cold start | `292 ms` |
| Live HTTP container footprint | `696 KiB` RAM (`1` PID, `0.04%` CPU) |
| Auto loopback forward (`-p 127.0.0.1:18460:8199`) | Ready on Mac `127.0.0.1:18460` in `2 s`, closed `1 s` after `docker stop` |
| Timezone check (`TZ=America/New_York`) | `EST` (distinct from `UTC`) |

## Generic Docker-only VM template

In `hemvm i`, choosing **New VM → 4 (`docker-dev`)** creates a generic ARM64
Docker-only workstation profile (`4 vCPU`, `2–8 GiB` VZ memory ballooning,
`50 GiB` sparse disk, k3s skipped) suited for container builds, `hemlin-runtime`
apps, or AI app builders such as Lovablood.
