# Sizing a HemVM profile

Each profile is a separate Linux VM under `~/.hemvm/<name>`. Creating
another profile gives you an empty workspace with its own disk, keys,
containers and Kubernetes state. The downloaded release cache is shared.
The table describes HemVM 0.6.0 and later. Earlier builds defaulted to
32 GiB for new disks. Check `hemvm start --help` for the installed defaults.

| Setting | Default | What happens on your Mac |
| --- | --- | --- |
| Virtual CPUs | 2 | macOS schedules up to this many virtual CPUs on shared cores. Idle CPUs leave time for other apps. |
| Memory | 4 GiB | The VM sees a fixed amount of RAM from boot until shutdown. Budget for the full amount while it runs. |
| Disk | 50 GiB | The sparse disk takes space for filesystem metadata and written blocks. Its capacity is fixed at creation. |

Try the defaults for light development. For parallel builds, increase the
CPU count. If workloads run out of memory, stop the VM and increase RAM.
Leave memory for macOS and any other running profiles. The native launcher
does not dynamically shrink the VM's memory when a container exits.

```bash
hemvm -p dev stop
hemvm -p dev start --cpu 4 --memory 8
```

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
