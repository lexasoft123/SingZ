#!/usr/bin/env bash
# iOS site browser: decisions and drivers of `load` and `ask` (SiteWait.h) run
# against a fake page and a virtual clock, plus the navigation allowlist. The
# pod compiles with ARC, so this does too.
#
#   test-torrent-site-wait.sh              run N1-N9 and the navigation cases
#   test-torrent-site-wait.sh --controls   also break SiteWait.h / NavigationPolicy.h
#                                          on purpose; each break must make the
#                                          named test fail
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
src="$repo/mobile/ios/SingzTorrent"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
flags=(-std=c++17 -fobjc-arc -Wall -Wextra -Wno-unused-parameter
  -Wshorten-64-to-32 -fsanitize=address,undefined -fno-sanitize-recover=undefined
  -framework Foundation)

build_and_run() { # <source dir> <label>
  clang++ "${flags[@]}" "$1/SiteWaitTests.mm" -o "$work/$2"
  "$work/$2"
}

clang++ "${flags[@]}" "$src/NavigationPolicyTests.mm" -o "$work/navigation-test"
"$work/navigation-test"
build_and_run "$src" site-wait-test

[ "${1:-}" = "--controls" ] || exit 0

# A control copies the headers, applies replacements that must each match
# exactly once, and requires the build to run and print a FAIL line that
# matches the expected pattern (the decision record's test name).
# Anything else (the pattern moved, the build broke, the tests passed) fails.
control() { # <label> <expected FAIL pattern> <header> <old> <new> [<old> <new>]...
  local label=$1 expect=$2 header=$3
  shift 3
  local dir="$work/control-$label"
  mkdir -p "$dir"
  # The tests include their headers by relative name, so the copy is whole.
  cp "$src/SiteWait.h" "$src/NavigationPolicy.h" "$src/rutracker_scripts.h" \
    "$src/SiteWaitTests.mm" "$src/NavigationPolicyTests.mm" "$dir/"
  while [ "$#" -ge 2 ]; do
    OLD="$1" NEW="$2" perl -0777 -i -pe '
      my ($o, $n) = ($ENV{OLD}, $ENV{NEW});
      my $count = () = $_ =~ /\Q$o\E/g;
      die "control pattern matched $count times\n" unless $count == 1;
      s/\Q$o\E/$n/;' "$dir/$header"
    shift 2
  done
  local out status=0
  if [ "$header" = NavigationPolicy.h ]; then
    clang++ "${flags[@]}" "$dir/NavigationPolicyTests.mm" -o "$dir/t" 2>"$dir/log" || {
      echo "control $label: did not build"; cat "$dir/log"; exit 1; }
    out=$("$dir/t" 2>&1) || status=$?
  else
    clang++ "${flags[@]}" "$dir/SiteWaitTests.mm" -o "$dir/t" 2>"$dir/log" || {
      echo "control $label: did not build"; cat "$dir/log"; exit 1; }
    out=$("$dir/t" 2>&1) || status=$?
  fi
  if [ "$status" -eq 0 ] || ! grep -qE "$expect" <<<"$out"; then
    echo "control $label: expected /$expect/, got:"; echo "$out" | head -5; exit 1
  fi
  echo "control $label: red as intended ($(grep -m1 -E "$expect" <<<"$out" | cut -c1-120))"
}

# N1: a decision that finishes on the first evaluation, sentinel or not.
control finish-on-first 'FAIL N1 .*polls' SiteWait.h \
  'if (!result.empty() && !IsWait(result))
    return {true, result};' \
  'if (!result.empty())
    return {true, result};'
# N5: a flat 15 s grace gives up during the 20 s reload of a solved challenge.
control flat-grace 'FAIL N5 .*run.value == kSignedIn' SiteWait.h \
  'navigationStartedSince < 0 && now - challengeSince >= kChallengeGrace' \
  'now - challengeSince >= kChallengeGrace'
# N3: evaluation only when a load finishes, never from the commit.
control evaluate-at-finish 'FAIL N3 .*run.value == kSignedIn' SiteWait.h \
  '    committed_ = true;
    tick();' \
  '    committed_ = true;'
# N4: no stamp on the page being left.
control no-stamp 'FAIL N4 .*read the old page' SiteWait.h \
  '      if (!self->life_->alive || *left || self->finished_)
        return;
      *left = true;
      self->page_.navigate(url);
    };
    page_.stamp(go);
    host_.after(kStampBudget, go);' \
  '      if (!self->life_->alive || *left || self->finished_)
        return;
      *left = true;
      self->page_.navigate(url);
    };
    go();'
# N4: polling before the commit as well, and no stamp: the previous page.
control read-previous-page 'FAIL N4 .*(second load returned|evaluations of the old page)' SiteWait.h \
  '      if (!self->life_->alive || *left || self->finished_)
        return;
      *left = true;
      self->page_.navigate(url);
    };
    page_.stamp(go);
    host_.after(kStampBudget, go);
  }' \
  '      if (!self->life_->alive || *left || self->finished_)
        return;
      *left = true;
      self->page_.navigate(url);
    };
    go();
    committed_ = true;
    tick();
  }'
# N5: a challenge nobody answers is the answer at once.
control challenge-is-answer 'FAIL N5 .*run.value == kSignedIn' SiteWait.h \
  'if (!result.empty() && !IsWait(result))
    return {true, result};' \
  'if (!result.empty() && result != cfg.waitChallenge && !IsWait(result))
    return {true, result};
  if (result == cfg.waitChallenge)
    return {true, result};'
# N6: every request loads index.php first, as metadata did.
control always-navigate 'FAIL N6 .*navigations on a held page' SiteWait.h \
  '      if (ok && value == "ok")
        runBody(st);' \
  '      if (false)
        runBody(st);'
# N7: no fallback for a challenged fetch.
control no-fallback 'FAIL N7 .*answer->value == kBodyOK' SiteWait.h \
  'if (value == cfg_.waitChallenge && !st->navigated &&' \
  'if (false && value == cfg_.waitChallenge && !st->navigated &&'
# N7: endless retry.
control endless-retry 'FAIL N7 .*answer->value == WC' SiteWait.h \
  'if (value == cfg_.waitChallenge && !st->navigated &&
              !st->request.quiet) {' \
  'if (value == cfg_.waitChallenge && !st->request.quiet) {
            if (load_) {
              settle(st, cfg_.busy);
              return;
            }'
# N8: a quiet verify takes the navigation slot.
control quiet-navigates 'FAIL N8 .*QuietUnknown' SiteWait.h \
  '      else if (st->request.quiet)
        settle(st, QuietUnknown());
      else
        navigate(st);' \
  '      else
        navigate(st);'
# N8: the sign-in sheet owns the web view, yet a request navigates under it.
control navigate-under-sheet 'FAIL N8 .*under the open sheet' SiteWait.h \
  'if (load_ || sheetOpen_) {' \
  'if (load_) {'
# N9: the first torrent that fails to parse ends the whole list.
control one-bad-fails-all 'FAIL N9 .*one entry per release' SiteWait.h \
  '[out addObject:@{@"release" : topic, @"ok" : @NO, @"error" : why}];' \
  'return @[ @{@"release" : topic, @"ok" : @NO, @"error" : why} ];'
# Batches: a batch carries only its first item, the rest would need more calls.
control split-batch 'FAIL N-batch .*ten releases' SiteWait.h \
  'plan.op = single ? Op::Files : Op::FilesMany;
      args(@"topics", topics);' \
  'plan.op = single ? Op::Files : Op::FilesMany;
      args(@"topics", @[ topics.firstObject ]);'
# N2: a top-level blob: is allowed.
control top-level-blob 'FAIL: blob:https://challenges.cloudflare.com/3f2c9a64$' NavigationPolicy.h \
  '  if (mainFrame)
    return NO;
  if (https &&' \
  '  if (SZTorrentBlobFrameAllowed(url))
    return YES;
  if (mainFrame)
    return NO;
  if (https &&'
# Teardown: closing the site answers nobody, as the destructor used to behave.
control close-forgets-requests 'FAIL lifetime .*the probe.s request is answered at once' SiteWait.h \
  '      settle(st, cfg_.closed);
    }
    life_->alive = false;' \
  '    }
    life_->alive = false;'
# Teardown: a load that holds itself through its own completion is never freed.
control load-owns-itself 'FAIL lifetime .*the load does not outlive the site' SiteWait.h \
  '    const Load *self = load.get();
    load->start(cfg_.recoveryURL, st->request.verify ? cfg_.anchor : cfg_.gate,
                [this, life, st, self](const std::string &result) {
                  if (!life->alive)
                    return;
                  if (load_.get() == self)' \
  '    load->start(cfg_.recoveryURL, st->request.verify ? cfg_.anchor : cfg_.gate,
                [this, life, st, load](const std::string &result) {
                  if (!life->alive)
                    return;
                  if (load_ == load)'
# Bodies: a navigation starting leaves the old document'"'"'s bodies running.
control bodies-survive-navigation 'FAIL bodies .*both fail as unreachable' SiteWait.h \
  '      failBodies();' \
  '      (void)0;'
# Unanswered: a poll of a load whose answer never comes holds the load for ever.
control load-poll-unbounded 'FAIL unanswered .*the lost poll is replaced' SiteWait.h \
  'script_, kEvalBudget,' \
  'script_, 1e9,'
# Unanswered: the held-page question without a guard.
control held-unbounded 'FAIL unanswered .*no answer to the probe means no page is held' SiteWait.h \
  'cfg_.held, kHeldBudget,' \
  'cfg_.held, 1e9,'
# Unanswered: the check sheet'"'"'s first read without a guard never reaches index.php.
control sheet-read-unbounded 'FAIL unanswered .*the check falls back to the gate' SiteWait.h \
  'cfg_.pageScript, kSheetReadBudget,' \
  'cfg_.pageScript, 1e9,'
# Unanswered: one lost sheet poll ends the polling.
control sheet-poll-unbounded 'FAIL unanswered .*closed->state == "signed-in" .*the lost poll is replaced' SiteWait.h \
  'cfg_.pageScript, kSheetPollBudget,' \
  'cfg_.pageScript, 1e9,'
# Unanswered: Done waits for a page that does not answer.
control done-unbounded 'FAIL unanswered .*Done gives up after 2 s' SiteWait.h \
  'cfg_.pageScript, kDoneBudget,' \
  'cfg_.pageScript, 1e9,'
# Refused: the redirect is reported as no network, as before.
control redirect-is-unreachable 'FAIL refused .*the redirect is reported as it is' SiteWait.h \
  'finish(cfg_.redirected);' \
  'finish(cfg_.unreachable);'
# Refused: the site never tells the load.
control refusal-ignored 'FAIL refused .*the redirect is reported as it is' SiteWait.h \
  '      load->refused();' \
  '      (void)load;'
# Refused: a supporting frame ends the load too.
control subframe-ends-load 'FAIL refused .*sub-frame' SiteWait.h \
  'return !sheetOpen && (popup || mainFrame);' \
  'return !sheetOpen;'
# Refused: the sheet is ended as a load would be.
control sheet-ends-load 'FAIL refused .*sheet, main frame' SiteWait.h \
  'return !sheetOpen && (popup || mainFrame);' \
  'return popup || mainFrame;'
# Recovery: the anchor names the address itself.
control anchor-hard-coded 'FAIL recovery .*the anchor' SiteWait.h \
  'load->start(cfg_.recoveryURL, st->request.verify' \
  'load->start(kRecoveryURL, st->request.verify'
# Recovery: the check sheet'"'"'s fallback names the address itself.
control sheet-fallback-hard-coded 'FAIL recovery .*the check sheet.s fallback' SiteWait.h \
  'self->leave(self->cfg_.recoveryURL);' \
  'self->leave(kRecoveryURL);'
# Path-scoped Cloudflare (decision record 6.5). Named control `index-loop`: the
# recovery address is index.php again, the page Cloudflare never gates. Every
# round ends in the challenge sentinel and the sheet never sees a challenge.
control index-loop 'FAIL G1 .*exactly one navigation, to the gate' SiteWait.h \
  '"https://rutracker.org/forum/tracker.php";' \
  '"https://rutracker.org/forum/index.php";'
# G4: every request navigates with the anchor script: a signed-out page runs
# the body.
control anchor-for-all 'FAIL G4 .*and no body runs' SiteWait.h \
  'st->request.verify ? cfg_.anchor : cfg_.gate,' \
  'cfg_.anchor,'
# G4: verify navigates with the gate script and gets the failure, not the state.
control verify-uses-gate 'FAIL G4 .*verify answers connected:false' SiteWait.h \
  'st->request.verify ? cfg_.anchor : cfg_.gate,' \
  'cfg_.gate,'
# G3: a check closes on any settled page, whatever its path.
control check-closes-without-proof 'FAIL G3 .*waits on a signed-in page that did not pass' SiteWait.h \
  '  return page.passed ? SheetStep::Close : SheetStep::Wait;' \
  '  return page.state == "signed-in" || page.state == "signed-out"
             ? SheetStep::Close
             : SheetStep::Wait;'
# G3: Done reports signed-in for a page that proves nothing.
control done-reports-signed-in 'FAIL G3 .*Done on a signed-in page that proves nothing' SiteWait.h \
  '  if (purpose == Purpose::Check && page.state == "signed-in" && !page.passed)
    return "unknown";' \
  ''
# G6: the sign-in sheet needs the proof too, so a redirect to index.php never
# closes it.
control passed-on-sign-in 'FAIL G6 .*a redirect to a signed-in page at any path' SiteWait.h \
  '    return page.state == "signed-in" ? SheetStep::Close : SheetStep::Wait;
  return page.passed' \
  '    return page.state == "signed-in" && page.passed ? SheetStep::Close
                                                    : SheetStep::Wait;
  return page.passed'
# G2: a check reloads the challenge page it holds instead of keeping it.
control sheet-reloads-challenge 'FAIL G2 .*the sheet keeps the challenge page' SiteWait.h \
  'current.state == "challenge"' \
  'current.state == "never"'
echo "all controls red as intended"
