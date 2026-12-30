#!/bin/bash
# Runs inside the disposable, unprivileged HemVM build container.
set -euo pipefail
exec 3>&1 >&2
export LC_ALL=C
mkdir hw tree out
tar xf hardware.tar -C hw
echo '91ef81c1f95c4ac8bf77c4393a0b2fcd2628550827d7abf89a43194400e17a85  BOOTX64.EFI' | sha256sum -c -
echo 'a4c9b2b4382dbf813c04b1c586560f955447f7de9953e585b81e9484c52fcd94  live.iso' | sha256sum -c -
xorriso -report_about WARNING -osirrox on -indev live.iso -extract /rootfs.squashfs base.sfs
unsquashfs -no-progress -q -d root base.sfs
test "$(ls hw/lib/modules | wc -l)" = 1
version=$(ls hw/lib/modules)
find "hw/lib/modules/$version" -type f -name '*.ko.gz' -exec gzip -d {} +
depmod -b hw "$version"
cp hw/boot/vmlinuz-lts kernel

# Keep the original Hemlin userspace. Isolate the matching ZFS toolchain.
mkdir -p root/opt/storage root/usr/share/hemlin/web root/usr/local/bin
cp -a hw/lib hw/usr root/opt/storage/
rm -rf root/opt/storage/lib/modules root/opt/storage/lib/firmware
for name in zfs zpool; do
    path=$(find hw -type f -name "$name" -executable | head -1)
    test -n "$path"
    cp "$path" "root/opt/storage/$name"
    install -m755 nas/storage "root/usr/local/bin/$name"
done
x86_64-linux-gnu-gcc -std=c11 -Os -static -s -pthread nas/portal.c hemlin_host.c -ldl -o root/usr/bin/hemlin-nasd
cp -r portal root/usr/share/hemlin/web/
install -m755 nas/install root/usr/bin/hemlin-install
install -m755 nas/service root/etc/init.d/S98nas
install -m755 nas/slot root/usr/bin/hemlin-slot
sed -i '/swapon -a/d' root/etc/inittab
sed -i '/^console::respawn/i console::wait:/usr/bin/hemlin-install --menu' root/etc/inittab
mkdir -p root/mnt
mksquashfs root tree/root.sfs -noappend -all-root -no-progress -quiet -comp gzip
test "$(stat -c%s tree/root.sfs)" -le 536870912

mkdir -p init/{bin,dev,proc,sys,lib,modules,newroot,media}
cp root/bin/busybox init/bin/
cp -L root/lib/ld-musl-x86_64.so.1 init/lib/
ln -s ld-musl-x86_64.so.1 init/lib/libc.musl-x86_64.so.1
ln -s busybox init/bin/sh
install -m755 nas/init init/init
sha256sum tree/root.sfs | cut -d' ' -f1 > init/hash
stat -c%s tree/root.sfs > init/bytes
for mod in virtio_pci virtio_blk virtio_net ahci sd_mod sr_mod nvme xhci_pci usb_storage usbhid \
           loop isofs squashfs vfat nls_cp437 nls_iso8859_1 nls_utf8 af_packet ext4 zfs; do
    modprobe -d "$PWD/hw" -S "$version" --show-depends "$mod" >> deps
done
awk '$1=="insmod" && !seen[$2]++ { print $2 }' deps | while read -r src; do
    name=$(basename "$src" | sed 's/\.ko.*/.ko/')
    case "$src" in
        *.gz) gzip -dc "$src" ;;
        *.xz) xz -dc "$src" ;;
        *.zst) zstd -dc "$src" ;;
        *.ko) cat "$src" ;;
        *) exit 1 ;;
    esac > "init/modules/$name"
    echo "/modules/$name" >> init/load
done
(cd init && find . -print0 | cpio --null -o -H newc --owner=0:0 | gzip -1) > initrd
cat > limine.conf <<'EOF'
timeout: 4
default_entry: 1

/Hemlin NAS - Live (read only)
    protocol: linux
    path: boot():/kernel
    module_path: boot():/initrd
    cmdline: console=tty0 console=ttyS0,115200 panic=5 hemlin=live

/Hemlin NAS - Install to virtual SSD
    protocol: linux
    path: boot():/kernel
    module_path: boot():/initrd
    cmdline: console=tty0 console=ttyS0,115200 panic=5 hemlin=install
EOF
sed -e 's/Live (read only)/Installed system/' -e 's/Install to virtual SSD/Recovery - slot A/' \
    -e 's/hemlin=live/hemlin=system/' -e 's/hemlin=install/hemlin=recovery/' limine.conf > tree/system.conf
truncate -s 96M tree/esp.img
mkfs.fat -F 32 tree/esp.img >/dev/null
mmd -i tree/esp.img ::/EFI ::/EFI/BOOT
mcopy -i tree/esp.img BOOTX64.EFI ::/EFI/BOOT/
mcopy -i tree/esp.img kernel initrd limine.conf ::/
(cd tree && sha256sum root.sfs esp.img system.conf > SHA256SUMS)
xorriso -report_about WARNING -as mkisofs -quiet -R -r -J -V HEMVM_LAB \
    --efi-boot esp.img -efi-boot-part --efi-boot-image --protective-msdos-label \
    -o out/installer.iso tree
xorriso -report_about WARNING -indev out/installer.iso -report_el_torito plain -report_system_area plain
cp /usr/share/OVMF/OVMF_{CODE,VARS}_4M.fd out/
(cd out && sha256sum * > SHA256SUMS)
tar -C out -cf - . >&3
