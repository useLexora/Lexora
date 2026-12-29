#import <AppKit/AppKit.h>

@interface LexoraDockTile : NSObject <NSDockTilePlugIn>
@property(nonatomic, strong) NSDockTile *tile;
@property(nonatomic, strong) NSBundle *application;
@end

@implementation LexoraDockTile

- (void)setDockTile:(NSDockTile *)tile {
    NSDistributedNotificationCenter *center = NSDistributedNotificationCenter.defaultCenter;
    NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
    [center removeObserver:self];
    [workspace removeObserver:self];
    self.tile = tile;
    if (!tile) return;

    NSURL *plugins = [NSBundle bundleForClass:self.class].bundleURL.URLByDeletingLastPathComponent;
    self.application = [NSBundle bundleWithURL:plugins.URLByDeletingLastPathComponent.URLByDeletingLastPathComponent];
    NSString *identifier = self.application.bundleIdentifier;
    if (!identifier) return;
    [center addObserver:self selector:@selector(refresh:) name:[identifier stringByAppendingString:@".AppIconChanged"] object:nil];
    [workspace addObserver:self selector:@selector(applicationTerminated:) name:NSWorkspaceDidTerminateApplicationNotification object:nil];
    [self refresh:nil];
}

- (void)applicationTerminated:(NSNotification *)notification {
    NSRunningApplication *app = notification.userInfo[NSWorkspaceApplicationKey];
    if ([app.bundleIdentifier isEqualToString:self.application.bundleIdentifier]) [self refresh:nil];
}

- (void)refresh:(NSNotification *)notification {
    if (!self.tile) return;
    NSUserDefaults *defaults = [[NSUserDefaults alloc] initWithSuiteName:self.application.bundleIdentifier];
    NSString *value = [defaults stringForKey:@"LexoraDockIconPNG"];
    NSImage *image = nil;
    if (value && value.length == 0) {
        NSString *name = [self.application objectForInfoDictionaryKey:@"CFBundleIconFile"];
        NSString *path = name ? [self.application pathForImageResource:name] : nil;
        if (path) image = [[NSImage alloc] initWithContentsOfFile:path];
    } else if (value.length && value.length <= 400000) {
        NSData *data = [[NSData alloc] initWithBase64EncodedString:value options:0];
        if (data) image = [[NSImage alloc] initWithData:data];
    }
    NSImageView *view = image ? [NSImageView imageViewWithImage:image] : nil;
    view.imageScaling = NSImageScaleProportionallyUpOrDown;
    self.tile.contentView = view;
    [self.tile display];
}

@end
