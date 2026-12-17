#include <cstdio>
#include <cstdlib>
#include <future>
#include <memory>
#include <string_view>
#include <thread>

#include "mobile/native/bindings/android/voice_monitor_jni.cpp"

#define CHECK(expression) do { \
  if (!(expression)) { \
    std::fprintf(stderr, "line %d: %s\n", __LINE__, #expression); \
    std::exit(1); \
  } \
} while (false)

namespace {

class RecordingOutput final : public AudioHostBackend {
 public:
  AudioHostInventory enumerate() const override {
    AudioHostDeviceInfo device;
    device.uid = "android:42";
    device.outputChannels = 2;
    device.nominalSampleRate = 48000;
    return {{device}, {}, device.uid};
  }

  AudioHostResult open(const AudioHostConfig& config, AudioHostRender, void*) override {
    ++opens;
    request = config;
    status_.state = AudioHostState::Open;
    status_.format = {48000, 4096, 192, 0, 2};
    status_.latency.bufferFrames = 192;
    return result();
  }

  AudioHostResult start() override {
    status_.state = AudioHostState::Running;
    return result();
  }

  void stop() noexcept override { status_.state = AudioHostState::Stopped; }
  AudioHostStatus status() const noexcept override { return status_; }

  AudioHostConfig request;
  unsigned opens{};

 private:
  AudioHostResult result() const {
    return {true, AudioHostError::None, status_.state, status_.format, status_.latency, {}};
  }
  AudioHostStatus status_{};
};

void checkOff(JNIEnv& env) {
  const auto status = Java_com_singzplayer_VoiceMonitorModule_nativeStatus(&env, nullptr);
  CHECK(status[0] == 1 && status[1] == 0);
  CHECK(Java_com_singzplayer_VoiceMonitorModule_nativeEnd(&env, nullptr, 1, true));
  CHECK(!Java_com_singzplayer_VoiceMonitorModule_nativeSetGain(&env, nullptr, 0));
  const auto counts = Java_com_singzplayer_VoiceMonitorModule_nativeConstructionCountsForTest(&env, nullptr);
  CHECK(counts[0] == 0 && counts[1] == 0);
}

void offLeavesPlaybackOpenUnchanged() {
  JNIEnv env;
  CHECK(Java_com_singzplayer_VoiceMonitorModule_nativeOutput(&env, nullptr)[0] == 0);
  checkOff(env);

  auto output = std::make_unique<RecordingOutput>();
  auto* physical = output.get();
  auto song = sharedPlaybackBackend(std::move(output), "oboe");
  AudioHostConfig request;
  request.outputDeviceUid = "android:42";
  request.outputChannels = {0, 1};
  request.requestedSampleRate = 48000;
  request.requestedBufferFrames = 192;
  request.maximumFrames = 4096;
  auto render = [](void*, const AudioHostRenderBlock&) noexcept { return true; };
  CHECK(song->open(request, render, physical).ok);
  CHECK(song->start().ok);
  CHECK(Java_com_singzplayer_VoiceMonitorModule_nativeOutput(&env, nullptr)[0] == 42);
  checkOff(env);

  const auto& opened = physical->request;
  CHECK(physical->opens == 1);
  CHECK(opened.inputDeviceUid.empty() && opened.inputChannels.empty());
  CHECK(opened.outputDeviceUid == request.outputDeviceUid);
  CHECK(opened.outputChannels == request.outputChannels);
  CHECK(opened.requestedSampleRate == request.requestedSampleRate);
  CHECK(opened.requestedBufferFrames == request.requestedBufferFrames);
  CHECK(opened.maximumFrames == request.maximumFrames);
  CHECK(opened.maximumAcceptableBufferFrames == 0);
  CHECK(!opened.exclusive && !opened.holdSharedDeviceBuffer);
#if defined(__APPLE__)
  // The host service enables shared CoreAudio buffer consent on macOS.
  CHECK(opened.allowSharedDeviceBufferChange);
#else
  CHECK(!opened.allowSharedDeviceBufferChange);
#endif
}

void callbackDrainFailsClosed() {
  AudioInputCallbackGate gate;
  gate.open();
  CHECK(gate.enter());
  gate.beginClose();

  std::promise<void> releaseEarly;
  auto release = releaseEarly.get_future();
  std::thread callback([&] {
    release.wait_for(3s);
    gate.leave();
  });

  bool hitTimeout = false;
  try {
    drainInputCallbacks(gate);
  } catch (const HostLogAssertion& failure) {
    hitTimeout = std::string_view(failure.what()) == "callback-drain-timeout";
  }
  releaseEarly.set_value();
  callback.join();
  CHECK(hitTimeout);
}

void stopRequestsRequireAStartedStream() {
  for (const bool start : {false, true}) {
    MonitorInput input(oboe::InputPreset::VoiceRecognition);
    AudioInputConfig config;
    config.deviceUid = "android:42";
    auto push = [](void*, const float*, uint32_t, uint64_t, uint64_t,
                   AudioInputTimestampQuality) noexcept { return true; };

    std::shared_ptr<oboe::AudioStream> stream;
    oboe::observeOpenedStream = &stream;
    const auto opened = input.open(config, push, nullptr);
    oboe::observeOpenedStream = nullptr;
    CHECK(opened.ok && stream);
    if (start) CHECK(input.start().ok);

    input.stop();
    CHECK(stream->closes == 1);
    CHECK(stream->stopRequests == (start ? 1u : 0u));
  }
}

} // namespace

int main() {
  offLeavesPlaybackOpenUnchanged();
  CHECK(static_cast<int>(reasonFor("route-bluetooth")) == 7);
  CHECK(static_cast<int>(reasonFor("route-wireless")) == 8);
  CHECK(static_cast<int>(reasonFor("permission")) == 9);
  CHECK(static_cast<int>(reasonFor("route-feedback")) == 10);
  stopRequestsRequireAStartedStream();
  callbackDrainFailsClosed();
  std::puts("Android voice monitor host checks passed");
}
