#!/usr/bin/env bash
# Ferritin guest desktop — queue item 10 ("Full Linux on Mac").
#
# A light graphics session inside the Fedora guest, on the lima VZ
# virtio-gpu display — opt-in: set `video.display: vz` in vm/lima.yaml
# (the template defaults to headless) and restart the guest once.
# Two session shapes, both real, both documented in docs/de.md:
#
#   x        Xorg (modesetting, software shadow — no glamor/gbm: this
#            virtio-gpu has no dumb bo) + openbox + xterm on /dev/fb0.
#            The lima window on the mac mirrors the scanout, so the
#            desktop is visible on the host. This is the full path.
#   wayland  labwc + foot on the headless backend, grim screenshots.
#            A real Wayland compositor with zero DRM dependencies, but
#            its surfaces never reach the lima window (headless).
#
# Verbs:
#   de.sh install              dnf the package set + the VT tty udev rule
#   de.sh start [x|wayland]    launch a session (default: x); idempotent
#   de.sh stop                 kill the session, give the console back
#   de.sh shot [name]          guest-side screenshot -> docs/assets/de-NAME.png
#   de.sh window               limactl screenshot of the host window
#   de.sh status               session pids, guest memory, DRM devices
set -euo pipefail
cd "$(dirname "$0")/.."
export LIMA_HOME="$HOME/.ferritin-lima-v2"
guest() { limactl shell --workdir=/ ferritin "$@"; }

case "${1:-status}" in
  install)
    guest sudo -n sh -ec '
      dnf -y install weston foot labwc grim seatd \
        xorg-x11-server-Xorg openbox xterm scrot
      # The VT nodes ship 0600 root:tty; the X server must open the
      # active virtual console. Persist the loosening across boots.
      printf "KERNEL==\"tty[0-9]*\", GROUP==\"tty\", MODE==\"0660\"\n" \
        > /etc/udev/rules.d/99-ferritin-de.rules
      udevadm control --reload || true
      udevadm trigger --subsystem-match=tty || true
    '
    # seatd/libseat and the DRI nodes want these groups on the login.
    guest sudo -n usermod -aG render,video,input,tty "$(guest id -un)"
    ;;

  start)
    shape="${2:-x}"
    case "$shape" in
      x)
        guest bash -s <<'EOS'
set -euo pipefail
export XDG_RUNTIME_DIR=/run/user/$(id -u)
# kmsconvt@tty1 holds DRM master; modesetting needs it for the shadow fb.
sudo -n systemctl stop kmsconvt@tty1 2>/dev/null || true
if [[ ! -e /tmp/.X11-unix/X0 ]]; then
  cat > /tmp/ferritin-de-xorg.conf <<'CFG'
Section "ServerLayout"
  Identifier "layout"
  Screen "screen"
EndSection
Section "Device"
  Identifier "card0"
  Driver "modesetting"
  Option "AccelMethod" "none"
  Option "fbdev" "/dev/fb0"
EndSection
Section "Screen"
  Identifier "screen"
  Device "card0"
  DefaultDepth 24
  SubSection "Display"
    Modes "1280x800"
  EndSubSection
EndSection
Section "InputClass"
  Identifier "no-pointer"
  MatchIsPointer "on"
  Option "Ignore" "on"
EndSection
Section "InputClass"
  Identifier "no-keyboard"
  MatchIsKeyboard "on"
  Option "Ignore" "on"
EndSection
CFG
  # Xorg.wrap refuses non-console users; the real binary is fine.
  setsid /usr/libexec/Xorg :0 -config /tmp/ferritin-de-xorg.conf \
    >/tmp/ferritin-de-xorg.log 2>&1 </dev/null &
  fi
  for _ in $(seq 30); do [[ -e /tmp/.X11-unix/X0 ]] && break; sleep 1; done
  [[ -e /tmp/.X11-unix/X0 ]] || { tail -5 /tmp/ferritin-de-xorg.log >&2; exit 1; }
  export DISPLAY=:0
  # Plain backgrounded setsid, never `pgrep || setsid &`: the OR-list
  # form leaves a subshell waiting on the child while holding this
  # channel's pipes open, and limactl shell never sees EOF.
  if ! pgrep -x openbox >/dev/null 2>&1; then
    setsid openbox >/tmp/ferritin-de-openbox.log 2>&1 </dev/null &
  fi
  if ! pgrep -x xterm >/dev/null 2>&1; then
    setsid xterm -T ferritin-de -fa monospace -fs 12 \
      >/tmp/ferritin-de-xterm.log 2>&1 </dev/null &
  fi
  sleep 2
  ps -o pid,rss,comm -C Xorg,openbox,xterm
EOS
        ;;
      wayland)
        guest bash -s <<'EOS'
set -euo pipefail
export XDG_RUNTIME_DIR=/run/user/$(id -u)
if ! pgrep -x labwc >/dev/null; then
  setsid env WLR_BACKENDS=headless labwc \
    >/tmp/ferritin-de-labwc.log 2>&1 </dev/null &
fi
for _ in $(seq 30); do
  ls "$XDG_RUNTIME_DIR"/wayland-* >/dev/null 2>&1 && break; sleep 1
done
wd=$(basename "$(ls "$XDG_RUNTIME_DIR"/wayland-* | head -1)")
export WAYLAND_DISPLAY=$wd
if ! pgrep -x foot >/dev/null; then
  setsid foot -T ferritin-de >/tmp/ferritin-de-foot.log 2>&1 </dev/null &
fi
sleep 2
ps -o pid,rss,comm -C labwc,foot
EOS
        ;;
      *) echo "de.sh start: shape must be x or wayland" >&2; exit 2 ;;
    esac
    ;;

  stop)
    guest bash -ec '
      pkill -x Xorg || true
      pkill -x openbox || true
      pkill -x xterm || true
      pkill -x labwc || true
      pkill -x foot || true
      sleep 1
      sudo -n systemctl start kmsconvt@tty1 2>/dev/null || true
    '
    ;;

  shot)
    name="${2:-latest}"
    guest bash -s <<'EOS'
set -euo pipefail
export DISPLAY=:0 XDG_RUNTIME_DIR=/run/user/$(id -u)
if [[ -e /tmp/.X11-unix/X0 ]]; then
  scrot /tmp/ferritin-de-shot.png
elif ls "$XDG_RUNTIME_DIR"/wayland-* >/dev/null 2>&1; then
  WAYLAND_DISPLAY=$(basename "$(ls "$XDG_RUNTIME_DIR"/wayland-* | head -1)") \
    grim /tmp/ferritin-de-shot.png
else
  echo "no session running: de.sh start first" >&2; exit 1
fi
EOS
    scp -q -F "$LIMA_HOME/ferritin/ssh.config" \
      "lima-ferritin:/tmp/ferritin-de-shot.png" "docs/assets/de-$name.png"
    echo "docs/assets/de-$name.png"
    ;;

  window)
    limactl screenshot ferritin -o docs/assets/de-lima-window.png
    ;;

  status)
    guest bash -ec '
      echo "== session"
      ps -o pid,rss,comm -C Xorg,openbox,xterm,labwc,foot 2>/dev/null || echo "(none)"
      echo "== guest memory"
      free -m | head -2
      echo "== drm"
      ls /sys/class/drm/ 2>/dev/null | grep -v version || echo "(no drm device)"
    '
    ;;

  *) echo "usage: de.sh install|start [x|wayland]|stop|shot [name]|window|status" >&2; exit 2 ;;
esac
