#pragma once

#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <thread>
#include <vector>

namespace streaming_test {

// Failure containment only: never drives audio, releases a gate, or decides a
// successful assertion. Each potentially blocking operation gets a named phase.
class HangWatchdog {
 public:
  explicit HangWatchdog(const char* test) : test_(test), thread_([this] { run(); }) {}
  ~HangWatchdog() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      done_ = true;
    }
    changed_.notify_all();
    thread_.join();
  }
  void phase(const char* phase) {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      phase_ = phase;
      ++serial_;
    }
    changed_.notify_all();
  }

 private:
  void run() {
    std::unique_lock<std::mutex> lock(mutex_);
    while (!done_) {
      const auto serial = serial_;
      if (!changed_.wait_for(lock, std::chrono::seconds(60),
                             [&] { return done_ || serial_ != serial; })) {
        std::fprintf(stderr, "WATCHDOG: %s: stuck in '%s'\n", test_, phase_);
        std::fflush(stderr);
        std::abort();
      }
    }
  }
  const char* test_;
  const char* phase_{"setup"};
  std::mutex mutex_;
  std::condition_variable changed_;
  bool done_{false};
  uint64_t serial_{0};
  std::thread thread_;
};

struct StageGate {
  struct Event {
    uint64_t serial;
    uint32_t kind;
    uint64_t frame;
  };
  std::mutex mutex;
  std::condition_variable changed;
  bool enabled{false};
  bool entered{false};
  bool released{false};
  uint64_t entries{0};
  uint64_t serial{0};
  bool delayed{false};
  std::vector<Event> events;

  void arm() {
    std::lock_guard<std::mutex> lock(mutex);
    enabled = true;
    entered = false;
    released = false;
    // Preparation also stages frame zero. Assertions for this gate concern
    // only events after it is armed; keep the serial monotonic across arms.
    events.clear();
  }
  void waitEntered() {
    std::unique_lock<std::mutex> lock(mutex);
    changed.wait(lock, [&] { return entered; });
  }
  void release() {
    {
      std::lock_guard<std::mutex> lock(mutex);
      released = true;
    }
    changed.notify_all();
  }
  uint64_t entryCount() {
    std::lock_guard<std::mutex> lock(mutex);
    return entries;
  }
  uint64_t waitEvent(uint32_t kind, uint64_t frame, uint64_t after = 0) {
    std::unique_lock<std::mutex> lock(mutex);
    uint64_t found = 0;
    changed.wait(lock, [&] {
      for (const auto& event : events)
        if (event.kind == kind && event.frame == frame && event.serial > after) {
          found = event.serial;
          return true;
        }
      return false;
    });
    return found;
  }
  bool hasArmed() {
    std::lock_guard<std::mutex> lock(mutex);
    for (const auto& event : events)
      if (event.kind == 1) return true;
    return false;
  }
  void waitLiveExtent(uint64_t through, uint64_t after) {
    std::unique_lock<std::mutex> lock(mutex);
    changed.wait(lock, [&] {
      for (const auto& event : events)
        if (event.kind == 4 && event.frame >= through && event.serial > after)
          return true;
      return false;
    });
  }
  // Waveform completion has no notification seam. This state wait parks on a
  // condvar between probes; elapsed time never determines its result, and no
  // callbacks consume the transport's frame budget while it waits.
  template <typename Predicate> void waitState(Predicate ready) {
    while (!ready()) {
      std::unique_lock<std::mutex> lock(mutex);
      changed.wait_for(lock, std::chrono::milliseconds(4));
    }
  }
  static void beforeDecode(void* context) noexcept {
    auto& gate = *static_cast<StageGate*>(context);
    std::unique_lock<std::mutex> lock(gate.mutex);
    if (!gate.enabled) return;
    gate.enabled = false;
    gate.entered = true;
    ++gate.entries;
    gate.changed.notify_all();
    gate.changed.wait(lock, [&] { return gate.released; });
    const bool delayed = gate.delayed;
    lock.unlock();
    // The explicit slow-decoder variant, never a success/failure deadline.
    if (delayed) std::this_thread::sleep_for(std::chrono::milliseconds(1500));
  }
  static void observe(void* context, uint32_t kind, uint64_t frame) noexcept {
    auto& gate = *static_cast<StageGate*>(context);
    {
      std::lock_guard<std::mutex> lock(gate.mutex);
      gate.events.push_back({++gate.serial, kind, frame});
    }
    gate.changed.notify_all();
  }
};

}  // namespace streaming_test
