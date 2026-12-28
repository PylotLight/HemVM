# E2E — the five-workload k3s gate

`tests/e2e.sh` proves the full distribution path on the dedicated Hemlin
guest: Docker pull or a local build becomes a k3s Deployment, and every
workload is reached through ServiceLB on the Mac loopback and through
cluster DNS before data is written and read back.

The gate runs five phases:

1. MongoDB Atlas local — DNS, ServiceLB and the raw `isMaster` protocol.
2. PostgreSQL — DNS, ServiceLB and the wire startup response.
3. Valkey — DNS and a Mac-side SET/GET round trip.
4. A registry-free local build served with `imagePullPolicy: Never`.
5. ClickHouse — SQL through DNS and ServiceLB, with its memory measured.

## Home and contexts

The script uses the canonical HemVM instance layout:

- Lima home: `~/.hemlin-lima-hemlin`
- Instance directory: `~/.hemlin-lima-hemlin/hemlin`
- Docker context: `hemlin`
- Kubernetes context: `hemlin`
- Namespace prefix: `hemlin-e2e-`
- Local application image prefix: `hemlin-e2e-app:`

It does not change the active Docker or kubectl context; every command
passes `--context hemlin` explicitly.

## Cleanup split

The gate owns the application path, not the speed of namespace garbage
collection on the 2-CPU/2-GiB node. Tunnels and built images are removed
immediately. The workload namespace is deleted with `--wait=false`; the
script checks briefly and, if k3s is still terminating it, reports the
retained namespace without changing the workload exit status.

`tests/e2e-cleanup.sh` is the deferred retry path. It deletes stale
`hemlin-e2e-*` namespaces with retries and removes `hemlin-e2e-app:*`
images. `blood run tools -- ci` runs it as the `e2e-cleanup` stage directly after
`e2e`:

```sh
bash tests/e2e.sh
bash tests/e2e-cleanup.sh
# or both:
blood run tools -- ci e2e e2e-cleanup
```

Use `--keep` when the namespace, images and ServiceLB tunnels should all
survive the run for inspection:

```sh
bash tests/e2e.sh --keep
```

`--keep` leaves cleanup to `tests/e2e-cleanup.sh`; it does not mean the
workload namespaces are permanent.
