#include "../site_policy.h"
#include <cstdio>

int main() {
  @autoreleasepool {
    NSURL *site = [NSURL URLWithString:@"https://rutracker.org"];
    NSURL *challenge = [NSURL URLWithString:@"https://challenges.cloudflare.com"];
    struct Case {
      NSString *url;
      bool frame;
      bool main;
      bool allowed;
    };
    const Case checks[] = {
        {@"https://rutracker.org/forum/", true, true, true},
        {@"https://rutracker.org:443/forum/", true, true, true},
        {@"https://rutracker.org:444/forum/", true, true, false},
        {@"https://rutracker.org.example.test", true, true, false},
        {@"https://user@rutracker.org/forum/", true, true, false},
        {@"http://rutracker.org/forum/", true, true, false},
        {@"https://challenges.cloudflare.com/frame", true, false, true},
        {@"https://challenges.cloudflare.com/frame", true, true, false},
        {@"https://rutracker.org/forum/", false, false, false},
        {@"about:blank", true, false, true},
        {@"about:srcdoc", true, false, true},
        {@"about:blank", true, true, false},
    };
    for (auto const &test : checks) {
      if (singz::site::navigationAllowed([NSURL URLWithString:test.url], site, challenge,
                                         test.frame, test.main) != test.allowed) {
        std::fputs("Site navigation policy rejected or allowed the wrong fixture\n", stderr);
        return 1;
      }
    }
    if (![singz::site::encodedQuery(@"Песня + song") isEqualToString:@"%CF%E5%F1%ED%FF%20%2B%20song"] ||
        singz::site::encodedQuery(@"🎶"))
      return 1;
    return 0;
  }
}
