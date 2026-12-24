#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

#include "site_policy.h"
#include "site_wait.h"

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
using namespace singz::site;

NSDictionary *objectFromJSON(id value, size_t limit) {
  if (![value isKindOfClass:NSString.class] || [value length] > limit)
    return nil;
  NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
  if (!bytes || bytes.length > limit)
    return nil;
  id parsed = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
  return [parsed isKindOfClass:NSDictionary.class] ? parsed : nil;
}

NSDictionary *asObject(id value) {
  return [value isKindOfClass:NSDictionary.class] ? value : nil;
}

double now() { return NSProcessInfo.processInfo.systemUptime; }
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
@property NSDictionary *arguments;
@property SiteMode mode;
@property NSString *sheetTitle;
@property BOOL waiting;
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

@implementation SZSite {
  SiteWait _wait;
}
- (void)closeLogin {
  NSWindow *window = self.window;
  self.window = nil;
  window.delegate = nil;
  window.contentView = nil;
  [window close];
  if (self.visible != self.hidden) {
    self.visible.navigationDelegate = nil;
    [self.visible stopLoading];
  }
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
  self.arguments = nil;
  self.waiting = NO;
  _wait.reset();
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

- (void)showSheet {
  self.visible = self.mode == SiteMode::Check ? self.hidden : [self createView];
  self.window = [[NSWindow alloc] initWithContentRect:self.visible.frame
                styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
                backing:NSBackingStoreBuffered defer:NO];
  self.window.releasedWhenClosed = NO;
  self.window.contentView = self.visible;
  self.window.title = self.sheetTitle;
  self.window.delegate = self;
  [self.window center];
#ifdef SINGZ_SITE_TEST_HOOKS
  if (self.testBackground)
    return;
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
  [self.window makeKeyAndOrderFront:nil];
  [self.window makeFirstResponder:self.visible];
}

- (void)finishSiteFailure:(SiteFailure)failure {
  [self finish:nil code:@(failure.code) message:@(failure.message)];
}

- (void)siteResult:(const Step &)step {
  switch (step.answer) {
    case SiteAnswer::Challenge:
      [self.hidden stopLoading];
      return [self finishSiteFailure:challengeNeeded];
    case SiteAnswer::Unreachable:
      [self.visible ?: self.hidden stopLoading];
      return [self finishSiteFailure:unreachable];
    case SiteAnswer::CheckNotFinished:
      [self.hidden stopLoading];
      return [self finishSiteFailure:checkNotFinished];
    case SiteAnswer::Connected:
    case SiteAnswer::SignedOut:
      return [self finish:@{@"connected": @(step.answer == SiteAnswer::Connected)} code:nil message:nil];
    case SiteAnswer::Script:
      break;
  }
  BOOL metadata = [self.operation isEqualToString:@"metadata"];
  NSDictionary *result = objectFromJSON(@(step.text.c_str()), metadata ? metadataFrameLimit : replyLimit);
  NSDictionary *data = asObject(result[@"data"]);
  NSArray *items = [data[@"results"] isKindOfClass:NSArray.class] ? data[@"results"] : nil;
  NSDictionary *item = items.count == 1 ? asObject(items.firstObject) : nil;
  if ([result[@"ok"] isEqual:@YES]) {
    if (!metadata && [item[@"ok"] isEqual:@YES] && asObject(item[@"data"]))
      return [self finish:item[@"data"] code:nil message:nil];
    NSString *encoded = item[@"b64"];
    if (metadata && [encoded isKindOfClass:NSString.class] && encoded.length <= (metadataLimit + 2) / 3 * 4) {
      NSData *bytes = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
      if (bytes.length && bytes.length <= metadataLimit &&
          *static_cast<const unsigned char *>(bytes.bytes) == 'd')
        return [self finish:@{@"metadata": encoded} code:nil message:nil];
    }
  }
  id error = result[@"error"] ?: item[@"error"];
  [self finishSiteFailure:scriptFailure([error isKindOfClass:NSString.class] ? utf8(error) : std::string_view{},
                                        metadata)];
}

- (void)drive {
  if (!self.waiting)
    return;
  const auto step = _wait.poll(now());
  WKWebView *view = self.visible ?: self.hidden;
  switch (step.kind) {
    case SiteStep::None: return;
    case SiteStep::Finish: return [self siteResult:step];
    case SiteStep::NavigateGate:
    case SiteStep::NavigateLogin: {
      NSURL *url = [NSURL URLWithString:[self.origin.absoluteString stringByAppendingString:@(step.text.c_str())]];
      self.loading = [view loadRequest:[NSURLRequest requestWithURL:url
                                                       cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                   timeoutInterval:gateBudget]];
      if (!self.loading) {
        _wait.failed();
        [self drive];
      }
      return;
    }
    default:
      break;
  }

  if (!exactOrigin(view.URL, self.origin)) {
    _wait.evaluated(step.token, {}, now());
    return [self drive];
  }
  BOOL metadata = [self.operation isEqualToString:@"metadata"];
  const BOOL body = step.kind == SiteStep::Body;
  NSString *script = @(evaluationScript(step.kind, metadata));
  if (!body && step.kind != SiteStep::Stamp)
    script = [NSString stringWithFormat:@"return (%@);", script];
  NSMutableDictionary *arguments = [@{@"origin": self.origin.absoluteString} mutableCopy];
  if (body)
    [arguments addEntriesFromDictionary:self.arguments];
  // Guard every evaluation in the isolated document itself as well, since the
  // document could have changed since we looked at the view's URL.
  script = [@"if(location.origin!==origin)throw new Error();\n" stringByAppendingString:script];
  const NSUInteger generation = self.generation;
  const auto kind = step.kind;
  const auto token = step.token;
  [view callAsyncJavaScript:script arguments:arguments inFrame:nil inContentWorld:self.world
         completionHandler:^(id value, NSError *error) {
    if (generation != self.generation || !_wait.accepts(token))
      return;
    Evaluation answer;
    if (!error && [value isKindOfClass:NSString.class]) {
      const auto limit = body && metadata ? metadataFrameLimit : replyLimit;
      if ([value length] > limit || [value lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > limit) {
        [self finishSiteFailure:{"frame-too-large", "The site helper reply exceeds its size limit"}];
        return;
      }
      if (kind == SiteStep::ReadCheck || kind == SiteStep::Sheet) {
        NSDictionary *page = objectFromJSON(value, limit);
        NSDictionary *marks = asObject(page[@"marks"]);
        answer.page = {[page[@"state"] isEqual:@"signed-in"], [page[@"state"] isEqual:@"challenge"],
                       [marks[@"stale"] isEqual:@YES], [marks[@"loading"] isEqual:@YES],
                       [page[@"passed"] isEqual:@YES]};
      } else {
        answer.text = utf8(value);
        if (kind == SiteStep::Gate) {
          NSDictionary *result = objectFromJSON(value, limit);
          id state = asObject(result[@"data"])[@"state"];
          answer.gateUsable = [result[@"ok"] isEqual:@YES] &&
                              ([state isEqual:@"signed-in"] || [state isEqual:@"unknown"]);
        }
      }
    }
    _wait.evaluated(token, std::move(answer), now());
    [self drive];
  }];
}

- (void)tick:(NSUInteger)generation {
  if (generation != self.generation || !self.waiting)
    return;
  [self drive];
  if (generation == self.generation)
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 10), dispatch_get_main_queue(), ^{
      [self tick:generation];
    });
}

- (void)openBrowser:(NSUInteger)generation {
  if (generation != self.generation || !self.pending)
    return;
  if (!self.hidden && self.mode != SiteMode::SignIn)
    self.hidden = [self createView];
  if (self.mode != SiteMode::Request)
    [self showSheet];
  self.waiting = YES;
  _wait.begin(self.mode, now());
  [self tick:generation];
}

- (void)prepareBrowser {
  NSUInteger generation = self.generation;
  if (self.rules)
    return [self openBrowser:generation];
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
    [self openBrowser:generation];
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
#ifdef SINGZ_SITE_TEST_HOOKS
  if ([op isEqualToString:@"test-close-check"] && self.greeted && fieldsAllowed(request, @[]) &&
      self.mode == SiteMode::Check && self.window) {
    [self.window close];
    return emitReply(identifier, @{}, nil, nil);
  }
#endif
  if (![commands containsObject:op])
    return emitReply(identifier, nil, @"unknown-operation", @"Unknown site operation");
  NSArray *extra = [op isEqualToString:@"search"] ? @[@"query", @"offset"] :
                   [op isEqualToString:@"metadata"] ? @[@"release"] :
                   [op isEqualToString:@"connect"] ? @[@"purpose", @"title"] : @[];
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
      [self.hidden evaluateJavaScript:@"globalThis.singzSiteAbort?.abort()"
                              inFrame:nil inContentWorld:self.world completionHandler:nil];
      [self fail:@"cancelled" message:@"The site request was cancelled"];
    }
    return emitReply(identifier, @{@"aborted": @(aborted)}, nil, nil);
  }
  if (self.pending)
    return emitReply(identifier, nil, @"busy", @"Another site request is in progress");
  self.mode = SiteMode::Request;
  if ([op isEqualToString:@"search"]) {
    uint64_t offset = 0;
    if (![request[@"query"] isKindOfClass:NSString.class] ||
        !unsignedNumber(request[@"offset"], offset) || offset > 10000)
      return emitReply(identifier, nil, @"invalid-request", @"Use a valid Latin or Cyrillic search and result offset");
    NSString *query = encodedQuery(request[@"query"]);
    if (!query)
      return emitReply(identifier, nil, @"invalid-search-chars", @"Use a valid Latin or Cyrillic search");
    NSString *url = [NSString stringWithFormat:@"%@/forum/tracker.php?nm=%@&o=10&s=2&start=%llu",
                     self.origin.absoluteString, query, static_cast<unsigned long long>(offset)];
    self.arguments = @{@"urls": @[url]};
  } else if ([op isEqualToString:@"metadata"]) {
    if (!releaseAllowed(request[@"release"]))
      return emitReply(identifier, nil, @"invalid-request", @"Invalid release identifier");
    self.arguments = @{@"topics": @[request[@"release"]]};
  } else if ([op isEqualToString:@"connect"]) {
    id purpose = request[@"purpose"], title = request[@"title"];
    if ((purpose && ![purpose isEqual:@"signIn"] && ![purpose isEqual:@"check"]) ||
        (title && (![title isKindOfClass:NSString.class] || [title length] > 80 ||
                   [title rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound)))
      return emitReply(identifier, nil, @"invalid-request", @"Invalid connection purpose or title");
    self.mode = [purpose isEqual:@"check"] ? SiteMode::Check : SiteMode::SignIn;
    self.sheetTitle = [title length] ? title :
        self.mode == SiteMode::Check ? @"RuTracker check" : @"Sign in to RuTracker";
  }
  self.pending = identifier;
  self.operation = op;
  const NSUInteger generation = ++self.generation;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, browserStartupMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (generation == self.generation && !self.waiting)
      [self fail:@"timeout" message:@"The site did not answer in time"];
  });
  if ([op isEqualToString:@"account"]) {
    [[self profileStore].httpCookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
      if (generation == self.generation)
        [self finish:@{@"connected": @(hasSession(cookies, self.origin))} code:nil message:nil];
    }];
  } else if ([op isEqualToString:@"logout"]) {
    [self logout];
  } else {
    [self prepareBrowser];
  }
}

- (void)windowWillClose:(NSNotification *)notification {
  if (notification.object == self.window) {
    NSWindow *window = self.window;
    window.contentView = nil;
    self.window = nil;
    _wait.closeSheet();
    [self drive];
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

- (void)webView:(WKWebView *)view didStartProvisionalNavigation:(WKNavigation *)navigation {
  if (!self.waiting || view != (self.visible ?: self.hidden))
    return;
  self.loading = navigation;
  _wait.started();
}

- (void)webView:(WKWebView *)view didCommitNavigation:(WKNavigation *)navigation {
  if (!self.waiting || view != (self.visible ?: self.hidden) || navigation != self.loading)
    return;
  if (!exactOrigin(view.URL, self.origin))
    return [self fail:@"blocked-origin" message:@"The final site origin was blocked"];
  _wait.committed(now());
  [self drive];
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
  const BOOL cancelled = ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) ||
                         ([error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == 102);
  if ((!cancelled || view == self.visible) && self.waiting &&
      view == (self.visible ?: self.hidden) && navigation == self.loading) {
    _wait.failed();
    [self drive];
  }
}

- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  [self webView:view didFailProvisionalNavigation:navigation withError:error];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
  if (self.pending && view == (self.visible ?: self.hidden))
    [self fail:@"unavailable" message:@"The site webview stopped"];
  else if (view == self.hidden)
    [self discardHidden];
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
