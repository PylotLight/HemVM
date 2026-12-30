#compdef hemvm
# Verb list mirrors USAGE in cli/main.blood. Installed by the hemvm
# formula as share/zsh/site-functions/_hemvm (see the umbrella
# docs/formula-plan.md); source checkouts can symlink it by hand.
local -a verbs
verbs=(
  'check' 'start' 'status' 'shell' 'ssh' 'ssh-config' 'smoke'
  'forward' 'cluster' 'interactive' 'i' 'doctor'
  'stop' 'restart' 'delete' 'list' 'profiles'
  'boot' 'efi' 'native' 'slots' 'perf' 'agent-info' 'version' 'audit' 'logs' 'load' 'pkg' 'runtime-image' 'isolate'
  '--help' '--version'
)
_arguments \
  '(-p --profile --instance)'{-p,--profile,--instance}'=[instance]:instance:' \
  '(-v --verbose)'{-v,--verbose}'[echo each lifecycle leg argv]' \
  '--very-verbose[also echo the scoped environment handed to each child]' \
  '(-k --kubernetes)'{-k,--kubernetes}'[start/restart: bring up k3s and activate its context]' \
  '(-f --force)'{-f,--force}'[stop only, cut power and risk unsaved data]' \
  '--cpu=[start/restart: vCPUs (1-32)]:cpus:' \
  '--memory=[start/restart: maximum guest memory in GiB (2-128)]:memory:' \
  '--memory-min=[start/restart: native balloon floor in GiB (2 to below max, 0 for fixed)]:memory_min:' \
  '--disk=[start/restart: new state disk size in GiB (8-4096)]:disk:' \
  '--preset=[start/restart: runtime or reference]:preset:(runtime reference)' \
  '--no-activate[do not switch active Docker or kubectl context]' \
  '1:verb:->verb' '2:action:->action' && return
case $state in
  verb) compadd -a verbs ;;
  action)
    case ${words[2]} in
      cluster) compadd up status connect disconnect reset delete forward ;;
      audit) compadd migration ;;
      native) compadd build test test-qemu qualify run cache-bootstrap verify-bootstrap qualify-bootstrap enroll-bootstrap run-bootstrap ;;
      pkg) compadd list install uninstall rollback search info versions platforms refresh plan lock update build sync pack restore gc ;;
    esac ;;
esac
