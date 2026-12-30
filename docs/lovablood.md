# Lovablood on HemVM

**Engineering report · 31 December 2026 · Apple silicon · 0.7.0 candidate**

[Open the briefing](lovablood.html) · [Build isolation experiment](build-isolation.md) · [Live test](../tests/lovablood-vz.ts)

## Decision

**Ready for a native Mac trial. Keep Lovablood compatibility unconfirmed.**
The source build now handles the two TCP publications required by
[Lovablood's launcher](https://github.com/adirbenyossef/lovablood/blob/main/scripts/docker.sh).
The CLI, forwarding rules and command construction passed offline checks.
The host denied socket listeners and lacked native virtualization, so this
run could not establish that a browser can reach Studio or that its nested
sandbox works on Hemlin 0.4.2.

The most useful next result is a successful Studio load and isolated example
build on the pinned guest. A new VM backend, broad Mac directory sharing and
changes to the guest kernel can wait for evidence from that run.

## What changed

| User need | Source build behaviour |
| --- | --- |
| Open Studio on 4600 and reserve 4601 for Lab | Poll the running containers on the selected VM's own Docker socket every five seconds, including Docker-only boots. Use Docker's published port. A container exposing 8080 at 4600 appears on the Mac at 4600. |
| Reach a service bound to guest loopback | `hemvm forward GUEST_PORT [HOST_PORT]` opens a foreground SSH tunnel from Mac loopback to guest loopback. The existing `cluster forward` continues to use the VM interface. |
| Avoid collisions and stale processes | Docker and k3s share a port allocation check. Existing listeners keep priority. k3s gets first choice on simultaneous new requests. OpenSSH handles bind failures. The supervisor warns, retries and cancels stale forwards over one per-profile control socket. Closing the SSH transport releases its listeners. |
| Keep profiles independent | Discovery uses `./docker.sock` in the profile directory and Docker Engine API v1.47. An unsuccessful poll keeps the previous list and logs a warning. A successful empty list removes that source's forwards. |

**Limits.** Automatic discovery considers the lowest 64 distinct TCP publications
from 1024 through 65535 on guest IPv4 loopback or wildcard. It skips reserved
ports. UDP, IPv6-only and specific non-loopback bindings are outside this
path. Mac listeners bind only to `127.0.0.1`. A guest wildcard publication
can still be reachable on other guest interfaces. Prefer guest loopback.
When Docker discovery stays unavailable, old listeners can remain until
the next good poll or VM shutdown. See `~/.hemvm/NAME/supervisor.log`.

## Verification record

| Check | Result | Evidence and scope |
| --- | --- | --- |
| Blood 0.0.28 | PASS | `blood check hemvm.cli` and `blood run tools -- build cli` succeeded. The linker warned that cached libraries target newer macOS versions than 15.0. This run gives no compatibility evidence for older Macs. |
| Blood CLI suite | PASS | 37 tests with verdict caching disabled. Covered publication filters, port remapping, duplicate entries, empty and malformed input, reserved ports, k3s collisions and SSH arguments. OpenSSH accepted both control requests in configuration mode. A missing master correctly left the port unclaimed. |
| Local CI | PASS | All seven repository stages passed after the terminal fixture waited for the actual quit prompt. The stage called `native-vm` runs CLI tests without booting VZ. |
| Bun offline suite | PASS | 26 tests in five files, 341 assertions. The first run hit a denied Git hard link. All 26 passed together on the approved rerun. The context fixture records SSH arguments with a stand-in executable. |
| Completion scripts | PASS | `zsh -n` and `fish -n` accepted both scripts. |
| Signed guest fallback | PARTIAL | Checked the cached Hemlin 0.4.1 key and manifest against the pins from `8ddfc8d`. Enrollment succeeded. Offline QEMU TCG reached `HEMLIN_DOCKER_READY`, `HEMLIN_K3S_READY`, `HEMLIN_BOOT_OK` and `HEMLIN_STATE_UNMOUNTED` with exit 0. This was a standard boot with k3s. |
| Pinned 0.4.2 and native networking | BLOCKED | The release host failed DNS resolution. The cached guest's native launcher reported `Virtualization.framework unavailable`. QEMU could not bind its SSH port. TCP and Unix listener probes returned `EPERM` even after escalation. |
| Lovablood | UNVERIFIED | The live test stopped at the 4600 bind check. No Studio or Lab response, real Docker publication, bubblewrap result, MCP session, generated app or cloud operation was observed. |

The two disposable profiles were removed. Docker's active context was
`default` before and after. The system installation and release pins are
unchanged. Gemini Helium reviewed the forwarding changes and found no
release-blocking security defect. The review identified resource limits
and cleanup issues. Docker discovery now caps responses at 4 MiB and
selects ports deterministically. The supervisor reserves the configured
SSH port, defers further control requests after a two-second budget,
and retains an occupied port when cancellation fails. A request already
in flight can take up to two more seconds. Malformed Kubernetes listings
leave existing forwards intact. Socket cleanup preserves regular files.
The live fixture now uses a minimal environment and stops the manual
tunnel group independently of VM shutdown. No host security settings changed.

**Release status.** Hold publication until the pinned 0.4.2 live test passes,
including the occupied-port recovery check. The remote branch and proposed
tag could not be checked because GitHub DNS failed. Validate the archive,
formula digest and installed binary as described in [development](development.md#releasing).

## Reproduce

From the HemVM checkout with the staged Thorn SDK and Blood 0.0.28, run

```sh
blood check hemvm.cli
blood run tools -- build cli
(cd cli && BLOOD_NO_VERDICT_CACHE=1 blood test hemvm.cli)
bun test tests/*.test.ts --timeout 45000
```

On an Apple silicon Mac with working VZ, Docker CLI, curl, network access,
the native launcher and free local ports 4600, 4601 and 14600, run either
the transport test or the full test with a reviewed local checkout.

```sh
bun tests/lovablood-vz.ts
bun tests/lovablood-vz.ts /absolute/path/to/lovablood
```

Both modes create a temporary home and a fresh 4-vCPU, 8-GiB Docker-only
guest. A BusyBox HTTP server must return a unique value on both published
ports and manual port 14600. The test holds Mac port 4601 until the
supervisor logs a conflict, checks Docker still responds, then releases
the port and requires recovery. The automatic listeners must close after
container removal. The full mode also builds the app, checks ARM64,
runs `bwrap --unshare-all` with `prlimit`, starts Studio with a named
volume and checks HTTP, `doctor` and MCP initialization. The harness stops
the profile and removes its temporary home on normal cleanup. It never
requests model keys. A Lab publication alone does not prove the trial app
started. Exercise the [Studio example](https://lovablood.dev/docs/studio.md)
and a trial separately before claiming end-to-end support.

For a manual trial using the rebuilt CLI and the reviewed checkout, run

```sh
bin/hemvm -p studio start --docker-only --cpu 4 --memory 8 --no-activate
# In a separate terminal inside the Lovablood checkout
DOCKER_CONTEXT=studio scripts/docker.sh
# From the HemVM checkout, if 4600 is occupied on the Mac
bin/hemvm -p studio forward 4600 14600
```

Open `http://127.0.0.1:4600/` or the alternate `http://127.0.0.1:14600/`.
Stop the foreground tunnel with Ctrl-C. Run `bin/hemvm -p studio stop`
from the HemVM checkout to keep the profile disk for later use.

## Security and remaining work

- [Lovablood's sandbox](https://github.com/adirbenyossef/lovablood/blob/main/cli/machine.blood)
  needs Linux namespace support. Its launcher relaxes Docker's seccomp
  and system-path protections for that container. The live harness scopes
  those options to disposable app containers. A VM reduces exposure but
  cannot guarantee sandbox safety. Keep the Docker socket, host directories
  and credentials out of the workload. The normal upstream script forwards
  several provider environment variables, so use a clean shell for a trial.
- Mac-hosted Ollama remains a separate issue. Docker's host gateway points
  into the guest. These tunnels carry traffic from Mac to guest. Avoid
  exposing a Mac model endpoint broadly. Design an explicit opt-in reverse
  route if local inference is required.
- Test Docker and k3s together with a real LoadBalancer and verify that
  busy ports recover after release. Then verify Lab on 4601 and persistence
  through a container restart. Record the exact Lovablood commit and guest
  version with any upstream compatibility claim.

Implementation references include the [supervisor](../cli/native.blood),
[command parser](../cli/main.blood), [managed SSH](../cli/managed.blood)
and [context fixture](../tests/context.test.ts).
