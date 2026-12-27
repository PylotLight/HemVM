#!/usr/bin/env bash
# Shareable output. Never forward transport diagnostics or guest-supplied strings.
set -uo pipefail
# The controller (or scripts/vm.sh) exports LIMA_HOME and the instance.
source scripts/lib-instance.sh
instance=$(ferritin_instance) || exit "$?"
exec 2>/dev/null
if ! cmp -s vm/lima.yaml "$LIMA_HOME/$instance/lima.yaml"; then
  echo "Guest configuration missing or changed"
  exit 1
fi
if ! state=$(limactl list --format '{{.Status}}' "$instance") || [[ $state != Running ]]; then
  echo "Guest not running or unavailable"
  exit 1
fi
guest() { limactl shell --workdir=/ "$instance" "$@" >/dev/null; }
get() { curl -q --noproxy '*' -fs --max-time 5 "http://127.0.0.1:18199/api/$1"; }
result=0
if names=$(limactl list --format '{{.Name}}'); then
  if [[ $names != "$instance" ]]; then
    echo "Unexpected instance inventory in the dedicated Lima home"
    result=1
  fi
else
  echo "Instance inventory unavailable"
  result=1
fi
# Network processes can outlive their last instance. Never signal a PID
# from a stale file or inspect another application's Lima home.
for pidfile in "$LIMA_HOME"/_networks/*/*.pid; do
  [[ -f $pidfile ]] || continue
  echo "Additional Lima network state present; inspect before cleanup"
  break
done
if ! command -v jq >/dev/null; then
  echo "Doctor requires jq on the host"
  exit 1
fi
if get health | jq -e '.ok == true and (.name == "hemlin" or .name == "ferritin")' >/dev/null; then
  echo "Daemon healthy"
else
  echo "Daemon health check failed"
  result=1
fi
if guest sh -c 'set -- /dev/loop[0-9]*; test -c /dev/loop-control && test -b "$1"'; then
  echo "Loop nodes present"
else
  echo "Loop nodes missing or inaccessible"
  result=1
fi
if guest test -x /usr/sbin/exportfs; then
  echo "exportfs present"
else
  echo "exportfs unavailable (optional)"
fi
if guest test -x /usr/local/bin/k3s; then
  if guest sudo -n /usr/local/bin/k3s kubectl get --raw=/readyz --request-timeout=5s; then
    echo "k3s ready"
  else
    echo "k3s readiness check failed"
    result=1
  fi
else
  echo "k3s unavailable (optional)"
fi
if report=$(get disks | jq -ers '
  if length != 1 then error("invalid response") else .[0] end |
  select((.disks | type) == "array" and (.candidates | type) == "array") |
  "Unmounted managed disks: \([.disks[] | select(.mounted != true)] | length)",
  (if has("candidates_error") and .candidates_error == null then
    "Disk audit: \(.candidates | length) devices",
    (.candidates | group_by(.reason)[] |
      (.[0].reason | if type == "string" then . else "unknown" end) as $r |
      (if (["incomplete","ambiguous_name","system_root","mounted_or_active",
            "read_only","not_whole_disk","has_dependents","unverified_ownership"] |
           index($r)) != null then $r else "unknown" end) + ": " + (length | tostring))
   else "Disk audit unavailable" end)'); then
  printf '%s\n' "$report"
  [[ $report == "Unmounted managed disks: 0"$'\n'"Disk audit: "* ]] || result=1
else
  echo "Disk report unavailable"
  result=1
fi
exit "$result"
