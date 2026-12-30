# Verb list mirrors USAGE in cli/main.blood. Installed by the hemvm
# formula as share/fish/vendor_completions.d/hemvm.fish (see the
# umbrella docs/formula-plan.md); source checkouts can symlink by hand.
complete -c hemvm -n '__fish_use_subcommand' -f -a 'check start status shell ssh ssh-config smoke forward cluster doctor stop restart delete list profiles boot efi native slots perf agent-info version audit logs load pkg runtime-image isolate --help --version'
complete -c hemvm -n '__fish_use_subcommand' -f -a 'interactive i' -d 'Manage the VM and k3s interactively'
complete -c hemvm -s p -l profile -x -d 'Instance name'
complete -c hemvm -l instance -x -d 'Instance name'
complete -c hemvm -s v -l verbose -d 'Echo each lifecycle leg argv'
complete -c hemvm -l very-verbose -d 'Also echo the scoped environment handed to each child'
complete -c hemvm -s k -l kubernetes -d 'start/restart: bring up k3s and activate its context'
complete -c hemvm -n '__fish_seen_subcommand_from stop' -s f -l force -d 'Cut VM power immediately, risking unsaved data'
complete -c hemvm -n '__fish_seen_subcommand_from start restart' -l cpu -x -d 'vCPUs (1-32)'
complete -c hemvm -n '__fish_seen_subcommand_from start restart' -l memory -x -d 'Maximum guest memory in GiB (2-128)'
complete -c hemvm -n '__fish_seen_subcommand_from start restart' -l memory-min -x -d 'Native balloon floor in GiB (2 to below max, 0 for fixed)'
complete -c hemvm -n '__fish_seen_subcommand_from start restart' -l disk -x -d 'New state disk size in GiB (8-4096)'
complete -c hemvm -n '__fish_seen_subcommand_from start restart' -l preset -x -a 'runtime reference' -d 'Instance preset'
complete -c hemvm -l no-activate -d 'Do not switch active Docker or kubectl context'
complete -c hemvm -n '__fish_seen_subcommand_from cluster' -f -a 'up status connect disconnect reset delete forward'
complete -c hemvm -n '__fish_seen_subcommand_from native' -f -a 'build test test-qemu qualify run cache-bootstrap verify-bootstrap qualify-bootstrap enroll-bootstrap run-bootstrap'
complete -c hemvm -n '__fish_seen_subcommand_from pkg' -a 'list install uninstall rollback search info versions platforms refresh plan lock update build sync pack restore gc'
complete -c hemvm -n '__fish_seen_subcommand_from audit' -a 'migration'
complete -c hemvm -n '__fish_seen_subcommand_from isolate' -l toolchain-sha256 -x
complete -c hemvm -n '__fish_seen_subcommand_from runtime-image' -l cache -r
