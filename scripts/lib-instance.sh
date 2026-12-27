#!/usr/bin/env bash
# Keep these rules in sync with cli/main.blood.
# Instance identity is HEMVM_INSTANCE (N1b); HEMLIN_INSTANCE and
# FERRITIN_INSTANCE are read during the transition. Any disagreement is
# reported and fails with 2 — never guessed. Instance *names* and home
# *paths* are interfaces and do not change: the default guest is still
# `hemlin`, fresh homes are still ~/.hemlin-lima-<name>, and an existing
# ~/.ferritin-lima-* home (incl. ~/.ferritin-lima-v2) always wins.
hemvm_instance() {
  local seen_key="" seen_value="" key value
  for key in HEMVM_INSTANCE HEMLIN_INSTANCE FERRITIN_INSTANCE; do
    if [[ ${!key+x} ]]; then
      value=${!key}
      if [[ -n $seen_key && $value != "$seen_value" ]]; then
        echo "$seen_key and $key disagree" >&2
        return 2
      fi
      if [[ -z $seen_key ]]; then seen_key=$key; seen_value=$value; fi
    fi
  done
  if [[ -n $seen_key ]]; then
    printf '%s\n' "$seen_value"
  elif [[ -e $HOME/.ferritin-lima-v2 || -L $HOME/.ferritin-lima-v2 ]]; then
    echo ferritin
  else
    echo hemlin
  fi
}
ferritin_instance() { hemvm_instance "$@"; }
hemvm_home() {
  local instance=$1
  local legacy="$HOME/.ferritin-lima-$instance"
  if [[ $instance == ferritin ]]; then
    echo "$HOME/.ferritin-lima-v2"
  elif [[ -e $legacy || -L $legacy ]]; then
    echo "$legacy"
  else
    echo "$HOME/.hemlin-lima-$instance"
  fi
}
ferritin_home() { hemvm_home "$@"; }
# 1-32 lowercase alphanumerics and dashes, leading alphanumeric; "v2" is
# reserved because it names the default instance's historical home.
hemvm_valid_name() {
  [[ $1 =~ ^[a-z0-9][a-z0-9-]{0,31}$ && $1 != v2 ]]
}
ferritin_valid_name() { hemvm_valid_name "$@"; }

# Docker context names are interfaces and keep their values: the legacy
# `ferritin-native` context is reused when it points at the exact native
# socket; a fresh endpoint gets `hemlin-native`.
hemvm_native_context() {
  local endpoint=$1 legacy_endpoint
  legacy_endpoint=$(docker context inspect ferritin-native --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || legacy_endpoint=
  if [[ $legacy_endpoint == "$endpoint" ]]; then
    echo ferritin-native
  else
    echo hemlin-native
  fi
}
hemlin_native_context() { hemvm_native_context "$@"; }
