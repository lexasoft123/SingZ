#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

#include "site_policy.h"
#include "site_scripts.h"

#include <cerrno>
#include <charconv>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <string>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

namespace {
using singz::site::requestLimit;
using singz::site::replyLimit;
using singz::site::metadataLimit;
using singz::site::metadataFrameLimit;
NSString *const sourceStamp = @SINGZ_SITE_SOURCE_STAMP;

bool unsignedNumber(id value, uint64_t &result) {
  if (![value isKindOfClass:NSNumber.class] ||
      CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID())
    return false;
  const char *number = [[value stringValue] UTF8String];
  auto *end = number + std::strlen(number);
  auto parsed = std::from_chars(number, end, result);
  return parsed.ec == std::errc{} && parsed.ptr == end;
}

bool fieldsAllowed(NSDictionary *request, NSArray<NSString *> *extra) {
  for (NSString *key in request) {
    if (![@[@"v", @"id", @"op"] containsObject:key] && ![extra containsObject:key])
      return false;
  }
  return true;
}

bool releaseAllowed(id release) {
  return [release isKindOfClass:NSString.class] &&
         singz::site::releaseAllowed(singz::site::utf8(release));
}

void emitReply(NSNumber *identifier, NSDictionary *data, NSString *code, NSString *message,
               size_t limit = replyLimit) {
  NSDictionary *reply = code ? @{@"v": @1, @"id": identifier, @"ok": @NO,
                                  @"error": @{@"code": code, @"message": message}}
                             : @{@"v": @1, @"id": identifier, @"ok": @YES, @"data": data};
  NSData *bytes = [NSJSONSerialization dataWithJSONObject:reply options:NSJSONWritingWithoutEscapingSlashes error:nil];
  if (!bytes || bytes.length > limit) {
    reply = @{@"v": @1, @"id": identifier, @"ok": @NO,
              @"error": @{@"code": @"frame-too-large", @"message": @"The site helper reply exceeds its size limit"}};
    bytes = [NSJSONSerialization dataWithJSONObject:reply options:0 error:nil];
  }
  if (!bytes || std::fwrite(bytes.bytes, 1, bytes.length, stdout) != bytes.length ||
      std::fputc('\n', stdout) == EOF || std::fflush(stdout) != 0)
    std::exit(1);
}

NSString *loadProfile(NSURL *root) {
  NSURL *file = [root URLByAppendingPathComponent:@"site-profile-uuid"];
  int descriptor = open(file.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (descriptor >= 0) {
    struct stat status {};
    char bytes[37];
    auto count = fstat(descriptor, &status) == 0 && S_ISREG(status.st_mode) &&
                         status.st_uid == geteuid() && status.st_nlink == 1
                     ? read(descriptor, bytes, sizeof(bytes)) : -1;
    close(descriptor);
    return count == 36 ? [[NSString alloc] initWithBytes:bytes length:36 encoding:NSUTF8StringEncoding] : nil;
  }
  if (errno != ENOENT)
    return nil;
  NSString *identifier = [NSUUID UUID].UUIDString;
  return [identifier writeToURL:file atomically:YES encoding:NSUTF8StringEncoding error:nil]
             ? identifier : nil;
}

int lockProfileRoot(NSURL *root) {
  if (![[NSFileManager defaultManager] createDirectoryAtURL:root
                      withIntermediateDirectories:YES attributes:nil error:nil])
    return -1;
  int directory = open(root.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (directory < 0)
    return -1;
  struct stat status {};
  int lock = -1;
  if (fstat(directory, &status) == 0 && status.st_uid == geteuid() && fchmod(directory, 0700) == 0)
    lock = openat(directory, "site.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0600);
  close(directory);
  if (lock >= 0 && (fstat(lock, &status) != 0 || !S_ISREG(status.st_mode) ||
                   status.st_nlink != 1 || status.st_uid != geteuid() ||
                   flock(lock, LOCK_EX | LOCK_NB) != 0)) {
    close(lock);
    return -1;
  }
  return lock;
}

NSArray<NSString *> *originPatterns(NSURL *url) {
  NSString *hostname = [NSRegularExpression escapedPatternForString:url.host];
  NSString *prefix = [NSString stringWithFormat:@"^%@://%@", url.scheme, hostname];
  if (url.port)
    return @[[NSString stringWithFormat:@"%@:%@/", prefix, url.port]];
  return @[[prefix stringByAppendingString:@"/"], [prefix stringByAppendingString:@":443/"]];
}

#ifdef SINGZ_SITE_TEST_HOOKS
bool loopbackOrigin(NSURL *url) {
  return [url.scheme isEqualToString:@"http"] && [url.host isEqualToString:@"127.0.0.1"] &&
         url.port.integerValue > 0 && url.port.integerValue <= 65535 && !url.user &&
         !url.password && !url.query && !url.fragment &&
         (!url.path.length || [url.path isEqualToString:@"/"]);
}

bool temporaryLibrary(NSURL *root) {
  const char *testHome = std::getenv("SINGZ_SITE_TEST_HOME");
  if (!testHome)
    return false;
  NSURL *home = [NSURL fileURLWithPath:@(testHome) isDirectory:YES].URLByResolvingSymlinksInPath;
  NSURL *library = [[NSFileManager defaultManager] URLForDirectory:NSLibraryDirectory
                                               inDomain:NSUserDomainMask appropriateForURL:nil
                                                 create:NO error:nil];
  return [library.URLByResolvingSymlinksInPath.path isEqualToString:
          [home URLByAppendingPathComponent:@"Library"].URLByResolvingSymlinksInPath.path] &&
         [root.URLByResolvingSymlinksInPath.path hasPrefix:[home.path stringByAppendingString:@"/"]];
}
#endif
} // namespace

@interface SZSite : NSObject <WKNavigationDelegate, WKUIDelegate, NSWindowDelegate>
@property NSURL *origin;
@property NSURL *challenge;
@property NSUUID *profile;
@property WKWebsiteDataStore *store;
@property WKContentRuleList *rules;
@property WKContentWorld *world;
@property WKWebView *hidden;
@property WKWebView *visible;
@property WKNavigation *loading;
@property NSWindow *window;
@property NSNumber *pending;
@property NSString *operation;
@property NSString *topic;
@property NSUInteger generation;
@property BOOL greeted;
@property BOOL finished;
#ifdef SINGZ_SITE_TEST_HOOKS
@property BOOL testBackground;
#endif
- (void)request:(NSDictionary *)request;
- (void)endInput;
- (void)stop;
@end

@implementation SZSite
- (void)closeLogin {
  NSWindow *window = self.window;
  self.window = nil;
  window.delegate = nil;
  [window close];
  self.visible.navigationDelegate = nil;
  [self.visible stopLoading];
  self.visible = nil;
}

- (void)discardHidden {
  self.hidden.navigationDelegate = nil;
  [self.hidden stopLoading];
  self.hidden = nil;
  self.loading = nil;
}

- (void)finish:(NSDictionary *)data code:(NSString *)code message:(NSString *)message {
  if (!self.pending)
    return;
  NSNumber *identifier = self.pending;
  BOOL metadata = [self.operation isEqualToString:@"metadata"];
  BOOL login = [self.operation isEqualToString:@"connect"];
  self.pending = nil;
  self.operation = nil;
  self.loading = nil;
  self.topic = nil;
  ++self.generation;
  if (login)
    [self closeLogin];
  emitReply(identifier, data, code, message, metadata && !code ? metadataFrameLimit : replyLimit);
}

- (void)fail:(NSString *)code message:(NSString *)message {
  [self discardHidden];
  [self finish:nil code:code message:message];
}

- (void)stop {
  if (self.finished)
    return;
  self.finished = YES;
  [self closeLogin];
  [self discardHidden];
  [NSApp stop:nil];
  [NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined location:NSZeroPoint
                                    modifierFlags:0 timestamp:0 windowNumber:0 context:nil
                                           subtype:0 data1:0 data2:0] atStart:NO];
}

- (void)endInput {
  if (self.pending)
    [self fail:@"cancelled" message:@"The site request was cancelled"];
  [self stop];
}

- (WKWebsiteDataStore *)profileStore {
  if (!self.store)
    self.store = [WKWebsiteDataStore dataStoreForIdentifier:self.profile];
  return self.store;
}

- (WKWebView *)createView {
  WKWebViewConfiguration *config = [WKWebViewConfiguration new];
  config.websiteDataStore = [self profileStore];
  [config.userContentController addContentRuleList:self.rules];
  WKWebView *view = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 900, 740) configuration:config];
  view.navigationDelegate = self;
  view.UIDelegate = self;
  return view;
}

- (void)openURL:(NSURL *)url generation:(NSUInteger)generation {
  if (generation != self.generation || !self.pending)
    return;
  BOOL login = [self.operation isEqualToString:@"connect"];
  if (login) {
    self.visible = [self createView];
    self.window = [[NSWindow alloc] initWithContentRect:self.visible.frame
                  styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
                  backing:NSBackingStoreBuffered defer:NO];
    self.window.releasedWhenClosed = NO;
    self.window.contentView = self.visible;
    self.window.title = @"Sign in to RuTracker";
    self.window.delegate = self;
    [self.window center];
#ifdef SINGZ_SITE_TEST_HOOKS
    if (!self.testBackground) {
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
    [self.window makeKeyAndOrderFront:nil];
    [self.window makeFirstResponder:self.visible];
#ifdef SINGZ_SITE_TEST_HOOKS
    }
#endif
  } else if (!self.hidden) {
    self.hidden = [self createView];
  }
  WKWebView *view = login ? self.visible : self.hidden;
  self.loading = [view loadRequest:[NSURLRequest requestWithURL:url
                                                 cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                             timeoutInterval:40]];
  WKNavigation *navigation = self.loading;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 40 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if (navigation && self.loading == navigation && generation == self.generation)
      [self fail:@"load-timeout" message:@"The site took too long to load"];
  });
}

- (void)load:(NSURL *)url {
  NSUInteger generation = self.generation;
  if (self.rules)
    return [self openURL:url generation:generation];
  NSMutableArray *rules = [NSMutableArray arrayWithObject:
      @{@"trigger": @{@"url-filter": @".*"}, @"action": @{@"type": @"block"}}];
  NSArray *top = originPatterns(self.origin);
  for (NSString *pattern in top)
    [rules addObject:@{@"trigger": @{@"url-filter": pattern},
                       @"action": @{@"type": @"ignore-previous-rules"}}];
  for (NSString *pattern in originPatterns(self.challenge))
    [rules addObject:@{@"trigger": @{@"url-filter": pattern, @"if-top-url": top},
                       @"action": @{@"type": @"ignore-previous-rules"}}];
  NSData *raw = [NSJSONSerialization dataWithJSONObject:rules options:0 error:nil];
  NSString *encoded = [[NSString alloc] initWithData:raw encoding:NSUTF8StringEncoding];
  // The identifier is only a build/profile key, never site input.
  NSString *ruleID = [@"singz-site-" stringByAppendingString:self.profile.UUIDString];
  [[WKContentRuleListStore defaultStore] compileContentRuleListForIdentifier:ruleID
          encodedContentRuleList:encoded completionHandler:^(WKContentRuleList *list, NSError *error) {
    if (generation != self.generation)
      return;
    if (!list || error)
      return [self fail:@"unavailable" message:@"Could not prepare the site navigation policy"];
    self.rules = list;
    [self openURL:url generation:generation];
  }];
}

- (void)logout {
  [self closeLogin];
  [self discardHidden];
  self.store = nil;
  NSUInteger generation = self.generation;
  [WKWebsiteDataStore fetchAllDataStoreIdentifiers:^(NSArray<NSUUID *> *identifiers) {
    if (generation != self.generation)
      return;
    if (![identifiers containsObject:self.profile])
      return [self finish:@{@"connected": @NO} code:nil message:nil];
    [WKWebsiteDataStore removeDataStoreForIdentifier:self.profile completionHandler:^(NSError *error) {
      if (generation != self.generation)
        return;
      if (error)
        return [self fail:@"logout-failed" message:@"Could not clear the site session"];
      [self finish:@{@"connected": @NO} code:nil message:nil];
    }];
  }];
}

- (void)request:(NSDictionary *)request {
  if (self.finished)
    return;
  uint64_t idValue = 0, version = 0;
  NSNumber *identifier = @0;
  if (![request isKindOfClass:NSDictionary.class] || !unsignedNumber(request[@"id"], idValue))
    return emitReply(identifier, nil, @"invalid-request", @"Expected a JSON request with an unsigned ID");
  identifier = @(idValue);
  if (!unsignedNumber(request[@"v"], version) || version != 1)
    return emitReply(identifier, nil, @"version-mismatch", @"The site helper speaks protocol version 1");
  NSString *op = request[@"op"];
  if (![op isKindOfClass:NSString.class])
    return emitReply(identifier, nil, @"invalid-request", @"Expected an operation name");
  NSArray *commands = @[@"hello", @"account", @"connect", @"logout", @"search", @"metadata", @"abort", @"shutdown"];
  if (![commands containsObject:op])
    return emitReply(identifier, nil, @"unknown-operation", @"Unknown site operation");
  NSArray *extra = [op isEqualToString:@"search"] ? @[@"query", @"offset"] :
                   [op isEqualToString:@"metadata"] ? @[@"release"] : @[];
  if (!fieldsAllowed(request, extra))
    return emitReply(identifier, nil, @"invalid-request", @"Unexpected request field");
  if ([op isEqualToString:@"hello"]) {
    if (self.greeted)
      return emitReply(identifier, nil, @"invalid-request", @"Hello has already completed");
    self.greeted = YES;
    return emitReply(identifier, @{@"protocol": @1, @"sourceStamp": sourceStamp, @"commands": commands}, nil, nil);
  }
  if (!self.greeted)
    return emitReply(identifier, nil, @"hello-required", @"Send hello before using the site helper");
  if ([op isEqualToString:@"shutdown"]) {
    if (self.pending)
      [self fail:@"cancelled" message:@"The site request was cancelled"];
    emitReply(identifier, @{}, nil, nil);
    return [self stop];
  }
  if ([op isEqualToString:@"abort"]) {
    BOOL aborted = [@[@"search", @"metadata"] containsObject:self.operation ?: @""];
    if (aborted) {
      [self.hidden evaluateJavaScript:@"globalThis.singzMetadataAbort?.abort()"
                              inFrame:nil inContentWorld:self.world completionHandler:nil];
      [self fail:@"cancelled" message:@"The site request was cancelled"];
    }
    return emitReply(identifier, @{@"aborted": @(aborted)}, nil, nil);
  }
  if (self.pending)
    return emitReply(identifier, nil, @"busy", @"Another site request is in progress");
  NSURL *url = nil;
  if ([op isEqualToString:@"search"]) {
    uint64_t offset = 0;
    if (![request[@"query"] isKindOfClass:NSString.class] ||
        !unsignedNumber(request[@"offset"], offset) || offset > 10000)
      return emitReply(identifier, nil, @"invalid-request", @"Use a valid Latin or Cyrillic search and result offset");
    NSString *query = singz::site::encodedQuery(request[@"query"]);
    if (!query)
      return emitReply(identifier, nil, @"invalid-search-chars", @"Use a valid Latin or Cyrillic search");
    url = [NSURL URLWithString:[NSString stringWithFormat:@"%@/forum/tracker.php?nm=%@&o=10&s=2&start=%llu",
                                self.origin.absoluteString, query, static_cast<unsigned long long>(offset)]];
  } else if ([op isEqualToString:@"metadata"]) {
    if (!releaseAllowed(request[@"release"]))
      return emitReply(identifier, nil, @"invalid-request", @"Invalid release identifier");
    self.topic = request[@"release"];
    url = [self.origin URLByAppendingPathComponent:@"forum/index.php"];
  } else if ([op isEqualToString:@"connect"]) {
    url = [self.origin URLByAppendingPathComponent:@"forum/login.php"];
  }
  self.pending = identifier;
  self.operation = op;
  NSUInteger generation = ++self.generation;
  if (![op isEqualToString:@"connect"]) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 45 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      if (generation == self.generation)
        [self fail:@"timeout" message:@"The site did not answer in time"];
    });
  }
  if ([op isEqualToString:@"account"]) {
    [[self profileStore].httpCookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
      if (generation == self.generation)
        [self finish:@{@"connected": @(singz::site::hasSession(cookies, self.origin))} code:nil message:nil];
    }];
  } else if ([op isEqualToString:@"logout"]) {
    [self logout];
  } else if (url) {
    [self load:url];
  } else {
    [self fail:@"invalid-request" message:@"Could not construct a site request"];
  }
}

- (void)windowWillClose:(NSNotification *)notification {
  if (notification.object == self.window) {
    self.window = nil;
    [self finish:@{@"connected": @NO} code:nil message:nil];
  }
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
 decisionHandler:(void (^)(WKNavigationActionPolicy))handler {
  BOOL allowed = !action.shouldPerformDownload &&
      singz::site::navigationAllowed(action.request.URL, self.origin, self.challenge,
                                     action.targetFrame != nil, action.targetFrame.isMainFrame);
  handler(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
  if (!allowed && action.targetFrame.isMainFrame && self.pending) {
    if (singz::site::exactOrigin(action.request.URL, self.origin))
      [self fail:@"blocked-response" message:@"The site response was blocked"];
    else
      [self fail:@"blocked-origin" message:@"The site redirected to a blocked destination"];
  }
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
 decisionHandler:(void (^)(WKNavigationResponsePolicy))handler {
  NSHTTPURLResponse *http = [response.response isKindOfClass:NSHTTPURLResponse.class]
      ? (NSHTTPURLResponse *)response.response : nil;
  NSString *disposition = [http valueForHTTPHeaderField:@"Content-Disposition"];
  BOOL attachment = [disposition.lowercaseString hasPrefix:@"attachment"];
  BOOL allowed = !attachment && response.canShowMIMEType &&
      singz::site::navigationAllowed(response.response.URL, self.origin, self.challenge,
                                     true, response.isForMainFrame);
  handler(allowed ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
  if (!allowed && response.isForMainFrame && self.pending) {
    if (singz::site::exactOrigin(response.response.URL, self.origin))
      [self fail:@"blocked-response" message:@"The site response was blocked"];
    else
      [self fail:@"blocked-origin" message:@"The site redirected to a blocked destination"];
  }
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
  // An interstitial can replace a pending login navigation before WebKit
  // delivers the replacement's start callback. The user can still continue
  // signing in or close the window when the old request reports cancellation.
  BOOL cancelled = ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) ||
                   ([error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == 102);
  if (view == self.visible && cancelled)
    return;
  if (self.pending && (view == self.visible || navigation == self.loading))
    [self fail:@"load-failed" message:@"Could not load the site"];
}

- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  [self webView:view didFailProvisionalNavigation:navigation withError:error];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
  if (self.pending && (view == self.visible || view == self.hidden))
    [self fail:@"unavailable" message:@"The site webview stopped"];
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
  if (!self.pending || (view != self.visible && navigation != self.loading))
    return;
  self.loading = nil;
  if (!singz::site::exactOrigin(view.URL, self.origin))
    return [self fail:@"blocked-origin" message:@"The final site origin was blocked"];
  NSUInteger generation = self.generation;
  BOOL search = [self.operation isEqualToString:@"search"];
  [view evaluateJavaScript:search ? @(sz_search_script) : @(sz_account_script)
                    inFrame:nil inContentWorld:self.world completionHandler:^(id value, NSError *error) {
    if (generation != self.generation)
      return;
    if (error)
      return [self fail:@"script-failed" message:@"Could not read the site page"];
    if (search)
      return [self handleSearch:value];
    BOOL connected = [value isKindOfClass:NSNumber.class] && [value boolValue];
    if (view == self.visible) {
      if (connected)
        [self finish:@{@"connected": @YES} code:nil message:nil];
    } else if (connected) {
      [self fetchMetadata:view generation:generation];
    } else {
      [self fail:@"login-required" message:@"Sign in to the site again"];
    }
  }];
}

- (void)handleSearch:(id)value {
  NSData *bytes = [value isKindOfClass:NSString.class] && [value length] <= replyLimit
      ? [value dataUsingEncoding:NSUTF8StringEncoding] : nil;
  id parsed = bytes.length <= replyLimit && bytes
      ? [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil] : nil;
  if (![parsed isKindOfClass:NSDictionary.class])
    return [self fail:@"script-failed" message:@"The search returned an invalid result"];
  NSDictionary *result = parsed;
  if ([result[@"ok"] isEqual:@YES] && [result[@"data"] isKindOfClass:NSDictionary.class])
    return [self finish:result[@"data"] code:nil message:nil];
  NSString *error = result[@"error"];
  if ([error isKindOfClass:NSString.class] && [error hasPrefix:@"Your RuTracker session has expired"])
    return [self fail:@"login-required" message:@"Sign in to the site again"];
  [self fail:@"search-failed" message:@"The site returned an unfamiliar search page"];
}

- (void)fetchMetadata:(WKWebView *)view generation:(NSUInteger)generation {
  [view callAsyncJavaScript:@(sz_metadata_script)
                  arguments:@{@"topic": self.topic, @"origin": self.origin.absoluteString}
                    inFrame:nil inContentWorld:self.world completionHandler:^(id value, NSError *error) {
    if (generation != self.generation)
      return;
    if (error || ![value isKindOfClass:NSString.class] || [value length] > (metadataLimit + 2) / 3 * 4)
      return [self fail:@"metadata-failed" message:@"The site did not return valid torrent metadata"];
    NSData *decoded = [[NSData alloc] initWithBase64EncodedString:value options:0];
    if (!decoded.length || decoded.length > metadataLimit ||
        *static_cast<const unsigned char *>(decoded.bytes) != 'd')
      return [self fail:@"metadata-failed" message:@"The site did not return valid torrent metadata"];
    [self finish:@{@"metadata": value} code:nil message:nil];
  }];
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)config
        forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
  return nil;
}

- (void)webView:(WKWebView *)view requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin
 initiatedByFrame:(WKFrameInfo *)frame type:(WKMediaCaptureType)type
 decisionHandler:(void (^)(WKPermissionDecision))handler {
  handler(WKPermissionDecisionDeny);
}

- (void)webView:(WKWebView *)view runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
 initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))handler {
  handler(nil);
}
@end

namespace {
void readRequests(SZSite *site) {
  dispatch_semaphore_t processed = dispatch_semaphore_create(0);
  for (;;) {
    @autoreleasepool {
      std::string line;
      bool excess = false;
      int character;
      while ((character = std::getc(stdin)) != EOF && character != '\n') {
        if (line.size() == requestLimit)
          excess = true;
        else
          line.push_back(static_cast<char>(character));
      }
      if (character == EOF && line.empty()) {
        dispatch_async(dispatch_get_main_queue(), ^{ [site endInput]; });
        return;
      }
      id request = nil;
      if (!excess && character == '\n') {
        NSData *bytes = [NSData dataWithBytes:line.data() length:line.size()];
        request = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
      }
      dispatch_async(dispatch_get_main_queue(), ^{
        if (!site.finished) {
          if (excess)
            emitReply(@0, nil, @"frame-too-large", @"The site request exceeds 64 KiB");
          else
            [site request:request];
        }
        dispatch_semaphore_signal(processed);
      });
      dispatch_semaphore_wait(processed, DISPATCH_TIME_FOREVER);
    }
  }
}
} // namespace

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc < 3 || std::strcmp(argv[1], "--root") || argv[2][0] != '/')
      return 2;
    NSString *path = @(argv[2]);
    if ([path.pathComponents containsObject:@".."] || [path.pathComponents containsObject:@"."] ||
        [path isEqualToString:@"/"])
      return 2;
    NSURL *root = [NSURL fileURLWithPath:path isDirectory:YES];
    NSURL *origin = [NSURL URLWithString:@(singz::site::productionOrigin.data())];
    NSURL *challenge = [NSURL URLWithString:@(singz::site::productionChallenge.data())];
#ifdef SINGZ_SITE_TEST_HOOKS
    bool testBackground = argc > 3 && !std::strcmp(argv[argc - 1], "--test-background");
    if (testBackground)
      --argc;
    if ((argc != 5 && argc != 7) || std::strcmp(argv[3], "--test-origin"))
      return 2;
    origin = [NSURL URLWithString:@(argv[4])];
    challenge = origin;
    if (argc == 7) {
      if (std::strcmp(argv[5], "--test-challenge-origin"))
        return 2;
      challenge = [NSURL URLWithString:@(argv[6])];
    }
    if (!loopbackOrigin(origin) || !loopbackOrigin(challenge) || !temporaryLibrary(root))
      return 2;
    if ([origin.absoluteString hasSuffix:@"/"])
      origin = [NSURL URLWithString:[origin.absoluteString substringToIndex:origin.absoluteString.length - 1]];
#else
    if (argc != 3)
      return 2;
#endif
    std::signal(SIGPIPE, SIG_IGN);
    umask(0077);
    int lock = lockProfileRoot(root);
    if (lock < 0)
      return 1;
    NSString *identity = loadProfile(root);
    NSUUID *profile = identity ? [[NSUUID alloc] initWithUUIDString:identity] : nil;
    if (!profile) {
      close(lock);
      return 1;
    }
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp finishLaunching];
    SZSite *site = [SZSite new];
    site.origin = origin;
    site.challenge = challenge;
    site.profile = profile;
    site.world = [WKContentWorld worldWithName:@"singz-site"];
#ifdef SINGZ_SITE_TEST_HOOKS
    site.testBackground = testBackground;
#endif
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ readRequests(site); });
    [NSApp run];
    close(lock);
    return site.finished ? 0 : 1;
  }
}
