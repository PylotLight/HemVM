#!/usr/bin/env bash
# Called by the Blood CLI after Lima has forwarded the guest's Docker socket.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib-instance.sh
instance=$(ferritin_instance)
ferritin_valid_name "$instance" || { echo "Invalid Ferritin instance name: $instance" >&2; exit 2; }
export LIMA_HOME="${LIMA_HOME:-$(ferritin_home "$instance")}"
[[ $# == 1 ]] || exit 2
case "$1" in connect|smoke|benchmark) ;; *) exit 2 ;; esac

socket="$LIMA_HOME/$instance/sock/docker.sock"
endpoint="unix://$socket"
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
unset BUILDX_BUILDER BUILDKIT_HOST DOCKER_DEFAULT_PLATFORM
fail() { echo "$*" >&2; exit 1; }
ping_engine() {
  curl -q --noproxy '*' -fsS --unix-socket "$socket" --max-time 3 "$@" http://localhost/_ping
}
verify_context() {
  local host
  host=$(docker context inspect "$instance" --format '{{.Endpoints.docker.Host}}') || return 1
  [[ $host == "$endpoint" ]] || fail "The $instance context points elsewhere. Refusing to use or change it."
}
engine() { docker --context "$instance" "$@"; }

if [[ $1 == connect ]]; then
  # Do not register a context until the forward and the daemon are both ready.
  [[ $(ping_engine --retry 5 --retry-delay 1 --retry-all-errors) == OK ]] ||
    fail "Docker is unavailable at $socket"
  names=$(docker context ls --format '{{.Name}}')
  if ! grep -Fxq "$instance" <<<"$names"; then
    docker context create "$instance" --docker "host=$endpoint"
  fi
fi
verify_context
# A matching URI alone cannot identify a stale or misdirected forward.
# Compare both ends before allowing builds or disposable containers.
guest_id=$(limactl shell --workdir=/ "$instance" docker --host unix:///var/run/docker.sock info --format '{{.ID}}')
host_id=$(engine info --format '{{.ID}}')
[[ -n "$guest_id" && $guest_id == "$host_id" ]] ||
  fail "Forwarded Docker engine does not match the Ferritin guest"

case "$1" in
  connect)
    engine version --format 'Ferritin Docker {{.Server.Version}} ({{.Server.Os}}/{{.Server.Arch}})'
    ;;
  smoke)
    # Build from stdin. No host project files or Docker socket enter the container.
    token="ferritin-$$-$RANDOM-$RANDOM"
    image=
    container=
    cleanup() {
      local rc=$?
      trap - EXIT
      if [[ -n $container ]]; then engine container rm --force "$container" >/dev/null || rc=1; fi
      if [[ -n $image ]]; then engine image rm "$image" >/dev/null || rc=1; fi
      exit "$rc"
    }
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    # "docker build" targets this context's bundled builder. Avoid buildx's
    # selected remote builder and never send an ambient build context.
    built=$(engine build --quiet - <<EOF
FROM busybox:1.37.0-musl
RUN mkdir /www && echo $token > /www/index.html
USER 65534:65534
CMD ["busybox", "httpd", "-f", "-p", "8080", "-h", "/www"]
EOF
    )
    [[ $built =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Unexpected build result"
    image=$built
    started=$(engine run --detach --rm --read-only --cap-drop ALL --security-opt no-new-privileges \
      --publish 127.0.0.1:8080:8080 "$image")
    [[ $started =~ ^[0-9a-f]{64}$ ]] || fail "Unexpected container ID"
    container=$started
    response=$(curl -q --noproxy '*' -fsS --max-time 3 --retry 5 --retry-delay 1 \
      --retry-all-errors http://127.0.0.1:18080/)
    [[ $response == "$token" ]] || fail "Forwarded HTTP response did not match this build"
    echo "Ferritin Docker build, run and loopback forwarding passed"
    ;;
  benchmark)
    engine info --format 'cpus={{.NCPU}} memory_bytes={{.MemTotal}} engine={{.ServerVersion}}'
    [[ $(ping_engine) == OK ]] || fail "Docker socket probe failed"
    for sample in 1 2 3 4 5; do
      ping_engine --output /dev/null --write-out "sample=$sample ping_seconds=%{time_total}\\n"
    done
    ;;
esac
