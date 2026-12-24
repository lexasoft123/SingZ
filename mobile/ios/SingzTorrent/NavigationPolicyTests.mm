#import "NavigationPolicy.h"
#include <cstdio>
int main() {
  @autoreleasepool {
    struct Case {
      const char *url;
      bool target;
      bool main;
      bool allowed;
    };
    Case cases[] = {
        {"https://rutracker.org/forum/login.php", true, true, true},
        {"https://rutracker.org/cdn-cgi/challenge-platform/", true, false,
         true},
        {"https://challenges.cloudflare.com/turnstile/v0/api.js", true, false,
         true},
        {"https://challenges.cloudflare.com:443/frame", true, false, true},
        {"about:blank", true, false, true},
        {"about:srcdoc", true, false, true},
        {"https://challenges.cloudflare.com/frame", true, true, false},
        {"https://challenges.cloudflare.com/frame", false, false, false},
        {"https://rutracker.org/forum/login.php", false, false, false},
        {"http://challenges.cloudflare.com/frame", true, false, false},
        {"https://challenges.cloudflare.com:8443/frame", true, false, false},
        {"https://challenges.cloudflare.com.evil.test/frame", true, false,
         false},
        {"https://rutracker.org.evil.test/", true, true, false},
        {"https://evil.test/", true, false, false},
        {"about:blank", true, true, false},
        {"about:srcdoc", true, true, false},
        {"file:///etc/passwd", true, false, false},
        {"javascript:alert(1)", true, false, false},
        // Turnstile builds a blob: sub-frame. blob: may never be a top-level
        // or popup target, and its origin must be one of the two allowed hosts.
        {"blob:https://challenges.cloudflare.com/"
         "3f2c9a64-0b1d-4d0e-9c1e-7a1b2c3d4e5f",
         true, false, true},
        {"blob:https://rutracker.org/3f2c9a64-0b1d-4d0e-9c1e-7a1b2c3d4e5f",
         true, false, true},
        {"blob:https://challenges.cloudflare.com:443/3f2c9a64", true, false,
         true},
        {"BLOB:https://challenges.cloudflare.com/3f2c9a64", true, false, true},
        {"blob:https://challenges.cloudflare.com/3f2c9a64", true, true, false},
        {"blob:https://rutracker.org/3f2c9a64", true, true, false},
        {"blob:https://challenges.cloudflare.com/3f2c9a64", false, false,
         false},
        {"blob:https://rutracker.org/3f2c9a64", false, false, false},
        {"blob:https://evil.test/3f2c9a64", true, false, false},
        {"blob:", true, false, false},
        {"blob:/3f2c9a64", true, false, false},
        {"blob:https://challenges.cloudflare.com", true, false, false},
        {"blob:https://challenges.cloudflare.com/", true, false, false},
        {"blob:https://challenges.cloudflare.com.evil.test/3f2c9a64", true,
         false, false},
        {"blob:https://rutracker.org.evil.test/3f2c9a64", true, false, false},
        {"blob:https://rutracker.org@evil.test/3f2c9a64", true, false, false},
        {"blob:https://challenges.cloudflare.com@evil.test/3f2c9a64", true,
         false, false},
        {"blob:http://challenges.cloudflare.com/3f2c9a64", true, false, false},
        {"blob:http://rutracker.org/3f2c9a64", true, false, false},
        {"blob:https://challenges.cloudflare.com:8443/3f2c9a64", true, false,
         false},
        {"blob:blob:https://rutracker.org/3f2c9a64", true, false, false},
        {"blob:file:///etc/passwd", true, false, false},
        {"blob:null/3f2c9a64", true, false, false}};
    int count = 0;
    for (auto c : cases) {
      ++count;
      BOOL got = SZTorrentNavigationAllowed([NSURL URLWithString:@(c.url)],
                                            c.target, c.main);
      if (got != c.allowed) {
        std::fprintf(stderr, "FAIL: %s\n", c.url);
        return 1;
      }
    }
    if (SZTorrentNavigationAllowed(nil, YES, NO))
      return 1;
    std::printf("PASS: %d navigation cases, Cloudflare frames and their blob: "
                "sub-frames allowed; top-level, popup, blob: top-level and "
                "untrusted URLs blocked\n",
                count);
  }
}
