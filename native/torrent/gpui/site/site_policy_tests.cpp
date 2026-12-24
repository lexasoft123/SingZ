#include "../site_windows_policy.h"
#include <cstdio>

int main() {
  using namespace singz::site;
  const auto site = parseOrigin(productionOrigin);
  const auto challenge = parseOrigin(productionChallenge);
  struct Case {
    std::string_view url;
    bool frame;
    bool main;
    bool allowed;
  };
  const Case checks[] = {
      {"https://rutracker.org/forum/", true, true, true},
      {"HTTPS://RUTRACKER.ORG:443/forum/", true, true, true},
      {"https://rutracker.org:444/forum/", true, true, false},
      {"https://rutracker.org.example.test", true, true, false},
      {"https://user@rutracker.org/forum/", true, true, false},
      {"https://rutracker.org@another.test", true, true, false},
      {"https://rutracker.org\\@another.test", true, true, false},
      {"https://rutracker.org./forum/", true, true, false},
      {"http://rutracker.org/forum/", true, true, false},
      {"https://challenges.cloudflare.com/frame", true, false, true},
      {"https://challenges.cloudflare.com/frame", true, true, false},
      {"https://rutracker.org/forum/", false, false, false},
      {"about:blank", true, false, true},
      {"about:srcdoc", true, false, true},
      {"about:blank", true, true, false},
  };
  for (const auto &test : checks) {
    if (navigationAllowed(parseOrigin(test.url), test.url, site, challenge, test.frame, test.main) != test.allowed) {
      std::fprintf(stderr, "Site navigation policy rejected or allowed the wrong fixture: %s\n", test.url.data());
      return 1;
    }
  }
  if (encodedQuery(" Песня + song \t") != "%CF%E5%F1%ED%FF%20%2B%20song" ||
      !encodedQuery("🎶").empty() || !encodedQuery("漢字").empty() ||
      !loopbackOrigin("http://127.0.0.1:8080") || loopbackOrigin("https://127.0.0.1:8080") ||
      loopbackOrigin("http://127.0.0.1:8080/?url=other") ||
      !sessionCookie(".RUTRACKER.ORG", site.host, "/forum", "bb_session", true, true) ||
      !sessionCookie("rutracker.org", site.host, "/", "bb_data", true, true) ||
      sessionCookie(".rutracker.org", site.host, "/forum", "bb_session", true, false) ||
      sessionCookie("another.test", site.host, "/forum", "bb_session", true, true) ||
      sessionCookie("rutracker.org", site.host, "/other", "bb_session", true, true) ||
      sessionCookie("rutracker.org", site.host, "/forum", "bb_session", false, true))
    return 1;
  return 0;
}
