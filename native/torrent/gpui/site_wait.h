#pragma once

#include "site_scripts.h"

#include <cstdint>
#include <string>
#include <string_view>
#include <utility>

namespace singz::site {

inline constexpr std::string_view gatePath = "/forum/tracker.php";
inline constexpr std::string_view loginPath = "/forum/login.php";
inline constexpr unsigned browserStartupMs = 45000;
inline constexpr double gateBudget = 75;

inline constexpr double challengeGrace = 15;
inline constexpr double bodyBudget = 100;
inline constexpr double gateEvalBudget = 10;
inline constexpr double pageEvalBudget = 3;
inline constexpr double gatePoll = 0.4;
inline constexpr double sheetPoll = 0.5;
inline constexpr double sheetIdle = 5 * 60;
inline constexpr double sheetBudget = 30 * 60;

enum class SiteMode { Request, SignIn, Check };
enum class CheckStartup { KeepHeld, LoadGate };
enum class SiteStep { None, Held, ReadCheck, Stamp, Gate, Sheet, Body, NavigateGate, NavigateLogin, Finish };
enum class SiteAnswer { Script, Challenge, Unreachable, Connected, SignedOut, CheckNotFinished };

struct PageState {
  bool signedIn = false;
  bool challenge = false;
  bool stale = false;
  bool loading = false;
  bool passed = false;
};

struct Evaluation {
  std::string text;
  PageState page{};
  bool gateUsable = false;
};

struct Step {
  SiteStep kind = SiteStep::None;
  uint64_t token = 0;
  SiteAnswer answer = SiteAnswer::Script;
  std::string text{}; // Navigation path or final script reply.
};

// Driven on the browser thread, with seconds from a monotonic clock. The
// adapter polls, reports main-frame events, and echoes tokens for evaluations.
// A navigation or deadline invalidates the old document's in-flight callback.
class SiteWait {
 public:
  explicit SiteWait(std::string_view recoveryPath = gatePath, CheckStartup check = CheckStartup::KeepHeld)
      : recoveryPath_(recoveryPath), checkStartup_(check) {}

  void begin(SiteMode mode, double now) {
    reset();
    mode_ = mode;
    sheetIdle_ = now + sheetIdle;
    sheetEnd_ = now + sheetBudget;
    enter(mode == SiteMode::Request ? SiteStep::Held :
          mode == SiteMode::Check && checkStartup_ == CheckStartup::KeepHeld ? SiteStep::ReadCheck : SiteStep::Stamp,
          now);
  }

  void reset() {
    const auto token = token_;
    *this = SiteWait(recoveryPath_, checkStartup_);
    token_ = token;
  }

  bool loadingGate() const { return phase_ == SiteStep::Gate; }
  bool accepts(uint64_t token) const { return evaluating_ && token == token_; }

  void started() {
    if (phase_ != SiteStep::Gate && phase_ != SiteStep::Sheet)
      return;
    committed_ = false;
    evaluating_ = false;
    ++token_;
    if (challengeSince_ >= 0)
      continued_ = true;
  }

  void committed(double now, bool pageAvailable = true) {
    expire(now);
    if (phase_ != SiteStep::Gate && phase_ != SiteStep::Sheet)
      return;
    committed_ = true;
    if (phase_ == SiteStep::Sheet && pageAvailable)
      sheetHasPage_ = true;
    nextPoll_ = now;
    sheetIdle_ = now + sheetIdle;
  }

  void failed() {
    if ((loadingGate() && !committed_) || (phase_ == SiteStep::Sheet && !sheetHasPage_))
      finish(SiteAnswer::Unreachable);
  }

  void closeSheet() {
    if (mode_ != SiteMode::Request)
      finish(mode_ == SiteMode::Check ? SiteAnswer::CheckNotFinished : SiteAnswer::SignedOut);
  }

  Step poll(double now) {
    expire(now);
    if (phase_ == SiteStep::None)
      return {};
    if (phase_ == SiteStep::Finish) {
      phase_ = SiteStep::None;
      return std::exchange(result_, {});
    }
    if (phase_ == SiteStep::NavigateGate || phase_ == SiteStep::NavigateLogin) {
      const auto step = phase_;
      enter(mode_ == SiteMode::Request ? SiteStep::Gate : SiteStep::Sheet, now);
      loadEnd_ = now + gateBudget;
      committed_ = false;
      return {step, 0, SiteAnswer::Script, std::string(step == SiteStep::NavigateGate ? recoveryPath_ : loginPath)};
    }
    if (phase_ == SiteStep::Gate && lastChallenge_ && !continued_ &&
        now >= challengeSince_ + challengeGrace) {
      finish(SiteAnswer::Challenge);
      return poll(now);
    }
    if (evaluating_) {
      if (now < evalEnd_)
        return {};
      evaluated(token_, {}, now);
      return poll(now);
    }
    if ((phase_ == SiteStep::Gate || phase_ == SiteStep::Sheet) &&
        (!committed_ || now < nextPoll_))
      return {};
    evaluating_ = true;
    evalEnd_ = now + (phase_ == SiteStep::Body ? bodyBudget :
                      phase_ == SiteStep::Gate ? gateEvalBudget : pageEvalBudget);
    return {phase_, ++token_};
  }

  void evaluated(uint64_t token, Evaluation value, double now) {
    expire(now);
    if (!accepts(token))
      return;
    if (now >= evalEnd_)
      value = {};
    evaluating_ = false;
    switch (phase_) {
      case SiteStep::Held:
        enter(value.text == "ok" ? SiteStep::Body : SiteStep::Stamp, now);
        break;
      case SiteStep::ReadCheck:
        if (value.page.challenge && !value.page.stale) {
          enter(SiteStep::Sheet, now);
          committed(now);
        } else {
          enter(SiteStep::Stamp, now);
        }
        break;
      case SiteStep::Stamp:
        navigated_ = true;
        enter(mode_ == SiteMode::SignIn ? SiteStep::NavigateLogin : SiteStep::NavigateGate, now);
        break;
      case SiteStep::Gate:
        if (value.gateUsable)
          enter(SiteStep::Body, now);
        else if (!value.text.empty() && value.text != sz_wait_loading &&
                 value.text != sz_wait_challenge)
          finish(SiteAnswer::Script, std::move(value.text));
        else if (!value.text.empty()) {
          lastChallenge_ = value.text == sz_wait_challenge;
          if (lastChallenge_ && challengeSince_ < 0)
            challengeSince_ = now;
        }
        nextPoll_ = now + gatePoll;
        break;
      case SiteStep::Sheet:
        if (value.page.challenge && !value.page.stale)
          sheetHasPage_ = true;
        if (!value.page.loading && !value.page.stale &&
            (mode_ == SiteMode::Check ? value.page.passed : value.page.signedIn))
          finish(value.page.signedIn ? SiteAnswer::Connected : SiteAnswer::SignedOut);
        nextPoll_ = now + sheetPoll;
        break;
      case SiteStep::Body: {
        const bool challenge = value.text == sz_wait_challenge;
        const bool unreachable = value.text.empty() || value.text == sz_wait_loading ||
                                 value.text == sz_unreachable_result;
        if ((challenge || unreachable) && !navigated_)
          enter(SiteStep::Stamp, now);
        else if (challenge)
          finish(SiteAnswer::Challenge);
        else if (unreachable)
          finish(SiteAnswer::Unreachable);
        else
          finish(SiteAnswer::Script, std::move(value.text));
        break;
      }
      default:
        break;
    }
  }

 private:
  void expire(double now) {
    if (phase_ == SiteStep::None || phase_ == SiteStep::Finish)
      return;
    if (mode_ != SiteMode::Request && (now >= sheetIdle_ || now >= sheetEnd_))
      closeSheet();
    else if (phase_ == SiteStep::Gate && now >= loadEnd_)
      finish(lastChallenge_ ? SiteAnswer::Challenge : SiteAnswer::Unreachable);
  }

  void enter(SiteStep step, double now) {
    phase_ = step;
    nextPoll_ = now;
  }

  void finish(SiteAnswer answer, std::string text = {}) {
    evaluating_ = false;
    phase_ = SiteStep::Finish;
    result_ = {SiteStep::Finish, 0, answer, std::move(text)};
  }

  std::string_view recoveryPath_;
  CheckStartup checkStartup_;
  SiteMode mode_ = SiteMode::Request;
  SiteStep phase_ = SiteStep::None;
  Step result_{};
  uint64_t token_ = 0;
  bool evaluating_ = false;
  bool committed_ = false;
  bool sheetHasPage_ = false;
  bool continued_ = false;
  bool lastChallenge_ = false;
  bool navigated_ = false;
  double nextPoll_ = 0;
  double evalEnd_ = 0;
  double loadEnd_ = 0;
  double challengeSince_ = -1;
  double sheetIdle_ = 0;
  double sheetEnd_ = 0;
};

inline const char *evaluationScript(SiteStep step, bool metadata) {
  switch (step) {
    case SiteStep::Held: return sz_held_script;
    case SiteStep::ReadCheck:
    case SiteStep::Sheet: return sz_page_script;
    case SiteStep::Gate: return sz_gate_script;
    case SiteStep::Stamp: return "window.__szStale=1;return '';";
    case SiteStep::Body: return metadata ? sz_files_script : sz_searches_script;
    default: return "";
  }
}

struct SiteFailure {
  const char *code;
  const char *message;
};

inline constexpr SiteFailure challengeNeeded{"challenge", sz_challenge_message};
inline constexpr SiteFailure unreachable{"load-failed", sz_unreachable_message};
inline constexpr SiteFailure checkNotFinished{"check-not-finished", "The check was not finished"};

inline SiteFailure scriptFailure(std::string_view message, bool metadata) {
  if (message == sz_expired_message)
    return {"login-required", sz_expired_message};
  if (message == sz_redirected_message)
    return {"blocked-origin", sz_redirected_message};
  if (message == sz_unreachable_message)
    return unreachable;
  if (message == sz_page_for_torrent_message)
    return {"unfamiliar-page", sz_page_for_torrent_message};
  if (message == "Unexpected search attachment")
    return {"blocked-response", "The site response was blocked"};
  if (metadata)
    return {"metadata-failed", "The site did not return valid torrent metadata"};
  return {"search-failed", "The site returned an unfamiliar search page"};
}
} // namespace singz::site
