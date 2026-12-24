#pragma once
#import <Foundation/Foundation.h>

// Turnstile builds its widget from a blob: sub-frame. blob: carries the origin
// that created it, so the origin is parsed on its own and compared exactly;
// a prefix test would pass blob:https://rutracker.org@evil.test/… and
// blob:https://challenges.cloudflare.com.evil.test/…. Only the two hosts that
// may already load frames qualify, and only over https on the default port.
static inline BOOL SZTorrentBlobFrameAllowed(NSURL *url) {
  if (![url.scheme.lowercaseString isEqualToString:@"blob"])
    return NO;
  NSString *text = url.absoluteString;
  if (text.length <= 5)
    return NO;
  NSURLComponents *origin =
      [NSURLComponents componentsWithString:[text substringFromIndex:5]];
  NSString *host = origin.host.lowercaseString;
  return origin && [origin.scheme.lowercaseString isEqualToString:@"https"] &&
         (!origin.port || origin.port.integerValue == 443) && !origin.user &&
         !origin.password && origin.path.length > 1 &&
         ([host isEqualToString:@"rutracker.org"] ||
          [host isEqualToString:@"challenges.cloudflare.com"]);
}

// Cloudflare embeds its challenge in a cross-origin frame. Only these
// supporting frames may leave the RuTracker origin; top-level navigation
// and popup windows remain restricted.
static inline BOOL SZTorrentNavigationAllowed(NSURL *url, BOOL hasTarget,
                                              BOOL mainFrame) {
  if (!hasTarget || !url)
    return NO;
  BOOL https = [url.scheme.lowercaseString isEqualToString:@"https"] &&
               (!url.port || url.port.integerValue == 443);
  if (https && [url.host.lowercaseString isEqualToString:@"rutracker.org"])
    return YES;
  if (mainFrame)
    return NO;
  if (https &&
      [url.host.lowercaseString isEqualToString:@"challenges.cloudflare.com"])
    return YES;
  if (SZTorrentBlobFrameAllowed(url))
    return YES;
  return [url.absoluteString isEqualToString:@"about:blank"] ||
         [url.absoluteString isEqualToString:@"about:srcdoc"];
}
