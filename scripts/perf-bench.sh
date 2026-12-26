#!/usr/bin/env bash
# Rough runtime bench for the perf pass: sequential /api/health latency and
# daemon CPU per request, for each candidate binary. Median of 3 rounds.
# Usage: bash bin/perf/bench.sh <binary> [<binary> ...]
set -euo pipefail
cd "$(dirname "$0")/.."
N=${N:-300}
for bin in "$@"; do
  rounds=()
  for r in 1 2 3; do
    tmp=$(mktemp -d)
    FERRITIN_STATE="$tmp" "$bin" & pid=$!
    url=http://127.0.0.1:8199
    for _ in {1..50}; do curl -q --noproxy '*' -sf "$url/api/health" >/dev/null 2>&1 && break; sleep 0.1; done
    # one warm-up pass, then timed
    for _ in $(seq 20); do curl -q --noproxy '*' -sf "$url/api/health" >/dev/null; done
    t0=$(python3 -c 'import time;print(time.monotonic())')
    for _ in $(seq "$N"); do curl -q --noproxy '*' -sf "$url/api/health" >/dev/null; done
    t1=$(python3 -c 'import time;print(time.monotonic())')
    cpu=$(ps -o time= -p "$pid" | tr -d ' ')
    kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
    rm -rf "$tmp"
    # ps time is MM:SS.hh — convert to seconds, then report
    # ms-per-request and daemon CPU-ms per request.
    rounds+=("$(echo "$t1 $t0 $cpu" | awk -v n="$N" '
      { split($3, c, ":"); cpu = (length(c) == 3 ? c[1]*3600 + c[2]*60 + c[3] : c[1]*60 + c[2]);
        total = ($1-$2)*1000;
        printf "%.2f %.1f", total/n, cpu*1000/n }')")
  done
  printf '%-28s %s\n' "$(basename "$bin")" "${rounds[*]}"
done
echo "(per round: ms per /api/health request | daemon CPU-ms per request, $N requests)"