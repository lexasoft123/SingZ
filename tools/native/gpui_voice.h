#pragma once

#include <shared_audio_service.h>
#include <voice_monitor_source.h>
#include <functional>
#include <iosfwd>
#include <memory>
#include <optional>
#include <string>

namespace singz {
class NativePlaybackSession;
namespace tools {

// Ordinary command-thread owner. Nothing here is invoked by an audio callback.
// The facade contains no audio rings: State is allocated on first voice use.
class GpuiVoice final {
 public:
  struct Options {
    bool fake{false}; // Explicit fixture mode only; never probes permission.
    std::string modelPath;
    VoiceMonitorCapture::BackendFactory captureFactory{createPlatformAudioInputBackend};
    std::function<const char*(bool)> permission;
    std::function<void(uint64_t,uint64_t)> prepareCues;
    std::string captureFixture;
    bool captureFixturePaused{false};
  };
  GpuiVoice(SharedAudioService&, NativePlaybackSession&, Options);
  ~GpuiVoice();
  GpuiVoice(const GpuiVoice&) = delete;
  GpuiVoice& operator=(const GpuiVoice&) = delete;

  // Returns JSON object members (without braces), or nullopt for nonvoice commands.
  std::optional<std::string> command(const std::string&, std::istream&);
  void writeStatus(std::ostream&, bool includeTakeState = true) const;
  void writeClosingRecording(std::ostream&) const;
  void refreshMonitor();
  bool active() const;
  bool monitoring() const;
  bool taking() const;
  // Called before quit/EOF. Finishes a take before releasing capture; receipt
  // remains available in the final reply and on disk for Rust store recovery.
  bool close();
  void outputPreference(std::string uid) { selectedOutput_=std::move(uid); }
 private:
  struct State;
  State& ensureState();
  std::vector<AudioInputDevice> inputDevices() const;
  std::string permission(bool request, bool async = false) const;
  std::string buffers();
  std::string finishTake(bool cancel);
  std::string finishRecording();
  SharedAudioService& service_;
  NativePlaybackSession& session_;
  Options options_;
  std::unique_ptr<State> state_;
  uint64_t lastCapture_{0}, lastMonitor_{0};
  SharedAudioService::BufferPreferences desiredBuffers_, appliedBuffers_;
  std::optional<std::pair<size_t,SharedAudioService::BufferPreferences>> bufferDraft_;
  std::string bufferError_;
  std::string selectedOutput_;
};
} // namespace tools
} // namespace singz
