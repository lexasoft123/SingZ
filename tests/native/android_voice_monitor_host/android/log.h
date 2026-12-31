#pragma once

#include <stdexcept>

inline constexpr int ANDROID_LOG_INFO = 4;
inline int __android_log_print(int, const char*, const char*, ...) { return 0; }

// Observe Android's fatal assertion without terminating the host test.
struct HostLogAssertion : std::runtime_error {
  using std::runtime_error::runtime_error;
};
[[noreturn]] inline void __android_log_assert(const char* condition, const char*, const char*, ...) {
  throw HostLogAssertion(condition);
}
