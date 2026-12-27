#!/usr/bin/env bash
# Instance resolution shared by the bash transports: FERRITIN_INSTANCE names
# the guest (default: the ferritin guest) and every guest owns a dedicated
# LIMA_HOME. The default instance keeps its historical home; named guests get
# ~/.ferritin-lima-<name>. cli/main.blood owns the same rule for the Blood
# CLI — keep the two in sync (docs/instances.md).
ferritin_instance() { echo "${FERRITIN_INSTANCE:-ferritin}"; }
ferritin_home() {
  local instance=$1
  case $instance in
    ferritin) echo "$HOME/.ferritin-lima-v2" ;;
    *) echo "$HOME/.ferritin-lima-$instance" ;;
  esac
}
# 1-32 lowercase alphanumerics and dashes, leading alphanumeric; "v2" is
# reserved because it names the default instance's historical home.
ferritin_valid_name() {
  [[ $1 =~ ^[a-z0-9][a-z0-9-]{0,31}$ && $1 != v2 ]]
}
