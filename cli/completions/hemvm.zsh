#compdef hemvm
# Verb list mirrors USAGE in cli/main.blood. Installed by the hemvm
# formula as share/zsh/site-functions/_hemvm (see the umbrella
# docs/formula-plan.md); source checkouts can symlink it by hand.
local -a verbs
verbs=(
  'check' 'start' 'status' 'shell' 'ssh' 'ssh-config' 'smoke' 'benchmark'
  'cluster' 'interactive' 'i' 'onboard' 'doctor'
  'stop' 'restart' 'delete' 'list' 'profiles' 'clone'
  'boot' 'efi' 'native' 'slots' 'perf' 'agent-info' 'version' 'audit' 'logs' 'load' 'pkg'
  '--help' '--version'
)
_arguments \
  '(-p --profile --instance)'{-p,--profile,--instance}'=[instance]:instance:' \
  '(-v --verbose)'{-v,--verbose}'[echo each lifecycle leg argv]' \
  '--very-verbose[also echo the scoped environment handed to each child]' \
  '(-k --kubernetes)'{-k,--kubernetes}'[start/restart: bring up k3s and activate its context]' \
  '--no-activate[do not switch active Docker or kubectl context]' \
  '--disk[clone with the source guest disk]' \
  '1:verb:->verb' '2:action:->action' && return
case $state in
  verb) compadd -a verbs ;;
  action)
    case ${words[2]} in
      cluster) compadd up status connect disconnect reset delete forward ;;
      native) compadd build test test-qemu qualify run verify-bootstrap qualify-bootstrap enroll-bootstrap run-bootstrap ;;
      pkg) compadd list install uninstall rollback search info versions refresh lock update build sync pack restore gc ;;
    esac ;;
esac
