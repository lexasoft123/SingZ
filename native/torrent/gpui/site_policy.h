#pragma once
#include <algorithm>
#include <cstdint>
#include <string>
#include <string_view>

#ifdef __OBJC__
#import <Foundation/Foundation.h>
#endif

namespace singz::site {
inline constexpr std::string_view productionOrigin = "https://rutracker.org";
inline constexpr std::string_view productionChallenge = "https://challenges.cloudflare.com";
inline constexpr std::size_t requestLimit = 64 * 1024;
inline constexpr std::size_t replyLimit = 1024 * 1024;
inline constexpr std::size_t metadataLimit = 16 * replyLimit;
inline constexpr std::size_t metadataFrameLimit = 24 * replyLimit;

inline constexpr char lowerAscii(char ch) {
  return ch >= 'A' && ch <= 'Z' ? ch + ('a' - 'A') : ch;
}

inline bool equalAscii(std::string_view left, std::string_view right) {
  return std::equal(left.begin(), left.end(), right.begin(), right.end(),
                    [](char a, char b) { return lowerAscii(a) == lowerAscii(b); });
}

struct Origin {
  std::string_view scheme;
  std::string_view host;
  unsigned port = 0;
};

inline bool exactOrigin(Origin url, Origin origin) {
  return url.port != 0 && url.port == origin.port &&
         equalAscii(url.scheme, origin.scheme) && equalAscii(url.host, origin.host);
}

inline bool navigationAllowed(Origin url, std::string_view address, Origin site, Origin challenge,
                              bool hasFrame, bool mainFrame) {
  return hasFrame && (exactOrigin(url, site) ||
      (!mainFrame && (exactOrigin(url, challenge) || address == "about:blank" || address == "about:srcdoc")));
}

inline bool sessionCookie(std::string_view domain, std::string_view host, std::string_view path,
                          std::string_view name, bool hasValue, bool current) {
  if (!domain.empty() && domain.front() == '.')
    domain.remove_prefix(1);
  return current && hasValue && equalAscii(domain, host) &&
         (path == "/" || path == "/forum" || path == "/forum/") &&
         (name == "bb_session" || name == "bb_data");
}

inline bool releaseAllowed(std::string_view text) {
  return !text.empty() && text.size() <= 12 && text.front() != '0' &&
         std::all_of(text.begin(), text.end(), [](char ch) { return ch >= '0' && ch <= '9'; });
}

inline std::string percentEncode(std::string_view bytes) {
  constexpr char hex[] = "0123456789ABCDEF";
  std::string encoded;
  encoded.reserve(bytes.size() * 3);
  for (unsigned char byte : bytes) {
    if ((byte >= 'A' && byte <= 'Z') || (byte >= 'a' && byte <= 'z') ||
        (byte >= '0' && byte <= '9') || byte == '.' || byte == '_' || byte == '~' || byte == '-') {
      encoded += static_cast<char>(byte);
    } else {
      encoded += '%';
      encoded += hex[byte >> 4];
      encoded += hex[byte & 15];
    }
  }
  return encoded;
}

#ifdef __OBJC__
inline std::string_view utf8(NSString *text) {
  const char *bytes = text.UTF8String;
  return bytes ? std::string_view(bytes, [text lengthOfBytesUsingEncoding:NSUTF8StringEncoding])
               : std::string_view{};
}

struct AppleOrigin {
  NSString *scheme;
  NSString *host;
  unsigned port = 0;

  Origin view() const { return {utf8(scheme), utf8(host), port}; }
};

inline AppleOrigin urlOrigin(NSURL *url) {
  if (!url || !url.host.length || url.user || url.password)
    return {};
  NSString *scheme = url.scheme;
  const auto port = url.port ? url.port.integerValue : (equalAscii(utf8(scheme), "https") ? 443 : 80);
  return {scheme, url.host, port > 0 && port <= 65535 ? static_cast<unsigned>(port) : 0};
}

inline bool exactOrigin(NSURL *url, NSURL *origin) {
  return exactOrigin(urlOrigin(url).view(), urlOrigin(origin).view());
}

inline bool navigationAllowed(NSURL *url, NSURL *site, NSURL *challenge, bool hasFrame, bool mainFrame) {
  return navigationAllowed(urlOrigin(url).view(), utf8(url.absoluteString), urlOrigin(site).view(),
                           urlOrigin(challenge).view(), hasFrame, mainFrame);
}

inline bool hasSession(NSArray<NSHTTPCookie *> *cookies, NSURL *origin) {
  for (NSHTTPCookie *cookie in cookies) {
    if (sessionCookie(utf8(cookie.domain), utf8(origin.host), utf8(cookie.path), utf8(cookie.name),
                      cookie.value.length > 0, !cookie.expiresDate || cookie.expiresDate.timeIntervalSinceNow > 0))
      return true;
  }
  return false;
}

inline NSString *encodedQuery(NSString *query) {
  query = [query stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (query.length == 0 || query.length > 200)
    return nil;
  NSData *bytes = [query dataUsingEncoding:NSWindowsCP1251StringEncoding allowLossyConversion:NO];
  if (!bytes)
    return nil;
  auto encoded = percentEncode({static_cast<const char *>(bytes.bytes), bytes.length});
  return @(encoded.c_str());
}
#endif
} // namespace singz::site
