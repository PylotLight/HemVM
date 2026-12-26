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
# Needs python3-h2 in the guest.
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
cmp vm/lima.yaml "$LIMA_HOME/ferritin/lima.yaml"
[[ $(limactl list --format '{{.Status}}' ferritin) == Running ]] || { echo "Ferritin is not running" >&2; exit 1; }
if ! limactl shell --workdir=/ ferritin python3 -c 'import h2' 2>/dev/null; then
  echo "python3-h2 missing in the guest:" >&2
  echo "  limactl shell ferritin sudo dnf -y install python3-h2" >&2
  exit 1
fi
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
python3 -I - <<'PY'
import socket, time
from h2.connection import H2Connection
from h2.config import H2Configuration
from h2 import events

sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.settimeout(10)
sock.connect("/run/lima-guestagent.sock")
conn = H2Connection(config=H2Configuration(client_side=True,
                                           header_encoding="utf-8"))
conn.initiate_connection()
sock.sendall(conn.data_to_send())
sid = conn.get_next_available_stream_id()
conn.send_headers(sid, [
    (":method", "POST"),
    (":scheme", "http"),
    (":authority", "localhost"),
    (":path", "/GuestService/GetInfo"),
    ("content-type", "application/grpc"),
    ("te", "trailers"),
])
# One uncompressed Empty message: the gRPC 5-byte prefix plus zero bytes.
conn.send_data(sid, b"\x00\x00\x00\x00\x00", end_stream=True)
sock.sendall(conn.data_to_send())

status = trailers = None
data = b""
t0 = time.time()
while time.time() - t0 < 15 and trailers is None:
    try:
        chunk = sock.recv(65536)
    except socket.timeout:
        break
    if not chunk:
        break
    for frame in conn.receive_data(chunk):
        if isinstance(frame, events.DataReceived):
            data += frame.data
            conn.acknowledge_received_data(frame.flow_controlled_length, sid)
        elif isinstance(frame, events.ResponseReceived):
            status = dict(frame.headers).get(":status")
        elif isinstance(frame, events.TrailersReceived):
            trailers = dict(frame.headers)
    out = conn.data_to_send()
    if out:
        sock.sendall(out)

assert status == "200", f"http status {status}"
assert trailers and trailers.get("grpc-status") == "0", f"trailers {trailers}"
assert len(data) >= 5 and data[0] == 0, "invalid grpc frame header"
ln = int.from_bytes(data[1:5], "big")
payload = data[5:5 + ln]
assert len(data) == ln + 5, "expected one complete grpc message"

# Info is protobuf: repeated IPPort local_ports. Walk the wire format so
# the evidence shows what the live agent reported, not just that something
# came back.
def read_varint(buf, i):
    v = shift = 0
    while True:
        b = buf[i]; i += 1
        v |= (b & 0x7F) << shift; shift += 7
        if not b & 0x80:
            return v, i

def fields_of(buf):
    i, out = 0, []
    while i < len(buf):
        tag, i = read_varint(buf, i)
        num, wt = tag >> 3, tag & 7
        if wt == 2:
            ln, i = read_varint(buf, i)
            assert i + ln <= len(buf), "truncated protobuf field"
            out.append((num, buf[i:i + ln])); i += ln
        elif wt == 0:
            v, i = read_varint(buf, i)
            out.append((num, v))
        else:
            out.append((num, wt))
            break
    return out

top = fields_of(payload)
for num, val in top:
    if isinstance(val, bytes):
        print(f"Info field {num}: {len(val)}-byte submessage")
    else:
        print(f"Info field {num}: {val}")
ports = []
for num, val in top:
    if num != 1 or not isinstance(val, bytes):
        continue
    proto = ip = port = None
    for fnum, fval in fields_of(val):
        if fnum == 1 and isinstance(fval, bytes):
            proto = fval.decode()
        elif fnum == 2 and isinstance(fval, bytes):
            ip = fval.decode()
        elif fnum == 3:
            port = fval
    ports.append((proto, ip, port))
    print(f"local_ports: ({proto}, {ip}, {port})")
assert top, "empty Info"
assert ports, "Info carries no local_ports"
assert any(ip for _, ip, _ in ports), "no IP reported"
print(f"FERRITIN_GUESTAGENT_UNIX_GETINFO_OK instance=isolated local_ports={len(ports)}")
PY
OUTER
) || rc=$?
printf '%s\n' "$output"
(( rc == 0 )) || exit "$rc"
grep -q '^FERRITIN_GUESTAGENT_VSOCK_CONNECTED ' <<< "$output"
grep -Eq '^FERRITIN_GUESTAGENT_UNIX_GETINFO_OK instance=isolated local_ports=[1-9][0-9]*$' <<< "$output"
