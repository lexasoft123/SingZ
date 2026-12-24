// Standalone DL0 test fixture. It is not part of the production site target.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

#include <cstdio>
#include <cstdlib>
#include <sys/stat.h>

namespace {
NSURL *userLibrary() {
  return [[NSFileManager defaultManager] URLForDirectory:NSLibraryDirectory
                                               inDomain:NSUserDomainMask
                                      appropriateForURL:nil
                                                 create:NO
                                                  error:nil];
}

bool beneath(NSURL *url, NSURL *parent) {
  NSString *prefix = [[parent URLByResolvingSymlinksInPath].path stringByAppendingString:@"/"];
  return [[url URLByResolvingSymlinksInPath].path hasPrefix:prefix];
}

NSUUID *profileIdentity(NSURL *root) {
  NSURL *file = [root URLByAppendingPathComponent:@"site-profile-uuid"];
  NSFileManager *files = [NSFileManager defaultManager];
  if ([files fileExistsAtPath:file.path]) {
    NSString *stored = [NSString stringWithContentsOfURL:file encoding:NSUTF8StringEncoding error:nil];
    return stored ? [[NSUUID alloc] initWithUUIDString:stored] : nil;
  }
  NSUUID *identity = [NSUUID UUID];
  return [identity.UUIDString writeToURL:file atomically:YES
                               encoding:NSUTF8StringEncoding error:nil] ? identity : nil;
}

bool loopbackOrigin(NSURL *url) {
  return [url.scheme isEqualToString:@"http"] && [url.host isEqualToString:@"127.0.0.1"] &&
         url.port.integerValue > 0 && url.port.integerValue <= 65535 && !url.user &&
         !url.password && !url.query && !url.fragment &&
         (!url.path.length || [url.path isEqualToString:@"/"]);
}

void report(NSDictionary *response) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:response options:0 error:nil];
  if (json)
    std::fwrite(json.bytes, 1, json.length, stdout);
  std::fputc('\n', stdout);
  std::fflush(stdout);
}
} // namespace

@interface SZSiteSpike : NSObject <WKNavigationDelegate>
@property NSURL *origin;
@property NSWindow *window;
@property WKWebView *visible;
@property WKWebView *hidden;
@property WKWebsiteDataStore *store;
@property BOOL windowShown;
@property BOOL keyWindow;
@property BOOL done;
- (void)start:(NSString *)path;
- (void)fail:(NSString *)code;
@end

@implementation SZSiteSpike
- (void)start:(NSString *)path {
  WKWebViewConfiguration *config = [WKWebViewConfiguration new];
  config.websiteDataStore = self.store;
  self.visible = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 480, 300) configuration:config];
  self.hidden = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 480, 300) configuration:config];
  self.visible.navigationDelegate = self;
  self.hidden.navigationDelegate = self;

  self.window = [[NSWindow alloc] initWithContentRect:self.visible.frame
                                          styleMask:NSWindowStyleMaskTitled
                                            backing:NSBackingStoreBuffered defer:NO];
  self.window.title = @"SingZ WebKit spike";
  self.window.contentView = self.visible;
  [self.window center];
  dispatch_async(dispatch_get_main_queue(), ^{
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
    [self.window makeKeyAndOrderFront:nil];
    [self.window makeFirstResponder:self.visible];
    [self.visible loadRequest:[NSURLRequest requestWithURL:[self.origin URLByAppendingPathComponent:path]]];
  });
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if (!self.done)
      [self fail:@"load-timeout"];
  });
}

- (void)fail:(NSString *)code {
  report(@{@"ok": @NO, @"error": code});
  [self.window orderOut:nil];
  std::exit(1);
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
 decisionHandler:(void (^)(WKNavigationActionPolicy))handler {
  NSURL *target = action.request.URL;
  BOOL allowed = action.targetFrame && [target.scheme isEqualToString:self.origin.scheme] &&
                 [target.host isEqualToString:self.origin.host] &&
                 [target.port isEqualToNumber:self.origin.port];
  handler(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
  NSError *cause = error.userInfo[NSUnderlyingErrorKey];
  [self fail:[NSString stringWithFormat:@"navigation-%@-%ld-%@-%ld", error.domain,
                  (long)error.code, cause.domain ?: @"none", (long)cause.code]];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
  if (webView == self.visible) {
    self.windowShown = self.window.isVisible;
    self.keyWindow = self.window.isKeyWindow;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
      [self.hidden loadRequest:[NSURLRequest requestWithURL:[self.origin URLByAppendingPathComponent:@"state"]]];
    });
    return;
  }
  [webView evaluateJavaScript:@"({hidden: true, session: document.body.dataset.session === 'yes'})"
                     inFrame:nil
              inContentWorld:[WKContentWorld worldWithName:@"singz-spike"]
           completionHandler:^(id value, NSError *error) {
    if (error || ![value isKindOfClass:NSDictionary.class])
      return [self fail:@"script-failed"];
    self.keyWindow = self.keyWindow || self.window.isKeyWindow;
    self.done = YES;
    report(@{@"ok": @YES, @"script": value, @"windowShown": @(self.windowShown),
             @"keyWindow": @(self.keyWindow),
             @"accessory": @(NSApp.activationPolicy == NSApplicationActivationPolicyAccessory)});
    [self.window orderOut:nil];
    [NSApp stop:nil];
    // Wake AppKit if the stop was requested outside an event callback.
    [NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined location:NSZeroPoint
                                    modifierFlags:0 timestamp:0 windowNumber:0 context:nil
                                           subtype:0 data1:0 data2:0] atStart:NO];
  }];
}
@end

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc != 7 || strcmp(argv[1], "--root") || strcmp(argv[3], "--test-origin") ||
        strcmp(argv[5], "--spike"))
      return 2;
    const char *testHome = std::getenv("SINGZ_SITE_TEST_HOME");
    if (!testHome)
      return 2;
    NSURL *home = [NSURL fileURLWithPath:@(testHome) isDirectory:YES];
    NSURL *root = [NSURL fileURLWithPath:@(argv[2]) isDirectory:YES];
    NSURL *library = userLibrary();
    NSURL *origin = [NSURL URLWithString:@(argv[4])];
    NSString *phase = @(argv[6]);
    if (![library.URLByResolvingSymlinksInPath.path isEqualToString:
          [home URLByAppendingPathComponent:@"Library"].URLByResolvingSymlinksInPath.path]) {
      std::fputs("Spike user library is outside the temporary home\n", stderr);
      return 2;
    }
    if (!beneath(root, home) || !loopbackOrigin(origin) ||
        ![@[@"set", @"state"] containsObject:phase]) {
      std::fputs("Invalid spike root, loopback origin or phase\n", stderr);
      return 2;
    }
    umask(0077);
    if (![[NSFileManager defaultManager] createDirectoryAtURL:root
                      withIntermediateDirectories:YES attributes:nil error:nil])
      return 1;
    NSUUID *identity = profileIdentity(root);
    if (!identity)
      return 1;
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp finishLaunching];
    SZSiteSpike *spike = [SZSiteSpike new];
    spike.origin = origin;
    spike.store = [WKWebsiteDataStore dataStoreForIdentifier:identity];
    [spike start:phase];
    [NSApp run];
    return spike.done ? 0 : 1;
  }
}
