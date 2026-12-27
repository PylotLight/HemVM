#!/usr/bin/env bash
# Keep these rules in sync with cli/main.blood.
ferritin_instance() {
  if [[ ${HEMLIN_INSTANCE+x} && ${FERRITIN_INSTANCE+x} && $HEMLIN_INSTANCE != "$FERRITIN_INSTANCE" ]]; then
    echo "HEMLIN_INSTANCE and FERRITIN_INSTANCE disagree" >&2
    return 2
  fi
  if [[ ${HEMLIN_INSTANCE+x} || ${FERRITIN_INSTANCE+x} ]]; then
    printf '%s\n' "${HEMLIN_INSTANCE-${FERRITIN_INSTANCE-}}"
  elif [[ -e $HOME/.ferritin-lima-v2 || -L $HOME/.ferritin-lima-v2 ]]; then
    echo ferritin
  else
    echo hemlin
  fi
}
ferritin_home() {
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
# 1-32 lowercase alphanumerics and dashes, leading alphanumeric; "v2" is
# reserved because it names the default instance's historical home.
ferritin_valid_name() {
  [[ $1 =~ ^[a-z0-9][a-z0-9-]{0,31}$ && $1 != v2 ]]
}

hemlin_native_context() {
  local endpoint=$1 legacy_endpoint
  legacy_endpoint=$(docker context inspect ferritin-native --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || legacy_endpoint=
  if [[ $legacy_endpoint == "$endpoint" ]]; then
    echo ferritin-native
  else
    echo hemlin-native
  fi
}
