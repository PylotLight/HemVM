#compdef hemvm
# Verb list mirrors USAGE in cli/main.blood. Installed by the hemvm
# formula as share/zsh/site-functions/_hemvm (see the umbrella
# docs/formula-plan.md); source checkouts can symlink it by hand.
local -a verbs
verbs=(
  'check' 'start' 'status' 'shell' 'ssh' 'smoke' 'benchmark'
  'cluster-up' 'cluster-status' 'cluster-connect' 'onboard' 'doctor'
  'stop' 'delete' 'list' 'profiles' 'clone'
  'boot' 'efi' 'native' 'slots' 'perf' 'agent-info' 'audit' 'logs' 'load'
  '--help' '--version'
)
_arguments \
  '(-p --profile --instance)'{-p,--profile,--instance}'=[instance]:instance:' \
  '--disk[clone with the source guest disk]' \
  '1:verb:->verb' && return
case $state in
  verb) compadd -a verbs ;;
esac
