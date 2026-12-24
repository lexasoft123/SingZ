#include "../site_wait.h"

#include <cstdlib>
#include <iostream>

using namespace singz::site;

namespace {
void expect(bool condition, const char *description) {
  if (!condition) {
    std::cerr << "FAIL " << description << '\n';
    std::exit(1);
  }
}

struct Fake {
  explicit Fake(std::string_view recovery = gatePath) : wait(recovery) {}

  SiteWait wait;
  double time = 0;
  bool held = true;
  bool cleared = false;
  bool solves = true;
  bool guest = false;
  bool forceFetchChallenge = false;
  bool outage = false;
  double reloadAt = -1;
  double clearAt = -1;
  int navigations = 0;
  int bodies = 0;
  int polls = 0;
  bool challenge = false;

  Step run() {
    wait.begin(SiteMode::Request, time);
    for (int tick = 0; tick < 800; ++tick) {
      time = tick / 10.0;
      if (reloadAt >= 0 && time >= reloadAt) {
        wait.started();
        reloadAt = -1;
      }
      if (clearAt >= 0 && time >= clearAt) {
        cleared = true;
        challenge = false;
        wait.committed(time);
        clearAt = -1;
      }
      switch (auto step = wait.poll(time); step.kind) {
        case SiteStep::Held:
          wait.evaluated(step.token, {held ? "ok" : "no"}, time);
          break;
        case SiteStep::Stamp:
          wait.evaluated(step.token, {}, time);
          break;
        case SiteStep::NavigateGate:
          ++navigations;
          wait.started();
          challenge = step.text == "/forum/tracker.php" && !cleared;
          if (challenge && solves) {
            reloadAt = time + 3;
            clearAt = time + 23;
          }
          wait.committed(time);
          break;
        case SiteStep::Gate:
          ++polls;
          if (challenge)
            wait.evaluated(step.token, {sz_wait_challenge}, time);
          else if (guest)
            wait.evaluated(step.token, {"expired"}, time);
          else
            wait.evaluated(step.token, {"anchor", {}, true}, time);
          break;
        case SiteStep::Body:
          ++bodies;
          wait.evaluated(step.token,
                         {outage ? sz_unreachable_result :
                          cleared && !forceFetchChallenge ? "results" : sz_wait_challenge}, time);
          break;
        case SiteStep::Finish: return step;
        default: break;
      }
    }
    expect(false, "virtual request never finished");
    return {};
  }
};

Step expectStep(SiteWait &wait, double time, SiteStep expected) {
  const auto step = wait.poll(time);
  expect(step.kind == expected, "driver action");
  return step;
}

void navigationBounds() {
  SiteWait wait;
  wait.begin(SiteMode::Request, 0);
  wait.evaluated(expectStep(wait, 0, SiteStep::Held).token, {}, 0);
  const auto stamp = expectStep(wait, 0, SiteStep::Stamp);
  expectStep(wait, 2.9, SiteStep::None);
  expectStep(wait, 3, SiteStep::NavigateGate);
  wait.evaluated(stamp.token, {"old document"}, 3);
  expectStep(wait, 4, SiteStep::None);
  wait.committed(5);
  const auto stale = expectStep(wait, 5, SiteStep::Gate);
  wait.started();
  wait.evaluated(stale.token, {"old document"}, 5.1);
  wait.committed(6);
  wait.evaluated(expectStep(wait, 6, SiteStep::Gate).token, {sz_wait_loading}, 6);
  expectStep(wait, 6.1, SiteStep::None);
  const auto late = expectStep(wait, 77.9, SiteStep::Gate);
  wait.evaluated(late.token, {"anchor", {}, true}, 78);
  expect(expectStep(wait, 78, SiteStep::Finish).answer == SiteAnswer::Unreachable,
         "loading sentinel and hung evaluation respect the hard deadline");
}

void checkSheet() {
  SiteWait wait;
  wait.begin(SiteMode::Check, 0);
  wait.evaluated(expectStep(wait, 0, SiteStep::ReadCheck).token, {"", {false, true}}, 0);
  wait.evaluated(expectStep(wait, 0, SiteStep::Sheet).token, {"", {true}}, 0);
  expectStep(wait, 0.1, SiteStep::None);
  wait.started();
  wait.committed(299);
  wait.evaluated(expectStep(wait, 299, SiteStep::Sheet).token, {"", {false, false, false, false, true}}, 299);
  expect(expectStep(wait, 299, SiteStep::Finish).answer == SiteAnswer::SignedOut,
         "only a settled gated document completes a check, even for a guest");

  wait.begin(SiteMode::Check, 0);
  wait.evaluated(expectStep(wait, 0, SiteStep::ReadCheck).token, {"", {true}}, 0);
  wait.evaluated(expectStep(wait, 0, SiteStep::Stamp).token, {}, 0);
  expectStep(wait, 0, SiteStep::NavigateGate);
  wait.committed(2);
  wait.closeSheet();
  expect(expectStep(wait, 3, SiteStep::Finish).answer == SiteAnswer::CheckNotFinished,
         "close unfinished does not run a body");

  wait.begin(SiteMode::Check, 0);
  wait.evaluated(expectStep(wait, 0, SiteStep::ReadCheck).token, {"", {false, true}}, 0);
  wait.started();
  wait.committed(250);
  expectStep(wait, 549, SiteStep::Sheet);
  expect(expectStep(wait, 550, SiteStep::Finish).answer == SiteAnswer::CheckNotFinished, "per-page idle");

  wait.begin(SiteMode::SignIn, 0);
  wait.evaluated(expectStep(wait, 0, SiteStep::Stamp).token, {}, 0);
  expectStep(wait, 0, SiteStep::NavigateLogin);
  for (int time = 200; time < 1800; time += 200) {
    wait.started();
    wait.committed(time);
    wait.evaluated(expectStep(wait, time, SiteStep::Sheet).token, {}, time);
  }
  wait.started();
  wait.committed(1799);
  const auto late = expectStep(wait, 1799, SiteStep::Sheet);
  wait.evaluated(late.token, {"", {true}}, 1800);
  expect(expectStep(wait, 1800, SiteStep::Finish).answer == SiteAnswer::SignedOut, "sheet ceiling");

  SiteWait fresh(gatePath, CheckStartup::LoadGate);
  fresh.begin(SiteMode::Check, 0);
  fresh.evaluated(expectStep(fresh, 0, SiteStep::Stamp).token, {}, 0);
  expect(expectStep(fresh, 0, SiteStep::NavigateGate).text == gatePath,
         "a fresh check skips reading the held page and loads the gate");
}

void failedSheetNavigation(SiteMode mode) {
  SiteWait wait(gatePath, CheckStartup::LoadGate);
  const auto navigate = mode == SiteMode::SignIn ? SiteStep::NavigateLogin : SiteStep::NavigateGate;
  const auto launch = [&] {
    wait.begin(mode, 0);
    wait.evaluated(expectStep(wait, 0, SiteStep::Stamp).token, {}, 0);
    expectStep(wait, 0, navigate);
    wait.started();
  };
  launch();
  wait.failed();
  expect(expectStep(wait, 1, SiteStep::Finish).answer == SiteAnswer::Unreachable,
         "a first navigation that never commits is unreachable");

  launch();
  wait.committed(1, false);
  wait.failed();
  expect(expectStep(wait, 2, SiteStep::Finish).answer == SiteAnswer::Unreachable,
         "a browser error document does not count as showing the first sheet page");

  launch();
  wait.committed(1);
  wait.started();
  wait.failed();
  expect(wait.poll(2).kind == SiteStep::None,
         "a failed replacement keeps a sheet open after it has shown a page");
  wait.started();
  wait.committed(3);
  wait.evaluated(expectStep(wait, 3, SiteStep::Sheet).token, {"", {true, false, false, false, true}}, 3);
  expect(expectStep(wait, 3, SiteStep::Finish).answer == SiteAnswer::Connected,
         "a shown sheet survives a failed replacement navigation and can still complete");

  launch();
  wait.committed(1);
  wait.started();
  wait.failed();
  const auto unfinished = mode == SiteMode::Check ? SiteAnswer::CheckNotFinished : SiteAnswer::SignedOut;
  expect(expectStep(wait, 301, SiteStep::Finish).answer == unfinished,
         "a failed replacement navigation does not extend the sheet idle limit");
}
} // namespace

int main() {
  Fake held;
  held.cleared = true;
  expect(held.run().text == "results" && held.navigations == 0, "reuse the held page");

  Fake autoCheck;
  expect(autoCheck.run().text == "results" && autoCheck.navigations == 1 && autoCheck.bodies == 2 &&
         autoCheck.time >= 23 && autoCheck.polls > 2, "poll from commit through a slow challenge reload");

  Fake indexLoop("/forum/index.php");
  const auto indexAnswer = indexLoop.run();
  expect(indexAnswer.answer == SiteAnswer::Challenge && indexLoop.navigations == 1 && indexLoop.bodies == 2,
         "index-loop control never reaches results");

  Fake manual;
  manual.solves = false;
  expect(manual.run().answer == SiteAnswer::Challenge && manual.time >= 15 && manual.time < 16 &&
         manual.bodies == 1, "an unanswered check gets fifteen seconds of grace");

  Fake guest;
  guest.held = false;
  guest.guest = true;
  expect(guest.run().text == "expired" && guest.navigations == 1 && guest.bodies == 0,
         "a signed-out gate ends the request before a body");

  Fake retry;
  retry.cleared = true;
  retry.forceFetchChallenge = true;
  expect(retry.run().answer == SiteAnswer::Challenge && retry.navigations == 1 && retry.bodies == 2,
         "a challenged retry does not navigate again");
  retry.held = false;
  retry.time = 0;
  retry.navigations = retry.bodies = 0;
  expect(retry.run().answer == SiteAnswer::Challenge && retry.navigations == 1 && retry.bodies == 1,
         "a cold request already spent its navigation");

  Fake outage;
  outage.cleared = true;
  outage.outage = true;
  expect(outage.run().answer == SiteAnswer::Unreachable && outage.navigations == 1 && outage.bodies == 2,
         "an unreachable fetch can recover once and a failed retry stays unreachable");

  Fake expired;
  expired.cleared = true;
  expired.outage = true;
  expired.guest = true;
  expect(expired.run().text == "expired" && expired.navigations == 1 && expired.bodies == 1,
         "a signed-out gate classifies an opaque fetch failure");

  navigationBounds();
  checkSheet();
  failedSheetNavigation(SiteMode::SignIn);
  failedSheetNavigation(SiteMode::Check);
  std::cout << "GPUI site wait passed, including index-loop control\n";
}
