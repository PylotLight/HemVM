# Verb list mirrors USAGE in cli/main.blood. Installed by the hemvm
# formula as share/fish/vendor_completions.d/hemvm.fish (see the
# umbrella docs/formula-plan.md); source checkouts can symlink by hand.
complete -c hemvm -n '__fish_use_subcommand' -f -a 'check start status shell ssh smoke benchmark cluster-up cluster-status cluster-connect onboard doctor stop delete list profiles clone boot efi native slots perf agent-info audit logs load --help --version'
complete -c hemvm -s p -l profile -x -d 'Instance name'
complete -c hemvm -l instance -x -d 'Instance name'
complete -c hemvm -l disk -d 'Clone with the source guest disk'
