// Local-only RFB 3.8 client for QEMU. The CLI supplies validated boot
// arguments. No VNC or management listener, socket pathname or password.
#import <AppKit/AppKit.h>
extern bool hemvm_session(void);
extern uint64_t hemvm_window_width(uint64_t, uint64_t);
extern void hemvm_key(uint32_t, bool);
extern void hemvm_pointer(uint8_t, uint16_t, uint16_t);
#include <arpa/inet.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <crt_externs.h>

static pid_t child;
static int displayFD;
static NSObject *writeLock;
static BOOL probe;

static BOOL readAll(int fd, void *dst, size_t n) {
    while (n) {
        ssize_t r = read(fd, dst, n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return NO;
        dst = (char *)dst + r;
        n -= r;
    }
    return YES;
}

static BOOL sendAll(int fd, const void *src, size_t n) {
    while (n) {
        ssize_t r = write(fd, src, n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return NO;
        src = (const char *)src + r;
        n -= r;
    }
    return YES;
}

static BOOL reply(int fd, NSString *field) {
    char line[8192];
    for (;;) {
        size_t n = 0;
        do {
            if (n == sizeof(line) || !readAll(fd, line+n, 1)) return NO;
        } while (line[n++] != '\n');
        NSDictionary *msg = [NSJSONSerialization JSONObjectWithData:
            [NSData dataWithBytes:line length:n] options:0 error:nil];
        if (![msg isKindOfClass:NSDictionary.class]) return NO;
        if (msg[@"event"]) continue;
        if (msg[@"error"]) NSLog(@"QEMU: %@", msg[@"error"]);
        return msg[field] != nil;
    }
}

static BOOL attachDisplay(int control, int peer) {
    struct timeval timeout = {10,0};
    setsockopt(control, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    const char hello[] = "{\"execute\":\"qmp_capabilities\"}\n";
    if (!reply(control, @"QMP") || !sendAll(control, hello, sizeof(hello)-1) ||
        !reply(control, @"return")) return NO;
    char get[] = "{\"execute\":\"getfd\",\"arguments\":{\"fdname\":\"screen\"}}\n";
    struct iovec vec = {get, sizeof(get)-1};
    union { struct cmsghdr align; char buf[CMSG_SPACE(sizeof(int))]; } data = {0};
    struct msghdr msg = {.msg_iov=&vec, .msg_iovlen=1, .msg_control=data.buf,
                          .msg_controllen=sizeof(data.buf)};
    struct cmsghdr *hdr = CMSG_FIRSTHDR(&msg);
    hdr->cmsg_level = SOL_SOCKET;
    hdr->cmsg_type = SCM_RIGHTS;
    hdr->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(hdr), &peer, sizeof(peer));
    const char add[] = "{\"execute\":\"add_client\",\"arguments\":{\"protocol\":\"vnc\",\"fdname\":\"screen\"}}\n";
    return sendmsg(control, &msg, 0) == (ssize_t)vec.iov_len &&
           reply(control, @"return") && sendAll(control, add, sizeof(add)-1) &&
           reply(control, @"return");
}

static BOOL launch(int argc, char **argv) {
    int control[2], screen[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, control) ||
        socketpair(AF_UNIX, SOCK_STREAM, 0, screen)) return NO;
    displayFD = screen[0];
    // Only the management endpoint is inherited, as descriptor 3.
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t files;
    posix_spawnattr_init(&attr);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT);
    posix_spawn_file_actions_init(&files);
    for (int i=0; i<3; i++) posix_spawn_file_actions_addinherit_np(&files, i);
    posix_spawn_file_actions_adddup2(&files, control[1], 3);
    char *args[argc+8];
    int n = 0;
    for (int i=1; i<argc; i++) args[n++] = argv[i];
    args[n++] = "-vnc"; args[n++] = "none";
    args[n++] = "-chardev"; args[n++] = "socket,id=consoleControl,fd=3";
    args[n++] = "-object"; args[n++] = "monitor-qmp,id=consoleMonitor,chardev=consoleControl";
    args[n] = NULL;
    int err = posix_spawnp(&child, args[0], &files, &attr, args, *_NSGetEnviron());
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attr);
    if (err) { fprintf(stderr, "HemVM: QEMU launch: %s\n", strerror(err)); return NO; }
    close(control[1]);
    BOOL ok = attachDisplay(control[0], screen[1]);
    close(screen[1]);
    close(control[0]);
    return ok;
}


bool hm_recv(void *buf, size_t length) { return readAll(displayFD,buf,length); }
bool hm_send(const void *buf, size_t length) {
    @synchronized (writeLock) { return sendAll(displayFD,buf,length); }
}

@interface Console : NSView <NSWindowDelegate, NSApplicationDelegate>
@property(nonatomic,strong) NSImage *frameImage;
@end

static Console *console;
static NSWindow *window;
static BOOL closing;
static int result;

static void stopGuest(void) {
    if (closing) return;
    closing=YES;
    if (child>0) kill(child,SIGTERM);
}

void hm_present(const uint8_t *bytes, size_t length, uint64_t w, uint64_t h) {
    @autoreleasepool {
        if (probe) {
            fprintf(stderr,"HemVM: probe frame %llux%llu (%zu bytes)\n",w,h,length);
            return;
        }
        // Never keep a borrowed Blood buffer beyond this call.
        NSData *snapshot=[NSData dataWithBytes:bytes length:length];
        CGDataProviderRef provider=CGDataProviderCreateWithCFData((__bridge CFDataRef)snapshot);
        CGColorSpaceRef space=CGColorSpaceCreateDeviceRGB();
        CGImageRef image=CGImageCreate(w,h,8,32,w*4,space,
            kCGBitmapByteOrder32Little|kCGImageAlphaNoneSkipFirst,provider,NULL,false,kCGRenderingIntentDefault);
        CGColorSpaceRelease(space);
        CGDataProviderRelease(provider);
        dispatch_sync(dispatch_get_main_queue(), ^{
            if (!closing && image) {
                if (!NSEqualSizes(console.frameImage.size,NSMakeSize(w,h)))
                    fprintf(stderr,"HemVM: frame %llux%llu in %.0fx%.0f window\n",
                        w,h,console.bounds.size.width,console.bounds.size.height);
                console.frameImage=[[NSImage alloc] initWithCGImage:image size:NSMakeSize(w,h)];
                console.needsDisplay=YES;
            }
        });
        CGImageRelease(image);
    }
}

// Control keys use X11 keysyms. Printable keys come from the Mac layout.
static uint32_t symbol(NSEvent *event) {
    switch (event.keyCode) {
        case 36: case 76: return 0xff0d;
        case 48: return 0xff09;
        case 51: return 0xff08;
        case 53: return 0xff1b;
        case 117: return 0xffff;
        case 115: return 0xff50;
        case 119: return 0xff57;
        case 116: return 0xff55;
        case 121: return 0xff56;
        case 123: return 0xff51;
        case 124: return 0xff53;
        case 125: return 0xff54;
        case 126: return 0xff52;
    }
    NSString *s=event.charactersIgnoringModifiers;
    if (!s.length) return 0;
    unichar c=[s characterAtIndex:0];
    if (c>=NSF1FunctionKey && c<=NSF12FunctionKey) return 0xffbe + c - NSF1FunctionKey;
    return c>=32 && c<=126 ? c : 0;
}

@implementation Console {
    uint32_t held[128];
    NSEventModifierFlags modifiers;
    uint8_t buttons;
}
- (BOOL)acceptsFirstResponder { return YES; }
- (NSRect)viewport {
    NSSize size=self.frameImage.size;
    if (!size.width || !size.height) return NSZeroRect;
    NSRect b=self.bounds;
    double scale=MIN(b.size.width/size.width,b.size.height/size.height);
    double w=size.width*scale, h=size.height*scale;
    return NSMakeRect((b.size.width-w)/2,(b.size.height-h)/2,w,h);
}
- (void)drawRect:(NSRect)dirty {
    [NSColor.blackColor setFill];
    NSRectFill(dirty);
    [self.frameImage drawInRect:self.viewport fromRect:NSZeroRect operation:NSCompositingOperationCopy
        fraction:1 respectFlipped:NO hints:@{NSImageHintInterpolation:@(NSImageInterpolationNone)}];
}
- (void)keyDown:(NSEvent *)e {
    if (e.keyCode>=128 || (e.modifierFlags & NSEventModifierFlagCommand)) return;
    if (!held[e.keyCode]) {
        held[e.keyCode]=symbol(e);
        hemvm_key(held[e.keyCode],YES);
    }
}
- (void)keyUp:(NSEvent *)e {
    if (e.keyCode>=128) return;
    hemvm_key(held[e.keyCode],NO);
    held[e.keyCode]=0;
}
- (void)updateModifiers:(NSEventModifierFlags)m {
    if ((modifiers^m)&NSEventModifierFlagShift) hemvm_key(0xffe1,(m&NSEventModifierFlagShift)!=0);
    if ((modifiers^m)&NSEventModifierFlagControl) hemvm_key(0xffe3,(m&NSEventModifierFlagControl)!=0);
    if ((modifiers^m)&NSEventModifierFlagOption) hemvm_key(0xffe9,(m&NSEventModifierFlagOption)!=0);
    modifiers=m;
}
- (void)flagsChanged:(NSEvent *)e { [self updateModifiers:e.modifierFlags]; }
- (void)windowDidResignKey:(NSNotification *)notification {
    for (unsigned i=0;i<128;i++) { hemvm_key(held[i],NO); held[i]=0; }
    [self updateModifiers:0];
    if (buttons) { buttons=0; hemvm_pointer(0,0,0); }
}
- (void)point:(NSEvent *)e {
    NSRect r=self.viewport;
    if (NSIsEmptyRect(r)) return;
    NSPoint p=[self convertPoint:e.locationInWindow fromView:nil];
    NSSize size=self.frameImage.size;
    int x=MIN(size.width-1,MAX(0,(p.x-NSMinX(r))*size.width/NSWidth(r)));
    int y=MIN(size.height-1,MAX(0,(NSMaxY(r)-p.y)*size.height/NSHeight(r)));
    hemvm_pointer(buttons,x,y);
}
- (void)mouseMoved:(NSEvent *)e { [self point:e]; }
- (void)mouseDragged:(NSEvent *)e { [self point:e]; }
- (void)rightMouseDragged:(NSEvent *)e { [self point:e]; }
- (void)mouseDown:(NSEvent *)e { buttons|=1; [self point:e]; }
- (void)mouseUp:(NSEvent *)e { buttons&=~1; [self point:e]; }
- (void)rightMouseDown:(NSEvent *)e { buttons|=4; [self point:e]; }
- (void)rightMouseUp:(NSEvent *)e { buttons&=~4; [self point:e]; }
- (void)scrollWheel:(NSEvent *)e {
    if (e.scrollingDeltaY==0) return;
    buttons|=e.scrollingDeltaY>0 ? 8 : 16;
    [self point:e];
    buttons&=7;
    [self point:e];
}
- (void)windowWillClose:(NSNotification *)notification { stopGuest(); }
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    stopGuest();
    return NSTerminateCancel; // exit after reaping our own QEMU
}
@end

static void showWindow(void) {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    NSMenu *bar=[NSMenu new];
    NSMenu *app=[NSMenu new];
    [bar addItemWithTitle:@"HemVM" action:nil keyEquivalent:@""].submenu=app;
    [app addItemWithTitle:@"Quit HemVM" action:@selector(terminate:) keyEquivalent:@"q"];
    NSMenu *view=[[NSMenu alloc] initWithTitle:@"Window"];
    [bar addItemWithTitle:@"Window" action:nil keyEquivalent:@""].submenu=view;
    [view addItemWithTitle:@"Close" action:@selector(performClose:) keyEquivalent:@"w"];
    [view addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [view addItemWithTitle:@"Enter Full Screen" action:@selector(toggleFullScreen:) keyEquivalent:@"f"].keyEquivalentModifierMask=
        NSEventModifierFlagControl|NSEventModifierFlagCommand;
    NSApp.mainMenu=bar;
    NSSize area=NSScreen.mainScreen.visibleFrame.size;
    CGFloat w=hemvm_window_width(MAX(0,area.width),MAX(0,area.height));
    fprintf(stderr,"HemVM: visible %.0fx%.0f initial width %.0f\n",area.width,area.height,w);
    NSRect bounds=NSMakeRect(0,0,w,round(w/1.6));
    window=[[NSWindow alloc] initWithContentRect:bounds
        styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskMiniaturizable|NSWindowStyleMaskResizable
        backing:NSBackingStoreBuffered defer:NO];
    window.releasedWhenClosed=NO;
    window.title=@"HemVM";
    window.subtitle=@"Hemlin OS  ·  x86_64";
    window.backgroundColor=NSColor.blackColor;
    window.contentMinSize=NSMakeSize(400,250);
    window.acceptsMouseMovedEvents=YES;
    window.collectionBehavior=NSWindowCollectionBehaviorFullScreenPrimary;
    console=[[Console alloc] initWithFrame:bounds];
    window.contentView=console;
    window.delegate=console;
    NSApp.delegate=console;
    [window setContentSize:bounds.size];
    [window center];
    [window makeFirstResponder:console];
    [window makeKeyAndOrderFront:nil];
    [NSApp activate];
}

int32_t hm_run(void) {
    @autoreleasepool {
        int argc=*_NSGetArgc();
        char **argv=*_NSGetArgv();
        // Exercise the production protocol in CI without calling AppKit.
        probe=argc>2 && !strcmp(argv[1],"--probe");
        if (probe) { argv++; argc--; }
        if (argc<2 || strcmp(argv[1],"qemu-system-x86_64")!=0) {
            fprintf(stderr,"Start this console with hemvm load iso.\n");
            return 1;
        }
        signal(SIGPIPE,SIG_IGN);
        writeLock=[NSObject new];
        if (!probe) {
            // In a non-Aqua session, NSApplication can abort in
            // _RegisterApplication before it returns a usable object.
            // The test-only override exercises this guard from an
            // interactive desktop session without stealing its window.
            const char *forced = getenv("HEMVM_TEST_NO_DISPLAY");
            BOOL available=!(forced && *forced);
            if (available) {
                CFDictionaryRef session=CGSessionCopyCurrentDictionary();
                available=session && CGMainDisplayID() && CGDisplayPixelsWide(CGMainDisplayID());
                if (session) CFRelease(session);
            }
            if (!available) {
                fprintf(stderr,"HemVM: no local Mac display session. Use --headless or run from Terminal on the Mac.\n");
                return 1;
            }
            showWindow();
        }
        if (!launch(argc,argv)) {
            fprintf(stderr,"HemVM: cannot attach local display. Try --display cocoa.\n");
            stopGuest();
            if (child>0) waitpid(child,NULL,0);
            return 1;
        }
        fprintf(stderr,"HemVM: attached private display, QEMU pid %d\n",child);
        if (probe) {
            hemvm_session();
            int status=0;
            while (waitpid(child,&status,0)<0 && errno==EINTR) {}
            return !WIFEXITED(status) || WEXITSTATUS(status);
        }
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
            @autoreleasepool {
                hemvm_session();
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (child>0 && !closing) {
                        // A normal poweroff also closes the display stream.
                        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                            if (child>0 && !closing) {
                                fprintf(stderr,"HemVM: display connection lost.\n");
                                result=1;
                                stopGuest();
                            }
                        });
                    }
                });
            }
        });
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY,0), ^{
            int status=0;
            while (waitpid(child,&status,0)<0 && errno==EINTR) {}
            dispatch_async(dispatch_get_main_queue(), ^{
                fprintf(stderr,"HemVM: QEMU exit status %d\n",status);
                child=0;
                if (!closing && (!WIFEXITED(status) || WEXITSTATUS(status))) result=1;
                [NSApp stop:nil];
                [NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined
                    location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0 context:nil
                    subtype:0 data1:0 data2:0] atStart:NO];
            });
        });
        [NSApp run];
        return result;
    }
}
