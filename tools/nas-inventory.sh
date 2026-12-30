#!/usr/bin/env bash
# Run locally on Linux. Only allowlisted fields leave the host. No sudo.
set -uo pipefail
export LC_ALL=C
unknown() { printf 'unknown\t%s\n' "$1"; }
printf 'arch\t%s\n' "$(uname -m)"
for dev in /sys/bus/pci/devices/*; do
    [[ -e $dev/driver ]] || continue
    driver=$(basename "$(readlink "$dev/driver")")
    printf 'driver\t%s\t%s:%s\n' "$driver" "$(cat "$dev/vendor")" "$(cat "$dev/device")"
done
systemctl list-units --type=service --state=running --no-legend --plain --no-pager 2>/dev/null |
    awk '{sub(/\.service$/, "", $1); print "service\t"$1}' || unknown services
if [[ -r /sys/module/zfs/version ]]; then
    printf 'zfs\t%s\n' "$(cat /sys/module/zfs/version)"
    zpool list -H -o name,health,alloc 2>/dev/null | awk '{print "pool\t"$0}' || unknown pools
    zpool get -H -o property,value all 2>/dev/null |
        awk '/^feature@/ && ($2=="active" || $2=="enabled") {sub(/^feature@/,"",$1);print "feature\t"$1"\t"$2}' || unknown features
    if count=$(zfs list -Ht snapshot -o name 2>/dev/null | wc -l); then
        printf 'snapshots\t%d\n' "$count"
    else unknown snapshots; fi
fi
if command -v kubectl >/dev/null; then
    # Specify the context explicitly to avoid contacting an unrelated cluster.
    if [[ -z ${HEMVM_AUDIT_CONTEXT:-} ]]; then unknown kubernetes; exit 0; fi
    kube=(kubectl --request-timeout=10s --context "$HEMVM_AUDIT_CONTEXT" get)
    "${kube[@]}" pv -o 'custom-columns=NAME:.metadata.name,LOCAL:.spec.local.path,HOST:.spec.hostPath.path,RECLAIM:.spec.persistentVolumeReclaimPolicy' --no-headers |
    while read -r name localpath host policy; do
        path=$localpath
        [[ $path != '<none>' ]] || path=$host
        backing=unknown
        if [[ $path == /* ]]; then backing=$(findmnt -no TARGET -T "$path" 2>/dev/null || echo unknown); fi
        printf 'pv\t%s\t%s\t%s\t%s\n' "$name" "$path" "$policy" "$backing"
    done || unknown volumes
    "${kube[@]}" pods -A -o 'jsonpath={range .items[*]}{"workload\t"}{.metadata.namespace}{"/"}{.metadata.name}{"\n"}{range .spec.volumes[?(@.hostPath)]}{"hostPath\t"}{.hostPath.path}{"\n"}{end}{end}' || unknown workloads
fi
