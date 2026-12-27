#!/usr/bin/env bash
# Keep these rules in sync with cli/main.blood.
# Instance identity is HEMVM_INSTANCE; HEMLIN_INSTANCE is the single
# compatibility alias. Any disagreement is reported and fails with 2 —
# never guessed. Every instance, including the default hemlin guest,
# uses ~/.hemlin-lima-<name>.
hemvm_instance() {
  local seen_key="" seen_value="" key value
  for key in HEMVM_INSTANCE HEMLIN_INSTANCE; do
    if [[ ${!key+x} ]]; then
      value=${!key}
      if [[ -n $seen_key && $value != "$seen_value" ]]; then
        echo "$seen_key and $key disagree" >&2
        return 2
      fi
      if [[ -z $seen_key ]]; then seen_key=$key; seen_value=$value; fi
    fi
  done
  printf '%s\n' "${seen_value:-hemlin}"
}

hemvm_home() {
  echo "$HOME/.hemlin-lima-$1"
}

# 1-32 lowercase alphanumerics and dashes, leading alphanumeric.
hemvm_valid_name() {
  [[ $1 =~ ^[a-z0-9][a-z0-9-]{0,31}$ ]]
}

hemvm_native_context() {
  echo hemlin-native
}
