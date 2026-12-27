#!/usr/bin/env bash
# Live VZ qualification of the pinned Lima guest agent — the companion to
# tests/guestagent.ts, which qualifies the same binary offline over QEMU
# virtio-serial. Two things must hold on the running VZ guest:
#
# 1. The host channel: the agent binary in the guest matches the pin the
#    image build (os/external.mk) and the offline test use, and lima's
#    hostagent holds a live vsock connection to it from the host CID — the
#    same channel that drives time sync and the template's port forwards.
# 2. GetInfo itself: the agent's vsock listener accepts only the host CID
#    (cidFilteredListener), so a guest-local client cannot call it over
#    that channel. The same pinned binary, started as a second instance
#    with its unix-socket listener, answers GetInfo over HTTP/2 — proving
#    the RPC path on the live guest and reporting local ports.
#
# The guest needs curl with HTTP/2 and Unix socket support.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
[[ $(limactl list --format '{{.Status}}' ferritin) == Running ]] || { echo "Ferritin is not running" >&2; exit 1; }
bash scripts/build-cli.sh
rc=0
output=$(limactl shell --workdir=/ ferritin sudo -n unshare --mount --propagation private bash -s <<'OUTER'
set -euo pipefail
# Same digest as os/external.mk, tests/guestagent.ts and scripts/guestagent.sh.
pin=30f2bce92655d0b1115bde2f4ff1a7b052d75459762c13b65ae4692162a8bc3c
exec 9>/run/ferritin-agent.lock
flock -w 60 9
got=$(sha256sum /usr/local/bin/lima-guestagent | cut -d " " -f1)
[[ $got == "$pin" ]] || { echo "guest agent $got != $pin — run scripts/guestagent.sh" >&2; exit 1; }
unit=lima-guestagent.service
systemctl is-active --quiet "$unit"
pid=$(systemctl show -p MainPID --value "$unit")
[[ $pid =~ ^[1-9][0-9]*$ ]] || { echo "no agent MainPID" >&2; exit 1; }
running=$(sha256sum "/proc/$pid/exe" | cut -d " " -f1)
[[ $running == "$pin" ]] || { echo "running agent $running != $pin — run scripts/guestagent.sh" >&2; exit 1; }
# ss may prefix the state with a Netid column. Match both endpoints and
# require the service PID on both rows of a single socket snapshot.
ss -H -a -n -p --vsock | awk -v pid="$pid" '
  index($0, "pid=" pid ",") {
    for (i=1; i+4<=NF; i++) {
      localaddr=$(i+3)
      if (localaddr !~ /^[0-9]+:2222$/) continue
      if ($i=="LISTEN") listening[localaddr]=1
      if ($i=="ESTAB" && $(i+4) ~ /^2:[0-9]+$/) connected[localaddr]=1
    }
  }
  END {
    for (addr in connected) if (listening[addr]) {
      print "FERRITIN_GUESTAGENT_VSOCK_CONNECTED pid=" pid " local=" addr " peer_cid=2"
      exit 0
    }
    print "no agent-owned vsock listener and host connection on 2222" > "/dev/stderr"
    exit 1
  }'
[[ $(systemctl show -p MainPID --value "$unit") == "$pid" ]]
# Second instance of the same pinned binary, on its unix-socket listener,
# so a guest-local client can reach the gRPC server. Isolated runtime dir;
# removed with the instance.
# The pinned agent uses a fixed socket basename outside --runtime-dir.
# Give each probe its own /run, destroyed on namespace exit.
mount -t tmpfs -o mode=0700,nosuid,nodev tmpfs /run
tmp=$(mktemp -d /run/frt-agent.XXXXXX)
/usr/local/bin/lima-guestagent daemon --runtime-dir="$tmp" >/dev/null 2>&1 &
agent=$!
cleanup() { kill "$agent" 2>/dev/null || true; wait "$agent" || true; }
trap cleanup EXIT
for _ in $(seq 1 50); do [ -S /run/lima-guestagent.sock ] && break; sleep 0.1; done
[ -S /run/lima-guestagent.sock ] || { echo "second agent never opened its socket" >&2; exit 1; }
# One uncompressed gRPC Empty message. Keep binary data out of shell variables.
printf '\000\000\000\000\000' | curl -q --noproxy '*' --http2-prior-knowledge \
  --unix-socket /run/lima-guestagent.sock --max-time 15 -fsS \
  -D "$tmp/headers" -o "$tmp/body" -H 'Content-Type: application/grpc' \
  -H 'te: trailers' --data-binary @- http://localhost/GuestService/GetInfo
tr -d '\r' < "$tmp/headers" | grep -Ei '^HTTP/2 200( |$)' >/dev/null
tr -d '\r' < "$tmp/headers" | grep -Ei '^grpc-status:[[:space:]]*0[[:space:]]*OUTER
) || rc=$?
sed '/^FERRITIN_GUESTAGENT_FRAME /d' <<< "$output"
(( rc == 0 )) || exit "$rc"
grep -q '^FERRITIN_GUESTAGENT_VSOCK_CONNECTED ' <<< "$output"
grep -Eq '^FERRITIN_GUESTAGENT_UNIX_GETINFO_OK instance=isolated local_ports=[1-9][0-9]*$' <<< "$output" >/dev/null
printf 'FERRITIN_GUESTAGENT_FRAME '
od -An -v -tx1 "$tmp/body" | tr -d ' \n'
echo
OUTER
) || rc=$?
sed '/^FERRITIN_GUESTAGENT_FRAME /d' <<< "$output"
(( rc == 0 )) || exit "$rc"
grep -q '^FERRITIN_GUESTAGENT_VSOCK_CONNECTED ' <<< "$output"
sed -n 's/^FERRITIN_GUESTAGENT_FRAME //p' <<< "$output" | bin/ferritin agent-info
