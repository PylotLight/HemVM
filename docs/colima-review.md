# Colima review — the reference for what Ferritin must support/replace

Status: 2026-12-27 overnight shift (research agent, astra reviews).
Method: shallow clone of `github.com/abiosoft/colima` at the installed
version — tag `v0.10.3` = commit `00f6c29` (matches `colima version`
and the Homebrew binary; lima 2.3.2) — read in
`/private/tmp/colima-review`, cross-referenced read-only against the
live `~/.colima` instance (`limactl list`, `colima status`, the rendered
`lima.yaml`, host process table). Feeds the layers named in
[stack-map.md](stack-map.md): colima is today's **ferritin-host**
candidate reference on top of consumed **lima** (**ferritin-vm** layer).

Note on layout: v0.10.3 has no `pkg/colima`; the verbs live in
`cmd/*.go`, the lifecycle in `app/app.go` + `cli/chain.go`, the lima
integration in `environment/vm/lima/`, runtimes in
`environment/container/{docker,containerd,incus,kubernetes}`, defaults in
`embedded/defaults/`. The task's verb list (profiles/port-forward/
kube-context/mounts) maps to flags and start-time behaviour, not
standalone verbs — see the matrix.

## 1. What colima 0.10.3 is

A macOS-first product layer over lima: one CLI (`colima`) that renders a
lima.yaml per profile, starts a VM, provisions a container runtime
(docker/containerd/incus/none) and optionally k3s, then activates host
contexts (docker context, kubectl context, incus remote). Everything is
an ordered `cli.ActiveCommandChain` with stages, retries and
non-fatal warnings (`cli/chain.go`). Verbs in v0.10.3:

`start` `stop` `restart` `delete` `status` `list` `ssh` `ssh-config`
`template` `kubernetes` (start/stop/delete/reset) `daemon` (start/stop)
`clone` `prune` `update` `nerdctl` `model` (setup/serve) `version`
`completion`. Profiles are `-p/--profile` (or the first arg), not a
verb; mounts are `--mount`; port forwarding is config + `--port-forwarder`.

Start order (`app/app.go`): VM start → after-boot provision scripts →
runtime provision → runtime start → ready provision scripts → persist
runtime + kubernetes config → generate ssh_config. Stop/delete run in
reverse. First start: render lima config → `limactl disk create`
(runtime disk) → download image → write `networks.yaml` →
`limactl start --tty=false`. Resume: re-render, sync disk size,
`limactl start <id>`.

## 2. Feature matrix

Verdicts: **SUPPORT** = ferritin supports it at parity (or deliberately
narrower with a reason) · **REPLACE** = ferritin ships its own native
piece · **SKIP** = not needed for the exit criteria today.

| Colima feature | What it does | Ferritin today | Verdict |
|---|---|---|---|
| `start/stop/restart/delete` lifecycle | Chain-ordered VM→runtime→k8s start, reverse stop; resume vs create paths; `--force` | `bin/ferritin` verbs `start/status/stop/check/smoke/benchmark` + `scripts/vm.sh`; explicit Create/Boot/Deploy/Refuse state machine; drift refusal (`cmp vm/lima.yaml`); `tests/lifecycle.sh --disposable` | **SUPPORT** — keep the drift refusal; colima has no equivalent gate |
| Profiles (`-p`, `COLIMA_HOME`, `clone`) | Multiple instances, per-profile config dir under `~/.colima/<name>`, lima id `colima[-name]` | Single instance; `cli/main.blood` says so ("Only one local instance is managed"), LIMA_HOME enforced by `scripts/vm.sh` | **CLOSED** (item 14 Phase A, `52f470f`…`5b95679`): `-p` selection + `list`/`profiles`/`clone` shipped, per-instance LIMA_HOME + drift refusal — see [instances.md](instances.md); ferritin's one-template model kept |
| Template (`colima template`, `--edit`, `--save-config`) | User-editable `~/.colima/_templates/default.yaml` seeded from embedded defaults, editor flow, abort-file guard | One pinned `vm/lima.yaml` (Fedora 45 image + SHA-256 digest, docker provision, probes) | **SUPPORT** — one template is the right scope until profiles exist |
| Runtime choice docker/containerd/incus/none | Runtime is fixed at create; containerd uses embedded nerdctl-full 2.4.5 archives; incus socket forwarding | Moby docker engine + k3s via cri-dockerd; no containerd/incus/none | **SKIP** containerd/incus; docker+k3s is **SUPPORT** |
| k3s (`-k`, `kubernetes` verbs) | Download pinned k3s binary + airgap images, `k3s-install.sh`, random persisted listen port, `--docker`/containerd endpoint, traefik disabled by default (v1.35.0+k3s1) | `scripts/k3s-install.sh` pinned v1.37.4+k3s1 with SHA-256 check, `ferritin-k3s.service`, traefik disabled, ServiceLB ([k3s.md](k3s.md)); verbs `cluster-up/cluster-status/cluster-connect` | **SUPPORT**; gap: no `cluster-reset`/`cluster-delete` verb — colima's `kubernetes reset` is the model for the phase-3 rollback exit |
| kubeconfig handling | Fetch guest `k3s.yaml`, rename context, merge into `~/.kube/config` with timestamped backup, `kubectl config use-context` when autoActivate | Private kubeconfig under the instance dir, `sed`-rewritten server URL, no merge, no context switching; atomic `mv` after `wait --for=Ready node` | **SUPPORT** — ferritin's isolation is the better default; colima's merge-into-`~/.kube` is the risk to avoid |
| docker context | `docker context create` + `use` when autoActivate; cleared on stop/teardown | `ferritin` context created for this VM's socket only; commands use `docker --context ferritin` explicitly; never changes the active context | **SUPPORT** parity |
| Port forwarding | ssh forwarder (default; grpc/none alternatives); docker/containerd socket forwards; blanket 0.0.0.0 tcp+udp guest→host range; k8s 80/443 ignore when ingress reachable | Socket forward `docker.sock → sock/docker.sock`; fixed 18199/18080; k3s via dedicated mux tunnel (16443/18081/18082) with `ExitOnForwardFailure`; `k3s.sh forward` for extra ServiceLB ports; 0.0.0.0 range ignored | **SUPPORT** — same lima mechanism, deliberately narrower; see finding 3 |
| SSH | `colima ssh` → `limactl shell` (with `--workdir` mapping); generates `ssh_config`; optional `~/.ssh/config` block; `--ssh-port`, agent forwarding | `scripts/vm.sh shell` → `limactl shell --workdir=/`; no `~/.ssh/config` integration | **SUPPORT** (shell); **SKIP** ssh-config integration |
| Network modes | user-v2 default; `--network-address` + shared/bridged (vmnet daemon process) + host addresses + gateway + DNS resolvers + `dnsHosts` | user-v2 only; `hostResolver` maps `host.docker.internal`; no reachable-address mode | **SUPPORT** user-v2; **SKIP** bridged/vmnet and address replication |
| Mounts | `$HOME` writable by default; virtiofs/9p/sshfs; `--mount-inotify` | `mounts: []` by design; opt-in writable project mount via workspace script (fleet gate closed) | **SKIP** default-mount; parity via the workspace path |
| Disks | rootDisk + additional runtime disk (`limactl disk create/resize`), bind-mount docker/containerd/k3s/rancher/cni dirs onto it, `store.json` tracks formatting | Single 32GiB disk; no runtime disk | **SKIP** for now; colima's bind-mount pattern is the reference if data separation is ever wanted |
| Guest image | colima-core release images (Ubuntu-class) cached under `~/Library/Caches/colima`; `--disk-image`/`--force-disk-image` override | Pinned Fedora 45 cloud image (build guest, not product); product image is **ferritin-os** (`os/`), qualified on Linux by the nested boot ([ferritin-in-ferritin.md](ferritin-in-ferritin.md)) | **REPLACE** — this is the core substitution: our image class, one image from SBC to NAS to Mac guest |
| VM engine choice | qemu/vz/krunkit flags; rosetta + binfmt amd64 emulation; nested virtualization; cpu-type | VZ only, pinned; amd64 via Fedora's static QEMU binfmt in-guest; nested virt proven by ferritin-in-ferritin (TCG) | **SKIP** the choices; the consume-lima decision is the queued [stack-map](stack-map.md) open item — if it flips, a native VZ manager ships as ferritin-vm |
| Guest-side state | `guest.Set/Get` JSON KV at `/etc/colima/colima.json` (k3s listen port, runtime, k8s config) | Blood `nasd` state; persistence is an open phase-1 gate | **SUPPORT** in progress — nasd state persistence is the native equivalent |
| Background daemon | `colima daemon` runs vmnet (bridged net) + inotify processes | No colima daemon; management plane is **Blood** (`ferritin.nasd` + hostd + portal at 127.0.0.1:18199) | **REPLACE** — Blood is the product layer; colima's daemon is two processes, not a plane |
| Host dependency checks | `host.IsInstalled`: limactl, qemu-img, docker CLI etc. before anything runs | `scripts/guest.sh check`: `limactl validate`, digest grep, docker CLI, build-in-guest `--check` | **SUPPORT** parity |
| Runtime update / prune / model / nerdctl | `update` upgrades runtime in a running VM; `prune` cleans cached assets; `model` needs krunkit; `nerdctl` needs containerd | None | **SKIP**; `update` maps to the A/B updater already on the phase-4 list (OS side) |

## 3. Lima-plumbing behaviours observed tonight

All observed on this Mac with both instances up (colima `default` →
lima instance `colima`, ferritin → instance `ferritin`), read-only.

**Dedicated LIMA_HOME isolation.** Colima keeps its own tree:
`config.LimaDir()` = `~/.colima/_lima`, instance dir
`~/.colima/_lima/colima/` (profile `default` maps to lima id `colima`).
Ferritin uses `~/.ferritin-lima-v2` with instance `ferritin`. Two
independent homes on one lima 2.3.2 — the isolation status.md claims
holds. Observed leak: `limautil.Limactl` builds `cmd.Env` as
`os.Environ()` **plus** its own `LIMA_HOME=`, and the first occurrence
wins, so an exported `LIMA_HOME` silently overrides colima's choice
(`LIMA_HOME=~/.colima colima status` → "colima is not running" while
the instance was Running). Ferritin takes the opposite, stricter stance:
`scripts/vm.sh` exports the home and `cli/main.blood` refuses to run
without it. Also: `limactl list` under a wrong LIMA_HOME reports the
instance `Broken` rather than missing — a status-read hazard both
projects should treat with explicit homes.

**SSH mux.** Every lima instance renders an `ssh.config` with
`ControlMaster auto`, `ControlPath <inst>/ssh.sock`, `ControlPersist
yes`, `BatchMode yes`, strict host-key checking against a per-instance
`ssh.known_hosts`. Both mux sockets were live tonight
(`~/.colima/_lima/colima/ssh.sock`, ferritin's `ssh.sock`). Ferritin
adds a **second, dedicated long-lived mux** — `sock/k3s.sock` with
`ControlMaster=yes ControlPersist=no ExitOnForwardFailure=yes
ServerAliveInterval=15` — carrying the three k3s `-L` forwards
(16443→6443, 18081/18082→node:8081/8082). Colima has no equivalent:
its forwards ride lima's own ssh forwarder. Ferritin's split (session
mux vs workload tunnel) is the pattern ferritin-host should keep.

**hostagent.** One `limactl hostagent --pidfile ha.pid --socket ha.sock
--guestagent lima-guestagent.Linux-aarch64.gz <inst>` per instance —
both running (colima pid 16851, ferritin pid 78189). This is the
guest-agent compatibility channel: it is why the stock Fedora guest
works, and why custom-image guestagent compatibility remains an open
gate (status.md phase 4) — ferritin-os has no guestagent yet, so
ferritin today leans on the same `limactl shell`/ssh transport.

**usernet.** The `user-v2` network runs as
`limactl usernet -p <pidfile> -e <ep.sock> --listen-qemu ...
--listen ..._fd.sock --subnet 192.168.5.0/24` under
`_networks/user-v2/`. Tonight the Mac carried ~7 usernet processes
including several from deleted/old instances (Wed/Thu start times) —
usernet daemons persist per network and accumulate. Ferritin shares
this lima, so it inherits the behaviour; a cleanup note belongs in the
fleet doc rather than code.

**Port-forwards.** Colima renders portForwards into lima.yaml: unix
socket pairs (docker/containerd), a blanket `0.0.0.0` tcp+udp guest→host
range (so svclb LoadBalancer ports surface), and ignores 80/443 when
ingress is reachable. Lima's ssh forwarder implements them. Ferritin
renders the same lima.yaml shape but narrower: socket forward, two
fixed loopback ports, 0.0.0.0 range ignored, and the k3s/ServiceLB
ports as explicit `-L` tunnels — because ServiceLB publishes via
netfilter and lima's socket discovery cannot see those ports
(scripts/k3s.sh comment, k3s.md). Both are ssh-based; ferritin's
explicit set is the more deterministic reference.

**Provisioning.** Colima injects system/dependency provision scripts
(inotify sysctl, docker group, hostname, disk formatting, bind mounts)
plus user `after-boot`/`ready` modes. Ferritin uses lima's `data` and
`system` modes in `vm/lima.yaml` (docker.socket dropbox, dnf install)
and a `probes.readiness` entry — same engine, smaller surface, and the
readiness probe is a feature colima lacks.

**Guest state file.** Colima's `guest.Set/Get` writes
`/etc/colima/colima.json` in the guest (k3s listen port, runtime key,
k8s config JSON). Ferritin's native equivalent is nasd state
(persistence an open gate) — worth mirroring the "small KV file in the
guest" shape rather than inventing a protocol.

## 4. Top 5 findings

1. **Colima's product layer is mostly SUPPORT-parity, not REPLACE.**
   Lifecycle, docker context, k3s, kubeconfig, ssh shell, dependency
   checks all exist in ferritin already, in narrower and more explicit
   forms (drift refusal, pinned digests, private kubeconfig, explicit
   contexts). The genuine REPLACE items are exactly the two stack-map
   names already assigned: the guest image (ferritin-os) and the
   management plane (Blood). No third native layer is implied by this
   review.
2. **Colima's state sprawl is the cautionary tale.** One instance's
   truth lives in ~6 places: `~/.colima/<profile>/colima.yaml`, the
   rendered `lima.yaml`, a state-file copy, `store.json`, the guest's
   `/etc/colima/colima.json`, and merged `~/.kube/config` + docker
   contexts. Ferritin pins one `vm/lima.yaml` with drift refusal and
   keeps kubeconfig/socket/context under the instance dir. Keep this;
   it is the strongest structural difference.
3. **Explicit port-forwards beat blanket ranges.** Colima's 0.0.0.0
   guest→host range works but is opaque (which ports are actually
   bound?). Ferritin's dedicated mux tunnel + `k3s.sh forward` makes
   every published port auditable, at the cost of per-port commands.
   For ferritin-host, keep explicit forwards as the default and treat
   colima's blanket range as an option, not the model.
4. **Host-side lima daemons accumulate.** Observed: leftover usernet
   processes from old instances, and a LIMA_HOME env leak that made
   `colima status` misreport a Running instance. Both worlds share one
   lima; ferritin's enforced LIMA_HOME is correct, but fleet docs should
   record the usernet cleanup behaviour and the "wrong LIMA_HOME reads
   as Broken" hazard.
5. **The real gaps are small and scheduled.** From colima: `kubernetes
   reset` (→ phase-3 rollback exit), runtime `update` (→ the A/B
   updater on the phase-4 list), profiles/clone (→ ferritin-host when
   the fleet needs them), grpc forwarder, bridged network, additional
   runtime disk. Nothing here changes the exit criteria; the only
   decision this review feeds is the queued lima consume-vs-build
   investigation (stack-map open item 1), where colima confirms: the
   replaceable value sits above lima, not inside it.

## 5. Verdict summary

- **SUPPORT parity (keep ferritin's narrower form):** lifecycle verbs,
  docker context, k3s + ServiceLB forwards, kubeconfig isolation, ssh
  shell, template pinning, dependency checks.
- **REPLACE native:** guest image → ferritin-os (nested-boot evidence
  in [ferritin-in-ferritin.md](ferritin-in-ferritin.md)); management
  plane → Blood (`ferritin.nasd`).
- **SKIP today:** profiles/clone, containerd/incus/none runtimes,
  qemu/krunkit/rosetta flags, bridged network, additional runtime
  disk, model/nerdctl/prune/update verbs, `~/.ssh/config` integration.
- **Track:** `kubernetes reset` for the rollback gate; guest-agent
  compatibility for ferritin-os (hostagent channel) in phase 4.

## 6. Addendum (2026-12-27 overnight): the profiles/clone gap closed

Item 14 Phase A landed the multi-instance surface this review
predicted ("the fleet `vm-host` profile is where multi-instance
returns"): `-p/--profile/--instance` selection on every managed verb,
plus `list`, `profiles` and `clone [--disk]` (`52f470f`, `f420b30`,
`cf00c99`, `9a5244c`, `5b95679`). The review's cautionary
tale held — ferritin did **not** import colima's state sprawl: each
named guest owns one dedicated `~/.ferritin-lima-<name>` with exactly
one instance inside, all guests ride the one pinned `vm/lima.yaml`
with the per-instance drift refusal, and the CLI hands every child
process exactly its guest's `LIMA_HOME` + name (no exported-home leak,
finding 4's hazard closed per instance). The colima clone difference
is deliberate: ferritin's clone copies the config/template and only
copies the disk when asked (`--disk`). Evidence, the verb surface and
the honest limits (fixed host ports are first-come-first-served across
guests; lifecycle operations stay serialized) are in
[instances.md](instances.md). The review's other two gaps —
`kubernetes reset` and runtime `update` — remain scheduled (phases 3/4).