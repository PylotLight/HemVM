// Native Apple Silicon boot path. The host supervisor owns the console pipes.
#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>
#include <sys/file.h>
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

int main(int argc, char **argv) {
    @autoreleasepool {
        NSUInteger cpus = 2, memoryGiB = 4;
        const char *arch = "auto";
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
                (strcmp(argv[7], "runtime") && strcmp(argv[7], "reference")))
                fail(@"invalid bootstrap device, generation or preset");
        } else if (argc != 5 || (strcmp(argv[4], "run") && strcmp(argv[4], "test")))
            fail(@"usage: hemvm-vm Image rootfs.ext2 state.ext4 run|test|bootstrap DEVICE GENERATION PRESET [seed.ext4]");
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
        }];
        dispatch_main();
    }
}
