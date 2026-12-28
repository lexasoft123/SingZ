#include "NavigationPolicy.h"
#include "SessionCookie.h"
#include "SiteWait.h"
#include "rutracker_scripts.h"
#import <React/RCTBridgeModule.h>
#import <React/RCTInvalidating.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#include <memory>
#include <torrent_engine.h>
#include <vector>

static NSString *SZFailure(NSString *text) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:@{
    @"ok" : @NO,
    @"error" : text ?: @"Torrent operation failed"
  }
                                                 options:0
                                                   error:nil];
  return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}
static NSString *SZCore(NSString *root, NSString *op, NSString *release,
                        NSInteger index, NSData *bytes) {
  char *output = singz_torrent_call(
      root.UTF8String, op.UTF8String, (release ?: @"").UTF8String, (int)index,
      static_cast<unsigned char const *>(bytes.bytes), bytes.length);
  NSString *result = output ? [NSString stringWithUTF8String:output]
                            : SZFailure(@"Torrent engine ran out of memory");
  singz_torrent_free(output);
  return result ?: SZFailure(@"Invalid torrent engine response");
}
// Use the document picker's import ownership and cancellation cleanup.
static NSString *SZConsume(NSString *root, NSString *release, NSInteger index) {
  NSString *response = SZCore(root, @"consume", release, index, nil);
  NSMutableDictionary *result = [NSJSONSerialization
      JSONObjectWithData:[response dataUsingEncoding:NSUTF8StringEncoding]
                 options:NSJSONReadingMutableContainers
                   error:nil];
  if (![result[@"ok"] boolValue])
    return response;
  NSDictionary *file = result[@"data"];
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *source = [NSURL fileURLWithPath:file[@"path"]];
  NSURL *support = [fm URLsForDirectory:NSApplicationSupportDirectory
                              inDomains:NSUserDomainMask]
                       .firstObject;
  NSURL *dir = [[support URLByAppendingPathComponent:@"singz-projects/imports"
                                         isDirectory:YES]
      URLByAppendingPathComponent:NSUUID.UUID.UUIDString
                      isDirectory:YES];
  NSURL *destination =
      [dir URLByAppendingPathComponent:source.lastPathComponent];
  NSError *error = nil;
  if (![fm createDirectoryAtURL:dir
          withIntermediateDirectories:YES
                           attributes:nil
                                error:&error] ||
      ![fm copyItemAtURL:source toURL:destination error:&error]) {
    [fm removeItemAtURL:dir error:nil];
    return SZFailure(@"Could not prepare the downloaded song. Check free "
                     @"storage and try again.");
  }
  [dir setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil];
  result[@"data"][@"path"] = destination.path;
  // Keep the verified original in the download collection even if Add song is
  // cancelled.
  NSData *data = [NSJSONSerialization dataWithJSONObject:result
                                                 options:0
                                                   error:nil];
  return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}
typedef void (^SZCompletion)(NSString *);

// Clock and timers for the drivers: the main queue, in seconds of uptime.
class SZMainHost : public SZSite::Host {
public:
  double now() override { return NSProcessInfo.processInfo.systemUptime; }
  void after(double seconds, std::function<void()> fn) override {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,
                                 (int64_t)(seconds * (double)NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{
                     fn();
                   });
  }
};

// The site's web view as the drivers see it. The delegate raises the events.
class SZWebPage : public SZSite::Page {
public:
  explicit SZWebPage(WKWebView *web) : web_(web) {}
  void stamp(std::function<void()> done) override {
    [web_ evaluateJavaScript:@"window.__szStale=1"
           completionHandler:^(id, NSError *) {
             done();
           }];
  }
  void navigate(const std::string &url) override {
    ownCommitted_ = false;
    own_ = [web_
        loadRequest:[NSURLRequest
                        requestWithURL:[NSURL URLWithString:SZSite::NS(url)]]];
  }
  void stop() override { [web_ stopLoading]; }
  void evaluate(const std::string &script, SZSite::Reply done) override {
    [web_ evaluateJavaScript:SZSite::NS(script)
           completionHandler:^(id result, NSError *error) {
             bool ok = !error && [result isKindOfClass:NSString.class];
             done(ok, ok ? SZSite::Std(result) : std::string());
           }];
  }
  void runAsync(const std::string &body, const std::string &argsJSON,
                SZSite::Reply done) override {
    [web_ callAsyncJavaScript:SZSite::NS(body)
        arguments:SZSite::ParseObject(argsJSON) ?: @{}
        inFrame:nil
        inContentWorld:WKContentWorld.pageWorld
        completionHandler:^(id result, NSError *error) {
          bool ok = !error && [result isKindOfClass:NSString.class];
          done(ok, ok ? SZSite::Std(result) : std::string());
        }];
  }
  // The first commit that counts is the one of the navigation `navigate`
  // started; later ones are the page navigating itself. If that navigation
  // was superseded (a popup opened here), any commit stands in for it: the
  // stamp keeps the previous page unreadable either way.
  void started() {
    if (onNavigationStart)
      onNavigationStart();
  }
  void committed(WKNavigation *navigation) {
    if (!ownCommitted_) {
      if (own_ && navigation != own_)
        return;
      ownCommitted_ = true;
    }
    if (onCommit)
      onCommit();
  }
  void finished() {
    if (onFinish)
      onFinish();
  }
  void refused() {
    if (onRefused)
      onRefused();
  }
  void failed(WKNavigation *navigation, bool cancelled, bool policy) {
    if (cancelled) {
      if (navigation == own_)
        own_ = nil;
      return;
    }
    if (onFail)
      onFail(policy);
  }

private:
  WKWebView *web_;
  WKNavigation *own_ = nil;
  bool ownCommitted_ = true;
};

@interface SZTorrentSite : NSObject <WKNavigationDelegate, WKUIDelegate,
                                     UIAdaptivePresentationControllerDelegate>
@property(nonatomic, strong) WKWebView *web;
@property(nonatomic, copy) SZCompletion auth;
@property(nonatomic, strong) UINavigationController *browser;
// `args` is a JSON object of the body's arguments.
- (void)ask:(NSString *)body
          args:(NSString *)args
        verify:(BOOL)verify
         quiet:(BOOL)quiet
    completion:(SZCompletion)completion;
- (void)connect:(SZSite::Purpose)purpose
          title:(NSString *)title
     completion:(SZCompletion)completion;
// Main queue, idempotent: answers everything still waiting, closes the sheet
// and lets go of the web view.
- (void)close;
@end
@implementation SZTorrentSite {
  // Declared in this order so the site, which watches the others, goes first.
  std::unique_ptr<SZMainHost> _host;
  std::unique_ptr<SZWebPage> _page;
  std::unique_ptr<SZSite::Site> _site;
  std::shared_ptr<SZSite::Sheet> _sheet;
  SZSite::Purpose _purpose;
  std::vector<std::string> _blocked;
  NSUInteger _epoch; // one per sheet; stale callbacks compare against it
  BOOL _closed;
  UIActivityIndicatorView *_spinner;
  UIBarButtonItem *_doneItem;
  UIBarButtonItem *_spinnerItem;
  UIViewController *_content;
}
- (instancetype)init {
  if ((self = [super init])) {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = WKWebsiteDataStore.defaultDataStore;
    _web = [[WKWebView alloc] initWithFrame:CGRectMake(0, 0, 800, 700)
                              configuration:config];
    _web.navigationDelegate = self;
    _web.UIDelegate = self;
    SZSite::Config settings;
    settings.recoveryURL = SZSite::kRecoveryURL;
    settings.held = sz_held_script;
    settings.anchor = sz_anchor_script;
    settings.gate = sz_gate_script;
    settings.waitChallenge = sz_wait_challenge;
    settings.unreachable = sz_wait_loading;
    settings.busy = SZSite::Std(
        SZSite::FailureJSON(@"Another RuTracker request is in progress"));
    settings.redirected = SZSite::Std(
        SZSite::FailureJSON(@"RuTracker redirected to another site."));
    settings.closed =
        SZSite::Std(SZSite::FailureJSON(@"Torrent browser closed"));
    _host = std::make_unique<SZMainHost>();
    _page = std::make_unique<SZWebPage>(_web);
    _site = std::make_unique<SZSite::Site>(*_host, *_page, settings);
  }
  return self;
}
- (void)dealloc {
  // Nothing may read the web view or its page after this object is gone.
  if (_sheet)
    _sheet->stop();
}
- (void)close {
  if (_closed)
    return;
  _closed = YES;
  _site->close(); // answers every request still waiting, then stops the view
  if (self.auth)
    [self completeAuthWithState:@"unknown"];
  [self stopSpinner];
  _web.navigationDelegate = nil;
  _web.UIDelegate = nil;
}
- (void)ask:(NSString *)body
          args:(NSString *)args
        verify:(BOOL)verify
         quiet:(BOOL)quiet
    completion:(SZCompletion)completion {
  // The sign-in sheet owns the web view while it is up.
  if (self.auth) {
    completion(quiet ? @(SZSite::QuietUnknown())
                     : SZSite::NS(SZSite::Std(SZSite::FailureJSON(
                           @"Another RuTracker request is in progress"))));
    return;
  }
  SZSite::Request request;
  request.body = SZSite::Std(body);
  request.argsJSON = SZSite::Std(args);
  request.verify = verify;
  request.quiet = quiet;
  _site->ask(std::move(request), [completion](const std::string &value) {
    completion(SZSite::NS(value));
  });
}
- (void)webView:(WKWebView *)web
    requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin
                          initiatedByFrame:(WKFrameInfo *)frame
                                      type:(WKMediaCaptureType)type
                           decisionHandler:
                               (void (^)(WKPermissionDecision))decision {
  decision(WKPermissionDecisionDeny);
}
- (void)recordBlocked:(NSURL *)url {
  if (self.auth)
    SZSite::AddBlocked(_blocked, url);
}
- (void)stopSpinner {
  [self setLoading:NO];
}
// The loading indicator sits in the sheet's bar. The bar draws a capsule for
// every item, even when its view is hidden, so a stopped spinner left an
// empty white circle: the item is only in the bar while something loads.
- (void)setLoading:(BOOL)loading {
  if (loading)
    [_spinner startAnimating];
  else
    [_spinner stopAnimating];
  if (_doneItem)
    _content.navigationItem.rightBarButtonItems =
        loading ? @[ _doneItem, _spinnerItem ] : @[ _doneItem ];
}
// Error 102 is the policy refusing a navigation; the sheet notes the host
// (recorded where the policy decided) and stays open.
- (void)navigationFailed:(NSError *)error
              navigation:(WKNavigation *)navigation {
  BOOL cancelled = error.code == NSURLErrorCancelled;
  BOOL policy =
      error.code == 102 && [error.domain isEqual:@"WebKitErrorDomain"];
  if (!cancelled)
    [self stopSpinner];
  if (self.auth) {
    if (!cancelled && !policy)
      [self completeAuthWithState:@"unknown"];
    return;
  }
  _page->failed(navigation, cancelled, policy);
}
- (void)webView:(WKWebView *)web
    didFailNavigation:(WKNavigation *)navigation
            withError:(NSError *)error {
  [self navigationFailed:error navigation:navigation];
}
- (void)webView:(WKWebView *)web
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
  [self navigationFailed:error navigation:navigation];
}
- (void)webView:(WKWebView *)web
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:
                        (void (^)(WKNavigationActionPolicy))decision {
  NSURL *url = action.request.URL;
  // window.open and target=_blank have no target frame. WebKit asks here first
  // and only then for a new web view, so an allowed address passes and
  // createWebView loads it into this web view, in that one place.
  BOOL popup = action.targetFrame == nil;
  BOOL trusted = SZTorrentNavigationAllowed(
      url, YES, popup ? YES : action.targetFrame.isMainFrame);
  if (!trusted) {
    [self recordBlocked:url];
    // A load waiting for this page learns where it was sent. The sheet only
    // notes the host and stays open; a refused supporting frame is no reason
    // to give up the page.
    if (SZSite::RefusalEndsLoad(popup, action.targetFrame.isMainFrame,
                                self.auth != nil))
      _page->refused();
  }
  decision(trusted ? WKNavigationActionPolicyAllow
                   : WKNavigationActionPolicyCancel);
}
- (WKWebView *)webView:(WKWebView *)web
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)action
                    windowFeatures:(WKWindowFeatures *)features {
  NSURL *url = action.request.URL;
  if (SZTorrentNavigationAllowed(url, YES, YES)) {
    [web loadRequest:action.request];
  } else {
    [self recordBlocked:url];
    if (SZSite::RefusalEndsLoad(YES, NO, self.auth != nil))
      _page->refused();
  }
  return nil;
}
- (void)webView:(WKWebView *)web
    didStartProvisionalNavigation:(WKNavigation *)navigation {
  if (self.auth)
    [self setLoading:YES];
  _page->started();
}
- (void)webView:(WKWebView *)web
    didCommitNavigation:(WKNavigation *)navigation {
  if (self.auth) {
    if (_sheet)
      _sheet->committed();
    return;
  }
  _page->committed(navigation);
}
- (void)webView:(WKWebView *)web
    didFinishNavigation:(WKNavigation *)navigation {
  [self stopSpinner];
  if (!self.auth)
    _page->finished();
}
- (UIViewController *)presenter {
  for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
    if (scene.activationState != UISceneActivationStateForegroundActive ||
        ![scene isKindOfClass:UIWindowScene.class])
      continue;
    for (UIWindow *window in ((UIWindowScene *)scene).windows)
      if (window.isKeyWindow) {
        UIViewController *presenter = window.rootViewController;
        while (presenter.presentedViewController)
          presenter = presenter.presentedViewController;
        return presenter;
      }
  }
  return nil;
}

// ------------------------------------------------------------ the sheet --

- (void)connect:(SZSite::Purpose)purpose
          title:(NSString *)title
     completion:(SZCompletion)completion {
  NSString *unfinished = SZSite::SheetResult("unknown", {});
  if (_closed) {
    completion(SZSite::FailureJSON(@"Torrent browser closed"));
    return;
  }
  if (self.auth || _site->navigating()) {
    completion(unfinished);
    return;
  }
  UIViewController *presenter = [self presenter];
  if (!presenter) {
    completion(unfinished);
    return;
  }
  self.auth = completion;
  _site->setSheetOpen(true);
  _purpose = purpose;
  _blocked.clear();
  if (_sheet)
    _sheet->stop();
  _sheet.reset();
  ++_epoch;
  UIViewController *content = [UIViewController new];
  _content = content;
  content.title = title;
  content.navigationItem.leftBarButtonItem = [[UIBarButtonItem alloc]
      initWithBarButtonSystemItem:UIBarButtonSystemItemCancel
                           target:self
                           action:@selector(cancelAuth)];
  // Every page takes about 20 s: show that something is loading.
  _spinner = [[UIActivityIndicatorView alloc]
      initWithActivityIndicatorStyle:UIActivityIndicatorViewStyleMedium];
  _spinner.hidesWhenStopped = YES;
  // The default colour is the bar's tint, white on the glass bar: a spinner
  // that cannot be seen on the sheet's light page. A dynamic grey is.
  _spinner.color = UIColor.secondaryLabelColor;
  _doneItem = [[UIBarButtonItem alloc]
      initWithBarButtonSystemItem:UIBarButtonSystemItemDone
                           target:self
                           action:@selector(doneAuth)];
  _spinnerItem = [[UIBarButtonItem alloc] initWithCustomView:_spinner];
  content.navigationItem.rightBarButtonItems = @[ _doneItem ];
  self.web.frame = content.view.bounds;
  self.web.autoresizingMask =
      UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  [content.view addSubview:self.web];
  self.browser =
      [[UINavigationController alloc] initWithRootViewController:content];
  NSUInteger epoch = _epoch;
  [presenter presentViewController:self.browser
                          animated:YES
                        completion:^{
                          if (epoch != self->_epoch || !self.auth)
                            return;
                          self.browser.presentationController.delegate = self;
                          [self beginSheet:epoch];
                        }];
}
- (void)beginSheet:(NSUInteger)epoch {
  SZSite::SheetConfig cfg;
  cfg.pageScript = sz_page_script;
  cfg.loginURL = SZSite::kSignInURL;
  cfg.recoveryURL = SZSite::kRecoveryURL;
  auto sheet = std::make_shared<SZSite::Sheet>(*_host, *_page, _site->life(),
                                               _purpose, cfg);
  __weak SZTorrentSite *weak = self;
  sheet->onLeaving = [weak] {
    SZTorrentSite *me = weak;
    [me setLoading:YES];
  };
  _sheet = sheet;
  sheet->start([weak, epoch](const std::string &state) {
    SZTorrentSite *me = weak;
    if (!me || epoch != me->_epoch)
      return;
    [me completeAuthWithState:SZSite::NS(state)];
  });
}
// Nobody is held in the sheet, whatever the markers do: Done closes it with
// whatever the page classifies as, or as unknown when it says nothing.
- (void)doneAuth {
  if (self.auth && _sheet)
    _sheet->done();
}
- (void)completeAuthWithState:(NSString *)state {
  SZCompletion callback = self.auth;
  if (!callback)
    return;
  self.auth = nil;
  _site->setSheetOpen(false);
  ++_epoch;
  if (_sheet)
    _sheet->stop();
  _sheet.reset();
  [self setLoading:NO];
  NSString *result = SZSite::SheetResult(SZSite::Std(state), _blocked);
  UINavigationController *browser = self.browser;
  void (^finish)(void) = ^{
    [self.web removeFromSuperview];
    self.browser = nil;
    callback(result);
  };
  if (browser)
    [browser dismissViewControllerAnimated:YES completion:finish];
  else
    finish();
}
- (void)cancelAuth {
  [self completeAuthWithState:@"unknown"];
}
- (void)presentationControllerDidDismiss:
    (UIPresentationController *)controller {
  SZCompletion callback = self.auth;
  if (!callback)
    return;
  self.auth = nil;
  _site->setSheetOpen(false);
  ++_epoch;
  if (_sheet)
    _sheet->stop();
  _sheet.reset();
  [self setLoading:NO];
  [self.web removeFromSuperview];
  self.browser = nil;
  callback(SZSite::SheetResult("unknown", _blocked));
}
@end

@interface SingzTorrent : NSObject <RCTBridgeModule, RCTInvalidating>
@property(nonatomic, strong) SZTorrentSite *site;
@property(nonatomic, copy) NSString *root;
@end
@implementation SingzTorrent
RCT_EXPORT_MODULE(SingzTorrent)
+ (BOOL)requiresMainQueueSetup {
  return YES;
}
- (instancetype)init {
  if ((self = [super init])) {
    _site = [SZTorrentSite new];
    NSURL *root = [NSFileManager.defaultManager
                      URLsForDirectory:NSApplicationSupportDirectory
                             inDomains:NSUserDomainMask]
                      .firstObject;
    root = [root URLByAppendingPathComponent:@"torrent-downloads"
                                 isDirectory:YES];
    [NSFileManager.defaultManager createDirectoryAtURL:root
                           withIntermediateDirectories:YES
                                            attributes:nil
                                                 error:nil];
    [root setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil];
    _root = root.path;
    [NSNotificationCenter.defaultCenter
        addObserver:self
           selector:@selector(background)
               name:UIApplicationDidEnterBackgroundNotification
             object:nil];
  }
  return self;
}
- (void)background {
  NSString *root = self.root;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    SZCore(root, @"pause", @"", -1, nil);
  });
}
// The bridge is going away (a reload, or the app tearing the screen down).
// Whatever the site browser still owes is answered, and the sheet is closed.
- (void)invalidate {
  SZTorrentSite *site = _site;
  if (NSThread.isMainThread)
    [site close];
  else
    dispatch_async(dispatch_get_main_queue(), ^{
      [site close];
    });
}
- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
  SZTorrentSite *site = _site;
  if (NSThread.isMainThread)
    [site close];
  else
    dispatch_async(dispatch_get_main_queue(), ^{
      [site close];
    });
  singz_torrent_shutdown(_root.UTF8String);
}
RCT_EXPORT_METHOD(request : (NSString *)input resolver : (
    RCTPromiseResolveBlock)resolve rejecter : (RCTPromiseRejectBlock)reject) {
  if (![input isKindOfClass:NSString.class] || input.length > 8192) {
    resolve(SZFailure(@"Invalid torrent request"));
    return;
  }
  NSDictionary *request = [NSJSONSerialization
      JSONObjectWithData:[input dataUsingEncoding:NSUTF8StringEncoding]
                 options:0
                   error:nil];
  if (![request isKindOfClass:NSDictionary.class]) {
    resolve(SZFailure(@"Invalid torrent request"));
    return;
  }
  NSString *op =
      [request[@"op"] isKindOfClass:NSString.class] ? request[@"op"] : @"";
  if ([input length] > 8192) {
    resolve(SZFailure(@"Torrent request is too large"));
    return;
  }
  if ([@[
        @"status", @"queue", @"remove", @"start", @"pause", @"resume",
        @"cancel", @"consume", @"capabilities"
      ] containsObject:op]) {
    NSString *release = [request[@"release"] isKindOfClass:NSString.class]
                            ? request[@"release"]
                            : @"";
    NSInteger index =
        [request[@"index"] respondsToSelector:@selector(integerValue)]
            ? [request[@"index"] integerValue]
            : -1;
    NSString *root = self.root;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      resolve([op isEqual:@"consume"] ? SZConsume(root, release, index)
                                      : SZCore(root, op, release, index, nil));
    });
    return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    if ([op isEqual:@"connect"]) {
      SZSite::Purpose purpose;
      if (!SZSite::ParsePurpose(request[@"purpose"], purpose)) {
        resolve(SZFailure(@"Invalid torrent request"));
        return;
      }
      // The title is translated by the screen; this only keeps a sheet that
      // was asked for without one from showing a blank bar.
      NSString *title = SZSite::ClampTitle(request[@"title"],
                                           purpose == SZSite::Purpose::Check
                                               ? @"RuTracker"
                                               : @"Sign in to RuTracker");
      [self.site connect:purpose
                   title:title
              completion:^(NSString *result) {
                resolve(result);
              }];
      return;
    }
    if ([op isEqual:@"logout"]) {
      WKHTTPCookieStore *store =
          self.site.web.configuration.websiteDataStore.httpCookieStore;
      [store getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        dispatch_group_t group = dispatch_group_create();
        for (NSHTTPCookie *cookie in cookies)
          if ([cookie.domain isEqual:@"rutracker.org"] ||
              [cookie.domain hasSuffix:@".rutracker.org"]) {
            dispatch_group_enter(group);
            [store deleteCookie:cookie
                completionHandler:^{
                  dispatch_group_leave(group);
                }];
          }
        dispatch_group_notify(group, dispatch_get_main_queue(), ^{
          resolve(@"{\"ok\":true,\"data\":{\"connected\":false}}");
        });
      }];
      return;
    }
    if ([op isEqual:@"account"]) {
      [self.site.web.configuration.websiteDataStore.httpCookieStore
          getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
            BOOL connected = SZTorrentHasSession(cookies);
            resolve(connected
                        ? @"{\"ok\":true,\"data\":{\"connected\":true}}"
                        : @"{\"ok\":true,\"data\":{\"connected\":false}}");
          }];
      return;
    }
    // search, searches, files, filesMany and verify are one request each: a
    // single async body in the page the browser holds, however many fetches
    // it carries.
    SZSite::Plan plan = SZSite::PlanRequest(request);
    if (plan.op == SZSite::Op::None) {
      resolve(SZFailure(@(plan.error.c_str())));
      return;
    }
    NSString *script =
        plan.op == SZSite::Op::Verify
            ? @(sz_verify_script)
            : (plan.op == SZSite::Op::Search || plan.op == SZSite::Op::Searches
                   ? @(sz_searches_script)
                   : @(sz_files_script));
    NSString *root = self.root;
    [self.site ask:script
              args:@(plan.args.c_str())
            verify:plan.op == SZSite::Op::Verify
             quiet:plan.quiet
        completion:^(NSString *body) {
          switch (plan.op) {
          case SZSite::Op::Search:
            resolve(SZSite::SingleSearchResult(body));
            return;
          case SZSite::Op::Files:
          case SZSite::Op::FilesMany: {
            BOOL single = plan.op == SZSite::Op::Files;
            // Each torrent goes through the engine, off the main thread.
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
              resolve(SZSite::FilesResult(
                  body, single, ^NSString *(NSString *release, NSData *bytes) {
                    return SZCore(root, @"inspect", release, -1, bytes);
                  }));
            });
            return;
          }
          default:
            resolve(body);
          }
        }];
    return;
  });
}
@end
