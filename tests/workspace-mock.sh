#!/usr/bin/env bash
# Run in a fresh shell so the wrapper's errexit and EXIT trap behave normally.
set -euo pipefail
scenario=$1
root=$2
expected_project=$3
link=$4
record() { printf '%s ' "$1" >> "$root/actions"; }
uname() { echo 'Darwin arm64'; }
docker() { exit 99; }
mktemp() {
  if [[ $* == '-d /tmp/hemlin.XXXXXXXX' ]]; then /usr/bin/mktemp "$@"; return; fi
  [[ $* == '-d /private/tmp/fw.XXXXXXXX' ]] || exit 99
  mkdir -m 700 "$root/session"
  touch "$root/session/marker"
  echo "$root/session"
}
limactl() {
  [[ $LIMA_HOME == "$root/session" && $LIMA_INSTANCE == dev ]] || exit 99
  [[ $1 == list ]] || record "$1"
  case $1 in
    create)
      [[ $# == 5 && $2 == --tty=false && $3 == --name=dev &&
         $4 == "--mount-only=$expected_project:w" && $5 == - ]] || exit 99
      mkdir "$LIMA_HOME/dev"
      cat > "$LIMA_HOME/dev/lima.yaml"
      [[ $scenario != partial ]] || return 22
      echo Stopped > "$root/state" ;;
    list)
      local src=$expected_project
      [[ $scenario != wrong_source ]] || src=/wrong
      echo "$(cat "$root/state") virtiofs $src:$expected_project:true" ;;
    start)
      [[ $* == 'start --tty=false dev' ]] || exit 99
      [[ $scenario != start_error ]] || return 23
      [[ $scenario != drift ]] || echo changed >> "$LIMA_HOME/dev/lima.yaml"
      [[ $scenario == wrong_state ]] || echo Running > "$root/state" ;;
    shell)
      local mode=rw
      [[ $scenario != readonly ]] || mode=ro
      printf '%s %s,relatime virtiofs\n' "${expected_project// /\\x20}" "$mode"
      [[ $scenario != extra ]] || echo '/other rw,relatime virtiofs' ;;
    stop)
      [[ $* == 'stop dev' ]] || exit 99
      [[ $scenario != stop_error ]] ;;
    delete)
      [[ $* == 'delete --force dev' ]] || exit 99
      [[ $scenario != delete_error ]] || return 24
      [[ $scenario == leftover ]] || mv "$root/session/dev" "$root/deleted" ;;
    *) exit 99 ;;
  esac
}
curl() {
  record ping
  [[ $scenario != ping_error ]] || return 7
  [[ $scenario != late_drift ]] || echo changed >> "$LIMA_HOME/dev/lima.yaml"
  echo OK
}
host_command() {
  record command
  [[ $PWD == "$expected_project" && $DOCKER_HOST == "unix://$root/session/dev/sock/docker.sock" &&
     -z ${DOCKER_CONTEXT-} && $BUILDX_CONFIG == "$root/session/_buildx" ]] || exit 99
  case $scenario in
    command_error) return 42 ;;
    terminated) kill -TERM "$$" ;;
    replace_home) mv "$root/session" "$root/original"; ln -s "$root/original" "$root/session" ;;
    replace_guest) mv "$root/session/dev" "$root/original"; mkdir "$root/session/dev" ;;
  esac
}
export DOCKER_CONTEXT=wrong
export scenario root expected_project
for tool in uname docker mktemp limactl curl host_command; do
  { echo '#!/bin/bash'; declare -f record "$tool"; echo "$tool \"\$@\""; } > "$root/$tool"
  chmod +x "$root/$tool"
done
PATH="$root:/usr/bin:/bin" bin/hemvm-tools workspace --writable "$link" -- host_command
