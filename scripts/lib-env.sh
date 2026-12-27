#!/usr/bin/env bash
# Resolve a public HemVM setting without printing any value on conflict.
# VM-side keys are HEMVM_*; HEMLIN_* is the OS-product alias read during
# the transition. If two present keys disagree, report the pair and fail
# with 2 — never guess.
hemvm_env() {
  local suffix=$1 fallback=${2-}
  local keys=(HEMVM_$suffix HEMLIN_$suffix)
  local value="" seen="" key candidate
  for key in "${keys[@]}"; do
    if candidate=$(printenv "$key"); then
      if [[ -n $seen && $candidate != "$value" ]]; then
        printf '%s and %s disagree\n' "$seen" "$key" >&2
        return 2
      fi
      if [[ -z $seen ]]; then seen=$key; value=$candidate; fi
    fi
  done
  printf '%s\n' "${value:-$fallback}"
}

# The OS-side scripts this clone vendors (scripts/build.sh, from the
# hemlin-os checkout) call hemlin_env, the OS clone's own resolver. It
# is the same setting under the OS product's key, so it delegates rather
# than duplicating: this clone's policy is that HEMVM_* is primary and
# HEMLIN_* is read as the alias, with a disagreement reported instead of
# guessed. Delegating keeps one definition and gives the vendored script
# the conflict guard for free; the OS clone keeps its own narrower
# version, which reads HEMLIN_* only.
hemlin_env() {
  hemvm_env "$@"
}
