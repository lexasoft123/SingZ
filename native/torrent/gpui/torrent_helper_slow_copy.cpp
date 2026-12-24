// Test-only macOS fixture: pace the real 5 GiB completion copy at 64 MiB/s.
#include <chrono>
#include <copyfile.h>
#include <sys/stat.h>
#include <thread>

namespace {
using Clock = std::chrono::steady_clock;
constexpr off_t MiB = 1024 * 1024;
constexpr off_t fixtureSize = 5120 * MiB;
constexpr double bytesPerSecond = 64 * MiB;

int pace(int operation, int stage, copyfile_state_t state, const char *,
         const char *, void *context) {
  if (operation == COPYFILE_COPY_DATA && stage == COPYFILE_PROGRESS) {
    off_t copied = 0;
    if (copyfile_state_get(state, COPYFILE_STATE_COPIED, &copied) != 0)
      return COPYFILE_QUIT;
    auto start = *static_cast<Clock::time_point const *>(context);
    auto elapsed = std::chrono::duration<double>(copied / bytesPerSecond);
    std::this_thread::sleep_until(start + std::chrono::duration_cast<Clock::duration>(elapsed));
  }
  return COPYFILE_CONTINUE;
}

int slowCopy(int source, int destination, copyfile_state_t state, copyfile_flags_t flags) {
  struct stat info {};
  if (!state || fstat(source, &info) != 0 || info.st_size != fixtureSize)
    return fcopyfile(source, destination, state, flags);
  auto start = Clock::now();
  if (copyfile_state_set(state, COPYFILE_STATE_STATUS_CB,
                         reinterpret_cast<void const *>(pace)) != 0 ||
      copyfile_state_set(state, COPYFILE_STATE_STATUS_CTX, &start) != 0)
    return -1;
  return fcopyfile(source, destination, state, flags);
}

__attribute__((used, section("__DATA,__interpose")))
const struct {
  void const *replacement;
  void const *original;
} copyReplacement = {reinterpret_cast<void const *>(slowCopy),
                     reinterpret_cast<void const *>(fcopyfile)};
} // namespace
