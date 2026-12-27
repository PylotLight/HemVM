// Native Apple Silicon boot path. The host supervisor owns the console pipes.
#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>
#include <sys/file.h>
#include <sys/stat.h>

@interface Monitor : NSObject <VZVirtualMachineDelegate>
@end

static void fail(NSString *reason) {
    fprintf(stderr, "ferritin-vm: %s\n", reason.UTF8String);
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

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 5 || (strcmp(argv[4], "run") && strcmp(argv[4], "test")))
            fail(@"usage: ferritin-vm Image rootfs.ext2 state.ext4 run|test");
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
        config.CPUCount = 2;
        config.memorySize = 4ULL << 30;
        VZLinuxBootLoader *loader = [[VZLinuxBootLoader alloc] initWithKernelURL:kernel];
        NSString *args = @"console=hvc0 root=/dev/vda ro rootwait panic=1 ferritin_host";
        loader.commandLine = strcmp(argv[4], "test") ? args :
            [args stringByAppendingString:@" ferritin_selftest"];
        config.bootLoader = loader;
        config.storageDevices = @[disk(root, YES), disk(state, NO)];
        config.entropyDevices = @[[[VZVirtioEntropyDeviceConfiguration alloc] init]];
        config.socketDevices = @[[[VZVirtioSocketDeviceConfiguration alloc] init]];
        VZVirtioNetworkDeviceConfiguration *net = [[VZVirtioNetworkDeviceConfiguration alloc] init];
        net.attachment = [[VZNATNetworkDeviceAttachment alloc] init];
        config.networkDevices = @[net];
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
