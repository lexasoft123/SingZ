// Runs on macOS (mobile/scripts/test-torrent-site-wait.sh). The drivers in
// SiteWait.h are exercised against a fake page and a virtual clock, so 15 s
// challenge grace, 20 s page loads and the 75 s budget cost no real time.
// Each failure names the test of the decision record (N1..N9) it belongs to;
// the script's --controls mode breaks the header on purpose and requires the
// named test to fail.
#define SZSITE_TESTING 1 // Load counts its live instances for the lifetime test
#import "SiteWait.h"
#include "rutracker_scripts.h" // the real sentinels, as the scripts return them
#include <cstdio>
#include <deque>
#include <map>
#include <set>

using namespace SZSite;

static int failures = 0;
static int checks = 0;
#define CHECK(test, cond, ...)                                                 \
  do {                                                                         \
    ++checks;                                                                  \
    if (!(cond)) {                                                             \
      ++failures;                                                              \
      std::fprintf(stderr, "FAIL %s (line %d): %s -- ", test, __LINE__,        \
                   #cond);                                                     \
      std::fprintf(stderr, "" __VA_ARGS__);                                    \
      std::fprintf(stderr, "\n");                                              \
    }                                                                          \
  } while (0)
static std::string S(const char *c) { return std::string(c); }
static bool between(double v, double lo, double hi) {
  return v >= lo && v <= hi;
}

static const std::string WL = sz_wait_loading;
static const std::string WC = sz_wait_challenge;
// The gate: the address a recovery navigation must load (decision record 6.1).
static const char *kGate = "https://rutracker.org/forum/tracker.php";
// The ungated page of the site. Only the fake site and `index-loop` name it.
[[maybe_unused]] static const char *kUngated =
    "https://rutracker.org/forum/index.php";
static const std::string kExpired =
    "{\"ok\":false,\"error\":\"Your RuTracker session has expired. Sign in "
    "again.\"}";
static const std::string kSignedIn =
    "{\"ok\":true,\"data\":{\"connected\":true,\"state\":\"signed-in\"}}";
static const std::string kSignedOut =
    "{\"ok\":true,\"data\":{\"connected\":false,\"state\":\"signed-out\"}}";
static const std::string kRedirect =
    "{\"ok\":false,\"error\":\"RuTracker redirected to another site.\"}";
static const std::string kClosed =
    "{\"ok\":false,\"error\":\"Torrent browser closed\"}";

// ------------------------------------------------------------ fakes -----

struct Sim : Host {
  double t = 0;
  std::multimap<double, std::function<void()>> queue; // equal times keep order
  double now() override { return t; }
  void after(double seconds, std::function<void()> fn) override {
    queue.emplace(t + seconds, std::move(fn));
  }
  void run(const std::function<bool()> &until, double limit = 1000) {
    while (!queue.empty() && !until()) {
      auto it = queue.begin();
      if (it->first > limit)
        break;
      t = it->first;
      auto fn = std::move(it->second);
      queue.erase(it);
      fn();
    }
  }
  void drain(double limit = 100000) {
    run([] { return false; }, limit);
  }
};

struct Doc {
  std::string tag;
  std::string origin = "https://rutracker.org";
  bool challenge = false;
  bool stale = false;
  std::string anchor = kSignedIn; // what the anchor script answers once ready
  std::string sheetState = "signed-out"; // what the page script classifies
  std::string path = "/forum/index.php";
  double readyAfter = 0; // readyState stays "loading" this long
  double committedAt = 0;
};
// The paths Cloudflare gates (RUTRACKER_GATED_PATHS).
static bool GatedPath(const std::string &path) {
  return path == "/forum/tracker.php" || path == "/forum/login.php" ||
         path == "/forum/viewtopic.php";
}
// A settled page of the site: signed in or a guest, at a path.
static Doc SitePage(const std::string &path, bool member) {
  Doc doc;
  doc.path = path;
  doc.anchor = member ? kSignedIn : kSignedOut;
  doc.sheetState = member ? "signed-in" : "signed-out";
  return doc;
}

// The scripts' behaviour on the document the web view holds, which is what
// the real generated scripts do (page.js, held.js, anchor.js): a stamped
// document answers "loading"; a challenge answers the challenge sentinel.
struct FakePage : Page {
  Sim &sim;
  Doc cur;
  bool haveDoc = false;
  std::deque<Doc> next; // what the next navigations commit
  double commitDelay = 1.0;
  bool earlyCommit = false; // reports a commit while the old document is held
  bool stampCompletes = true;
  double evalLatency = 0;
  std::vector<std::string> navigations;
  std::map<std::string, std::deque<std::string>> bodyResults;
  std::map<std::string, double> bodyLatency;
  std::vector<std::string> bodyCalls;
  std::vector<std::string> bodyArgs;
  std::vector<std::string> events; // "nav:", "body:" in order
  int inFlight = 0, maxInFlight = 0, stamps = 0, stops = 0;
  int evaluationsBeforeCommit = 0;
  bool awaitingCommit = false;
  bool failBodies = false;
  // Evaluations that get no answer, like a view that was never loaded or
  // whose document was replaced while the question was in flight.
  bool silentAll = false;
  std::set<std::string> silent; // scripts that never answer
  int silentFirst = 0;          // the next evaluations that never answer
  int lateFirst = 0;            // the next evaluations answered after lateBy
  double lateBy = 0;
  int evals = 0;

  // The path-gated site (decision record 6.5). With `gated`, a navigation
  // builds its page from the site, not from `next`: index.php always answers
  // its own page and is never challenged; tracker.php and login.php commit a
  // challenge page until the site is cleared; a fetch of a gated path answers
  // the challenge sentinel until then. In `autoSolve` the challenge page
  // starts a main-frame navigation 3 s after it commits, which commits 20 s
  // later and clears the site; otherwise it stays until the test calls solve.
  bool gated = false;
  bool cleared = false;
  bool autoSolve = true;
  bool member = true; // the session is signed in
  bool solving = false;
  double originDelay = 20;
  double challengeDelay = 0.3;
  std::vector<double> challengeCommits; // when each challenge page committed

  explicit FakePage(Sim &s) : sim(s) {}

  // A settled page of the site as the document the web view holds.
  void holdPage(const std::string &path, bool memberPage) {
    cur = SitePage(path, memberPage);
    cur.tag = "held:" + path;
    haveDoc = true;
  }
  // The page a navigation reaches, and how long it takes.
  Doc gatedDoc(const std::string &url, double &delay) {
    std::string path = url;
    size_t slash = url.find("/forum/");
    if (slash != std::string::npos)
      path = url.substr(slash);
    path = path.substr(0, path.find('?'));
    if (GatedPath(path) && !cleared) {
      Doc doc;
      doc.challenge = true;
      doc.path = path;
      doc.sheetState = "challenge";
      delay = challengeDelay;
      return doc;
    }
    delay = originDelay;
    if (path == "/forum/tracker.php")
      return member ? SitePage("/forum/tracker.php", true)
                    : SitePage("/forum/login.php", false);
    if (path == "/forum/login.php")
      return member ? SitePage("/forum/index.php", true)
                    : SitePage("/forum/login.php", false);
    return SitePage(path, member);
  }
  // The user (or Cloudflare itself) completes the check: the page navigates
  // itself and the site is cleared when the origin's page commits.
  void solve() {
    if (!gated || !haveDoc || !cur.challenge || solving)
      return;
    solving = true;
    std::string path = cur.path;
    if (onNavigationStart)
      onNavigationStart();
    sim.after(originDelay, [this, path] {
      cleared = true;
      solving = false;
      double delay = 0;
      commit(gatedDoc("https://rutracker.org" + path, delay));
    });
  }

  void hold(const std::string &tag, bool challenge = false) {
    cur = Doc();
    cur.tag = tag;
    cur.challenge = challenge;
    haveDoc = true;
  }
  std::string answer(const std::string &script) {
    bool rutracker = haveDoc && cur.origin == "https://rutracker.org";
    if (script == "SHEET") {
      bool loading = haveDoc && sim.now() < cur.committedAt + cur.readyAfter;
      return Std(Serialize(@{
        @"state" : NS(!haveDoc        ? "unknown"
                      : cur.challenge ? "challenge"
                                      : cur.sheetState),
        @"marks" :
            @{@"stale" : @(haveDoc && cur.stale), @"loading" : @(loading)},
        @"path" : NS(haveDoc ? cur.path : ""),
        @"title" : @"RuTracker",
        // RUTRACKER_PAGE_SCRIPT: a settled page on a gated path.
        @"passed" : @(
            haveDoc && !cur.challenge && !cur.stale && !loading &&
            (cur.sheetState == "signed-in" || cur.sheetState == "signed-out") &&
            GatedPath(cur.path))
      }));
    }
    if (script == "HELD")
      return rutracker && !cur.stale && !cur.challenge ? "ok" : "no";
    if (script == "GATE") {
      // The anchor, but a settled signed-out page is the expired failure.
      std::string result = answer("ANCHOR");
      return result == kSignedOut ? kExpired : result;
    }
    if (script == "ANCHOR" || script == "PAGE") {
      if (!haveDoc)
        return kRedirect; // about:blank is not RuTracker
      if (cur.stale)
        return WL;
      if (!rutracker)
        return kRedirect;
      if (cur.challenge)
        return WC;
      if (sim.now() < cur.committedAt + cur.readyAfter)
        return WL;
      return cur.anchor;
    }
    return "";
  }
  void stamp(std::function<void()> done) override {
    ++stamps;
    cur.stale = true;
    if (stampCompletes)
      sim.after(0, done);
  }
  void navigate(const std::string &url) override {
    navigations.push_back(url);
    events.push_back("nav:" + url);
    double delay = commitDelay;
    Doc doc;
    if (gated) {
      doc = gatedDoc(url, delay);
    } else {
      doc = next.empty() ? Doc() : next.front();
      if (!next.empty())
        next.pop_front();
    }
    if (doc.tag.empty())
      doc.tag = "doc" + std::to_string(navigations.size());
    awaitingCommit = true;
    evaluationsBeforeCommit = 0;
    sim.after(0, [this] {
      if (onNavigationStart)
        onNavigationStart();
    });
    if (earlyCommit)
      sim.after(0, [this] {
        if (onCommit)
          onCommit();
      });
    sim.after(delay, [this, doc] { commit(doc); });
  }
  void commit(Doc doc) {
    cur = doc;
    cur.committedAt = sim.now();
    haveDoc = true;
    awaitingCommit = false;
    if (gated && cur.challenge) {
      challengeCommits.push_back(sim.now());
      if (autoSolve)
        sim.after(3, [this] { solve(); });
    }
    if (onCommit)
      onCommit();
  }
  // The Turnstile frame navigates too, but a web view reports only main-frame
  // navigations to its delegate: nothing is raised, so nothing lifts the
  // challenge grace.
  void subFrameNavigates() {}
  // The page navigates itself (a solved challenge reloading, a redirect).
  void pageNavigates(double after, double commitAfter, Doc doc) {
    sim.after(after, [this, commitAfter, doc] {
      if (onNavigationStart)
        onNavigationStart();
      sim.after(commitAfter, [this, doc] { commit(doc); });
    });
  }
  void stop() override { ++stops; }
  void evaluate(const std::string &script, Reply done) override {
    if (awaitingCommit)
      ++evaluationsBeforeCommit;
    ++evals;
    bool drop = silentAll || silent.count(script) > 0;
    if (!drop && silentFirst > 0) {
      --silentFirst;
      drop = true;
    }
    if (drop)
      return; // the reply never comes
    double latency = evalLatency;
    if (lateFirst > 0) {
      --lateFirst;
      latency = lateBy;
    }
    std::string result = answer(script);
    sim.after(latency, [done, result] { done(true, result); });
  }
  void runAsync(const std::string &body, const std::string &args,
                Reply done) override {
    bodyCalls.push_back(body);
    bodyArgs.push_back(args);
    events.push_back("body:" + body);
    ++inFlight;
    maxInFlight = std::max(maxInFlight, inFlight);
    auto &queue = bodyResults[body];
    std::string result = queue.empty()
                             ? "{\"ok\":true,\"data\":{\"results\":[]}}"
                             : queue.front();
    if (!queue.empty())
      queue.pop_front();
    double latency = bodyLatency.count(body) ? bodyLatency[body] : 20.0;
    if (gated) {
      // Every body of a gated test fetches a gated path.
      if (!cleared) {
        result = WC;
        latency = 0.3;
      } else if (body == "VERIFY") {
        result = member ? kSignedIn : kSignedOut;
      } else if (!member) {
        result = kExpired;
      }
    }
    bool fail = failBodies;
    sim.after(latency, [this, done, result, fail] {
      --inFlight;
      done(!fail, fail ? std::string() : result);
    });
  }
};

struct Rig {
  Sim sim;
  FakePage page{sim};
  Config cfg;
  std::unique_ptr<Site> site;
  // The recovery address is the one the product configures.
  explicit Rig(const std::string &recovery = kRecoveryURL) {
    cfg.recoveryURL = recovery;
    cfg.held = "HELD";
    cfg.anchor = "ANCHOR";
    cfg.gate = "GATE";
    cfg.waitChallenge = WC;
    cfg.unreachable = WL;
    cfg.busy =
        "{\"ok\":false,\"error\":\"Another RuTracker request is in progress\"}";
    cfg.redirected = kRedirect;
    cfg.closed = kClosed;
    site = std::make_unique<Site>(sim, page, cfg);
  }
  struct Answer {
    std::string value;
    bool done = false;
    int times = 0;
    double at = -1;
  };
  std::shared_ptr<Answer> start(const std::string &body, bool verify = false,
                                bool quiet = false) {
    auto answer = std::make_shared<Answer>();
    Request request;
    request.body = body;
    request.verify = verify;
    request.quiet = quiet;
    site->ask(request, [this, answer](const std::string &value) {
      answer->value = value;
      answer->done = true;
      ++answer->times;
      answer->at = sim.t;
    });
    return answer;
  }
  std::shared_ptr<Answer> ask(const std::string &body, bool verify = false,
                              bool quiet = false) {
    auto answer = start(body, verify, quiet);
    sim.run([&] { return answer->done; });
    return answer;
  }
};

// A load driven on its own, with the page events wired straight to it.
struct LoadRun {
  LifePtr alive = std::make_shared<Life>();
  std::shared_ptr<Load> load;
  std::string value;
  bool done = false;
  int times = 0;
  double at = -1;
  double startedAt = 0;
  LoadRun(Rig &rig, const std::string &script = "ANCHOR") {
    load = std::make_shared<Load>(rig.sim, rig.page, rig.cfg, alive);
    auto l = load;
    rig.page.onCommit = [l] { l->commit(); };
    rig.page.onNavigationStart = [l] { l->navigationStarted(); };
    rig.page.onFinish = [l] { l->loadFinished(); };
    rig.page.onFail = [l](bool policy) { l->failed(policy); };
    startedAt = rig.sim.t;
    load->start(kGate, script, [this, &rig](const std::string &v) {
      value = v;
      done = true;
      ++times;
      at = rig.sim.t;
    });
  }
  void wait(Rig &rig, double limit = 1000) {
    rig.sim.run([&] { return done; }, limit);
  }
};

// ------------------------------------------------------------- tests ----

static void testN1() {
  Config cfg;
  cfg.waitChallenge = WC;
  cfg.unreachable = WL;
  const std::string real =
      "{\"ok\":true,\"data\":{\"connected\":true,\"state\":\"signed-in\"}}";
  CHECK("N1", IsWait(WL) && IsWait(WC), "the generated sentinels are waits");
  CHECK("N1", !IsWait(real) && !IsWait(kRedirect) && !IsWait(""),
        "failures and answers are not waits");

  Decision d = Next(cfg, real, 5, -1, -1, 75, "");
  CHECK("N1", d.finish && d.value == real, "a real answer finishes at once");
  d = Next(cfg, kRedirect, 5, -1, -1, 75, "");
  CHECK("N1", d.finish && d.value == kRedirect, "a plain failure finishes");
  d = Next(cfg, real, 80, -1, -1, 75, WL);
  CHECK("N1", d.finish && d.value == real,
        "a real answer wins over the deadline");

  d = Next(cfg, WL, 5, -1, -1, 75, WL);
  CHECK("N1", !d.finish, "loading polls");
  d = Next(cfg, "", 5, -1, -1, 75, "");
  CHECK("N1", !d.finish, "an evaluation that failed polls");

  d = Next(cfg, WC, 1.0, 1.0, -1, 76, WC);
  CHECK("N1", !d.finish, "a challenge just seen polls");
  d = Next(cfg, WC, 15.9, 1.0, -1, 76, WC);
  CHECK("N1", !d.finish, "a challenge 14.9 s old polls");
  d = Next(cfg, WC, 16.0, 1.0, -1, 76, WC);
  CHECK("N1", d.finish && d.value == WC,
        "at 15 s with no new navigation it finishes with the sentinel");
  d = Next(cfg, WC, 40, 1.0, 6.0, 76, WC);
  CHECK("N1", !d.finish,
        "a navigation started since: only the deadline counts");
  d = Next(cfg, WL, 40, 1.0, -1, 76, WC);
  CHECK("N1", !d.finish,
        "the grace is for the challenge answer, not for loading");

  d = Next(cfg, WC, 76, 1.0, 6.0, 76, WC);
  CHECK("N1", d.finish && d.value == WC,
        "the deadline returns the last sentinel");
  d = Next(cfg, "", 75, -1, -1, 75, WL);
  CHECK("N1", d.finish && d.value == WL, "the deadline after loading: loading");
  d = Next(cfg, "", 75, -1, -1, 75, "");
  CHECK("N1", d.finish && d.value == WL,
        "no sentinel ever: the unreachable result");
}

// Native compares the challenge answer as an exact string, so every script
// that returns it must hold the very bytes the header's sentinel has.
static void testSentinels() {
  auto literal = [](const std::string &text) {
    std::string quoted = Std(Serialize(@[ NS(text) ]));
    return quoted.substr(1, quoted.size() - 2); // the JS string literal
  };
  struct Script {
    const char *name;
    const char *text;
  } bodies[] = {{"searches", sz_searches_script},
                {"files", sz_files_script},
                {"verify", sz_verify_script},
                {"anchor", sz_anchor_script},
                {"held", sz_held_script}};
  for (auto &b : bodies) {
    std::string script(b.text);
    if (std::string(b.name) != "held")
      CHECK("N1",
            script.find(literal(WC)) != std::string::npos &&
                script.find(literal(WL)) != std::string::npos,
            "the %s script does not carry the header's sentinels", b.name);
  }
  std::string verify(sz_verify_script), files(sz_files_script),
      searches(sz_searches_script);
  CHECK(
      "N1",
      searches.find("urls") != std::string::npos &&
          files.find("topics") != std::string::npos,
      "the batch scripts take `urls` and `topics`, as PlanRequest sends them");
  CHECK("N1",
        std::string(sz_page_script).find("JSON.stringify(") !=
            std::string::npos,
        "the page script answers JSON for the sheet");
}

static void testN3() {
  // The DOM is ready 2 s after the commit; the page never reports that the
  // load finished (a challenge's long-polling request, a stuck subresource).
  Rig rig;
  Doc real;
  real.tag = "real";
  real.readyAfter = 2;
  real.anchor = kSignedIn;
  rig.page.next.push_back(real);
  LoadRun run(rig);
  run.wait(rig);
  CHECK("N3", run.done && run.value == kSignedIn, "got %s", run.value.c_str());
  CHECK("N3", between(run.at, 3.0, 3.0 + 0.5),
        "resolved at %.2f s: as soon as the DOM answered, not at finish",
        run.at);
  CHECK("N3",
        rig.page.navigations.size() == 1 && rig.page.navigations[0] == kGate,
        "one navigation to the recovery address");

  // A page whose evaluation is slow does not stack evaluations.
  Rig slow;
  slow.page.evalLatency = 1.0;
  Doc settled;
  settled.tag = "settled";
  slow.page.next.push_back(settled);
  LoadRun two(slow);
  two.wait(slow);
  CHECK("N3", two.done && two.value == kSignedIn,
        "slow evaluation still answers");

  // The stamp never completes: the load navigates anyway after 1 s.
  Rig stuck;
  stuck.page.stampCompletes = false;
  stuck.page.hold("old");
  stuck.page.next.push_back(settled);
  LoadRun three(stuck);
  three.wait(stuck);
  CHECK("N3",
        three.done && three.value == kSignedIn &&
            stuck.page.navigations.size() == 1,
        "a stamp that never completes does not hold the navigation");
}

static void testN4() {
  // Two loads in a row on one page. The first leaves a table behind.
  const std::string first = "{\"ok\":true,\"data\":{\"connected\":true,"
                            "\"state\":\"signed-in\",\"tag\":\"FIRST\"}}";
  const std::string second = "{\"ok\":true,\"data\":{\"connected\":true,"
                             "\"state\":\"signed-in\",\"tag\":\"SECOND\"}}";
  {
    Rig rig; // the second commit is 20 s away
    Doc a, b;
    a.tag = "A";
    a.anchor = first;
    b.tag = "B";
    b.anchor = second;
    rig.page.next = {a, b};
    rig.page.hold("boot"); // a page is already held, and it answers
    rig.page.cur.anchor = first;
    LoadRun one(rig);
    one.wait(rig);
    CHECK("N4", one.value == first, "the first load reads the first page");
    rig.page.commitDelay = 20;
    rig.page.onCommit = nullptr;
    LoadRun two(rig);
    two.wait(rig);
    CHECK("N4", two.value == second, "second load returned %s",
          two.value.c_str());
    CHECK("N4", rig.page.evaluationsBeforeCommit == 0,
          "%d evaluations of the old page before the new one committed",
          rig.page.evaluationsBeforeCommit);
    CHECK("N4", rig.page.stamps == 2, "each load stamps the page it leaves");
  }
  {
    Rig rig; // a platform that reports a commit while the old page is held
    Doc a, b;
    a.tag = "A";
    a.anchor = first;
    b.tag = "B";
    b.anchor = second;
    rig.page.next = {a, b};
    rig.page.hold("boot");
    rig.page.cur.anchor = first;
    LoadRun one(rig);
    one.wait(rig);
    rig.page.commitDelay = 20;
    rig.page.earlyCommit = true;
    LoadRun two(rig);
    two.wait(rig);
    CHECK("N4", two.value == second,
          "an early commit event read the old page: %s", two.value.c_str());
  }
}

static void testN5() {
  Doc challenge;
  challenge.tag = "challenge";
  challenge.challenge = true;
  Doc real;
  real.tag = "real";
  real.anchor = kSignedIn;
  {
    // A reload that starts 5 s after the challenge was seen and commits 20 s
    // later: the real page, 26 s in.
    Rig rig;
    rig.page.next = {challenge};
    LoadRun run(rig);
    rig.page.pageNavigates(6.0, 20.0, real);
    run.wait(rig);
    CHECK("N5", run.value == kSignedIn, "answered %s", run.value.c_str());
    CHECK("N5", between(run.at, 26.0, 26.5), "resolved at %.2f s", run.at);
  }
  {
    // Nobody answers the challenge: the sentinel 15 s after it was seen.
    Rig rig;
    rig.page.next = {challenge};
    LoadRun run(rig);
    run.wait(rig);
    CHECK("N5", run.value == WC, "answered %s", run.value.c_str());
    CHECK("N5", between(run.at, 16.0, 16.7), "resolved at %.2f s", run.at);
    CHECK("N5", rig.page.stops == 0, "the challenge page stays for the check");
  }
  {
    // A navigation starts but never commits: only the 75 s budget ends it,
    // with the last sentinel, and the navigation is stopped.
    Rig rig;
    rig.page.next = {challenge};
    LoadRun run(rig);
    rig.sim.after(3.0, [&] { rig.page.onNavigationStart(); });
    run.wait(rig);
    CHECK("N5", run.value == WC, "answered %s", run.value.c_str());
    CHECK("N5", between(run.at, 75.0, 75.0 + 0.5), "resolved at %.2f s",
          run.at);
    CHECK("N5", rig.page.stops == 1, "the budget stops the navigation");
  }
  {
    // A navigation that never commits at all: the unreachable result at 75 s.
    Rig rig;
    rig.page.commitDelay = 10000;
    LoadRun run(rig);
    run.wait(rig);
    CHECK("N5", run.value == WL && between(run.at, 75.0, 75.0 + 0.5),
          "answered %s at %.2f s", run.value.c_str(), run.at);
  }
  {
    // A navigation refused before anything committed ends at once; after a
    // commit a refused navigation leaves the page as it was.
    Rig early;
    early.page.commitDelay = 10000;
    LoadRun a(early);
    early.sim.after(2.0, [&] { early.page.onFail(true); });
    a.wait(early);
    CHECK("N5", a.value == WL && a.at < 3.0, "refused before commit: %.2f s",
          a.at);
    Rig late;
    late.page.next = {challenge};
    LoadRun b(late);
    late.sim.after(3.0, [&] { late.page.onFail(true); });
    b.wait(late);
    CHECK("N5", b.value == WC && between(b.at, 16.0, 16.7),
          "refused after commit: %s at %.2f s", b.value.c_str(), b.at);
    Rig dropped;
    dropped.page.next = {challenge};
    LoadRun c(dropped);
    dropped.sim.after(3.0, [&] { dropped.page.onFail(false); });
    c.wait(dropped);
    CHECK("N5", c.value == WL && between(c.at, 3.0, 3.1),
          "a lost connection ends the load: %.2f s", c.at);
  }
}

static const std::string kBodyOK =
    "{\"ok\":true,\"data\":{\"results\":[{\"ok\":true}]}}";

static void testN6() {
  {
    Rig rig; // a held page: no navigation at all
    rig.page.hold("held");
    rig.page.bodyResults["BODY"] = {kBodyOK};
    auto answer = rig.ask("BODY");
    CHECK("N6", answer->value == kBodyOK, "answered %s", answer->value.c_str());
    CHECK("N6", rig.page.navigations.empty() && rig.page.stamps == 0,
          "%zu navigations on a held page", rig.page.navigations.size());
    CHECK("N6", rig.page.bodyCalls.size() == 1 && between(answer->at, 20, 20.1),
          "one round trip: %.2f s", answer->at);
  }
  struct Case {
    const char *name;
    std::function<void(FakePage &)> setup;
  };
  Case cases[] = {{"blank", [](FakePage &p) { p.haveDoc = false; }},
                  {"off-origin",
                   [](FakePage &p) {
                     p.hold("x");
                     p.cur.origin = "https://evil.test";
                   }},
                  {"stale",
                   [](FakePage &p) {
                     p.hold("x");
                     p.cur.stale = true;
                   }},
                  {"challenge", [](FakePage &p) { p.hold("x", true); }}};
  for (auto &c : cases) {
    Rig rig;
    c.setup(rig.page);
    rig.page.bodyResults["BODY"] = {kBodyOK};
    auto answer = rig.ask("BODY");
    CHECK("N6", answer->value == kBodyOK, "%s: answered %s", c.name,
          answer->value.c_str());
    CHECK("N6",
          rig.page.navigations.size() == 1 && rig.page.navigations[0] == kGate,
          "%s: %zu navigations", c.name, rig.page.navigations.size());
    CHECK("N6",
          rig.page.events.size() == 2 &&
              rig.page.events[0] == S("nav:") + kGate &&
              rig.page.events[1] == "body:BODY",
          "%s: navigate once, then run the body", c.name);
    CHECK("N6", between(answer->at, 20.9, 21.5), "%s: %.2f s", c.name,
          answer->at);
  }
  {
    Rig rig; // the anchor page answers a failure: the body never runs
    rig.page.next = {[] {
      Doc d;
      d.anchor = kRedirect;
      return d;
    }()};
    auto answer = rig.ask("BODY");
    CHECK("N6", answer->value == kRedirect && rig.page.bodyCalls.empty(),
          "a failing anchor ends the request: %s", answer->value.c_str());
  }
  {
    Rig rig; // a signed-out page is the expired failure: no body runs
    rig.page.next = {[] {
      Doc d;
      d.anchor = kSignedOut;
      return d;
    }()};
    auto answer = rig.ask("BODY");
    CHECK("N6", answer->value == kExpired && rig.page.bodyCalls.empty(),
          "signed-out anchor: %s", answer->value.c_str());
  }
  {
    Rig rig; // verify: the navigation's own answer, no body after it
    rig.page.next = {[] {
      Doc d;
      d.anchor = kSignedOut;
      return d;
    }()};
    auto answer = rig.ask("VERIFY", true);
    CHECK("N6", answer->value == kSignedOut && rig.page.bodyCalls.empty(),
          "verify after a navigation: %s", answer->value.c_str());
    Rig held; // verify on a held page runs the verify body
    held.page.hold("held");
    held.page.bodyResults["VERIFY"] = {kSignedIn};
    auto again = held.ask("VERIFY", true);
    CHECK("N6",
          again->value == kSignedIn && held.page.navigations.empty() &&
              held.page.bodyCalls.size() == 1,
          "verify on a held page: %s", again->value.c_str());
  }
  {
    Rig rig; // a body that fails (the page was navigated away) is unreachable
    rig.page.hold("held");
    rig.page.failBodies = true;
    auto answer = rig.ask("BODY");
    CHECK("N6", answer->value == WL, "answered %s", answer->value.c_str());
  }
  {
    Rig rig; // a held-check that never answers does not hang the request
    rig.page.hold("held");
    rig.page.evalLatency = 9999;
    rig.page.bodyResults["BODY"] = {kBodyOK};
    auto answer = rig.ask("BODY");
    CHECK("N6", answer->done && answer->times == 1,
          "an unanswered held check still resolves");
  }
}

static void testN7() {
  {
    Rig rig; // challenged once: one navigation, then the body again
    rig.page.hold("held");
    rig.page.bodyResults["BODY"] = {WC, kBodyOK};
    auto answer = rig.ask("BODY");
    CHECK("N7", answer->value == kBodyOK, "answered %s", answer->value.c_str());
    CHECK("N7",
          rig.page.navigations.size() == 1 && rig.page.bodyCalls.size() == 2,
          "%zu navigations, %zu body runs", rig.page.navigations.size(),
          rig.page.bodyCalls.size());
    CHECK("N7",
          rig.page.events[0] == "body:BODY" &&
              rig.page.events[1] == S("nav:") + kGate &&
              rig.page.events[2] == "body:BODY",
          "body, navigate, body");
  }
  {
    Rig rig; // challenged twice: the challenge is the answer, no third attempt
    rig.page.hold("held");
    rig.page.bodyResults["BODY"] = {WC, WC, kBodyOK};
    auto answer = rig.ask("BODY");
    CHECK("N7", answer->value == WC, "answered %s", answer->value.c_str());
    CHECK("N7",
          rig.page.navigations.size() == 1 && rig.page.bodyCalls.size() == 2,
          "%zu navigations, %zu body runs", rig.page.navigations.size(),
          rig.page.bodyCalls.size());
  }
  {
    Rig rig; // navigated already for lack of a page: a challenge is final
    rig.page.bodyResults["BODY"] = {WC, kBodyOK};
    auto answer = rig.ask("BODY");
    CHECK("N7",
          answer->value == WC && rig.page.navigations.size() == 1 &&
              rig.page.bodyCalls.size() == 1,
          "%zu navigations, %zu body runs, answered %s",
          rig.page.navigations.size(), rig.page.bodyCalls.size(),
          answer->value.c_str());
  }
  {
    Rig rig; // the challenge page nobody answers: the body is not run again
    rig.page.hold("held");
    rig.page.bodyResults["BODY"] = {WC, kBodyOK};
    Doc challenge;
    challenge.challenge = true;
    rig.page.next = {challenge};
    auto answer = rig.ask("BODY");
    CHECK("N7",
          answer->value == WC && rig.page.bodyCalls.size() == 1 &&
              rig.page.navigations.size() == 1,
          "answered %s after %zu body runs", answer->value.c_str(),
          rig.page.bodyCalls.size());
  }
  {
    Rig rig; // a verify challenged on a held page ends on the navigation's
             // answer
    rig.page.hold("held");
    rig.page.bodyResults["VERIFY"] = {WC};
    auto answer = rig.ask("VERIFY", true);
    CHECK("N7",
          answer->value == kSignedIn && rig.page.bodyCalls.size() == 1 &&
              rig.page.navigations.size() == 1,
          "answered %s", answer->value.c_str());
  }
  {
    Rig rig; // a body that outlives its 100 s deadline resolves once
    rig.page.hold("held");
    rig.page.bodyLatency["BODY"] = 150;
    rig.page.bodyResults["BODY"] = {kBodyOK};
    auto answer = rig.start("BODY");
    rig.sim.drain();
    CHECK("N7",
          answer->times == 1 && answer->value == WL &&
              between(answer->at, 100.0, 100.5),
          "%d answers, %s at %.2f s", answer->times, answer->value.c_str(),
          answer->at);
  }
}

static void testN8() {
  {
    Rig rig; // a search is in flight when a quiet verify starts
    rig.page.hold("held");
    rig.page.bodyResults["SEARCHES"] = {kBodyOK};
    rig.page.bodyResults["VERIFY"] = {kSignedIn};
    rig.page.bodyLatency["VERIFY"] = 5;
    auto search = rig.start("SEARCHES");
    std::shared_ptr<Rig::Answer> verify;
    rig.sim.after(2.0, [&] { verify = rig.start("VERIFY", true, true); });
    rig.sim.drain();
    CHECK("N8",
          search->done && search->value == kBodyOK &&
              between(search->at, 20, 20.1),
          "the search is not delayed: %.2f s", search->at);
    CHECK("N8",
          verify && verify->done && verify->value == kSignedIn &&
              between(verify->at, 7, 7.1),
          "the quiet verify runs beside it");
    CHECK("N8", rig.page.maxInFlight == 2 && rig.page.navigations.empty(),
          "%d bodies in flight, %zu navigations", rig.page.maxInFlight,
          rig.page.navigations.size());
  }
  {
    Rig rig; // no page held: unknown at once, nothing asked, nothing navigated
    auto answer = rig.ask("VERIFY", true, true);
    CHECK("N8", answer->value == QuietUnknown() && answer->at == 0,
          "answered %s at %.2f s", answer->value.c_str(), answer->at);
    CHECK("N8",
          rig.page.navigations.empty() && rig.page.bodyCalls.empty() &&
              rig.page.stamps == 0,
          "a quiet verify with no page touched the page");
  }
  {
    Rig rig; // beside a navigation in flight it still does not navigate
    Doc d;
    rig.page.next = {d};
    auto navigating = rig.start("BODY");
    rig.sim.run([&] { return rig.page.awaitingCommit; });
    auto quiet = rig.ask("VERIFY", true, true);
    CHECK("N8",
          quiet->value == QuietUnknown() && rig.page.navigations.size() == 1,
          "quiet verify during a navigation: %s", quiet->value.c_str());
    rig.sim.drain();
    CHECK("N8", navigating->done, "the navigating request still finishes");
  }
  {
    Rig rig; // a challenged quiet verify reports it and never navigates
    rig.page.hold("held");
    rig.page.bodyResults["VERIFY"] = {WC};
    auto answer = rig.ask("VERIFY", true, true);
    CHECK("N8", answer->value == WC && rig.page.navigations.empty(),
          "answered %s", answer->value.c_str());
  }
  {
    Rig rig; // two requests that both need the one navigation slot
    auto first = rig.start("BODY");
    auto second = rig.ask("BODY");
    CHECK("N8", second->value == rig.cfg.busy, "second: %s",
          second->value.c_str());
    rig.sim.drain();
    CHECK("N8", first->done && first->value != rig.cfg.busy,
          "the first request is unaffected");
  }
  {
    Rig rig; // the sign-in sheet owns the web view: nothing navigates under it
    rig.site->setSheetOpen(true);
    auto answer = rig.ask("BODY");
    CHECK("N8",
          answer->value == rig.cfg.busy && rig.page.navigations.empty() &&
              rig.page.stamps == 0,
          "a request navigated under the open sheet: %s",
          answer->value.c_str());
    rig.site->setSheetOpen(false);
    auto after = rig.ask("BODY");
    CHECK("N8",
          after->value != rig.cfg.busy && rig.page.navigations.size() == 1,
          "after the sheet closes requests navigate again");
  }
}

static void testBatches() {
  auto url = [](const char *query) {
    return [NSString
        stringWithFormat:
            @"https://rutracker.org/forum/tracker.php?nm=%s&o=10&s=2&start=0",
            query];
  };
  NSDictionary *three = @{
    @"op" : @"searches",
    @"queries" : @[
      @{@"query" : @"a",
        @"offset" : @0,
        @"url" : url("a")},
      @{@"query" : @"b",
        @"offset" : @50,
        @"url" : url("b")},
      @{@"query" : @"c", @"url" : url("c")}
    ]
  };
  Plan plan = PlanRequest(three);
  CHECK("N-batch", plan.op == Op::Searches, "searches: %s", plan.error.c_str());
  NSDictionary *args = ParseObject(plan.args);
  CHECK("N-batch",
        [args[@"urls"] count] == 3 && [args[@"urls"][1] isEqual:url("b")],
        "three urls in one call: %s", plan.args.c_str());
  CHECK("N-batch",
        PlanRequest(
            @{@"op" : @"searches",
              @"queries" : @[]})
                .op == Op::None,
        "no queries");
  NSMutableArray *four = [NSMutableArray new];
  for (int i = 0; i < 4; ++i)
    [four addObject:@{@"url" : url("a")}];
  CHECK("N-batch",
        PlanRequest(@{@"op" : @"searches", @"queries" : four}).op == Op::None,
        "four queries are refused");
  const char *bad[] = {"http://rutracker.org/forum/tracker.php?nm=a",
                       "https://rutracker.org.evil.test/forum/tracker.php?nm=a",
                       "https://evil.test/forum/tracker.php?nm=a",
                       "https://rutracker.org/forum/viewforum.php?f=1",
                       "https://rutracker.org:8443/forum/tracker.php?nm=a",
                       "https://rutracker.org@evil.test/forum/tracker.php?nm=a",
                       "https://user:pw@rutracker.org/forum/tracker.php?nm=a",
                       "",
                       "not a url"};
  for (const char *b : bad) {
    NSDictionary *one = @{@"op" : @"search", @"url" : @(b)};
    CHECK("N-batch", PlanRequest(one).op == Op::None, "refuses %s", b);
    NSDictionary *mixed = @{
      @"op" : @"searches",
      @"queries" : @[ @{@"url" : url("a")},
                      @{@"url" : @(b)} ]
    };
    CHECK("N-batch", PlanRequest(mixed).op == Op::None, "a batch with %s", b);
  }
  Plan single =
      PlanRequest(@{@"op" : @"search", @"query" : @"x", @"url" : url("x")});
  CHECK("N-batch",
        single.op == Op::Search &&
            [ParseObject(single.args)[@"urls"] count] == 1,
        "a single search is a batch of one");

  NSMutableArray *ten = [NSMutableArray new];
  for (int i = 1; i <= 10; ++i)
    [ten addObject:[NSString stringWithFormat:@"%d", 6000000 + i]];
  Plan many = PlanRequest(@{@"op" : @"filesMany", @"releases" : ten});
  CHECK("N-batch",
        many.op == Op::FilesMany &&
            [ParseObject(many.args)[@"topics"] count] == 10,
        "ten releases are one call: %s", many.error.c_str());
  [ten addObject:@"6000011"];
  CHECK("N-batch",
        PlanRequest(@{@"op" : @"filesMany", @"releases" : ten}).op == Op::None,
        "eleven releases are refused");
  CHECK("N-batch",
        PlanRequest(
            @{@"op" : @"filesMany",
              @"releases" : @[]})
                .op == Op::None,
        "no releases");
  const char *badRelease[] = {"0123",          "abc", "12 3",
                              "1234567890123", "",    "1;2"};
  for (const char *r : badRelease)
    CHECK("N-batch",
          PlanRequest(
              @{@"op" : @"filesMany",
                @"releases" : @[ @"6000001", @(r) ]})
                  .op == Op::None,
          "refuses release %s", r);
  CHECK("N-batch",
        PlanRequest(
            @{@"op" : @"filesMany",
              @"releases" : @[ @6000001 ]})
                .op == Op::None,
        "a number is not a release id");
  Plan file = PlanRequest(@{@"op" : @"files", @"release" : @"6000001"});
  CHECK("N-batch",
        file.op == Op::Files && [ParseObject(file.args)[@"topics"] count] == 1,
        "a single files is a batch of one");
  CHECK("N-batch",
        PlanRequest(@{@"op" : @"files", @"release" : @"x"}).error ==
            "Invalid RuTracker release",
        "single files error");

  Plan verify = PlanRequest(@{@"op" : @"verify"});
  CHECK("N-batch", verify.op == Op::Verify && !verify.quiet, "verify");
  CHECK("N-batch",
        PlanRequest(
            @{@"op" : @"verify",
              @"quiet" : @YES})
            .quiet,
        "quiet verify");
  CHECK("N-batch",
        PlanRequest(@{@"op" : @"verify", @"quiet" : @"yes"}).quiet == false,
        "quiet must be a boolean");
  CHECK("N-batch",
        PlanRequest(@{@"op" : @"status"}).error == "Unknown torrent command",
        "other ops are not site requests");

  // Five file lists cost one round trip, not five: one body call carries all.
  Rig rig;
  rig.page.hold("held");
  rig.page.bodyResults["FILES"] = {kBodyOK};
  Plan five = PlanRequest(@{
    @"op" : @"filesMany",
    @"releases" :
        @[ @"6000001", @"6000002", @"6000003", @"6000004", @"6000005" ]
  });
  Request request;
  request.body = "FILES";
  request.argsJSON = five.args;
  auto answer = std::make_shared<Rig::Answer>();
  rig.site->ask(request, [&](const std::string &v) {
    answer->value = v;
    answer->done = true;
    answer->at = rig.sim.t;
  });
  rig.sim.run([&] { return answer->done; });
  CHECK("N-batch",
        rig.page.bodyCalls.size() == 1 && between(answer->at, 20, 20.1),
        "five file lists took %.2f s in %zu calls", answer->at,
        rig.page.bodyCalls.size());
  CHECK("N-batch", rig.page.bodyArgs[0] == five.args,
        "the whole batch went in the call");
}

static NSString *b64(const char *bytes) {
  return [[NSData dataWithBytes:bytes length:strlen(bytes)]
      base64EncodedStringWithOptions:0];
}

static void testN9() {
  __block int inspected = 0;
  NSString * (^inspect)(NSString *, NSData *) = ^NSString *(NSString *topic,
                                                            NSData *) {
    ++inspected;
    if ([topic isEqual:@"6000002"])
      return @"{\"ok\":false,\"error\":\"Cannot read the torrent metadata\"}";
    if ([topic isEqual:@"6000007"])
      return @"not json";
    return [NSString stringWithFormat:@"{\"ok\":true,\"data\":{\"name\":\"n%@"
                                      @"\",\"files\":[{\"path\":\"a.mp3\"}]}}",
                                      topic];
  };
  NSArray *items = @[
    @{@"topic" : @"6000001", @"b64" : b64("d4:infod4:name1:xee")},
    @{@"topic" : @"6000002", @"b64" : b64("d4:infod4:name1:ye")}, @{
      @"topic" : @"6000003",
      @"error" : @"RuTracker returned a page instead of the torrent file. Try "
                 @"again later."
    },
    @{@"topic" : @"6000004", @"b64" : b64("<html>login</html>")},
    @{@"topic" : @"6000005", @"b64" : @"!!!not base64!!!"},
    @{@"topic" : @"6000006", @"b64" : b64("d4:infod4:name1:ze")},
    @{@"topic" : @"6000007", @"b64" : b64("d4:infod4:name1:we")},
    @{@"topic" : @"6000008"}
  ];
  NSArray<NSDictionary *> *out = AssembleFiles(items, inspect);
  CHECK("N9", out.count == 8, "one entry per release, got %lu",
        (unsigned long)out.count);
  NSArray *ok = @[ @YES, @NO, @NO, @NO, @NO, @YES, @NO, @NO ];
  for (NSUInteger i = 0; i < out.count && i < ok.count; ++i)
    CHECK("N9", [out[i][@"ok"] isEqual:ok[i]], "entry %lu: %s",
          (unsigned long)i, Std(Serialize(out[i])).c_str());
  CHECK("N9",
        [out[0][@"release"] isEqual:@"6000001"] &&
            [out[0][@"data"][@"name"] isEqual:@"n6000001"],
        "the first release carries its own list");
  CHECK("N9", [out[1][@"error"] isEqual:@"Cannot read the torrent metadata"],
        "a torrent that fails to parse is that release's error");
  CHECK("N9", [out[5][@"ok"] boolValue],
        "the releases after a bad one still succeed");
  CHECK("N9", [out[2][@"error"] hasPrefix:@"RuTracker returned a page"],
        "a fetch error passes through");
  CHECK("N9",
        [out[3][@"error"] isEqual:@"Invalid torrent metadata"] &&
            [out[4][@"error"] isEqual:@"Invalid torrent metadata"] &&
            [out[7][@"error"] isEqual:@"Invalid torrent metadata"],
        "a page, bad base64 or nothing is invalid metadata");
  CHECK("N9", [out[6][@"error"] isEqual:@"Invalid torrent engine response"],
        "an unreadable engine answer is that release's error");
  CHECK("N9", inspected == 4, "the engine ran on %d torrents, not on pages",
        inspected);

  NSString *body = Serialize(@{@"ok" : @YES, @"data" : @{@"results" : items}});
  NSDictionary *whole = ParseObject(Std(FilesResult(body, false, inspect)));
  CHECK("N9",
        [whole[@"ok"] boolValue] && [whole[@"data"][@"results"] count] == 8 &&
            [whole[@"data"][@"results"][1][@"ok"] isEqual:@NO],
        "filesMany keeps the good releases beside the bad ones");
  NSString *oneBody = Serialize(
      @{@"ok" : @YES,
        @"data" : @{@"results" : @[ items[0] ]}});
  NSDictionary *single = ParseObject(Std(FilesResult(oneBody, true, inspect)));
  CHECK("N9",
        [single[@"ok"] boolValue] &&
            [single[@"data"][@"name"] isEqual:@"n6000001"] &&
            !single[@"release"],
        "a single files returns the engine's own shape");
  NSString *badOne = Serialize(
      @{@"ok" : @YES,
        @"data" : @{@"results" : @[ items[1] ]}});
  NSDictionary *fail = ParseObject(Std(FilesResult(badOne, true, inspect)));
  CHECK("N9",
        [fail[@"ok"] isEqual:@NO] &&
            [fail[@"error"] isEqual:@"Cannot read the torrent metadata"],
        "a single files that fails to parse is a failure");
  NSString *challenge = NS(WC);
  CHECK("N9", [FilesResult(challenge, false, inspect) isEqual:challenge],
        "the challenge sentinel passes through unchanged");
  CHECK("N9",
        ![ParseObject(Std(FilesResult(@"nonsense", false, inspect)))[@"ok"]
            boolValue],
        "an unreadable body is a failure");

  NSString *search = Serialize(@{
    @"ok" : @YES,
    @"data" : @{
      @"results" : @[
        @{
          @"ok" : @YES,
          @"data" : @{@"releases" : @[], @"nextOffset" : @50, @"hasMore" : @NO}
        },
        @{@"ok" : @NO,
          @"error" : @"second"}
      ]
    }
  });
  NSDictionary *first = ParseObject(Std(SingleSearchResult(search)));
  CHECK("N9",
        [first[@"ok"] boolValue] && [first[@"data"][@"nextOffset"] isEqual:@50],
        "a single search is the first result of a batch of one");
  NSString *unfamiliar = Serialize(@{
    @"ok" : @YES,
    @"data" : @{
      @"results" : @[
        @{@"ok" : @NO,
          @"error" : @"unfamiliar",
          @"diag" : @{@"path" : @"/x"}}
      ]
    }
  });
  NSDictionary *broken = ParseObject(Std(SingleSearchResult(unfamiliar)));
  CHECK("N9",
        [broken[@"ok"] isEqual:@NO] && [broken[@"diag"][@"path"] isEqual:@"/x"],
        "a failed query keeps its diagnostic");
  CHECK("N9", [SingleSearchResult(NS(WC)) isEqual:NS(WC)],
        "a sentinel passes through");
  CHECK("N9", ![ParseObject(Std(SingleSearchResult(@"junk")))[@"ok"] boolValue],
        "junk is a failure");
}

static void testSheet() {
  Purpose p;
  CHECK("sheet", ParsePurpose(nil, p) && p == Purpose::SignIn,
        "absent is signIn");
  CHECK("sheet", ParsePurpose(@"signIn", p) && p == Purpose::SignIn, "signIn");
  CHECK("sheet", ParsePurpose(@"check", p) && p == Purpose::Check, "check");
  CHECK("sheet", !ParsePurpose(@"login", p) && !ParsePurpose(@3, p),
        "unknown purposes");

  auto page = [](const char *state, bool stale, bool loading,
                 bool passed = false) {
    return ParseSheetPage(Std(Serialize(@{
      @"state" : @(state),
      @"marks" : @{@"stale" : @(stale), @"loading" : @(loading), @"user" : @NO},
      @"path" : passed ? @"/forum/tracker.php" : @"/forum/index.php",
      @"title" : @"RuTracker",
      @"passed" : @(passed)
    })));
  };
  CHECK("sheet",
        SheetNext(Purpose::SignIn, page("signed-in", false, false)) ==
            SheetStep::Close,
        "signIn closes on signed in");
  CHECK("sheet",
        SheetNext(Purpose::SignIn, page("signed-in", false, true)) ==
            SheetStep::Close,
        "signIn closes on signed in even while loading");
  CHECK("sheet",
        SheetNext(Purpose::SignIn, page("signed-out", false, false)) ==
            SheetStep::Wait,
        "signIn waits on a signed-out page");
  CHECK("sheet",
        SheetNext(Purpose::SignIn, page("challenge", false, false)) ==
            SheetStep::Wait,
        "signIn waits on a challenge");
  CHECK("sheet",
        SheetNext(Purpose::SignIn, page("signed-in", true, true)) ==
            SheetStep::Wait,
        "a stamped document is ignored");
  CHECK("sheet",
        SheetNext(Purpose::Check, page("signed-in", false, false, true)) ==
            SheetStep::Close,
        "check closes on a signed-in page that passed");
  CHECK("sheet",
        SheetNext(Purpose::Check, page("signed-out", false, false, true)) ==
            SheetStep::Close,
        "check closes on a signed-out page that passed");
  CHECK("sheet",
        SheetNext(Purpose::Check, page("signed-in", false, false)) ==
            SheetStep::Wait,
        "check does not close on a signed-in page that proves nothing");
  CHECK("sheet",
        SheetNext(Purpose::Check, page("signed-out", false, false)) ==
            SheetStep::Wait,
        "check does not close on a signed-out page that proves nothing");
  CHECK("sheet",
        SheetNext(Purpose::SignIn, page("signed-in", false, false)) ==
            SheetStep::Close,
        "signIn closes on signed in whatever the path");
  CHECK("sheet",
        SheetNext(Purpose::Check, page("signed-out", false, true)) ==
            SheetStep::Wait,
        "check waits while the page is loading");
  CHECK("sheet",
        SheetNext(Purpose::Check, page("challenge", false, false)) ==
            SheetStep::Wait,
        "check waits on the challenge");
  CHECK("sheet",
        SheetNext(Purpose::Check, page("unknown", false, false)) ==
            SheetStep::Wait,
        "check waits on an unfamiliar page");
  CHECK("sheet",
        SheetNext(Purpose::Check, ParseSheetPage("garbage")) == SheetStep::Wait,
        "an unreadable answer waits");
  CHECK("sheet",
        ParseSheetPage("{\"state\":\"<script>\",\"marks\":{}}").state ==
            "unknown",
        "an unknown state name is never echoed");

  CHECK("sheet",
        ChooseSheetStart(Purpose::Check, page("challenge", false, false)) ==
            SheetStart::Keep,
        "check keeps a challenge page");
  CHECK("sheet",
        ChooseSheetStart(Purpose::Check, page("challenge", true, true)) ==
            SheetStart::Load,
        "check does not keep a stamped page");
  CHECK("sheet",
        ChooseSheetStart(Purpose::Check, page("signed-in", false, false)) ==
            SheetStart::Load,
        "check loads the gate otherwise");
  CHECK("sheet",
        ChooseSheetStart(Purpose::Check, ParseSheetPage("")) ==
            SheetStart::Load,
        "check loads the gate on a blank page");
  CHECK("sheet",
        ChooseSheetStart(Purpose::SignIn, page("challenge", false, false)) ==
            SheetStart::Load,
        "signIn always loads login.php");

  std::vector<std::string> blocked;
  AddBlocked(blocked,
             [NSURL URLWithString:@"https://Evil.TEST/path?token=secret#x"]);
  AddBlocked(blocked, [NSURL URLWithString:@"https://evil.test/other"]);
  AddBlocked(blocked, [NSURL URLWithString:@"http://ads.example.com:8080/a"]);
  AddBlocked(blocked, [NSURL URLWithString:@"about:blank"]);
  AddBlocked(blocked, [NSURL URLWithString:@"javascript:alert(1)"]);
  CHECK("sheet",
        blocked.size() == 2 && blocked[0] == "evil.test" &&
            blocked[1] == "ads.example.com",
        "hosts only, deduplicated: %zu", blocked.size());
  for (int i = 0; i < 40; ++i)
    AddBlocked(
        blocked,
        [NSURL
            URLWithString:[NSString stringWithFormat:@"https://h%d.test/", i]]);
  CHECK("sheet", blocked.size() == 20, "capped at 20: %zu", blocked.size());

  NSDictionary *result =
      ParseObject(Std(SheetResult("signed-in", {"evil.test"})));
  CHECK("sheet",
        [result[@"ok"] boolValue] &&
            [result[@"data"][@"connected"] isEqual:@YES] &&
            [result[@"data"][@"state"] isEqual:@"signed-in"] &&
            [result[@"data"][@"blocked"] isEqual:@[ @"evil.test" ]],
        "the sheet's result: %s",
        Std(SheetResult("signed-in", {"evil.test"})).c_str());
  NSDictionary *closed = ParseObject(Std(SheetResult("weird", {})));
  CHECK("sheet",
        [closed[@"data"][@"connected"] isEqual:@NO] &&
            [closed[@"data"][@"state"] isEqual:@"unknown"],
        "an unknown state is reported as unknown");

  CHECK("sheet",
        [ClampTitle(@"RuTracker check", @"x") isEqual:@"RuTracker check"],
        "title");
  CHECK("sheet", [ClampTitle(@"   ", @"fallback") isEqual:@"fallback"],
        "blank title");
  CHECK("sheet",
        [ClampTitle(nil, @"fallback") isEqual:@"fallback"] &&
            [ClampTitle(@3, @"fallback") isEqual:@"fallback"],
        "non-string title");
  NSString *longTitle = [@"" stringByPaddingToLength:200
                                          withString:@"abc"
                                     startingAtIndex:0];
  CHECK("sheet", ClampTitle(longTitle, @"f").length == 80,
        "capped at 80 characters");
  NSMutableString *emoji =
      [NSMutableString stringWithString:[@"" stringByPaddingToLength:79
                                                          withString:@"a"
                                                     startingAtIndex:0]];
  [emoji
      appendString:@"\U0001F600\U0001F600"]; // the first one straddles index 80
  NSString *cut = ClampTitle(emoji, @"f");
  CHECK("sheet", cut.length == 79, "an emoji is not split: %lu",
        (unsigned long)cut.length);
}

// Teardown: the module can go away with a probe, a navigation or a body in
// flight. Every request still waiting is answered once, with the closed
// result, and nothing stays allocated.
static void testLifetime() {
  const int baseLoads = LiveLoads();
  {
    // The held probe is still waiting.
    Rig rig;
    rig.page.evalLatency = 2;
    auto a = rig.start("BODY");
    rig.sim.run([&] { return rig.sim.t >= 1; });
    rig.site->close();
    CHECK("lifetime", a->times == 1 && a->value == kClosed,
          "the probe's request is answered at once: %d %s", a->times,
          a->value.c_str());
    rig.sim.drain();
    CHECK("lifetime",
          a->times == 1 && rig.page.bodyCalls.empty() &&
              rig.page.navigations.empty(),
          "nothing runs after the close");
    CHECK("lifetime", rig.page.stops >= 1, "the web view is stopped");
  }
  {
    // A navigation is pending: nothing committed yet.
    Rig rig;
    rig.page.commitDelay = 20;
    auto a = rig.start("BODY");
    rig.sim.run([&] { return rig.sim.t >= 2; });
    CHECK("lifetime", rig.site->navigating() && !a->done,
          "the load is waiting");
    rig.site->close();
    CHECK("lifetime", a->times == 1 && a->value == kClosed,
          "the load's request is answered once: %d %s", a->times,
          a->value.c_str());
    rig.sim.drain();
    CHECK("lifetime", a->times == 1,
          "the commit and the 75 s deadline stay quiet");
    CHECK("lifetime", rig.page.bodyCalls.empty(), "no body after the close");
    rig.site.reset();
    CHECK("lifetime", LiveLoads() == baseLoads,
          "the load does not outlive the site: %d", LiveLoads() - baseLoads);
  }
  {
    // A body is running in the held page.
    Rig rig;
    rig.page.hold("held");
    auto a = rig.start("BODY");
    rig.sim.run([&] { return rig.sim.t >= 5; });
    rig.site->close();
    CHECK("lifetime", a->times == 1 && a->value == kClosed && a->at <= 5.01,
          "the body's request is answered at the close: %d %s at %.1f",
          a->times, a->value.c_str(), a->at);
    rig.sim.drain();
    CHECK("lifetime", a->times == 1,
          "the late reply and the 100 s deadline do not answer again");
  }
  {
    // A challenged body sent the request to the page: the load is pending.
    Rig rig;
    rig.page.hold("held");
    rig.page.bodyResults["BODY"] = {WC};
    rig.page.commitDelay = 30;
    auto a = rig.start("BODY");
    rig.sim.run([&] { return rig.page.navigations.size() == 1; });
    rig.sim.run([&] { return rig.sim.t >= 25; });
    rig.site->close();
    CHECK("lifetime", a->times == 1 && a->value == kClosed,
          "a request waiting for its second page is answered: %d %s", a->times,
          a->value.c_str());
    rig.sim.drain();
    CHECK("lifetime", a->times == 1 && rig.page.bodyCalls.size() == 1,
          "the page that commits afterwards runs nothing");
    rig.site.reset();
    CHECK("lifetime", LiveLoads() == baseLoads, "no load is left behind");
  }
  {
    // Several requests at once, and closing twice.
    Rig rig;
    rig.page.hold("held");
    auto a = rig.start("BODY");
    auto b = rig.start("BODY2");
    auto c = rig.start("VERIFY", true, true);
    rig.sim.run([&] { return rig.sim.t >= 3; });
    int closedCalls = 0;
    rig.site->close();
    rig.site->close();
    ++closedCalls;
    CHECK("lifetime",
          a->times == 1 && b->times == 1 && c->times == 1 &&
              a->value == kClosed && b->value == kClosed && c->value == kClosed,
          "each request is answered exactly once: %d %d %d", a->times, b->times,
          c->times);
    rig.sim.drain();
    CHECK("lifetime",
          a->times == 1 && b->times == 1 && c->times == 1 && closedCalls == 1,
          "a second close answers nobody twice");
  }
  {
    // Asking after the close.
    Rig rig;
    rig.site->close();
    auto a = rig.start("BODY");
    CHECK("lifetime", a->times == 1 && a->value == kClosed,
          "a request after the close is refused at once");
    rig.sim.drain();
    CHECK("lifetime",
          rig.page.evals == 0 && rig.page.navigations.empty() &&
              rig.page.bodyCalls.empty() && a->times == 1,
          "and the page is not touched");
  }
  {
    // The destructor closes too.
    auto rig = std::make_unique<Rig>();
    rig->page.hold("held");
    auto a = rig->start("BODY");
    rig->sim.run([&] { return rig->sim.t >= 5; });
    rig->site.reset();
    CHECK("lifetime", a->times == 1 && a->value == kClosed,
          "destroying the site answers the body's request: %d", a->times);
    rig->sim.drain();
    CHECK("lifetime", a->times == 1, "and nothing fires later");
  }
  CHECK("lifetime", LiveLoads() == baseLoads, "no load outlives any test");
}

// A navigation start in the main frame ends the bodies of the document that
// is being left, and only those.
static void testNavigationFailsBodies() {
  {
    Rig rig;
    rig.page.hold("held");
    auto a = rig.start("BODY");
    auto b = rig.start("BODY2");
    rig.sim.run([&] { return rig.sim.t >= 5; });
    CHECK("bodies", !a->done && !b->done && rig.page.inFlight == 2,
          "both bodies are running");
    rig.page.pageNavigates(0, 1, Doc());
    rig.sim.run([&] { return a->done && b->done; });
    CHECK("bodies",
          a->times == 1 && a->value == WL && between(a->at, 5, 5.5) &&
              b->times == 1 && b->value == WL && between(b->at, 5, 5.5),
          "both fail as unreachable when the navigation starts: %s at %.1f",
          a->value.c_str(), a->at);
    rig.sim.drain();
    CHECK("bodies", a->times == 1 && b->times == 1,
          "the late replies and the 100 s deadlines are void");
  }
  {
    // A body started in the new generation is untouched by that navigation.
    Rig rig;
    rig.page.hold("held");
    auto old = rig.start("BODY");
    rig.sim.run([&] { return rig.sim.t >= 5; });
    rig.page.pageNavigates(0, 1, Doc());
    rig.sim.run([&] { return rig.sim.t >= 7; });
    auto fresh = rig.start("BODY2");
    rig.sim.drain();
    CHECK("bodies", old->value == WL && old->times == 1,
          "the old document's body failed");
    CHECK("bodies", fresh->times == 1 && JsonOK(fresh->value) && fresh->at > 20,
          "the new document's body ran to its own answer: %s at %.1f",
          fresh->value.c_str(), fresh->at);
  }
  {
    // The request's own challenge navigation does not fail its next body.
    Rig rig;
    rig.page.hold("held");
    rig.page.bodyResults["BODY"] = {WC,
                                    "{\"ok\":true,\"data\":{\"results\":[1]}}"};
    auto a = rig.ask("BODY");
    CHECK("bodies",
          a->times == 1 && JsonOK(a->value) && rig.page.bodyCalls.size() == 2,
          "challenge, navigation, then the same body again: %s",
          a->value.c_str());
  }
  {
    // A body running while another request's load navigates the page.
    Rig rig;
    rig.page.hold("held");
    auto verify = rig.start("VERIFY", true, true);
    rig.sim.run([&] { return rig.page.bodyCalls.size() == 1; });
    rig.page.hold("held2");
    rig.page.pageNavigates(1, 1, Doc());
    rig.sim.run([&] { return verify->done; });
    CHECK("bodies", verify->value == WL && between(verify->at, 1, 2.5),
          "the quiet verify does not deliver the old document's answer: %s "
          "at %.1f",
          verify->value.c_str(), verify->at);
  }
}

// An evaluation that gets no answer never holds anything up.
static void testUnanswered() {
  {
    // One poll of a load is lost; the next one reads the page.
    Rig rig;
    rig.page.silentFirst = 1;
    LoadRun run(rig);
    run.wait(rig);
    CHECK("unanswered",
          run.times == 1 && run.value == kSignedIn && between(run.at, 5, 9),
          "the lost poll is replaced: %s at %.1f", run.value.c_str(), run.at);
  }
  {
    // A late answer is ignored, and never answers twice.
    Rig rig;
    rig.page.lateFirst = 1;
    rig.page.lateBy = 8;
    LoadRun run(rig);
    run.wait(rig);
    rig.sim.drain();
    CHECK("unanswered",
          run.times == 1 && run.value == kSignedIn && between(run.at, 5, 9),
          "the late reply is not waited for: %s at %.1f", run.value.c_str(),
          run.at);
  }
  {
    // Nothing ever answers (a view that was never loaded): the load polls
    // all along and ends at its budget.
    Rig rig;
    rig.page.silentAll = true;
    LoadRun run(rig);
    run.wait(rig);
    CHECK("unanswered",
          run.times == 1 && run.value == WL && between(run.at, 74.9, 75.1),
          "it ends at the budget with the unreachable result: %s at %.1f",
          run.value.c_str(), run.at);
    CHECK("unanswered", rig.page.evals >= 10, "it kept asking: %d evaluations",
          rig.page.evals);
    CHECK("unanswered", rig.page.stops >= 1, "and stopped the view");
  }
  {
    // The held probe on a view that never answers: navigate to the gate.
    Rig rig;
    rig.page.silent = {"HELD"};
    auto a = rig.ask("BODY");
    CHECK("unanswered",
          a->times == 1 && JsonOK(a->value) &&
              rig.page.navigations.size() == 1 &&
              rig.page.navigations[0] == kGate && a->at < 60,
          "no answer to the probe means no page is held: %s at %.1f",
          a->value.c_str(), a->at);
  }

  // The sheet.
  auto sheetFor = [](Rig &rig, Purpose purpose) {
    SheetConfig cfg;
    cfg.pageScript = "SHEET";
    cfg.loginURL = kSignInURL;
    cfg.recoveryURL = rig.cfg.recoveryURL;
    auto sheet = std::make_shared<Sheet>(rig.sim, rig.page, rig.site->life(),
                                         purpose, cfg);
    rig.page.onCommit = [sheet] { sheet->committed(); };
    return sheet;
  };
  struct Closed {
    int times = 0;
    std::string state;
    double at = -1;
  };
  auto begin = [](Rig &rig, const std::shared_ptr<Sheet> &sheet) {
    auto closed = std::make_shared<Closed>();
    sheet->start([closed, &rig](const std::string &state) {
      ++closed->times;
      closed->state = state;
      closed->at = rig.sim.t;
    });
    return closed;
  };
  {
    // A check whose first read gets no answer loads the gate anyway.
    Rig rig;
    rig.page.silent = {"SHEET"};
    rig.page.next = {SitePage("/forum/login.php", false)};
    auto sheet = sheetFor(rig, Purpose::Check);
    auto closed = begin(rig, sheet);
    rig.sim.run([&] { return !rig.page.navigations.empty(); }, 60);
    CHECK("unanswered",
          rig.page.navigations.size() == 1 &&
              rig.page.navigations[0] == kGate && between(rig.sim.t, 4.9, 7),
          "the check falls back to the gate: %zu navigations at %.1f",
          rig.page.navigations.size(), rig.sim.t);
    rig.page.silent.clear();
    rig.sim.run([&] { return closed->times > 0; }, 100);
    CHECK("unanswered", closed->times == 1 && closed->state == "signed-out",
          "and then closes on the page it loaded: %d %s", closed->times,
          closed->state.c_str());
    sheet->stop();
  }
  {
    // One lost poll does not stop the sheet from closing on a signed-in page.
    Rig rig;
    rig.page.next = {Doc()};
    rig.page.next[0].sheetState = "signed-in";
    auto sheet = sheetFor(rig, Purpose::SignIn);
    auto closed = begin(rig, sheet);
    rig.sim.run([&] { return !rig.page.navigations.empty(); }, 60);
    CHECK("unanswered",
          rig.page.navigations.size() == 1 &&
              rig.page.navigations[0] == kSignInURL,
          "sign-in loads login.php");
    rig.page.silentFirst = 1;
    rig.sim.run([&] { return closed->times > 0; }, 100);
    CHECK("unanswered",
          closed->times == 1 && closed->state == "signed-in" &&
              between(closed->at, 5, 12),
          "the lost poll is replaced: %d %s at %.1f", closed->times,
          closed->state.c_str(), closed->at);
  }
  {
    // A check on a held challenge page keeps it and polls it.
    Rig rig;
    rig.page.hold("held", true);
    auto sheet = sheetFor(rig, Purpose::Check);
    auto closed = begin(rig, sheet);
    rig.sim.run([&] { return rig.sim.t >= 3; });
    CHECK("unanswered", closed->times == 0 && rig.page.navigations.empty(),
          "the challenge page is kept");
    rig.page.holdPage("/forum/tracker.php", true);
    rig.sim.run([&] { return closed->times > 0; }, 100);
    CHECK("unanswered", closed->times == 1 && closed->state == "signed-in",
          "closes when the page is solved: %d %s", closed->times,
          closed->state.c_str());
  }
  {
    // Done with no answer closes as unknown, soon.
    Rig rig;
    rig.page.silent = {"SHEET"};
    auto sheet = sheetFor(rig, Purpose::SignIn);
    auto closed = begin(rig, sheet);
    rig.sim.run([&] { return rig.sim.t >= 0.5; });
    sheet->done();
    double pressed = rig.sim.t;
    rig.sim.run([&] { return closed->times > 0; }, 100);
    CHECK("unanswered",
          closed->times == 1 && closed->state == "unknown" &&
              between(closed->at - pressed, 1.9, 2.1),
          "Done gives up after 2 s: %d %s after %.1f", closed->times,
          closed->state.c_str(), closed->at - pressed);
  }
  {
    // Nothing is answered after the sheet stopped.
    Rig rig;
    rig.page.next = {Doc()};
    rig.page.next[0].sheetState = "signed-in";
    auto sheet = sheetFor(rig, Purpose::SignIn);
    auto closed = begin(rig, sheet);
    sheet->stop();
    rig.sim.drain();
    CHECK("unanswered", closed->times == 0 && rig.page.navigations.empty(),
          "a stopped sheet neither navigates nor closes");
  }
}

// Every recovery navigation loads the one configured address, so the app can
// change it in one place.
static void testRecoveryURL() {
  const std::string other = "https://rutracker.org/forum/other-start.php";
  auto sheetAt = [](Rig &rig) {
    SheetConfig cfg;
    cfg.pageScript = "SHEET";
    cfg.loginURL = kSignInURL;
    cfg.recoveryURL = rig.cfg.recoveryURL;
    return std::make_shared<Sheet>(rig.sim, rig.page, rig.site->life(),
                                   Purpose::Check, cfg);
  };
  {
    Rig rig(other);
    rig.ask("BODY");
    CHECK("recovery",
          rig.page.navigations.size() == 1 && rig.page.navigations[0] == other,
          "the anchor: %s",
          rig.page.navigations.empty() ? "none"
                                       : rig.page.navigations[0].c_str());
  }
  {
    Rig rig(other);
    rig.page.hold("held");
    rig.page.bodyResults["BODY"] = {WC, "{\"ok\":true,\"data\":{}}"};
    rig.ask("BODY");
    CHECK("recovery",
          rig.page.navigations.size() == 1 && rig.page.navigations[0] == other,
          "the second page after a challenged fetch");
  }
  {
    Rig rig(other);
    rig.page.hold("held", true);
    auto sheet = sheetAt(rig);
    sheet->start([](const std::string &) {});
    rig.sim.run([&] { return rig.sim.t >= 3; });
    CHECK("recovery", rig.page.navigations.empty(),
          "the check sheet keeps a challenge page it holds");
    sheet->stop();
  }
  {
    Rig rig(other);
    rig.page.hold("held");
    auto sheet = sheetAt(rig);
    sheet->start([](const std::string &) {});
    rig.sim.run([&] { return !rig.page.navigations.empty(); }, 60);
    CHECK("recovery",
          rig.page.navigations.size() == 1 && rig.page.navigations[0] == other,
          "the check sheet's start");
    sheet->stop();
  }
  {
    Rig rig(other);
    rig.page.silent = {"SHEET"};
    auto sheet = sheetAt(rig);
    sheet->start([](const std::string &) {});
    rig.sim.run([&] { return !rig.page.navigations.empty(); }, 60);
    CHECK("recovery",
          rig.page.navigations.size() == 1 && rig.page.navigations[0] == other,
          "the check sheet's fallback");
    sheet->stop();
  }
}

// ------------------------------------------------- the path-gated site ----
// Decision record 6.5. The fake site gates tracker.php, login.php and
// viewtopic.php behind a challenge and never challenges index.php. The old
// fake challenged the index navigation, so it passed while the real flow
// looped: a recovery that loads the ungated page can never earn the
// clearance.

struct GatedRig : Rig {
  // `held` is the path of the page the web view already holds, or null.
  GatedRig(bool member, bool autoSolve, const char *held = "/forum/index.php",
           const std::string &recovery = kRecoveryURL)
      : Rig(recovery) {
    page.gated = true;
    page.member = member;
    page.autoSolve = autoSolve;
    if (held)
      page.holdPage(held, member);
  }
};
struct SheetClosed {
  int times = 0;
  std::string state;
  double at = -1;
};
static std::shared_ptr<Sheet> MakeSheet(Rig &rig, Purpose purpose) {
  SheetConfig cfg;
  cfg.pageScript = "SHEET";
  cfg.loginURL = kSignInURL;
  cfg.recoveryURL = rig.cfg.recoveryURL;
  auto sheet = std::make_shared<Sheet>(rig.sim, rig.page, rig.site->life(),
                                       purpose, cfg);
  auto previous = rig.page.onCommit;
  rig.page.onCommit = [sheet, previous] {
    sheet->committed();
    if (previous)
      previous();
  };
  return sheet;
}
static std::shared_ptr<SheetClosed>
BeginSheet(Rig &rig, const std::shared_ptr<Sheet> &sheet) {
  auto closed = std::make_shared<SheetClosed>();
  sheet->start([closed, &rig](const std::string &state) {
    ++closed->times;
    closed->state = state;
    closed->at = rig.sim.t;
  });
  return closed;
}
static bool NavigatedOnlyTo(const FakePage &page, const char *url) {
  return page.navigations.size() == 1 && page.navigations[0] == url;
}

// G1: signed in, no clearance, the check solves itself. One navigation, to
// the gate, and the results. (`index-loop` puts the recovery address back to
// the ungated page: the second fetch is challenged again and the answer is
// the sentinel, round after round.)
static void testG1() {
  {
    GatedRig g(true, true);
    auto a = g.ask("SEARCH");
    CHECK("G1", NavigatedOnlyTo(g.page, kGate),
          "exactly one navigation, to the gate: %zu, first %s",
          g.page.navigations.size(),
          g.page.navigations.empty() ? "-" : g.page.navigations[0].c_str());
    CHECK("G1", a->times == 1 && JsonOK(a->value) && g.page.cleared,
          "the request returns results once the site is cleared: %s",
          a->value.c_str());
    CHECK("G1", g.page.bodyCalls.size() == 2,
          "challenged, then once more on the gate page: %zu runs",
          g.page.bodyCalls.size());
    CHECK("G1", between(a->at, 40, 50),
          "about 45 s: challenge 0.3, solve 3, origin 20, fetch 20: %.1f",
          a->at);
    CHECK("G1", g.page.cur.path == "/forum/tracker.php",
          "the held page is the gate: %s", g.page.cur.path.c_str());
    // The next request finds that page and fetches at once.
    double before = g.sim.t;
    auto b = g.ask("SEARCH");
    CHECK("G1",
          JsonOK(b->value) && NavigatedOnlyTo(g.page, kGate) &&
              between(b->at - before, 19.9, 20.1),
          "the next request makes no navigation: %.1f s", b->at - before);
  }
  {
    // Three rounds of ask, check sheet, ask: one round is enough.
    GatedRig g(true, true);
    int rounds = 0;
    bool results = false;
    while (rounds < 3 && !results) {
      ++rounds;
      auto a = g.ask("SEARCH");
      if (JsonOK(a->value)) {
        results = true;
        break;
      }
      auto sheet = MakeSheet(g, Purpose::Check);
      auto closed = BeginSheet(g, sheet);
      double start = g.sim.t;
      g.sim.run([&] { return closed->times > 0; }, start + 100);
      sheet->stop();
    }
    CHECK("G1", results && rounds == 1,
          "results in the first round, not %d rounds without them", rounds);
  }
}

// G2: signed in, no clearance, the check needs the user.
static void testG2() {
  GatedRig g(true, false);
  // The Turnstile frame navigates during the wait; a web view tells its
  // delegate about main-frame navigations only, so the grace is not lifted.
  g.sim.after(5.5, [&] { g.page.subFrameNavigates(); });
  auto a = g.ask("SEARCH");
  CHECK("G2",
        a->times == 1 && a->value == WC && g.page.challengeCommits.size() == 1,
        "the request ends with the challenge sentinel: %s", a->value.c_str());
  double waited =
      g.page.challengeCommits.empty() ? -1 : a->at - g.page.challengeCommits[0];
  CHECK("G2", between(waited, 14.9, 15.7),
        "15 s after the challenge page committed: %.2f", waited);
  CHECK("G2", NavigatedOnlyTo(g.page, kGate), "one navigation, to the gate");

  // The sheet shows the page the web view holds and loads nothing.
  auto sheet = MakeSheet(g, Purpose::Check);
  auto closed = BeginSheet(g, sheet);
  double opened = g.sim.t;
  g.sim.run([&] { return g.sim.t >= opened + 3; }, opened + 3);
  CHECK("G2",
        closed->times == 0 && NavigatedOnlyTo(g.page, kGate) &&
            g.page.stamps == 1,
        "the sheet keeps the challenge page: %zu navigations, %d stamps",
        g.page.navigations.size(), g.page.stamps);
  // The user solves it: the page reloads itself 20 s later.
  g.page.solve();
  g.sim.run([&] { return closed->times > 0; }, 1000);
  CHECK("G2",
        closed->times == 1 && closed->state == "signed-in" &&
            NavigatedOnlyTo(g.page, kGate),
        "the sheet closes signed in, still without a navigation of its own: "
        "%d %s",
        closed->times, closed->state.c_str());
  // And the next request fetches straight away.
  auto b = g.ask("SEARCH");
  CHECK("G2",
        b->times == 1 && JsonOK(b->value) && NavigatedOnlyTo(g.page, kGate) &&
            g.page.bodyCalls.size() == 2,
        "the next request makes no navigation: %s", b->value.c_str());
}

// G3: a check on a signed-in page that proves nothing.
static void testG3() {
  {
    GatedRig g(true, true);
    auto sheet = MakeSheet(g, Purpose::Check);
    auto closed = BeginSheet(g, sheet);
    g.sim.run([&] { return closed->times > 0; }, 500);
    CHECK("G3", NavigatedOnlyTo(g.page, kGate),
          "the sheet loads the gate, not the page it holds: %zu navigations",
          g.page.navigations.size());
    CHECK("G3",
          closed->times == 1 && closed->state == "signed-in" &&
              closed->at > 20 && g.page.cleared,
          "it closes only after Cloudflare was passed: %d %s at %.1f",
          closed->times, closed->state.c_str(), closed->at);
  }
  {
    // Done at once, on the signed-in page that was held.
    GatedRig g(true, true);
    auto sheet = MakeSheet(g, Purpose::Check);
    auto closed = BeginSheet(g, sheet);
    sheet->done();
    g.sim.run([&] { return closed->times > 0; }, 500);
    CHECK("G3", closed->times == 1 && closed->state == "unknown",
          "Done on a signed-in page that proves nothing is unknown: %d %s",
          closed->times, closed->state.c_str());
  }
  {
    // Done on a settled signed-in page that passed is signed in.
    GatedRig g(true, true, "/forum/tracker.php");
    g.page.cleared = true;
    auto sheet = MakeSheet(g, Purpose::Check);
    auto closed = BeginSheet(g, sheet);
    sheet->done();
    g.sim.run([&] { return closed->times > 0; }, 500);
    CHECK("G3", closed->times == 1 && closed->state == "signed-in",
          "Done on a signed-in page that passed: %s", closed->state.c_str());
  }
  {
    // The close rule itself.
    auto page = [](const char *state, bool passed, bool stale = false) {
      return ParseSheetPage(Std(Serialize(@{
        @"state" : @(state),
        @"marks" : @{@"stale" : @(stale), @"loading" : @NO},
        @"path" : passed ? @"/forum/tracker.php" : @"/forum/index.php",
        @"title" : @"RuTracker",
        @"passed" : @(passed)
      })));
    };
    CHECK("G3",
          SheetNext(Purpose::Check, page("signed-in", false)) ==
              SheetStep::Wait,
          "a check waits on a signed-in page that did not pass");
    CHECK("G3",
          SheetNext(Purpose::Check, page("signed-in", true)) ==
              SheetStep::Close,
          "a check closes on a signed-in page that passed");
    CHECK("G3",
          SheetNext(Purpose::Check, page("signed-out", true)) ==
              SheetStep::Close,
          "a check closes on a signed-out page that passed");
    CHECK("G3",
          SheetClosingState(Purpose::Check, page("signed-in", false)) ==
              "unknown",
          "a check reports signed-in without proof as unknown");
    CHECK("G3",
          SheetClosingState(Purpose::Check, page("signed-out", false)) ==
              "signed-out",
          "and signed-out as it is");
    CHECK("G3",
          SheetClosingState(Purpose::Check, page("signed-in", true)) ==
              "signed-in",
          "and signed-in with proof as signed-in");
    CHECK("G3",
          SheetClosingState(Purpose::SignIn, page("signed-in", false)) ==
              "signed-in",
          "a sign-in needs no proof");
    CHECK("G3",
          SheetClosingState(Purpose::Check, page("signed-in", true, true)) ==
              "unknown",
          "a stamped page reports nothing");
  }
}

// G4: a guest. The gate page is signed out: the request ends there.
static void testG4() {
  {
    GatedRig g(false, true, nullptr); // no page held: the anchor navigates
    auto a = g.ask("SEARCH");
    CHECK("G4", a->times == 1 && a->value == kExpired,
          "searches answer exactly the expired failure: %s", a->value.c_str());
    CHECK("G4", g.page.bodyCalls.empty() && NavigatedOnlyTo(g.page, kGate),
          "and no body runs: %zu runs, %zu navigations",
          g.page.bodyCalls.size(), g.page.navigations.size());
    CHECK("G4", g.page.cur.path == "/forum/login.php",
          "the gate sent the guest to login.php: %s", g.page.cur.path.c_str());
  }
  {
    GatedRig g(false, true, nullptr);
    auto a = g.ask("FILES");
    CHECK("G4",
          a->times == 1 && a->value == kExpired && g.page.bodyCalls.empty(),
          "filesMany answer exactly the expired failure, no body: %s (%zu)",
          a->value.c_str(), g.page.bodyCalls.size());
  }
  {
    // A guest on a held page: the fetch is challenged, the navigation
    // clears, and the page answers expired. No second body run.
    GatedRig g(false, true);
    auto a = g.ask("SEARCH");
    CHECK("G4",
          a->value == kExpired && g.page.bodyCalls.size() == 1 &&
              NavigatedOnlyTo(g.page, kGate),
          "one challenged fetch, one navigation, then the expired failure: "
          "%s, %zu runs",
          a->value.c_str(), g.page.bodyCalls.size());
  }
  {
    // verify answers the state of that page.
    GatedRig g(false, true, nullptr);
    auto a = g.ask("VERIFY", true);
    NSDictionary *state = ParseObject(a->value);
    CHECK("G4",
          a->times == 1 && [state[@"data"][@"connected"] isEqual:@NO] &&
              [state[@"data"][@"state"] isEqual:@"signed-out"] &&
              g.page.bodyCalls.empty(),
          "verify answers connected:false, signed-out: %s", a->value.c_str());
  }
}

// G5: verify.
static void testG5() {
  {
    // No page held: it navigates to the gate and the page is the answer.
    GatedRig g(true, true, nullptr);
    auto a = g.ask("VERIFY", true);
    NSDictionary *state = ParseObject(a->value);
    CHECK("G5",
          a->times == 1 && NavigatedOnlyTo(g.page, kGate) &&
              [state[@"data"][@"connected"] isEqual:@YES] &&
              g.page.bodyCalls.empty(),
          "no page held: one navigation to the gate, answered from it: %s",
          a->value.c_str());
  }
  {
    // A page held and a challenged fetch: one navigation, no second body.
    GatedRig g(true, true);
    auto a = g.ask("VERIFY", true);
    NSDictionary *state = ParseObject(a->value);
    CHECK("G5",
          a->times == 1 && NavigatedOnlyTo(g.page, kGate) &&
              g.page.bodyCalls.size() == 1 &&
              [state[@"data"][@"connected"] isEqual:@YES],
          "challenged: navigates once, answers from that page, runs the body "
          "once: %zu runs, %s",
          g.page.bodyCalls.size(), a->value.c_str());
  }
  {
    // Quiet and challenged: the sentinel, and it never navigates.
    GatedRig g(true, true);
    auto a = g.ask("VERIFY", true, true);
    CHECK("G5",
          a->times == 1 && a->value == WC && g.page.navigations.empty() &&
              g.page.stamps == 0,
          "quiet: the sentinel, no navigation: %s", a->value.c_str());
  }
  {
    // Quiet with nothing held: unknown, and no navigation.
    GatedRig g(true, true, nullptr);
    auto a = g.ask("VERIFY", true, true);
    CHECK("G5", a->value == QuietUnknown() && g.page.navigations.empty(),
          "quiet with no page: unknown, no navigation");
  }
}

// G6: the sign-in sheet is unchanged.
static void testG6() {
  GatedRig g(true, true, nullptr);
  auto sheet = MakeSheet(g, Purpose::SignIn);
  auto closed = BeginSheet(g, sheet);
  g.sim.run([&] { return closed->times > 0; }, 500);
  CHECK("G6",
        g.page.navigations.size() == 1 && g.page.navigations[0] == kSignInURL,
        "it starts at login.php: %zu navigations", g.page.navigations.size());
  CHECK("G6", g.page.challengeCommits.size() == 1, "behind the challenge: %zu",
        g.page.challengeCommits.size());
  CHECK("G6",
        closed->times == 1 && closed->state == "signed-in" &&
            g.page.cur.path == "/forum/index.php",
        "a redirect to a signed-in page at any path closes it: %d %s at %s",
        closed->times, closed->state.c_str(), g.page.cur.path.c_str());
}

// The policy refusing a main-frame address ends the load that was waiting.
static void testRefused() {
  {
    Rig rig;
    rig.page.commitDelay = 20;
    auto a = rig.start("BODY");
    rig.sim.run([&] { return rig.page.navigations.size() == 1; });
    double refusedAt = rig.sim.t;
    rig.page.onRefused();
    CHECK("refused",
          a->times == 1 && a->value == kRedirect && a->at == refusedAt &&
              refusedAt < 20,
          "the redirect is reported as it is, at once: %s at %.1f",
          a->value.c_str(), a->at);
    rig.page.onFail(true); // WebKit's own error 102 follows
    rig.sim.drain();
    CHECK("refused", a->times == 1 && a->value == kRedirect,
          "and neither the error nor the deadline changes it");
  }
  {
    // After a commit too: the page that arrived is not the one we wait for.
    Rig rig;
    rig.page.next = {Doc()};
    rig.page.next[0].challenge = true;
    auto a = rig.start("BODY");
    rig.sim.run([&] { return rig.sim.t >= 4; });
    CHECK("refused", !a->done, "the challenge page is being waited on");
    rig.page.onRefused();
    CHECK("refused", a->times == 1 && a->value == kRedirect,
          "refused after the commit: %s", a->value.c_str());
  }
  {
    // A body is not a load: nothing navigates, nothing is refused for it.
    Rig rig;
    rig.page.hold("held");
    auto a = rig.start("BODY");
    rig.sim.run([&] { return rig.sim.t >= 5; });
    rig.page.onRefused();
    rig.sim.run([&] { return a->done; });
    CHECK("refused", a->times == 1 && JsonOK(a->value),
          "a body in the held page is left alone: %s", a->value.c_str());
  }
  // Which refusals end a load: the main frame and a pop-up, never a
  // supporting frame, and never while the sheet is up.
  CHECK("refused", RefusalEndsLoad(false, true, false), "main frame");
  CHECK("refused", RefusalEndsLoad(true, false, false), "pop-up");
  CHECK("refused", !RefusalEndsLoad(false, false, false), "sub-frame");
  CHECK("refused", !RefusalEndsLoad(false, true, true), "sheet, main frame");
  CHECK("refused", !RefusalEndsLoad(true, false, true), "sheet, pop-up");
}

int main() {
  @autoreleasepool {
    testN1();
    testSentinels();
    testN3();
    testN4();
    testN5();
    testN6();
    testN7();
    testN8();
    testBatches();
    testN9();
    testSheet();
    testLifetime();
    testNavigationFailsBodies();
    testUnanswered();
    testRecoveryURL();
    testG1();
    testG2();
    testG3();
    testG4();
    testG5();
    testG6();
    testRefused();
  }
  if (failures) {
    std::fprintf(stderr, "%d of %d checks failed\n", failures, checks);
    return 1;
  }
  std::printf("PASS: %d site-wait checks (N1, N3-N9, batches, sheet, lifetime, "
              "bodies, unanswered, recovery, G1-G6, refused)\n",
              checks);
  return 0;
}
