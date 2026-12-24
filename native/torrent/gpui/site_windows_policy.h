#pragma once

#include "site_policy.h"
#include <charconv>
#include <windows.h>

namespace singz::site {
// Compare only unambiguous HTTP(S) authorities. Chromium supplies the URL
// before each redirect and again after navigation.
inline Origin parseOrigin(std::string_view url) {
  const auto separator = url.find("://");
  if (separator == url.npos)
    return {};
  const auto scheme = url.substr(0, separator);
  if (!equalAscii(scheme, "http") && !equalAscii(scheme, "https"))
    return {};
  auto authority = url.substr(separator + 3);
  authority = authority.substr(0, authority.find_first_of("/?#"));
  const auto colon = authority.find(':');
  const auto host = authority.substr(0, colon);
  if (host.empty() || !std::all_of(host.begin(), host.end(), [](char ch) {
        return (lowerAscii(ch) >= 'a' && lowerAscii(ch) <= 'z') ||
               (ch >= '0' && ch <= '9') || ch == '.' || ch == '-';
      }))
    return {};
  unsigned port = equalAscii(scheme, "https") ? 443 : 80;
  if (colon != authority.npos) {
    const auto text = authority.substr(colon + 1);
    auto parsed = std::from_chars(text.data(), text.data() + text.size(), port);
    if (parsed.ec != std::errc{} || parsed.ptr != text.data() + text.size() || port > 65535)
      return {};
  }
  return {scheme, host, port};
}

inline bool loopbackOrigin(std::string_view url) {
  const auto address = parseOrigin(url);
  return address.scheme == "http" && address.host == "127.0.0.1" &&
         address.port != 0 && url == "http://127.0.0.1:" + std::to_string(address.port);
}

inline std::wstring toWide(std::string_view text) {
  if (text.empty())
    return {};
  const auto length = static_cast<int>(text.size());
  const auto count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, nullptr, 0);
  std::wstring result(count, L'\0');
  if (count && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, result.data(), count))
    return {};
  return result;
}

inline std::string toUtf8(std::wstring_view text) {
  if (text.empty())
    return {};
  const auto length = static_cast<int>(text.size());
  const auto count = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), length, nullptr, 0, nullptr, nullptr);
  std::string result(count, '\0');
  if (count && !WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), length, result.data(), count, nullptr, nullptr))
    return {};
  return result;
}

inline std::string encodedQuery(std::string_view text) {
  const auto query = toWide(text);
  const auto space = [](wchar_t ch) {
    WORD kind = 0;
    return GetStringTypeW(CT_CTYPE1, &ch, 1, &kind) && (kind & C1_SPACE);
  };
  const auto first = std::find_if_not(query.begin(), query.end(), space);
  const auto last = std::find_if_not(query.rbegin(), query.rend(), space).base();
  if (first >= last || last - first > 200)
    return {};
  char bytes[200];
  BOOL substituted = FALSE;
  const auto count = WideCharToMultiByte(1251, WC_NO_BEST_FIT_CHARS, &*first,
                                         static_cast<int>(last - first), bytes, sizeof(bytes),
                                         nullptr, &substituted);
  return count && !substituted ? percentEncode({bytes, static_cast<size_t>(count)}) : std::string{};
}
} // namespace singz::site
