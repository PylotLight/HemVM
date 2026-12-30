// Native Apple Silicon boot path. The host supervisor owns the console pipes.
#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>
#include <sys/file.h>
#include <sys/clonefile.h>
#include <sys/stat.h>

@interface Monitor : NSObject <VZVirtualMachineDelegate>
@end

static void fail(NSString *reason) {
    fprintf(stderr, "hemvm-vm: %s\n", reason.UTF8String);
    exit(1);
}

@implementation Monitor
- (void)guestDidStopVirtualMachine:(VZVirtualMachine *)vm {
    exit(0);
}
- (void)virtualMachine:(VZVirtualMachine *)vm didStopWithError:(NSError *)error {
    fail(error.description);
}
@end

static NSURL *fileURL(const char *path) {
    struct stat info;
    if (lstat(path, &info) || !S_ISREG(info.st_mode) || !info.st_size)
        fail(@"expected a nonempty regular file");
    return [NSURL fileURLWithPath:@(path)];
}

static VZVirtioBlockDeviceConfiguration *disk(NSURL *url, BOOL readOnly) {
    NSError *error = nil;
    VZDiskImageStorageDeviceAttachment *attachment =
        [[VZDiskImageStorageDeviceAttachment alloc] initWithURL:url readOnly:readOnly error:&error];
    if (!attachment) fail(error.description);
    return [[VZVirtioBlockDeviceConfiguration alloc] initWithAttachment:attachment];
}

static BOOL digest(const char *s) {
    return strlen(s) == 64 && strspn(s, "0123456789abcdef") == 64;
}

// The supervisor refreshes this private, atomic MiB request while reclaiming.
// A stale or malformed request must never keep a guest under pressure.
static uint64_t balloonTarget(const char *path, uint64_t floorMiB, uint64_t maxMiB) {
    int fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return maxMiB;
    struct stat info;
    char buf[16] = {0};
    BOOL valid = !fstat(fd, &info) && S_ISREG(info.st_mode) && info.st_uid == geteuid() &&
        info.st_size > 0 && info.st_size < (off_t)sizeof(buf) &&
        read(fd, buf, sizeof(buf)) == info.st_size;
    close(fd);
    if (!valid || strspn(buf, "0123456789") != (size_t)info.st_size) return maxMiB;
    double age = difftime(time(NULL), info.st_mtime);
    uint64_t target = strtoull(buf, NULL, 10);
    return age >= 0 && age < 45 && target >= floorMiB && target <= maxMiB ? target : maxMiB;
}

static void monitorBalloon(VZVirtualMachine *vm, NSURL *state, uint64_t floorMiB, uint64_t maxMiB) {
    VZVirtioTraditionalMemoryBalloonDevice *device = (id)vm.memoryBalloonDevices.firstObject;
    if (![device isKindOfClass:VZVirtioTraditionalMemoryBalloonDevice.class])
        fail(@"missing VZ balloon device");
    NSURL *target = [state.URLByDeletingLastPathComponent URLByAppendingPathComponent:@"balloon.target"];
    // VZ's default VM queue is the main queue, including for property writes.
    static dispatch_source_t timer;
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, NSEC_PER_SEC, 100 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{
        if (vm.state != VZVirtualMachineStateRunning) return;
        uint64_t requested = balloonTarget(target.fileSystemRepresentation, floorMiB, maxMiB);
        if (device.targetVirtualMachineMemorySize != (requested << 20)) {
            device.targetVirtualMachineMemorySize = requested << 20;
            fprintf(stderr, "hemvm-vm: balloon requested %llu MiB\n", requested);
        }
    });
    dispatch_resume(timer);
}

static int runIsolate(int argc, char **argv) {
    if (argc < 4)
        fail(@"usage: hemvm-vm --isolate Image rootfs.ext2 [--input PATH] [--toolchain PATH] [--cpu N] [--memory-mb M]");
    NSURL *kernel = fileURL(argv[2]);
    NSURL *root = fileURL(argv[3]);
    NSURL *input = nil;
    NSURL *toolchain = nil;
    NSUInteger cpus = 1;
    uint64_t memoryMiB = 256;
    for (int i = 4; i < argc; i++) {
        if (!strcmp(argv[i], "--input") && i + 1 < argc) {
            if (input) fail(@"duplicate --input");
            input = fileURL(argv[++i]);
        } else if (!strcmp(argv[i], "--toolchain") && i + 1 < argc) {
            if (toolchain) fail(@"duplicate --toolchain");
            toolchain = fileURL(argv[++i]);
        } else if (!strcmp(argv[i], "--cpu") && i + 1 < argc) {
            const char *v = argv[++i];
            if (!*v || *v == '0' || strlen(v) > 2 || strspn(v, "0123456789") != strlen(v))
                fail(@"invalid --cpu");
            cpus = strtoul(v, NULL, 10);
            if (cpus < 1 || cpus > 16) fail(@"--cpu must be 1-16");
        } else if (!strcmp(argv[i], "--memory-mb") && i + 1 < argc) {
            const char *v = argv[++i];
            if (!*v || *v == '0' || strlen(v) > 5 || strspn(v, "0123456789") != strlen(v))
                fail(@"invalid --memory-mb");
            memoryMiB = strtoull(v, NULL, 10);
            if (memoryMiB < 128 || memoryMiB > 8192) fail(@"--memory-mb must be 128-8192");
        } else {
            fail(@"unexpected --isolate argument");
        }
    }
    if (![VZVirtualMachine isSupported]) fail(@"Virtualization.framework unavailable");
    uint64_t memBytes = memoryMiB << 20;
    if (memBytes < VZVirtualMachineConfiguration.minimumAllowedMemorySize ||
        memBytes > VZVirtualMachineConfiguration.maximumAllowedMemorySize)
        fail(@"--memory-mb outside Virtualization.framework bounds");
    VZVirtualMachineConfiguration *config = [VZVirtualMachineConfiguration new];
    config.CPUCount = cpus;
    config.memorySize = memBytes;
    VZLinuxBootLoader *loader = [[VZLinuxBootLoader alloc] initWithKernelURL:kernel];
    loader.commandLine = @"console=hvc0 root=/dev/vda rootwait ro panic=1 quiet init=/bin/sh";
    config.bootLoader = loader;
    NSMutableArray *disks = [@[disk(root, YES)] mutableCopy];
    if (input) [disks addObject:disk(input, YES)];
    if (toolchain) [disks addObject:disk(toolchain, YES)];
    config.storageDevices = disks;
    config.entropyDevices = @[[[VZVirtioEntropyDeviceConfiguration alloc] init]];
    // Disposable worker: zero NIC, zero host shares, zero Rosetta, zero vsock.
    config.networkDevices = @[];
    config.directorySharingDevices = @[];
    config.socketDevices = @[];
    VZVirtioConsoleDeviceSerialPortConfiguration *port =
        [[VZVirtioConsoleDeviceSerialPortConfiguration alloc] init];
    port.attachment = [[VZFileHandleSerialPortAttachment alloc]
        initWithFileHandleForReading:NSFileHandle.fileHandleWithStandardInput
        fileHandleForWriting:NSFileHandle.fileHandleWithStandardOutput];
    config.serialPorts = @[port];
    NSError *error = nil;
    if (![config validateWithError:&error]) fail(error.description);
    static VZVirtualMachine *vm;
    static Monitor *monitor;
    monitor = [Monitor new];
    vm = [[VZVirtualMachine alloc] initWithConfiguration:config];
    vm.delegate = monitor;
    [vm startWithCompletionHandler:^(NSError *startError) {
        if (startError) fail(startError.description);
    }];
    dispatch_main();
    return 0;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        // Never fall back to expanding a potentially multi-terabyte sparse disk.
        if (argc == 4 && !strcmp(argv[1], "--clone-disk")) {
            fileURL(argv[2]);
            if (clonefile(argv[2], argv[3], CLONE_NOFOLLOW))
                fail(@"Cannot clone disk. Both paths must be on one clone-capable volume.");
            return 0;
        }
        if (argc >= 2 && !strcmp(argv[1], "--isolate")) {
            return runIsolate(argc, argv);
        }
        NSUInteger cpus = 2, memoryGiB = 4;
        const char *arch = "auto";
        const char *cluster = NULL;
        if (argc >= 10 && !strcmp(argv[argc-2], "--cluster")) {
            cluster = argv[argc-1];
            if (strcmp(cluster, "off") && strcmp(cluster, "reset") && strcmp(cluster, "delete"))
                fail(@"invalid cluster action");
            argc -= 2;
        }
        NSURL *project = nil;
        BOOL readOnly = YES;
        if (argc >= 11 && !strcmp(argv[argc-3], "--project")) {
            const char *path = argv[argc-2], *mode = argv[argc-1];
            if (strcmp(mode, "ro") && strcmp(mode, "rw")) fail(@"invalid project mode");
            readOnly = !strcmp(mode, "ro");
            struct stat info;
            char canonical[PATH_MAX];
            if (*path != '/' || !realpath(path, canonical) || !strcmp(canonical, "/") ||
                lstat(path, &info) || !S_ISDIR(info.st_mode))
                fail(@"expected an absolute project directory");
            NSString *directory = @(canonical);
            NSString *home = NSHomeDirectory().stringByResolvingSymlinksInPath;
            NSString *store = [home stringByAppendingPathComponent:@".hemvm"];
            if ([home isEqualToString:directory] || [home hasPrefix:[directory stringByAppendingString:@"/"]] ||
                [directory isEqualToString:store] || [directory hasPrefix:[store stringByAppendingString:@"/"]])
                fail(@"choose a project directory outside the VM store, not your home or its ancestors");
            project = [NSURL fileURLWithPath:directory isDirectory:YES];
            argc -= 3;
        }
        NSUInteger minimumGiB = 0;
        if ((argc == 14 || argc == 15) && !strcmp(argv[argc-2], "--memory-min")) {
            const char *value = argv[argc-1];
            if (!*value || *value == '0' || strlen(value) > 3 ||
                strspn(value, "0123456789") != strlen(value)) fail(@"invalid memory floor");
            minimumGiB = strtoul(value, NULL, 10);
            argc -= 2;
        }
        if ((argc == 12 || argc == 13) && !strcmp(argv[argc-4], "--resources")) {
            const char *cpu = argv[argc-3], *memory = argv[argc-2];
            arch = argv[argc-1];
            if (strlen(cpu) > 2 || strlen(memory) > 3 ||
                strspn(cpu, "0123456789") != strlen(cpu) || strspn(memory, "0123456789") != strlen(memory) ||
                (strcmp(arch, "auto") && strcmp(arch, "arm64") && strcmp(arch, "rosetta")))
                fail(@"invalid VM resources");
            cpus = strtoul(cpu, NULL, 10);
            memoryGiB = strtoul(memory, NULL, 10);
            if (cpus < 1 || cpus > 32 || memoryGiB < 2 || memoryGiB > 128)
                fail(@"CPU or memory outside supported range");
            argc -= 4;
        }
        BOOL v2 = (argc == 8 || argc == 9) && !strcmp(argv[4], "bootstrap");
        if (v2) {
            if (!digest(argv[5]) || !digest(argv[6]) ||
                (strcmp(argv[7], "runtime") && strcmp(argv[7], "reference") &&
                 strcmp(argv[7], "docker-only") && strcmp(argv[7], "containerd")))
                fail(@"invalid bootstrap device, generation or preset");
        } else if (argc != 5 || (strcmp(argv[4], "run") && strcmp(argv[4], "test")))
            fail(@"usage: hemvm-vm Image rootfs.ext2 state.ext4 run|test|bootstrap DEVICE GENERATION PRESET [seed.ext4]");
        if (minimumGiB && (minimumGiB < 2 || minimumGiB >= memoryGiB)) fail(@"invalid memory floor");
        if (![VZVirtualMachine isSupported]) fail(@"Virtualization.framework unavailable");
        NSURL *kernel = fileURL(argv[1]), *root = fileURL(argv[2]), *state = fileURL(argv[3]);
        // VZ needs exclusive access to the image. Keep a separate lease for
        // the lifetime of this process, even if the supervisor goes away.
        NSURL *lease = [state URLByAppendingPathExtension:@"lock"];
        int fd = open(lease.fileSystemRepresentation,
                      O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
        struct stat info;
        if (fd < 0 || fstat(fd, &info) || !S_ISREG(info.st_mode) ||
            flock(fd, LOCK_EX | LOCK_NB)) fail(@"state disk unavailable or busy");
        VZVirtualMachineConfiguration *config = [VZVirtualMachineConfiguration new];
        config.CPUCount = cpus;
        config.memorySize = (uint64_t)memoryGiB << 30;
        if (minimumGiB) {
            if (((uint64_t)minimumGiB << 30) < VZVirtualMachineConfiguration.minimumAllowedMemorySize)
                fail(@"invalid memory floor");
            config.memoryBalloonDevices = @[[[VZVirtioTraditionalMemoryBalloonDeviceConfiguration alloc] init]];
        }
        VZLinuxBootLoader *loader = [[VZLinuxBootLoader alloc] initWithKernelURL:kernel];
        NSString *args = @"console=hvc0 root=/dev/vda ro rootwait panic=1 hemlin_host";
        NSMutableArray *disks = [@[disk(root, YES), disk(state, NO)] mutableCopy];
        if (v2) {
            args = [args stringByAppendingFormat:@" hemlin_device=%s hemlin_generation=%s hemlin_preset=%s",
                    argv[5], argv[6], argv[7]];
            if (argc == 9) {
                [disks addObject:disk(fileURL(argv[8]), YES)];
                args = [args stringByAppendingString:@" hemlin_seed=1"];
            }
        } else if (!strcmp(argv[4], "test")) args = [args stringByAppendingString:@" hemlin_selftest"];
        if (cluster) args = [args stringByAppendingFormat:@" hemlin_cluster=%s", cluster];
        if (project) args = [args stringByAppendingString:readOnly ? @" hemlin_project=ro" : @" hemlin_project=rw"];
        loader.commandLine = args;
        config.bootLoader = loader;
        config.storageDevices = disks;
        config.entropyDevices = @[[[VZVirtioEntropyDeviceConfiguration alloc] init]];
        config.socketDevices = @[[[VZVirtioSocketDeviceConfiguration alloc] init]];
        VZVirtioNetworkDeviceConfiguration *net = [[VZVirtioNetworkDeviceConfiguration alloc] init];
        net.attachment = [[VZNATNetworkDeviceAttachment alloc] init];
        config.networkDevices = @[net];
        if (@available(macOS 13.0, *)) {
            if (strcmp(arch, "arm64") && VZLinuxRosettaDirectoryShare.availability == VZLinuxRosettaAvailabilityInstalled) {
                NSError *rosettaError = nil;
                VZLinuxRosettaDirectoryShare *share =
                    [[VZLinuxRosettaDirectoryShare alloc] initWithError:&rosettaError];
                if (share) {
                    VZVirtioFileSystemDeviceConfiguration *fs =
                        [[VZVirtioFileSystemDeviceConfiguration alloc] initWithTag:@"rosetta"];
                    fs.share = share;
                    config.directorySharingDevices = @[fs];
                    fprintf(stderr, "hemvm-vm: rosetta enabled (virtiofs tag=rosetta)\n");
                } else if (rosettaError) {
                    fprintf(stderr, "hemvm-vm: rosetta unavailable: %s\n", rosettaError.localizedDescription.UTF8String);
                }
            }
        }
        if (!strcmp(arch, "rosetta") && !config.directorySharingDevices.count)
            fail(@"Rosetta unavailable. Install Rosetta or choose auto or arm64.");
        if (project) {
            VZSharedDirectory *directory = [[VZSharedDirectory alloc] initWithURL:project readOnly:readOnly];
            VZVirtioFileSystemDeviceConfiguration *fs =
                [[VZVirtioFileSystemDeviceConfiguration alloc] initWithTag:@"hemvm-project"];
            fs.share = [[VZSingleDirectoryShare alloc] initWithDirectory:directory];
            config.directorySharingDevices = [(config.directorySharingDevices ?: @[]) arrayByAddingObject:fs];
        }
        VZVirtioConsoleDeviceSerialPortConfiguration *port =
            [[VZVirtioConsoleDeviceSerialPortConfiguration alloc] init];
        port.attachment = [[VZFileHandleSerialPortAttachment alloc]
            initWithFileHandleForReading:NSFileHandle.fileHandleWithStandardInput
            fileHandleForWriting:NSFileHandle.fileHandleWithStandardOutput];
        config.serialPorts = @[port];
        NSError *error = nil;
        if (![config validateWithError:&error]) fail(error.description);
        static VZVirtualMachine *vm;
        static Monitor *monitor;
        monitor = [Monitor new];
        vm = [[VZVirtualMachine alloc] initWithConfiguration:config];
        vm.delegate = monitor;
        [vm startWithCompletionHandler:^(NSError *error) {
            if (error) fail(error.description);
            if (minimumGiB) monitorBalloon(vm, state, minimumGiB << 10, memoryGiB << 10);
        }];
        dispatch_main();
    }
}
