#include <jni.h>
#include <android/log.h>
#include <oboe/Oboe.h>

#include <algorithm>
#include <atomic>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>

#include <shared_audio_service.h>
#include <voice_monitor_client.h>
#include <zcore/audio/audio_input_timestamp.h>
#include <zcore/device/audio_input_callback_gate.h>

namespace {

using namespace singz;
using namespace std::chrono_literals;

constexpr std::string_view kDevicePrefix = "android:";
constexpr char kSilentVoicePerformance[] = "VoicePerformance delivered one second of zeros";

int32_t deviceId(std::string_view uid) noexcept {
  if (!uid.starts_with(kDevicePrefix)) return 0;
  uid.remove_prefix(kDevicePrefix.size());
  int32_t id = 0;
  const auto parsed = std::from_chars(uid.data(), uid.data() + uid.size(), id);
  return parsed.ec == std::errc{} && parsed.ptr == uid.data() + uid.size() && id > 0 ? id : 0;
}

uint64_t monotonicNs() noexcept {
  timespec now{};
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
  return static_cast<uint64_t>(now.tv_sec) * 1000000000ull + static_cast<uint64_t>(now.tv_nsec);
}

enum class InputFailure : int32_t { None, SilentVoicePerformance, Stream };

void drainInputCallbacks(const AudioInputCallbackGate& gate) {
  const auto deadline = std::chrono::steady_clock::now() + 2s;
  while (gate.inFlight() && std::chrono::steady_clock::now() < deadline)
    std::this_thread::sleep_for(1ms);
  if (gate.inFlight())
    __android_log_assert("callback-drain-timeout", "SingZVoiceMonitor",
                         "Oboe monitor callbacks did not quiesce within 2 seconds");
}

// Oboe retains this object even if an error callback races stream teardown.
// The gate protects its borrowed VoiceMonitorCapture tap until data has joined.
class InputCallbacks final : public oboe::AudioStreamDataCallback,
                             public oboe::AudioStreamErrorCallback {
 public:
  AudioInputCallbackGate gate;
  AudioInputTimestampProjector timestamps;
  AudioInputPush push{};
  void* context{};
  int32_t rate{};
  int32_t silenceProbeFrames{};
  std::atomic<InputFailure> failure{InputFailure::None};

  oboe::DataCallbackResult onAudioReady(oboe::AudioStream*, void* data, int32_t frames) override {
    const auto entry = monotonicNs();
    AudioInputCallbackScope callback(gate);
    // Always return Continue: the control-side close owns stop, including on
    // old Oboe versions that defer a callback's Stop on another thread.
    if (!callback || failure.load(std::memory_order_relaxed) != InputFailure::None)
      return oboe::DataCallbackResult::Continue;
    if (!data || frames <= 0 || frames > static_cast<int32_t>(kVoiceMonitorMaximumCaptureFrames)) {
      failure.store(InputFailure::Stream, std::memory_order_release);
      return oboe::DataCallbackResult::Continue;
    }
    const auto* samples = static_cast<const float*>(data);
    if (silenceProbeFrames > 0) {
      const auto count = std::min(frames, silenceProbeFrames);
      if (std::any_of(samples, samples + count, [](float sample) { return sample != 0.f; })) {
        silenceProbeFrames = 0;
      } else {
        silenceProbeFrames -= count;
        if (silenceProbeFrames == 0) {
          auto expected = InputFailure::None;
          failure.compare_exchange_strong(expected, InputFailure::SilentVoicePerformance,
                                          std::memory_order_release, std::memory_order_relaxed);
          return oboe::DataCallbackResult::Continue;
        }
      }
    }
    const auto time = timestamps.project(cursor_, static_cast<uint32_t>(frames), rate, entry);
    cursor_ += frames;
    push(context, samples, static_cast<uint32_t>(frames), time.sampleHostTimeNs, entry,
         time.usedHardwareAnchor ? AudioInputTimestampQuality::Hardware
                                 : AudioInputTimestampQuality::CallbackEstimate);
    return oboe::DataCallbackResult::Continue;
  }

  bool onError(oboe::AudioStream*, oboe::Result) override {
    // VoiceMonitorCapture polls takeFailure on its delivery thread and closes
    // the stream there. One close owner also serializes getTimestamp vs close.
    failure.store(InputFailure::Stream, std::memory_order_release);
    return true;
  }

 private:
  int64_t cursor_{};
};

class MonitorInput final : public AudioInputBackend {
 public:
  explicit MonitorInput(oboe::InputPreset preset) : preset_(preset) {}
  ~MonitorInput() override { stop(); }

  AudioInputResult open(const AudioInputConfig& config, AudioInputPush push, void* context) override {
    const auto id = deviceId(config.deviceUid);
    if (!id || config.channel != 0 || !push ||
        config.requestedBufferFrames || config.maximumAcceptableBufferFrames)
      return fail("Invalid Android monitor input configuration");
    callbacks_ = std::make_shared<InputCallbacks>();
    callbacks_->push = push;
    callbacks_->context = context;

    oboe::AudioStreamBuilder builder;
    builder.setDirection(oboe::Direction::Input)
        ->setDeviceId(id)
        ->setChannelCount(1)
        ->setFormat(oboe::AudioFormat::Float)
        ->setFormatConversionAllowed(true)
        ->setChannelConversionAllowed(true)
        ->setSampleRateConversionQuality(oboe::SampleRateConversionQuality::Medium)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setInputPreset(preset_)
        ->setDataCallback(callbacks_)
        ->setErrorCallback(callbacks_);

    // Prefer the open song output's rate. An input may support only its own
    // native rate; the shared monitor already interpolates across clocks.
    const auto rate = sharedAudioService().sampleRate();
    if (rate >= 8000 && rate <= 384000) builder.setSampleRate(static_cast<int32_t>(rate));
    auto opened = builder.openStream(stream_);
    if (opened != oboe::Result::OK && builder.getSampleRate() != oboe::kUnspecified) {
      stream_.reset();
      builder.setSampleRate(oboe::kUnspecified);
      opened = builder.openStream(stream_);
    }
    if (opened != oboe::Result::OK || !stream_) return fail("Could not open Android monitor input");
    if (stream_->getDeviceId() != id || stream_->getFormat() != oboe::AudioFormat::Float ||
        stream_->getChannelCount() != 1 || stream_->getSampleRate() <= 0)
      return fail("Android monitor input negotiated a different device or format");

    uid_ = config.deviceUid;
    callbacks_->rate = stream_->getSampleRate();
    if (stream_->getInputPreset() == oboe::InputPreset::VoicePerformance)
      callbacks_->silenceProbeFrames = callbacks_->rate;
    return result(AudioInputState::Starting);
  }

  AudioInputResult start() override {
    if (!stream_ || !callbacks_) return fail("Android monitor input is not open");
    callbacks_->gate.open();
    if (stream_->start(2000000000LL) != oboe::Result::OK)
      return fail("Could not start Android monitor input");
    started_ = true;
    try {
      sampler_ = std::thread([this] {
        while (!stopSampler_.load(std::memory_order_acquire)) {
          const auto stamp = stream_->getTimestamp(CLOCK_MONOTONIC);
          if (stamp) callbacks_->timestamps.publish(
              stamp.value().position, stamp.value().timestamp, monotonicNs());
          std::this_thread::sleep_for(10ms);
        }
      });
    } catch (...) {
      return fail("Could not start Android monitor timestamp sampler");
    }
    return result(AudioInputState::Running);
  }

  void stop() override {
    if (callbacks_) callbacks_->gate.beginClose();
    stopSampler_.store(true, std::memory_order_release);
    if (sampler_.joinable()) sampler_.join();
    if (stream_ && started_) (void)stream_->requestStop();
    // The tap belongs to VoiceMonitorCapture. A timed-out callback still
    // borrows it, so abort before either close or the caller can free it.
    if (callbacks_) drainInputCallbacks(callbacks_->gate);
    if (stream_) {
      (void)stream_->close();
      stream_.reset();
    }
    started_ = false;
    callbacks_.reset();
  }

  bool takeFailure(std::string& error) override {
    if (!callbacks_) return false;
    switch (callbacks_->failure.load(std::memory_order_acquire)) {
      case InputFailure::None: return false;
      case InputFailure::SilentVoicePerformance: error = kSilentVoicePerformance; break;
      case InputFailure::Stream: error = "Android monitor input stopped"; break;
    }
    return true;
  }

 private:
  static AudioInputResult fail(const char* message) {
    return AudioInputResult::failure(AudioInputState::Error, message, 0);
  }

  AudioInputResult result(AudioInputState state) const {
    auto value = AudioInputResult::success(state, stream_->getSampleRate(), 0);
    value.deviceUid = uid_;
    value.deviceChannels = 1;
    value.inputBufferFrames = static_cast<uint32_t>(std::max(0, stream_->getFramesPerBurst()));
    return value;
  }

  const oboe::InputPreset preset_;
  std::string uid_;
  std::shared_ptr<InputCallbacks> callbacks_;
  std::shared_ptr<oboe::AudioStream> stream_;
  bool started_{false};
  std::atomic<bool> stopSampler_{false};
  std::thread sampler_;
};

std::unique_ptr<AudioInputBackend> voicePerformance() {
  return std::make_unique<MonitorInput>(oboe::InputPreset::VoicePerformance);
}
std::unique_ptr<AudioInputBackend> voiceRecognition() {
  return std::make_unique<MonitorInput>(oboe::InputPreset::VoiceRecognition);
}

// Values shared with VoiceMonitorModule.NativeReason.
enum class NativeReason : int32_t {
  Running = 0, Off = 1, Busy = 2, Error = 3, DeviceLost = 4, RouteLatency = 5, NoInput = 6,
  RouteBluetooth = 7, RouteWireless = 8, Permission = 9, RouteUnknown = 10
};

NativeReason reasonFor(std::string_view reason) noexcept {
  if (reason == "route" || reason == "device-lost") return NativeReason::DeviceLost;
  if (reason == "route-latency") return NativeReason::RouteLatency;
  if (reason == "no-input") return NativeReason::NoInput;
  if (reason == "route-bluetooth") return NativeReason::RouteBluetooth;
  if (reason == "route-wireless") return NativeReason::RouteWireless;
  if (reason == "permission") return NativeReason::Permission;
  if (reason == "route-feedback") return NativeReason::RouteUnknown;
  return NativeReason::Error;
}

struct RoutedOutput {
  int32_t id{};
  uint64_t generation{};
};

RoutedOutput routedOutput(SharedAudioService& service) {
  const auto generation = service.outputRouteGeneration();
  const auto host = service.status();
  const auto uid = service.activeOutputUid();
  if (generation != service.outputRouteGeneration() ||
      (host.state != AudioHostState::Open && host.state != AudioHostState::Running))
    return {};
  // Android's Oboe host verifies stream.getDeviceId() equals this UID on
  // open. An absent/closed host has no routed output to classify.
  return {deviceId(uid), generation};
}

std::atomic<uint32_t> captureOwnersConstructed{0};
std::atomic<uint32_t> monitorClientsConstructed{0};

struct MonitorAudio {
  MonitorAudio(SharedAudioService& service, VoiceMonitorCapture::BackendFactory factory)
      : capture(factory), monitor(service, capture) {
    captureOwnersConstructed.fetch_add(1, std::memory_order_relaxed);
    monitorClientsConstructed.fetch_add(1, std::memory_order_relaxed);
  }
  VoiceMonitorCapture capture;
  CommonVoiceMonitor monitor;
};

struct MonitorSession {
  SharedAudioService& service;
  const uint64_t outputGeneration;
  const uint64_t generation;
  const std::string inputUid;
  float gain;
  bool useVoicePerformance;
  std::unique_ptr<MonitorAudio> audio;

  static bool routeVeto(void* context) noexcept {
    const auto& self = *static_cast<const MonitorSession*>(context);
    // Called with the service's control mutex held during admission. This
    // atomic generation is published before Oboe opens the next output, so
    // an unverified reopen cannot render voice even before Java gets unplug.
    return self.service.outputRouteGeneration() != self.outputGeneration;
  }

  VoiceMonitorResult start() {
    audio = std::make_unique<MonitorAudio>(
        service, useVoicePerformance ? voicePerformance : voiceRecognition);
    audio->monitor.setRouteVeto(routeVeto, this);
    return audio->monitor.begin(inputUid, 0, true, gain, generation);
  }

  bool retrySilentInput(VoiceMonitorStatus& status) {
    if (!useVoicePerformance || routeVeto(this) ||
        audio->capture.lastError() != kSilentVoicePerformance) return false;
    useVoicePerformance = false;
    audio.reset(); // Detach the reader and join input before opening again.
    __android_log_print(ANDROID_LOG_INFO, "SingZVoiceMonitor",
                        "VoicePerformance delivered silence; retrying with VoiceRecognition");
    const auto result = start();
    if (result.ok) status = audio->monitor.status();
    else status.reason = result.reason;
    return result.ok;
  }
};

// The JNI control lock serializes even across React instance replacement.
std::mutex monitorMutex;
std::unique_ptr<MonitorSession> running;

jdoubleArray statusArray(JNIEnv* env, NativeReason reason, const VoiceMonitorStatus& status = {},
                         const VoiceMonitorSourceStats& stats = {}) {
  const jdouble values[] = {static_cast<jdouble>(reason), status.latency.roundTripMs,
                          std::clamp(status.peak, 0.f, 1.f),
                          static_cast<double>(stats.missingFrames),
                          static_cast<double>(stats.droppedBlocks)};
  const auto array = env->NewDoubleArray(5);
  if (array) env->SetDoubleArrayRegion(array, 0, 5, values);
  return array;
}

} // namespace

extern "C" JNIEXPORT jlongArray JNICALL
Java_com_singzplayer_VoiceMonitorModule_nativeOutput(JNIEnv* env, jobject) {
  RoutedOutput output;
  try { output = routedOutput(singz::sharedAudioService()); } catch (...) {}
  const jlong values[] = {output.id, static_cast<jlong>(output.generation)};
  const auto array = env->NewLongArray(2);
  if (array) env->SetLongArrayRegion(array, 0, 2, values);
  return array;
}

extern "C" JNIEXPORT jdouble JNICALL
Java_com_singzplayer_VoiceMonitorModule_nativeBegin(JNIEnv*, jobject, jfloat db, jlong generation,
    jint outputId, jlong routeGeneration, jint inputId, jboolean voicePerformanceSupported) {
  std::lock_guard lock(monitorMutex);
  if (running) return -static_cast<double>(NativeReason::Busy);
  if (generation <= 0 || outputId <= 0 || inputId <= 0 || !std::isfinite(db))
    return -static_cast<double>(NativeReason::Error);
  try {
    auto& service = singz::sharedAudioService();
    const auto route = routedOutput(service);
    if (route.id != outputId || route.generation != static_cast<uint64_t>(routeGeneration) ||
        deviceId(service.commonOutputConfig().outputDeviceUid) != outputId)
      return -static_cast<double>(NativeReason::DeviceLost);
    auto session = std::make_unique<MonitorSession>(MonitorSession{
        service, route.generation, static_cast<uint64_t>(generation),
        std::string(kDevicePrefix) + std::to_string(inputId), db, voicePerformanceSupported == JNI_TRUE, {}});
    const auto result = session->start();
    if (!result.ok) return -static_cast<double>(reasonFor(result.reason));
    running = std::move(session);
    return result.latency.roundTripMs;
  } catch (...) {
    return -static_cast<double>(NativeReason::Error);
  }
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_singzplayer_VoiceMonitorModule_nativeSetGain(JNIEnv*, jobject, jfloat gain) {
  std::lock_guard lock(monitorMutex);
  if (!running || !running->audio->monitor.setGain(gain)) return JNI_FALSE;
  running->gain = gain;
  return JNI_TRUE;
}

extern "C" JNIEXPORT jdoubleArray JNICALL
Java_com_singzplayer_VoiceMonitorModule_nativeStatus(JNIEnv* env, jobject) {
  std::lock_guard lock(monitorMutex);
  if (!running) return statusArray(env, NativeReason::Off);
  try {
    if (MonitorSession::routeVeto(running.get())) {
      running.reset();
      return statusArray(env, NativeReason::DeviceLost);
    }
    auto status = running->audio->monitor.status();
    if (!status.running) running->retrySilentInput(status);
    if (status.running)
      return statusArray(env, NativeReason::Running, status, running->audio->capture.source().stats());
    const auto reason = reasonFor(status.reason);
    running.reset();
    return statusArray(env, reason);
  } catch (...) {
    running.reset();
    return statusArray(env, NativeReason::Error);
  }
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_singzplayer_VoiceMonitorModule_nativeEnd(JNIEnv*, jobject, jlong generation, jboolean fade) {
  std::lock_guard lock(monitorMutex);
  if (!running) return JNI_TRUE;
  if (generation <= 0 || running->generation != static_cast<uint64_t>(generation)) return JNI_FALSE;
  try {
    if (fade == JNI_TRUE) (void)running->audio->monitor.end(running->generation);
  } catch (...) {
    // Destruction still detaches the render callback and joins capture.
  }
  running.reset();
  return JNI_TRUE;
}

extern "C" JNIEXPORT jlongArray JNICALL
Java_com_singzplayer_VoiceMonitorModule_nativeConstructionCountsForTest(JNIEnv* env, jobject) {
  const jlong values[] = {captureOwnersConstructed.load(std::memory_order_relaxed),
                         monitorClientsConstructed.load(std::memory_order_relaxed)};
  const auto array = env->NewLongArray(2);
  if (array) env->SetLongArrayRegion(array, 0, 2, values);
  return array;
}
