#pragma once
// How the iOS site browser reaches RuTracker, with no WebKit in it so macOS
// clang can run the same code against a fake page and a virtual clock
// (mobile/scripts/test-torrent-site-wait.sh).
//
//   Load  one navigation, polled from its first commit (never from the
//         previous page), ended by a real answer, a challenge nobody is
//         answering, a failure or the 75 s budget.
//   Site  `ask`: run an async script body in the page the browser already
//         holds; navigate only when none is held or the site answered with a
//         challenge, then once more at most. `close` settles everything still
//         outstanding exactly once.
//
// Everything runs on one thread (the main queue). Native code owns no error
// text: the wait sentinels and the unreachable result come from the generated
// scripts header, and Config carries them in.
#ifdef __cplusplus
#import <Foundation/Foundation.h>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace SZSite {

// The one address that recovery navigations load: the anchor of a request that
// holds no page, the second page after a challenged fetch, the check sheet's
// start and its fallback, and a verify's first page. It is the gate:
// Cloudflare challenges this path (and login.php and viewtopic.php) for a
// client without clearance, so loading it is what earns the clearance. A page
// Cloudflare never gates cannot. Nothing else in the drivers names it.
inline constexpr const char *kRecoveryURL =
    "https://rutracker.org/forum/tracker.php";
inline constexpr const char *kSignInURL =
    "https://rutracker.org/forum/login.php";

// Budgets, in seconds.
constexpr double kLoadBudget = 75.0;     // one navigation, challenge included
constexpr double kChallengeGrace = 15.0; // a challenge nobody answers
constexpr double kPollInterval = 0.4;
constexpr double kBodyBudget = 100.0; // an async body (two rounds of 45 s)
constexpr double kHeldBudget = 5.0;   // the "is a page held" question
constexpr double kStampBudget = 1.0;  // stamping the old page before leaving
constexpr double kEvalBudget = 5.0;   // a poll of a load that never answers
constexpr double kSheetPoll = 0.5;
constexpr double kSheetReadBudget = 5.0; // the check sheet's first read
constexpr double kSheetPollBudget = 5.0; // one poll of the sheet
constexpr double kDoneBudget = 2.0;      // the Done button's read

inline bool IsWait(const std::string &result) {
  return result.rfind("{\"ok\":false,\"wait\":", 0) == 0;
}
// A quiet verify with no page held: the state is unknown, nothing was asked.
inline const char *QuietUnknown() {
  return "{\"ok\":true,\"data\":{\"connected\":false,\"state\":\"unknown\"}}";
}

struct Config {
  std::string recoveryURL; // kRecoveryURL: where every recovery navigation goes
  std::string held;        // sz_held_script
  std::string anchor;      // sz_anchor_script: verify's answer
  std::string gate; // sz_gate_script: the anchor, but a settled signed-out page
                    // is the expired failure, so no body runs after it
  std::string waitChallenge; // sz_wait_challenge, compared as an exact string
  std::string unreachable;   // sz_wait_loading: a valid failed TorrentResult
  std::string busy;          // failed TorrentResult: another request navigates
  std::string redirected;    // failed TorrentResult: the policy refused a page
  std::string closed;        // failed TorrentResult: the site was shut down
};

struct Decision {
  bool finish = false;
  std::string value;
};

// What a `load` does with one evaluation. `result` is empty when the page
// could not be evaluated (mid-navigation). Times are seconds on one clock;
// challengeSince and navigationStartedSince are negative when not set, and
// navigationStartedSince only counts a navigation started after the
// challenge was first seen.
inline Decision Next(const Config &cfg, const std::string &result, double now,
                     double challengeSince, double navigationStartedSince,
                     double deadline, const std::string &lastSentinel) {
  if (!result.empty() && !IsWait(result))
    return {true, result};
  if (now >= deadline)
    return {true, lastSentinel.empty() ? cfg.unreachable : lastSentinel};
  if (result == cfg.waitChallenge && challengeSince >= 0 &&
      navigationStartedSince < 0 && now - challengeSince >= kChallengeGrace)
    return {true, result};
  return {};
}

class Host {
public:
  virtual ~Host() = default;
  virtual double now() = 0; // monotonic seconds
  virtual void after(double seconds, std::function<void()> fn) = 0;
};

using Reply = std::function<void(bool ok, const std::string &value)>;
using Finish = std::function<void(const std::string &value)>;

// The web view as the drivers see it. The adapter raises the events; the
// drivers never look at WebKit.
class Page {
public:
  virtual ~Page() = default;
  // Mark the document being left; `done` follows (errors included).
  virtual void stamp(std::function<void()> done) = 0;
  virtual void navigate(const std::string &url) = 0;
  virtual void stop() = 0;
  virtual void evaluate(const std::string &script, Reply done) = 0;
  // `body` is an async function body; `argsJSON` an object of its arguments.
  virtual void runAsync(const std::string &body, const std::string &argsJSON,
                        Reply done) = 0;
  std::function<void()> onNavigationStart; // a new main-frame navigation
  std::function<void()> onCommit;          // one of ours committed
  std::function<void()> onFinish;          // a main-frame load finished
  std::function<void(bool policy)> onFail; // policy: refused by the policy
  std::function<void()> onRefused; // the policy refused a main-frame URL
};

// State every driver shares: whether the site is still open, and which
// document generation the page is in (bumped at each main-frame navigation
// start). Answers that belong to an earlier generation are not trusted.
struct Life {
  bool alive = true;
  unsigned generation = 0;
};
using LifePtr = std::shared_ptr<Life>;

// An evaluation that always ends: the page's answer, or (false, "") when it
// gives none within `budget`, or the document was replaced meanwhile. The
// reply fires once; a late answer is ignored. After the site closes it never
// fires (`close` settles whatever waited on it).
inline void GuardedEvaluate(Host &host, Page &page, const LifePtr &life,
                            const std::string &script, double budget,
                            Reply done) {
  auto once = std::make_shared<bool>(false);
  unsigned generation = life->generation;
  auto reply = [life, once, done, generation](bool ok,
                                              const std::string &value) {
    if (*once || !life->alive)
      return;
    *once = true;
    if (ok && life->generation == generation)
      done(true, value);
    else
      done(false, std::string());
  };
  page.evaluate(script, reply);
  host.after(budget, [reply] { reply(false, std::string()); });
}

// ---------------------------------------------------------------- load ----

#ifdef SZSITE_TESTING
inline int &LiveLoads() {
  static int count = 0;
  return count;
}
#endif

class Load : public std::enable_shared_from_this<Load> {
public:
  Load(Host &host, Page &page, const Config &cfg, LifePtr life)
      : host_(host), page_(page), cfg_(cfg), life_(std::move(life)) {
#ifdef SZSITE_TESTING
    ++LiveLoads();
#endif
  }
  ~Load() {
#ifdef SZSITE_TESTING
    --LiveLoads();
#endif
  }

  void start(const std::string &url, const std::string &script, Finish done) {
    script_ = script;
    done_ = std::move(done);
    deadline_ = host_.now() + kLoadBudget;
    auto self = shared_from_this();
    host_.after(kLoadBudget, [self] { self->expire(); });
    // The stamp is the guard that counts: until the new document commits the
    // web view still holds the old one, and a stamped document answers
    // "loading". It must not depend on the commit callback being delivered.
    auto left = std::make_shared<bool>(false);
    auto go = [self, left, url] {
      if (!self->life_->alive || *left || self->finished_)
        return;
      *left = true;
      self->page_.navigate(url);
    };
    page_.stamp(go);
    host_.after(kStampBudget, go);
  }
  // Page events. Nothing is evaluated before the first commit.
  void commit() {
    if (finished_)
      return;
    committed_ = true;
    tick();
  }
  void navigationStarted() {
    if (finished_)
      return;
    if (challengeSince_ >= 0 && navigationStartedSince_ < 0)
      navigationStartedSince_ = host_.now();
  }
  void loadFinished() { tick(); }
  // The policy refused a main-frame URL while this load waited: the page is
  // going somewhere else, which is a different answer from "no network".
  void refused() {
    if (finished_)
      return;
    finish(cfg_.redirected);
  }
  // The site closed: nothing will be waited for, and nobody is called.
  void cancel() { finished_ = true; }
  void failed(bool policy) {
    if (finished_)
      return;
    // After a commit, a refused navigation leaves the page as it was; the
    // challenge grace then offers the check. Before one, nothing will ever
    // commit, so stop waiting.
    if (policy && committed_)
      return;
    finish(cfg_.unreachable);
  }
  bool active() const { return !finished_; }

private:
  void tick() {
    if (finished_ || !committed_ || evaluating_)
      return;
    evaluating_ = true;
    auto self = shared_from_this();
    GuardedEvaluate(host_, page_, life_, script_, kEvalBudget,
                    [self](bool ok, const std::string &value) {
                      self->evaluated(ok, value);
                    });
  }
  void evaluated(bool ok, const std::string &value) {
    if (!life_->alive)
      return;
    evaluating_ = false;
    if (finished_)
      return;
    double now = host_.now();
    std::string result = ok ? value : std::string();
    if (IsWait(result)) {
      lastSentinel_ = result;
      if (result == cfg_.waitChallenge && challengeSince_ < 0)
        challengeSince_ = now;
    }
    Decision d = Next(cfg_, result, now, challengeSince_,
                      navigationStartedSince_, deadline_, lastSentinel_);
    if (d.finish)
      finish(d.value);
    else
      schedule();
  }
  void schedule() {
    if (timer_ || finished_)
      return;
    timer_ = true;
    auto self = shared_from_this();
    host_.after(kPollInterval, [self] {
      if (!self->life_->alive)
        return;
      self->timer_ = false;
      self->tick();
    });
  }
  void expire() {
    if (!life_->alive || finished_)
      return;
    page_.stop();
    finish(lastSentinel_.empty() ? cfg_.unreachable : lastSentinel_);
  }
  void finish(const std::string &value) {
    if (finished_)
      return;
    finished_ = true;
    Finish done = std::move(done_);
    done_ = nullptr;
    if (done)
      done(value);
  }

  Host &host_;
  Page &page_;
  Config cfg_;
  LifePtr life_;
  std::string script_;
  Finish done_;
  double deadline_ = 0;
  double challengeSince_ = -1;
  double navigationStartedSince_ = -1;
  std::string lastSentinel_;
  bool committed_ = false;
  bool evaluating_ = false;
  bool timer_ = false;
  bool finished_ = false;
};

// -------------------------------------------------------------- json -----

inline NSString *NS(const std::string &text) {
  NSString *s = [[NSString alloc] initWithBytes:text.data()
                                         length:text.size()
                                       encoding:NSUTF8StringEncoding];
  return s ?: @"";
}
inline std::string Std(NSString *text) {
  const char *c = text.UTF8String;
  return c ? std::string(c) : std::string();
}
inline id ParseJSON(NSString *json) {
  NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
  if (!data.length)
    return nil;
  return [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
}
inline NSDictionary *ParseObject(const std::string &json) {
  id value = ParseJSON(NS(json));
  return [value isKindOfClass:NSDictionary.class] ? value : nil;
}
inline NSString *Serialize(id object) {
  if (![NSJSONSerialization isValidJSONObject:object])
    return nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:object
                                                 options:0
                                                   error:nil];
  return data ? [[NSString alloc] initWithData:data
                                      encoding:NSUTF8StringEncoding]
              : nil;
}
inline NSString *FailureJSON(NSString *text) {
  return Serialize(
      @{@"ok" : @NO,
        @"error" : text ?: @"Torrent operation failed"});
}
inline bool JsonOK(const std::string &json) {
  id ok = ParseObject(json)[@"ok"];
  return [ok isKindOfClass:NSNumber.class] && [ok boolValue];
}

// ----------------------------------------------------------------- ask ----

struct Request {
  std::string body;
  std::string argsJSON = "{}";
  bool verify = false; // a navigation's anchor result is verify's answer
  bool quiet = false;  // never navigates, never takes the navigation slot
};

class Site {
public:
  Site(Host &host, Page &page, Config cfg)
      : host_(host), page_(page), cfg_(std::move(cfg)),
        life_(std::make_shared<Life>()) {
    auto life = life_;
    // A new document is coming: whatever ran in the old one is over, and so
    // is any answer still on its way from it.
    page_.onNavigationStart = [this, life] {
      if (!life->alive)
        return;
      ++life->generation;
      failBodies();
      if (load_) {
        auto load = load_;
        load->navigationStarted();
      }
    };
    page_.onCommit = [this, life] {
      if (!life->alive || !load_)
        return;
      auto load = load_;
      load->commit();
    };
    page_.onFinish = [this, life] {
      if (!life->alive || !load_)
        return;
      auto load = load_;
      load->loadFinished();
    };
    page_.onFail = [this, life](bool policy) {
      if (!life->alive || !load_)
        return;
      auto load = load_;
      load->failed(policy);
    };
    page_.onRefused = [this, life] {
      if (!life->alive || !load_)
        return;
      auto load = load_;
      load->refused();
    };
  }
  ~Site() { close(); }
  Site(const Site &) = delete;
  Site &operator=(const Site &) = delete;

  // One navigation at a time; async bodies overlap freely.
  bool navigating() const { return load_ != nullptr; }
  // While the sign-in sheet owns the web view, nothing here may navigate it.
  void setSheetOpen(bool open) { sheetOpen_ = open; }
  bool closed() const { return closed_; }
  const LifePtr &life() const { return life_; }

  // Idempotent, main queue. Every request still outstanding (the held probe,
  // a navigation, a body) is settled once with the closed result, the load is
  // dropped and the web view told to stop, and only then is the site marked
  // dead so no late callback can reach it.
  void close() {
    if (closed_)
      return;
    closed_ = true;
    page_.stop();
    if (load_) {
      auto load = load_;
      load_.reset();
      load->cancel();
    }
    running_.clear();
    auto outstanding = asks_;
    asks_.clear();
    for (const auto &st : outstanding) {
      if (st->finished)
        continue;
      ++st->run; // a body's own answer or deadline must not settle it again
      settle(st, cfg_.closed);
    }
    life_->alive = false;
    page_.onNavigationStart = nullptr;
    page_.onCommit = nullptr;
    page_.onFinish = nullptr;
    page_.onFail = nullptr;
    page_.onRefused = nullptr;
  }

  void ask(Request request, Finish done) {
    if (closed_) {
      if (done)
        done(cfg_.closed);
      return;
    }
    auto st = std::make_shared<State>();
    st->request = std::move(request);
    st->done = std::move(done);
    asks_.push_back(st);
    auto life = life_;
    auto proceed = [this, life, st](bool ok, const std::string &value) {
      if (!life->alive || st->finished)
        return;
      if (ok && value == "ok")
        runBody(st);
      else if (st->request.quiet)
        settle(st, QuietUnknown());
      else
        navigate(st);
    };
    GuardedEvaluate(host_, page_, life_, cfg_.held, kHeldBudget, proceed);
  }

private:
  struct State {
    Request request;
    Finish done;
    bool navigated = false;
    bool finished = false;
    int run = 0;
  };
  struct Running {
    std::shared_ptr<State> st;
    int run;
  };

  void settle(const std::shared_ptr<State> &st, const std::string &value) {
    if (st->finished)
      return;
    st->finished = true;
    forget(st);
    Finish done = std::move(st->done);
    st->done = nullptr;
    if (done)
      done(value);
  }
  void forget(const std::shared_ptr<State> &st) {
    for (size_t i = 0; i < asks_.size(); ++i)
      if (asks_[i] == st) {
        asks_.erase(asks_.begin() + (long)i);
        break;
      }
    forgetRunning(st);
  }
  void forgetRunning(const std::shared_ptr<State> &st) {
    for (size_t i = running_.size(); i-- > 0;)
      if (running_[i].st == st)
        running_.erase(running_.begin() + (long)i);
  }
  // The bodies of the document that is being left fail as unreachable, and
  // their deadlines and late WebKit answers are void. Bodies of the new
  // generation are not in the list yet.
  void failBodies() {
    std::vector<Running> leaving = running_;
    for (const Running &r : leaving) {
      if (r.st->finished || r.run != r.st->run)
        continue;
      ++r.st->run;
      settle(r.st, cfg_.unreachable);
    }
  }

  void navigate(const std::shared_ptr<State> &st) {
    if (load_ || sheetOpen_) {
      settle(st, cfg_.busy);
      return;
    }
    st->navigated = true;
    auto life = life_;
    auto load = std::make_shared<Load>(host_, page_, cfg_, life_);
    load_ = load;
    // The load must not own itself through its own completion.
    const Load *self = load.get();
    load->start(cfg_.recoveryURL, st->request.verify ? cfg_.anchor : cfg_.gate,
                [this, life, st, self](const std::string &result) {
                  if (!life->alive)
                    return;
                  if (load_.get() == self)
                    load_.reset();
                  afterAnchor(st, result);
                });
  }

  void afterAnchor(const std::shared_ptr<State> &st,
                   const std::string &result) {
    // The page the navigation reached answers verify as it is.
    if (st->request.verify) {
      settle(st, result);
      return;
    }
    // Any other request navigated with the gate script, which already
    // answers a settled signed-out page with the expired failure: a failure
    // or a sentinel (expired, challenge nobody answered, unreachable, another
    // site) ends the request here, and only a page that can serve it runs
    // the body.
    if (JsonOK(result))
      runBody(st);
    else
      settle(st, result.empty() ? cfg_.unreachable : result);
  }

  void runBody(const std::shared_ptr<State> &st) {
    int run = ++st->run;
    running_.push_back({st, run});
    auto life = life_;
    page_.runAsync(
        st->request.body, st->request.argsJSON,
        [this, life, st, run](bool ok, const std::string &value) {
          if (!life->alive || st->finished || run != st->run)
            return; // late: a deadline, a navigation or a close decided
          ++st->run;
          forgetRunning(st);
          if (!ok) {
            settle(st, cfg_.unreachable);
            return;
          }
          if (value == cfg_.waitChallenge && !st->navigated &&
              !st->request.quiet) {
            navigate(st); // a challenged fetch can only be solved on a page
            return;
          }
          settle(st, value);
        });
    host_.after(kBodyBudget, [this, life, st, run] {
      if (!life->alive || st->finished || run != st->run)
        return;
      ++st->run;
      settle(st, cfg_.unreachable);
    });
  }

  Host &host_;
  Page &page_;
  Config cfg_;
  LifePtr life_;
  std::shared_ptr<Load> load_;
  std::vector<std::shared_ptr<State>> asks_;
  std::vector<Running> running_;
  bool sheetOpen_ = false;
  bool closed_ = false;
};

// Which refused addresses end a waiting load: the main frame and a pop-up
// (WebKit asks with no target frame; the module loads it here), never a
// supporting frame, and never while the sheet is up, which records the host
// and stays open.
inline bool RefusalEndsLoad(bool popup, bool mainFrame, bool sheetOpen) {
  return !sheetOpen && (popup || mainFrame);
}

// --------------------------------------------------------- requests -----

enum class Op { None, Search, Searches, Files, FilesMany, Verify };
struct Plan {
  Op op = Op::None;
  std::string args = "{}";
  bool quiet = false;
  std::string error; // set when op is None
};

inline bool ValidSearchURL(id value) {
  if (![value isKindOfClass:NSString.class])
    return false;
  NSURLComponents *c = [NSURLComponents componentsWithString:value];
  return c && [c.scheme.lowercaseString isEqualToString:@"https"] &&
         [c.host.lowercaseString isEqualToString:@"rutracker.org"] &&
         (!c.port || c.port.integerValue == 443) && !c.user && !c.password &&
         [c.path isEqualToString:@"/forum/tracker.php"];
}
inline bool ValidRelease(id value) {
  return [value isKindOfClass:NSString.class] &&
         [(NSString *)value rangeOfString:@"^[1-9][0-9]{0,11}$"
                                  options:NSRegularExpressionSearch]
                 .location != NSNotFound;
}

// One request becomes one async body call. A batch is one call that fetches
// everything at once inside the page; chaining one call per item would pay a
// 20 s round trip for each.
inline Plan PlanRequest(NSDictionary *request) {
  Plan plan;
  NSString *op =
      [request[@"op"] isKindOfClass:NSString.class] ? request[@"op"] : @"";
  auto args = [&plan](NSString *key, NSArray *list) {
    plan.args = Std(Serialize(@{key : list}));
  };
  if ([op isEqual:@"verify"]) {
    plan.op = Op::Verify;
    plan.quiet = [request[@"quiet"] isKindOfClass:NSNumber.class] &&
                 [request[@"quiet"] boolValue];
  } else if ([op isEqual:@"search"] || [op isEqual:@"searches"]) {
    bool single = [op isEqual:@"search"];
    NSMutableArray *urls = [NSMutableArray new];
    if (single) {
      if (ValidSearchURL(request[@"url"]))
        [urls addObject:request[@"url"]];
    } else if ([request[@"queries"] isKindOfClass:NSArray.class]) {
      NSArray *queries = request[@"queries"];
      if (queries.count >= 1 && queries.count <= 3)
        for (id query in queries) {
          id url =
              [query isKindOfClass:NSDictionary.class] ? query[@"url"] : nil;
          if (!ValidSearchURL(url)) {
            [urls removeAllObjects];
            break;
          }
          [urls addObject:url];
        }
    }
    if (urls.count == 0) {
      plan.error = "Invalid RuTracker search";
    } else {
      plan.op = single ? Op::Search : Op::Searches;
      args(@"urls", urls);
    }
  } else if ([op isEqual:@"files"] || [op isEqual:@"filesMany"]) {
    bool single = [op isEqual:@"files"];
    NSMutableArray *topics = [NSMutableArray new];
    if (single) {
      if (ValidRelease(request[@"release"]))
        [topics addObject:request[@"release"]];
    } else if ([request[@"releases"] isKindOfClass:NSArray.class]) {
      NSArray *releases = request[@"releases"];
      if (releases.count >= 1 && releases.count <= 10)
        for (id release in releases) {
          if (!ValidRelease(release)) {
            [topics removeAllObjects];
            break;
          }
          [topics addObject:release];
        }
    }
    if (topics.count == 0) {
      plan.error = "Invalid RuTracker release";
    } else {
      plan.op = single ? Op::Files : Op::FilesMany;
      args(@"topics", topics);
    }
  } else {
    plan.error = "Unknown torrent command";
  }
  return plan;
}

// A single `search` is a batch of one: its answer is the first entry.
inline NSString *SingleSearchResult(NSString *body) {
  NSDictionary *top = ParseObject(Std(body));
  if (!top)
    return FailureJSON(@"RuTracker returned an unfamiliar search page. Try "
                       @"again later.");
  if (![top[@"ok"] boolValue])
    return body; // a failure or a wait sentinel stays as the site gave it
  NSArray *results = [top[@"data"] isKindOfClass:NSDictionary.class]
                         ? top[@"data"][@"results"]
                         : nil;
  NSDictionary *first = [results isKindOfClass:NSArray.class] && results.count
                            ? results.firstObject
                            : nil;
  NSString *json =
      [first isKindOfClass:NSDictionary.class] ? Serialize(first) : nil;
  return json
             ?: FailureJSON(@"RuTracker returned an unfamiliar search page. "
                            @"Try again later.");
}

// One entry per release, in order. A torrent the engine cannot parse is that
// release's error and nothing else's.
inline NSArray<NSDictionary *> *
AssembleFiles(NSArray *items, NSString * (^inspect)(NSString *, NSData *)) {
  NSMutableArray *out = [NSMutableArray new];
  for (id item in items) {
    NSDictionary *entry = [item isKindOfClass:NSDictionary.class] ? item : nil;
    NSString *topic =
        [entry[@"topic"] isKindOfClass:NSString.class] ? entry[@"topic"] : @"";
    NSString *error =
        [entry[@"error"] isKindOfClass:NSString.class] ? entry[@"error"] : nil;
    NSString *b64 =
        [entry[@"b64"] isKindOfClass:NSString.class] ? entry[@"b64"] : nil;
    if (error.length) {
      [out addObject:@{@"release" : topic, @"ok" : @NO, @"error" : error}];
      continue;
    }
    NSData *bytes = b64.length ? [[NSData alloc] initWithBase64EncodedString:b64
                                                                     options:0]
                               : nil;
    const unsigned char *first = (const unsigned char *)bytes.bytes;
    if (!bytes.length || bytes.length > 16 * 1024 * 1024 || first[0] != 'd') {
      [out addObject:@{
        @"release" : topic,
        @"ok" : @NO,
        @"error" : @"Invalid torrent metadata"
      }];
      continue;
    }
    id parsed = ParseJSON(inspect(topic, bytes));
    NSDictionary *engine =
        [parsed isKindOfClass:NSDictionary.class] ? parsed : nil;
    if ([engine[@"ok"] boolValue] && engine[@"data"]) {
      [out addObject:@{
        @"release" : topic,
        @"ok" : @YES,
        @"data" : engine[@"data"]
      }];
    } else {
      NSString *why = [engine[@"error"] isKindOfClass:NSString.class]
                          ? engine[@"error"]
                          : @"Invalid torrent engine response";
      [out addObject:@{@"release" : topic, @"ok" : @NO, @"error" : why}];
    }
  }
  return out;
}

// `body` is the files script's answer. A failure or sentinel passes through;
// a single `files` returns the engine's own shape for its one release.
inline NSString *FilesResult(NSString *body, bool single,
                             NSString * (^inspect)(NSString *, NSData *)) {
  NSDictionary *top = ParseObject(Std(body));
  if (!top)
    return FailureJSON(@"Invalid torrent metadata");
  if (![top[@"ok"] boolValue])
    return body;
  NSArray *items = [top[@"data"] isKindOfClass:NSDictionary.class]
                       ? top[@"data"][@"results"]
                       : nil;
  if (![items isKindOfClass:NSArray.class] || !items.count)
    return FailureJSON(@"Invalid torrent metadata");
  NSArray<NSDictionary *> *results = AssembleFiles(items, inspect);
  if (single) {
    NSDictionary *one = results.firstObject;
    NSDictionary *shape = [one[@"ok"] boolValue]
                              ? @{@"ok" : @YES,
                                  @"data" : one[@"data"]}
                              : @{@"ok" : @NO,
                                  @"error" : one[@"error"]};
    return Serialize(shape) ?: FailureJSON(@"Invalid torrent metadata");
  }
  return Serialize(
             @{@"ok" : @YES,
               @"data" : @{@"results" : results}})
             ?: FailureJSON(@"Invalid torrent metadata");
}

// ------------------------------------------------------------ sheet ------

enum class Purpose { SignIn, Check };
// An absent purpose is a sign-in, as before. Anything else is refused.
inline bool ParsePurpose(id value, Purpose &out) {
  out = Purpose::SignIn;
  if (value == nil || value == NSNull.null)
    return true;
  if (![value isKindOfClass:NSString.class])
    return false;
  if ([value isEqual:@"signIn"])
    return true;
  if ([value isEqual:@"check"]) {
    out = Purpose::Check;
    return true;
  }
  return false;
}
// The sheet's bar title: translated by JS, trimmed, at most 80 characters.
inline NSString *ClampTitle(id value, NSString *fallback) {
  if (![value isKindOfClass:NSString.class])
    return fallback;
  NSString *text = [(NSString *)value
      stringByTrimmingCharactersInSet:NSCharacterSet
                                          .whitespaceAndNewlineCharacterSet];
  if (!text.length)
    return fallback;
  if (text.length > 80) {
    // Cut between characters, never inside an emoji or an accent pair.
    NSRange last = [text rangeOfComposedCharacterSequenceAtIndex:79];
    text = [text substringToIndex:NSMaxRange(last) > 80 ? last.location : 80];
  }
  return text;
}

struct SheetPage {
  bool valid = false;
  bool stale = false;
  bool loading = false;
  bool passed = false; // a settled page on a path Cloudflare gates
  std::string state = "unknown";
};
// The page script's JSON: {state, marks:{stale, loading, …}, path, title}.
inline SheetPage ParseSheetPage(const std::string &json) {
  SheetPage page;
  NSDictionary *top = ParseObject(json);
  NSString *state =
      [top[@"state"] isKindOfClass:NSString.class] ? top[@"state"] : nil;
  if (!state)
    return page;
  NSDictionary *marks =
      [top[@"marks"] isKindOfClass:NSDictionary.class] ? top[@"marks"] : nil;
  page.valid = true;
  page.stale = [marks[@"stale"] boolValue];
  page.loading = [marks[@"loading"] boolValue];
  page.passed = [top[@"passed"] isKindOfClass:NSNumber.class] &&
                [top[@"passed"] boolValue];
  if ([@[ @"signed-in", @"signed-out", @"challenge", @"unknown" ]
          containsObject:state])
    page.state = Std(state);
  return page;
}
enum class SheetStep { Wait, Close };
// signIn closes on a signed-in page at any path: it starts at login.php
// behind a stamped document, so a fresh signed-in page can only come from the
// origin. check closes only on a page that proves Cloudflare was passed
// (`passed`): a signed-in page on a path Cloudflare never gates says nothing
// about the clearance. A stamped (old) document is never read.
inline SheetStep SheetNext(Purpose purpose, const SheetPage &page) {
  if (!page.valid || page.stale)
    return SheetStep::Wait;
  if (purpose == Purpose::SignIn)
    return page.state == "signed-in" ? SheetStep::Close : SheetStep::Wait;
  return page.passed ? SheetStep::Close : SheetStep::Wait;
}
// What a closing sheet reports. A check that ends signed-in on a page that
// proves nothing (Done pressed early) is unknown: the search is not repeated
// on a guess. Signed-out is reported as it is, since signing in passes
// Cloudflare by itself.
inline std::string SheetClosingState(Purpose purpose, const SheetPage &page) {
  if (!page.valid || page.stale)
    return "unknown";
  if (purpose == Purpose::Check && page.state == "signed-in" && !page.passed)
    return "unknown";
  return page.state;
}
enum class SheetStart { Keep, Load };
// A check solves the challenge that stopped the request, on the same page.
inline SheetStart ChooseSheetStart(Purpose purpose, const SheetPage &current) {
  return purpose == Purpose::Check && current.valid && !current.stale &&
                 current.state == "challenge"
             ? SheetStart::Keep
             : SheetStart::Load;
}
// Hosts of navigations the policy refused. Hosts only, never a path or query.
inline void AddBlocked(std::vector<std::string> &blocked, NSURL *url) {
  NSString *host = url.host.lowercaseString;
  if (!host.length || host.length > 100 || blocked.size() >= 20)
    return;
  NSCharacterSet *bad = [[NSCharacterSet
      characterSetWithCharactersInString:
          @"abcdefghijklmnopqrstuvwxyz0123456789.-"] invertedSet];
  if ([host rangeOfCharacterFromSet:bad].location != NSNotFound)
    return;
  std::string value = Std(host);
  for (const std::string &seen : blocked)
    if (seen == value)
      return;
  blocked.push_back(value);
}
inline NSString *SheetResult(const std::string &state,
                             const std::vector<std::string> &blocked) {
  NSMutableArray *hosts = [NSMutableArray new];
  for (const std::string &host : blocked)
    [hosts addObject:NS(host)];
  bool known =
      state == "signed-in" || state == "signed-out" || state == "challenge";
  return Serialize(@{
    @"ok" : @YES,
    @"data" : @{
      @"connected" : @(state == "signed-in"),
      @"state" : known ? NS(state) : @"unknown",
      @"blocked" : hosts
    }
  });
}

// ------------------------------------------------------- sheet driver -----

// The sign-in / check sheet's reading of its page: the first read of a check,
// the poll every 0.5 s, and the Done button. Every read is guarded, so a page
// that never answers (a blank or unresponsive web view) only delays the next
// poll and never stops the sheet.
struct SheetConfig {
  std::string pageScript; // sz_page_script
  std::string loginURL;
  std::string recoveryURL; // kRecoveryURL
};

class Sheet : public std::enable_shared_from_this<Sheet> {
public:
  using Close = std::function<void(const std::string &state)>;
  Sheet(Host &host, Page &page, LifePtr life, Purpose purpose, SheetConfig cfg)
      : host_(host), page_(page), life_(std::move(life)), purpose_(purpose),
        cfg_(std::move(cfg)) {}

  // `close` runs once with the page's state, never after `stop`.
  void start(Close close) {
    close_ = std::move(close);
    if (!life_->alive)
      return;
    if (purpose_ == Purpose::SignIn) {
      leave(cfg_.loginURL);
      return;
    }
    // A check solves the challenge that stopped the request, on the same
    // page; with no answer there is no such page, so it loads the recovery
    // page.
    auto self = shared_from_this();
    GuardedEvaluate(host_, page_, life_, cfg_.pageScript, kSheetReadBudget,
                    [self](bool ok, const std::string &value) {
                      if (self->stopped_)
                        return;
                      SheetPage page = ParseSheetPage(ok ? value : "");
                      if (ChooseSheetStart(self->purpose_, page) ==
                          SheetStart::Keep) {
                        self->polling_ = true; // no commit will come
                        self->poll();
                      } else {
                        self->leave(self->cfg_.recoveryURL);
                      }
                    });
  }
  // A document of the sheet committed: read it from now on.
  void committed() {
    if (stopped_ || polling_ || !life_->alive)
      return;
    polling_ = true;
    poll();
  }
  // Done closes the sheet with whatever the page classifies as.
  void done() {
    if (stopped_ || !life_->alive)
      return;
    auto self = shared_from_this();
    GuardedEvaluate(host_, page_, life_, cfg_.pageScript, kDoneBudget,
                    [self](bool ok, const std::string &value) {
                      SheetPage page = ParseSheetPage(ok ? value : "");
                      self->finish(SheetClosingState(self->purpose_, page));
                    });
  }
  // The sheet is over: no more reads, no callback.
  void stop() {
    stopped_ = true;
    close_ = nullptr;
    onLeaving = nullptr;
  }
  bool stopped() const { return stopped_; }
  std::function<void()> onLeaving; // a navigation of the sheet is about to go

private:
  void leave(const std::string &url) {
    if (onLeaving)
      onLeaving();
    auto self = shared_from_this();
    auto left = std::make_shared<bool>(false);
    auto go = [self, left, url] {
      if (self->stopped_ || *left || !self->life_->alive)
        return;
      *left = true;
      self->page_.navigate(url);
    };
    page_.stamp(go);
    host_.after(kStampBudget, go);
  }
  void poll() {
    if (stopped_ || reading_ || !life_->alive)
      return;
    reading_ = true;
    auto self = shared_from_this();
    GuardedEvaluate(host_, page_, life_, cfg_.pageScript, kSheetPollBudget,
                    [self](bool ok, const std::string &value) {
                      self->reading_ = false;
                      if (self->stopped_)
                        return;
                      SheetPage page = ParseSheetPage(ok ? value : "");
                      if (SheetNext(self->purpose_, page) == SheetStep::Close) {
                        self->finish(SheetClosingState(self->purpose_, page));
                        return;
                      }
                      self->host_.after(kSheetPoll, [self] { self->poll(); });
                    });
  }
  void finish(const std::string &state) {
    if (stopped_)
      return;
    stopped_ = true;
    Close close = std::move(close_);
    close_ = nullptr;
    if (close)
      close(state);
  }

  Host &host_;
  Page &page_;
  LifePtr life_;
  Purpose purpose_;
  SheetConfig cfg_;
  Close close_;
  bool polling_ = false;
  bool reading_ = false;
  bool stopped_ = false;
};

} // namespace SZSite
#endif
