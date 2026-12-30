# Sizing a HemVM profile

Each profile is a separate Linux VM under `~/.hemvm/<name>`. Creating
another profile gives you an empty workspace with its own disk, keys,
containers and Kubernetes state. The downloaded release cache is shared.
The table describes HemVM 0.6.0 and later. Earlier builds defaulted to
32 GiB for new disks. Check `hemvm start --help` for the installed defaults.

| Setting | Default | What happens on your Mac |
| --- | --- | --- |
| Virtual CPUs | 2 | macOS schedules up to this many virtual CPUs on shared cores. Idle CPUs leave time for other apps. |
| Memory | 4 GiB | Fixed at boot by default and released on shutdown. Set `--memory-min` to reclaim idle RAM automatically with Apple Virtualization memory ballooning. |
| Disk | 50 GiB | The sparse disk takes space for filesystem metadata and written blocks. Its capacity is fixed at creation. |

Try the defaults for light development. For parallel builds, increase the
CPU count. If workloads run out of memory, stop the VM and increase RAM.
Leave memory for macOS and any other running profiles. By default the native
launcher keeps guest RAM fixed until shutdown; pass `--memory-min` to opt into
automatic memory ballooning.

```bash
hemvm -p dev stop
hemvm -p dev start --cpu 4 --memory 8 --memory-min 2
```

## Automatic memory ballooning (`--memory-min`)

Native ARM64 profiles support Apple Virtualization's `virtio-balloon` device
when `--memory-min` is configured to a floor from `2` GiB up to below
`--memory`. Pass `--memory-min 0` while stopped to return to fixed RAM.

- **Boot at ceiling:** The VM boots with the full `--memory` ceiling so startup
  and bursty builds have immediate headroom.
- **Gradual idle reclaim:** Every 5 seconds the supervisor reads guest
  `/proc/meminfo` over the instance's authenticated SSH control socket. After
  three consecutive samples with at least 1,792 MiB of `MemAvailable`, it steps
  the target down by 256 MiB toward `--memory-min`.
- **Fail-safe restore:** If guest `MemAvailable` drops below 1,024 MiB, guest
  measurements fail, or the supervisor stops refreshing its private
  `balloon.target` lease within 45 seconds, the launcher immediately requests
  the full `--memory` ceiling back.

## Disk space

In a local test, a new 50 GiB disk used about 263 MiB on the Mac before
its first boot. Actual usage varies with the filesystem and workload.
A 100 GiB disk can eventually use the entire 100 GiB.
Leave room for the downloaded release, VM files and other profiles.
Deleting files inside the VM may free space for the guest without reducing
the disk file's physical footprint on macOS. Use `du -h` to see the space
occupied by the disk, and `hemvm list` to see its configured capacity.

```bash
hemvm -p builds start --disk 100
du -h ~/.hemvm/builds/state.ext4
```

Stopping a profile releases its CPU and RAM and keeps the disk.
An existing disk retains its original size, including older 32 GiB disks.
For another capacity, choose **Profiles → Create profile** in `hemvm i`
or run `hemvm -p builds-2 start` with a fresh lowercase name. Move any data you need separately before deleting an old profile.

## Intel containers

The guest runs ARM64. Auto uses Rosetta for Intel (amd64) images when
both the Mac and the guest support it. Otherwise the VM starts with
ARM64 support only. Off skips Rosetta. Require stops startup if the Mac
cannot share Rosetta or the guest cannot confirm that it registered it.
These choices are stored as `auto`, `arm64` and `rosetta` respectively.
