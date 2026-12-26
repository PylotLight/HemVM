#!/bin/sh
# Re-fit the lima display window to the mac screen.
#
# lima 2.3.2 recreates the VZ display window at 1920x1240 on every guest
# start (there is no display-size config key), which overflows a 1728x1117
# point screen: clipped on both sides and, being larger than the screen,
# effectively undraggable. The VZ window is aspect-locked to the guest
# scanout, so setting the size lets the width auto-compute (1684x1092 on a
# 1728x1117 screen) and the window then fits entirely on screen.
#
# Run after `limactl start`. Idempotent. See docs/de.md ("Display window fit").
set -eu

out=$(osascript <<'EOF'
tell application "System Events"
  set n to 0
  repeat with p in (every process whose name contains "lima")
    repeat with w in (windows of p)
      set position of w to {0, 25}
      set size of w to {1728, 1092}
      set n to n + 1
    end repeat
  end repeat
  return n
end tell
EOF
)

if [ "$out" -eq 0 ]; then
  echo "display-fit: no lima display window open (is the guest running?)" >&2
  exit 1
fi
echo "display-fit: re-fitted $out lima window(s) to the screen"
