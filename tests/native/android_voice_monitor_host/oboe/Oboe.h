#pragma once

#include <cstdint>
#include <cstdlib>
#include <memory>
#include <time.h>

namespace oboe {
inline constexpr int kUnspecified = 0;
enum class AudioFormat { Float };
enum class InputPreset { VoicePerformance, VoiceRecognition };
enum class DataCallbackResult { Continue };
enum class Direction { Input };
enum class PerformanceMode { LowLatency };
enum class SampleRateConversionQuality { Medium };
enum class Result { OK };

class AudioStream;
struct AudioStreamDataCallback {
  virtual ~AudioStreamDataCallback() = default;
  virtual DataCallbackResult onAudioReady(AudioStream*, void*, int) = 0;
};
struct AudioStreamErrorCallback {
  virtual ~AudioStreamErrorCallback() = default;
  virtual bool onError(AudioStream*, Result) = 0;
};

struct NoTimestamp {
  struct Value { int64_t position{}, timestamp{}; };
  explicit operator bool() const { return false; }
  Value value() const { return {}; }
};

class AudioStream {
 public:
  explicit AudioStream(int deviceId) : deviceId_(deviceId) {}

  Result start(int64_t) { return Result::OK; }
  Result requestStop() {
    ++stopRequests;
    return Result::OK;
  }
  Result close() {
    ++closes;
    return Result::OK;
  }
  int getDeviceId() const { return deviceId_; }
  AudioFormat getFormat() const { return AudioFormat::Float; }
  int getChannelCount() const { return 1; }
  int getSampleRate() const { return 48000; }
  int getFramesPerBurst() const { return 192; }
  InputPreset getInputPreset() const { return InputPreset::VoicePerformance; }
  NoTimestamp getTimestamp(clockid_t) const { return {}; }

  unsigned stopRequests{};
  unsigned closes{};

 private:
  int deviceId_;
};

// Only test cases that explicitly open capture supply an observer.
inline std::shared_ptr<AudioStream>* observeOpenedStream = nullptr;

class AudioStreamBuilder {
 public:
  AudioStreamBuilder* setDirection(Direction) { return this; }
  AudioStreamBuilder* setDeviceId(int deviceId) {
    deviceId_ = deviceId;
    return this;
  }
  AudioStreamBuilder* setChannelCount(int) { return this; }
  AudioStreamBuilder* setFormat(AudioFormat) { return this; }
  AudioStreamBuilder* setFormatConversionAllowed(bool) { return this; }
  AudioStreamBuilder* setChannelConversionAllowed(bool) { return this; }
  AudioStreamBuilder* setSampleRateConversionQuality(SampleRateConversionQuality) { return this; }
  AudioStreamBuilder* setPerformanceMode(PerformanceMode) { return this; }
  AudioStreamBuilder* setInputPreset(InputPreset) { return this; }
  AudioStreamBuilder* setDataCallback(std::shared_ptr<AudioStreamDataCallback>) { return this; }
  AudioStreamBuilder* setErrorCallback(std::shared_ptr<AudioStreamErrorCallback>) { return this; }
  AudioStreamBuilder* setSampleRate(int) { return this; }
  int getSampleRate() const { return kUnspecified; }

  Result openStream(std::shared_ptr<AudioStream>& stream) {
    if (!observeOpenedStream) std::abort();
    stream = std::make_shared<AudioStream>(deviceId_);
    *observeOpenedStream = stream;
    return Result::OK;
  }

 private:
  int deviceId_{};
};

} // namespace oboe
