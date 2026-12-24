#pragma once
#import <Foundation/Foundation.h>

namespace singz::site {
inline bool exactOrigin(NSURL *url, NSURL *origin) {
  if (!url || !origin || url.user || url.password)
    return false;
  auto port = [](NSURL *address) {
    return address.port ? address.port.integerValue
                        : ([address.scheme.lowercaseString isEqualToString:@"https"] ? 443 : 80);
  };
  return [url.scheme.lowercaseString isEqualToString:origin.scheme.lowercaseString] &&
         [url.host.lowercaseString isEqualToString:origin.host.lowercaseString] &&
         port(url) == port(origin);
}

inline bool navigationAllowed(NSURL *url, NSURL *site, NSURL *challenge, bool hasFrame, bool mainFrame) {
  if (!hasFrame || !url)
    return false;
  if (exactOrigin(url, site))
    return true;
  return !mainFrame && (exactOrigin(url, challenge) ||
      [url.absoluteString isEqualToString:@"about:blank"] ||
      [url.absoluteString isEqualToString:@"about:srcdoc"]);
}

inline bool hasSession(NSArray<NSHTTPCookie *> *cookies, NSURL *origin) {
  for (NSHTTPCookie *cookie in cookies) {
    auto domain = cookie.domain.lowercaseString;
    BOOL matches = [domain isEqualToString:origin.host] ||
                   [domain isEqualToString:[@"." stringByAppendingString:origin.host]];
    if (matches && [@[@"/", @"/forum", @"/forum/"] containsObject:cookie.path] &&
        (!cookie.expiresDate || cookie.expiresDate.timeIntervalSinceNow > 0) &&
        cookie.value.length > 0 &&
        [@[@"bb_session", @"bb_data"] containsObject:cookie.name])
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
  NSMutableString *encoded = [NSMutableString stringWithCapacity:3 * bytes.length];
  const auto *raw = static_cast<const unsigned char *>(bytes.bytes);
  for (NSUInteger i = 0; i < bytes.length; i++) {
    auto byte = raw[i];
    if ((byte >= 'A' && byte <= 'Z') || (byte >= 'a' && byte <= 'z') ||
        (byte >= '0' && byte <= '9') || byte == '.' || byte == '_' || byte == '~' || byte == '-')
      [encoded appendFormat:@"%c", byte];
    else
      [encoded appendFormat:@"%%%02X", static_cast<unsigned int>(byte)];
  }
  return encoded;
}
} // namespace singz::site
