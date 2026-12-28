# Full-stack request path — nginx showcase

The point of this doc: one `curl` from the Mac, proven end to end through
every layer of the fleet, so any layer breakage shows up as a visible
failure instead of a guess.

```
Mac (HemVM host layer)
  curl http://127.0.0.1:18081
    │  SSH mux tunnel — bin/hemvm cluster connect
    │  -L 127.0.0.1:18081:127.0.0.1:8081   (guest loopback)
    ▼
HemVM (VM manager layer — lima 2.3.2 + VZ today)
  guest networking, eth0 = 192.168.5.15 at write time
    ▼
guest OS (the OS layer — Fedora 45 reference today, hemlin-os in production)
  k3s node "hemlin" (v1.37.4+k3s1)
    ▼
k3s ServiceLB (svclb-nginx pod, kube-system)
  binds hostPort 8081 on the node via NETFILTER
    │  -> pure LoadBalancer path (allocateLoadBalancerNodePorts:
    │     false — k3s allocates no nodePort) -> service port 8081
    ▼
nginx pod (default/nginx, nginx:alpine, 10.42.0.33:80)
```

## Evidence (2026-12-27, live guest)

| Check | Result |
| --- | --- |
| `deployment/nginx` rollout | `successfully rolled out` (1/1 Ready) |
| `svclb-nginx` pod | Running (kube-system) |
| guest-side `curl http://192.168.5.15:8081` | **200** |
| Mac-side `curl http://127.0.0.1:18081` | **200**, `<title>Welcome to nginx!</title>` |
| Service | LoadBalancer, EXTERNAL-IP 192.168.5.15, `8081/TCP` — **no nodePort** |

The service was recreated with `allocateLoadBalancerNodePorts: false` and
re-verified end to end (guest 200 + Mac 200, fresh svclb pod): the
LoadBalancer path does not need a nodePort — svclb binds the service port
directly as a hostPort.

## Reproduce

```sh
# 1. tunnel + kubeconfig (idempotent; fails closed on drift)
bin/hemvm cluster connect

# 2. deploy
limactl copy deploy/nginx.yaml hemlin:/tmp/nginx.yaml
limactl shell hemlin -- sudo k3s kubectl apply -f /tmp/nginx.yaml

# 3. reach it
curl http://127.0.0.1:18081        # Welcome to nginx!
```

Tear down with `limactl shell hemlin -- sudo k3s kubectl delete -f
/tmp/nginx.yaml`. For other ServiceLB TCP ports while the showcase lives:
`bin/hemvm cluster forward GUEST_PORT HOST_PORT` (lasts until Ctrl-C).

## Things to be aware of

1. **ServiceLB uses netfilter, so Lima's socket discovery cannot see its
   hostPorts.** That is why `bin/hemvm cluster` opens explicit `-L` tunnels to
   guest loopback (8081–8083) instead of relying on lima's automatic port
   detection. If you add a LoadBalancer service on a new port, you must add
   a matching tunnel (`k3s.sh forward`) — the pod will be Ready and the
   guest-side curl will work, and the Mac will still see nothing.
2. **Reconnect after an address change.** `bin/hemvm cluster connect`
   refreshes the lease for migrating older bindings. Fixed forwards use
   guest loopback so neither pod nor lease changes invalidate them.
   A stale destination that cannot be cancelled individually can require
   replacing the dedicated k3s master. This requires proof that it owns
   the conflicting port and has no unrelated TCP listeners.
3. **svclb hostPort contention.** Two LoadBalancer services wanting the same
   port collide on the node's hostPorts; the CI k3s stage prunes stray
   `hemlin-test-*` namespaces for exactly this reason. The CI per-arch
   workloads run on 8083 (arm64) and 8082 (amd64) — forwards 18083/18082 —
   so 8081/18081 stays free for the nginx showcase. Before the demo
   deployments were pruned, `curl 127.0.0.1:18081/18082` returned 000 —
   expected, not drift. Now 18081 carries nginx.
4. **Sizing.** The guest has 2 CPU / 2 GiB; nginx:alpine idles around
   ~10 MiB. The c6 rule still holds: idle sets under ~300 MiB fit alongside
   k3s. Raise `replicas` above 1 to watch svclb balance across pods.
5. **No registry needed single-node.** cri-dockerd shares the Docker image
   store; `nginx:alpine` pulled straight from Docker Hub. An embedded
   registry (registry:2/zot) only becomes interesting at multi-node.
6. **The tunnel lives with `k3s.sh connect`.** A healthy portal on 18199
   stays with its owner. If the guest serves 8199 and the host mapping
   is missing, the k3s master forwards it too. `k3s.sh disconnect` closes
   only this master. Verify with `bin/hemvm cluster status` (authenticated
   node and pod reads), `curl -fsS http://127.0.0.1:18199/api/health`
   and the nginx check above.
7. **Layer naming** (docs/stack-map.md): Mac side = HemVM host
   (k3s.sh + limactl); VM engine = HemVM (lima consumed today, native
   `hemvm-vm` the north star); guest = the OS layer (Fedora 45 reference
   today, hemlin-os the production target); management plane = Blood /
   hemlin-nasd. The showcase exercises the first four; nasd governs
   disks/shares/users underneath.
8. **Display note** (P1): the lima display window is aspect-locked to the
   guest scanout — run `blood run tools -- display-fit` after each guest start.
9. **Pure LoadBalancer path.** `allocateLoadBalancerNodePorts: false`
   stops k3s auto-allocating a nodePort alongside the LB (the default
   shows as `8081:30xxx/TCP`). svclb verified to route fine without it.
   Delete the key if a nodePort is ever wanted back.
