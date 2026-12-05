#!/usr/bin/env bash
#
# One command for a Developer ID SIGNED + NOTARIZED local macOS build — the
# kind that is handed to a person. Never ad-hoc: every input it needs is
# checked before the build starts, and it refuses to fall back.
#
#   npm run dist:mac:signed                    # host architecture
#   npm run dist:mac:signed -- --mac --arm64   # same flags as `npm run dist`
#   npm run dist:mac:signed -- --mac --universal
#
# It wraps itself in scripts/with-apple-secrets.sh (SOPS store -> environment),
# so there is nothing to export first. Then it does what build.yml's "macOS
# signing + notarization secrets" step does for CI, locally:
#
#   1. imports the Developer ID .p12 into a THROWAWAY keychain it creates, puts
#      that keychain on the user search list, and finds the identity in it;
#   2. runs `npm run dist` with CSC_KEYCHAIN/CSC_NAME and the APPLE_API_*
#      notarization variables;
#   3. verifies every app it produced the way a downloader's Gatekeeper sees
#      it (codesign, stapler, spctl), and exits non-zero if any check fails;
#   4. ALWAYS — success, failure or Ctrl-C — restores the keychain search list
#      and deletes the throwaway keychain.
#
# Why a private keychain: the login keychain here may hold only Apple
# Distribution/Development identities, and electron-builder's auto-discovery
# then picks one and dies with errSecInternalComponent. And why the keychain
# is built by hand rather than by CSC_LINK: CSC_LINK/CSC_KEY_PASSWORD are
# never set, because electron-builder 26.15.3 hands the .p12 password to
# `security set-key-partition-list -k` (which wants the KEYCHAIN password) and
# echoes it into the log — see docs/MACOS-SIGNING.md.
#
# The .p12 is .keys/singz-mac-sign.p12 in this checkout, else the one beside
# the main checkout's git common dir (same rule as the SOPS store); set
# SINGZ_MAC_P12 to use another file. The .p12 export password is the store's
# mac_p12_password, exported by with-apple-secrets.sh as SINGZ_MAC_P12_PASSWORD.
#
# Nothing is printed that could carry a secret. (`security import` has no way
# to take the .p12 password except as an argument, so it is visible to this
# user's `ps` for the instant that command runs — as it is in CI.)
set -euo pipefail

if [ "$(uname)" != Darwin ]; then
  echo "dist-mac-signed.sh builds the macOS app and runs only on macOS (this is $(uname))." >&2
  exit 1
fi

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# The team that owns the Developer ID certificate and the notarization key —
# the same literal build.yml uses (the earlier team's membership has expired).
team_id=USJ7H3X44X

have_secrets() {
  [ -n "${SINGZ_MAC_P12_PASSWORD:-}" ] && [ -n "${APP_STORE_CONNECT_API_KEY_ID:-}" ] &&
    [ -n "${APP_STORE_CONNECT_API_ISSUER_ID:-}" ] && [ -n "${SINGZ_ASC_KEY_PATH:-}" ]
}

# Not run through with-apple-secrets.sh yet: do that now. The marker stops a
# store that lacks a value from re-wrapping forever — the second pass reports
# what is missing instead.
# with-apple-secrets.sh runs `umask 077`, which electron-builder would inherit
# and bake into the app and dmg (0700 directories, 0600 files) — so the
# caller's umask travels through the re-exec and is put back below.
if [ -z "${SINGZ_MAC_SIGNED_INNER:-}" ] && ! have_secrets; then
  exec env SINGZ_MAC_SIGNED_INNER=1 SINGZ_MAC_SIGNED_UMASK="$(umask)" \
    "$here/scripts/with-apple-secrets.sh" bash "$here/scripts/dist-mac-signed.sh" "$@"
fi
if [ -n "${SINGZ_MAC_SIGNED_UMASK:-}" ]; then umask "$SINGZ_MAC_SIGNED_UMASK"; fi
unset SINGZ_MAC_SIGNED_UMASK

# --- arguments --------------------------------------------------------------
if [ $# -eq 0 ]; then
  case "$(uname -m)" in
    arm64) set -- --mac --arm64 ;;
    x86_64) set -- --mac --x64 ;;
    *) echo "unknown host architecture $(uname -m): pass --mac and an architecture flag" >&2; exit 64 ;;
  esac
else
  has_mac=0
  for arg in "$@"; do
    if [ "$arg" = --mac ]; then has_mac=1; fi
  done
  if [ "$has_mac" != 1 ]; then
    echo "pass --mac (this script only makes signed macOS builds), e.g. --mac --arm64" >&2
    exit 64
  fi
fi

# --- inputs: all of them, before anything is created ------------------------
p12=${SINGZ_MAC_P12:-}
if [ -z "$p12" ]; then
  p12="$here/.keys/singz-mac-sign.p12"
  if [ ! -f "$p12" ]; then
    common=$(git -C "$here" rev-parse --git-common-dir 2>/dev/null || true)
    if [ -n "$common" ]; then
      case "$common" in /*) ;; *) common="$here/$common" ;; esac
      p12="$(dirname "$common")/.keys/singz-mac-sign.p12"
    fi
  fi
fi

problems=""
if [ ! -f "$p12" ]; then
  problems="$problems
  - no Developer ID .p12 (looked for .keys/singz-mac-sign.p12 here and beside the main checkout; SINGZ_MAC_P12 overrides)"
fi
if [ -z "${SINGZ_MAC_P12_PASSWORD:-}" ]; then
  problems="$problems
  - the SOPS store has no mac_p12_password (SINGZ_MAC_P12_PASSWORD)"
fi
if [ -z "${APP_STORE_CONNECT_API_KEY_ID:-}" ]; then
  problems="$problems
  - APP_STORE_CONNECT_API_KEY_ID is empty"
fi
if [ -z "${APP_STORE_CONNECT_API_ISSUER_ID:-}" ]; then
  problems="$problems
  - APP_STORE_CONNECT_API_ISSUER_ID is empty"
fi
if [ -z "${SINGZ_ASC_KEY_PATH:-}" ] || [ ! -f "${SINGZ_ASC_KEY_PATH:-}" ]; then
  problems="$problems
  - the App Store Connect .p8 (SINGZ_ASC_KEY_PATH) is missing"
fi
if [ -n "$problems" ]; then
  echo "Cannot make a signed, notarized build — and will not make an ad-hoc one:$problems" >&2
  exit 1
fi

# Notarization is all-or-nothing: electron-builder throws on a HALF-set
# APPLE_API_KEY/_ID/_ISSUER and silently skips notarizing on none. Start from a
# clean slate and set the whole group below. CSC_LINK/CSC_KEY_PASSWORD must
# never reach electron-builder (see the header), and a stray Apple ID or
# keychain-profile login would compete with the API key.
unset CSC_LINK CSC_KEY_PASSWORD CSC_IDENTITY_AUTO_DISCOVERY CSC_INSTALLER_LINK CSC_INSTALLER_KEY_PASSWORD
unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_TEAM_ID
unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_KEYCHAIN APPLE_KEYCHAIN_PROFILE

# --- keychain, with unconditional cleanup -----------------------------------
# (No umask tightening here: it would leak into electron-builder and bake
# restrictive modes into the app and dmg. mktemp -d is already mode 700.)
work=""
kc=""
kc_on_search_list=0
orig=()
cleanup() {
  local status=$?
  # Ignore further signals while cleaning up: a second Ctrl-C must not kill
  # this half-way and leave the keychain on the search list.
  trap - EXIT
  trap '' INT TERM HUP QUIT
  if [ "$kc_on_search_list" = 1 ]; then
    security list-keychains -d user -s ${orig[@]+"${orig[@]}"} >/dev/null 2>&1 || true
  fi
  if [ -n "$kc" ]; then
    security delete-keychain "$kc" >/dev/null 2>&1 || true
  fi
  if [ -n "$work" ]; then
    rm -rf "$work"
  fi
  exit "$status"
}
trap cleanup EXIT
# A signal must run the EXIT trap above, with the conventional status.
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'exit 131' QUIT

# An explicit template: BSD/macOS `mktemp -d` ignores $TMPDIR without one.
tmp_root=${TMPDIR:-/tmp}
# Absolute only: the build below `cd`s, and a relative work directory would then
# point cleanup (and the keychain file inside it) at the wrong place.
case "$tmp_root" in /*) ;; *) tmp_root=/tmp ;; esac
work=$(mktemp -d "${tmp_root%/}/singz-signing.XXXXXXXX")
kc="$work/singz-signing.keychain-db"
# The keychain's own password — not the .p12's. It lives for this run only.
kcpw=$(openssl rand -base64 24)

# The user search list as it is now, one path per element (paths can hold
# spaces). Refuse to touch anything if it cannot be read: restoring "nothing"
# would take the login keychain off the list.
while IFS= read -r line; do
  line=${line#"${line%%[![:space:]]*}"}
  line=${line%\"}
  line=${line#\"}
  if [ -n "$line" ]; then orig+=("$line"); fi
done < <(security list-keychains -d user)
if [ "${#orig[@]}" -eq 0 ]; then
  echo "could not read the user keychain search list; not touching keychains" >&2
  exit 1
fi

security create-keychain -p "$kcpw" "$kc"
# Default settings re-lock the keychain after 5 minutes idle; a long build
# would then hit a locked keychain mid-sign.
security set-keychain-settings "$kc"
security unlock-keychain -p "$kcpw" "$kc"
security import "$p12" -k "$kc" -T /usr/bin/codesign -T /usr/bin/productbuild \
  -P "$SINGZ_MAC_P12_PASSWORD" >/dev/null
# Without this codesign cannot reach the private key without a GUI prompt.
security set-key-partition-list -S apple-tool:,apple: -s -k "$kcpw" "$kc" >/dev/null
# find-identity and codesign read the user search list, not just --keychain.
# Appended to the existing list so the login keychain stays reachable.
kc_on_search_list=1
security list-keychains -d user -s "$kc" "${orig[@]}"

# Anchored on the type: a .p12 holding an Apple Distribution/Development
# identity (the iOS pipeline's) must not satisfy this.
name=$(security find-identity -v -p codesigning "$kc" |
  sed -n 's/.*"\(Developer ID Application: .*\)".*/\1/p' | head -1)
if [ -z "$name" ]; then
  echo "no 'Developer ID Application' identity in $(basename "$p12") — is it the right .p12?" >&2
  exit 1
fi
cert_team=$(printf '%s' "$name" | sed -n 's/.*(\([A-Z0-9]\{10\}\))$/\1/p')
if [ -n "$cert_team" ] && [ "$cert_team" != "$team_id" ]; then
  echo "the .p12 identity belongs to team $cert_team, not $team_id; notarization would be refused" >&2
  exit 1
fi

# CSC_NAME wants the identity BARE, without the type prefix find-identity prints.
export CSC_KEYCHAIN="$kc" CSC_NAME="${name#Developer ID Application: }"
# APPLE_API_KEY is a FILE PATH to the .p8, not its contents.
export APPLE_API_KEY="$SINGZ_ASC_KEY_PATH" APPLE_API_KEY_ID="$APP_STORE_CONNECT_API_KEY_ID" \
  APPLE_API_ISSUER="$APP_STORE_CONNECT_API_ISSUER_ID" APPLE_TEAM_ID="$team_id"
# The password has done its job; the build does not need it.
# Nor does it need anything else the wrapper exported for other lanes.
unset SINGZ_MAC_P12_PASSWORD MATCH_PASSWORD \
  SINGZ_SIGNING_KEYCHAIN_PASSWORD_FILE SINGZ_SIGNING_KEYCHAIN_PATH \
  SINGZ_APPLE_ID SINGZ_APPLE_ID_PASSWORD_FILE \
  SINGZ_REVIEW_FIRST_NAME SINGZ_REVIEW_LAST_NAME SINGZ_REVIEW_PHONE SINGZ_REVIEW_EMAIL

echo "Signing as a Developer ID Application identity (team $team_id) from a temporary keychain."

# --- build ------------------------------------------------------------------
cd "$here"
marker="$work/build-started"
: > "$marker"
build_status=0
# Not `exec`: the cleanup above and the verification below must still run.
npm run dist -- "$@" || build_status=$?
if [ "$build_status" -ne 0 ]; then
  echo "npm run dist failed (exit $build_status); nothing was verified." >&2
  exit "$build_status"
fi

# --- verify what THIS run produced ------------------------------------------
# Only apps whose signature was written after the build started: an older
# dist/mac-*/SingZ.app must never be what passes.
apps=()
while IFS= read -r -d '' app; do
  if [ -n "$(find "$app/Contents/_CodeSignature" -maxdepth 1 -name CodeResources -newer "$marker" 2>/dev/null)" ]; then
    apps+=("$app")
  fi
done < <(find dist -maxdepth 2 -type d -name '*.app' -path 'dist/mac*' -not -path '*-temp/*' -print0 2>/dev/null)
if [ "${#apps[@]}" -eq 0 ]; then
  echo "npm run dist reported success but produced no signed SingZ.app under dist/mac*/ — failing." >&2
  exit 1
fi

failures=0
check() { # check <description> <command...>: run it, show its output only on failure
  local what=$1 out
  shift
  if out=$("$@" 2>&1); then
    echo "  ok    $what"
  else
    echo "  FAIL  $what" >&2
    printf '%s\n' "$out" | sed 's/^/        /' >&2
    failures=$((failures + 1))
  fi
}
expect_in() { # expect_in <regex> <command...>: succeed only if the output matches
  local pattern=$1 out
  shift
  out=$("$@" 2>&1) || true
  printf '%s\n' "$out" | grep -Eq -- "$pattern" || { printf '%s\n' "$out"; return 1; }
}

for app in "${apps[@]}"; do
  echo "Verifying $app"
  check "codesign --verify --deep --strict" codesign --verify --deep --strict "$app"
  check "signed by a Developer ID Application identity" \
    expect_in 'Authority=Developer ID Application' codesign -dv --verbose=4 "$app"
  check "hardened runtime flag" expect_in 'flags=0x[0-9a-f]+\([^)]*runtime' codesign -dv --verbose=4 "$app"
  check "notarization ticket stapled (stapler validate)" xcrun stapler validate "$app"
  spctl_out=$(spctl -a -t exec -vv "$app" 2>&1 || true)
  if printf '%s\n' "$spctl_out" | grep -q 'source=Notarized Developer ID' &&
     printf '%s\n' "$spctl_out" | grep -q ': accepted'; then
    echo "  ok    spctl: accepted, source=Notarized Developer ID"
  else
    echo "  FAIL  spctl -a -t exec -vv did not report 'Notarized Developer ID':" >&2
    printf '%s\n' "$spctl_out" | sed 's/^/        /' >&2
    failures=$((failures + 1))
  fi
done

if [ "$failures" -ne 0 ]; then
  echo "$failures verification check(s) failed — do not hand this build to anyone." >&2
  exit 1
fi
echo "Signed and notarized; verified:"
printf '  %s\n' "${apps[@]}"
find dist -maxdepth 1 -name '*.dmg' -newer "$marker" -print 2>/dev/null | sed 's/^/  /'
