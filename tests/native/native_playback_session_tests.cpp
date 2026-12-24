#include <native/playback/native_playback_callback.h>
#include <native/playback/native_playback_session.h>
#include <native/playback/shared_audio_service.h>
#include <native/playback/signalsmith_time_pitch.h>
#include <zcore/media/flac_io.h>
#include <zcore/media/wav.h>
#include <zdsp/scheduled_cue_source.h>

#include "allocation_trap.h"
#include "streaming_stage_test_harness.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#include <process.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

#define CHECK(expression)                                                      \
  do {                                                                         \
    if (!(expression)) {                                                       \
      std::fprintf(stderr, "CHECK failed at %s:%d: %s\n", __FILE__, __LINE__,  \
                   #expression);                                               \
      std::abort();                                                            \
    }                                                                          \
  } while (false)

namespace {

int processId() noexcept {
#if defined(_WIN32)
  return _getpid();
#else
  return static_cast<int>(::getpid());
#endif
}

std::string scratch(const char *name) {
  return (std::filesystem::temp_directory_path() /
          (std::string("singz-native-playback-") + std::to_string(processId()) +
           "-" + name))
      .string();
}

int openRead(const std::string &path) noexcept {
#if defined(_WIN32)
  return _open(path.c_str(), _O_RDONLY | _O_BINARY);
#else
  return ::open(path.c_str(), O_RDONLY);
#endif
}

std::string writeWav(const char *name, uint32_t channels,
                     const std::vector<float> &interleaved,
                     uint32_t sampleRate = 48000) {
  const std::string path = scratch(name);
  std::remove(path.c_str());
  singz::WavWriter writer;
  CHECK(channels != 0 && interleaved.size() % channels == 0);
  CHECK(writer.open(path, static_cast<int>(sampleRate),
                    static_cast<int>(channels)));
  CHECK(writer.append(interleaved.data(),
                      static_cast<int64_t>(interleaved.size() / channels)));
  CHECK(writer.finalize());
  return path;
}

float pcm16(float value) {
  return static_cast<float>(std::lrintf(value * 32767.0F)) / 32768.0F;
}

bool near(float actual, float expected, float tolerance = 0.0001F) {
  return std::isfinite(actual) && std::fabs(actual - expected) <= tolerance;
}

struct Trace {
  std::vector<singz::NativePlaybackLifecycleEvent> events;
};

void observe(void *opaque, singz::NativePlaybackLifecycleEvent event) noexcept {
  static_cast<Trace *>(opaque)->events.push_back(event);
}

struct PublicationLatch {
  std::mutex mutex;
  std::condition_variable condition;
  bool enabled{true};
  bool ready{false};
  bool release{false};
};

void blockPublication(void *opaque,
                      singz::NativePlaybackLifecycleEvent event) noexcept {
  if (event != singz::NativePlaybackLifecycleEvent::PrepareReadyToPublish)
    return;
  auto *latch = static_cast<PublicationLatch *>(opaque);
  std::unique_lock<std::mutex> lock(latch->mutex);
  if (!latch->enabled)
    return;
  latch->ready = true;
  latch->condition.notify_all();
  latch->condition.wait(lock, [&] { return latch->release; });
}

void blockProvisionalStart(void *opaque,
                           singz::NativePlaybackLifecycleEvent event) noexcept {
  if (event != singz::NativePlaybackLifecycleEvent::HostStartProvisionalRunning)
    return;
  auto *latch = static_cast<PublicationLatch *>(opaque);
  std::unique_lock<std::mutex> lock(latch->mutex);
  latch->ready = true;
  latch->condition.notify_all();
  latch->condition.wait(lock, [&] { return latch->release; });
}

void waitUntilReady(PublicationLatch *latch) {
  std::unique_lock<std::mutex> lock(latch->mutex);
  latch->condition.wait(lock, [&] { return latch->ready; });
}

void releasePublication(PublicationLatch *latch) {
  std::lock_guard<std::mutex> lock(latch->mutex);
  latch->release = true;
  latch->condition.notify_all();
}

struct StartLatch {
  std::mutex mutex;
  std::condition_variable condition;
  bool entered{false};
  bool release{false};
};

struct StaleTeardownLatch {
  std::mutex mutex;
  std::condition_variable condition;
  bool publicationReady{false};
  bool releasePublication{false};
  bool teardownReady{false};
  bool releaseTeardown{false};
  bool failShutdown{false};
};

void blockStaleTeardown(void *opaque,
                        singz::NativePlaybackLifecycleEvent event) noexcept {
  auto *latch = static_cast<StaleTeardownLatch *>(opaque);
  std::unique_lock<std::mutex> lock(latch->mutex);
  if (event == singz::NativePlaybackLifecycleEvent::PrepareReadyToPublish) {
    latch->publicationReady = true;
    latch->condition.notify_all();
    latch->condition.wait(lock, [&] { return latch->releasePublication; });
  } else if (event == singz::NativePlaybackLifecycleEvent::RunnerShutdown) {
    latch->teardownReady = true;
    latch->condition.notify_all();
    latch->condition.wait(lock, [&] { return latch->releaseTeardown; });
  }
}

void waitStaleLatch(StaleTeardownLatch *latch, bool publication) {
  std::unique_lock<std::mutex> lock(latch->mutex);
  latch->condition.wait(lock, [&] {
    return publication ? latch->publicationReady : latch->teardownReady;
  });
}

void releaseStaleLatch(StaleTeardownLatch *latch, bool publication) {
  std::lock_guard<std::mutex> lock(latch->mutex);
  if (publication)
    latch->releasePublication = true;
  else
    latch->releaseTeardown = true;
  latch->condition.notify_all();
}

bool failStaleRunnerShutdown(void *opaque) noexcept {
  return static_cast<StaleTeardownLatch *>(opaque)->failShutdown;
}

bool exhaustHandoffLeaseSerial(void *opaque) noexcept {
  return opaque != nullptr && *static_cast<bool *>(opaque);
}

bool exhaustUnloadReceiptJournal(void *opaque) noexcept {
  return opaque != nullptr && *static_cast<bool *>(opaque);
}

bool forceTransportTelemetryCollision(void *opaque) noexcept {
  return opaque != nullptr && *static_cast<bool *>(opaque);
}

void waitUntilStartEntered(StartLatch *latch) {
  std::unique_lock<std::mutex> lock(latch->mutex);
  latch->condition.wait(lock, [&] { return latch->entered; });
}

void releaseStart(StartLatch *latch) {
  std::lock_guard<std::mutex> lock(latch->mutex);
  latch->release = true;
  latch->condition.notify_all();
}

struct AllocationFault {
  singz::NativePlaybackAllocationPoint point{
      singz::NativePlaybackAllocationPoint::AfterDecode};
  singz::NativePlaybackInjectedFailure failure{
      singz::NativePlaybackInjectedFailure::None};
  uint32_t hits{0};
};

singz::NativePlaybackInjectedFailure
injectAllocationFailure(void *opaque,
                        singz::NativePlaybackAllocationPoint point) noexcept {
  auto *fault = static_cast<AllocationFault *>(opaque);
  if (fault->point != point || fault->hits++ != 0)
    return singz::NativePlaybackInjectedFailure::None;
  return fault->failure;
}

struct CallbackCapture {
  singz::AudioHostRender callback{nullptr};
  void *context{nullptr};
};

class ManualOutputBackend final : public singz::AudioHostBackend {
public:
  // The open's route check. Unset, it answers from enumerate() through the
  // base class, as a backend with no override of its own does; set, it
  // stands in for a platform that asks the one endpoint.
  std::function<std::optional<singz::AudioHostDeviceInfo>(const std::string &)>
      describe;
  std::optional<singz::AudioHostDeviceInfo>
  describeOutputDevice(const std::string &uid) const override {
    ++describes;
    return describe ? describe(uid)
                    : singz::AudioHostBackend::describeOutputDevice(uid);
  }

  singz::AudioHostInventory enumerate() const override {
    ++enumerations;
    singz::AudioHostDeviceInfo device;
    device.uid = "manual:output";
    device.label = "Manual output";
    device.defaultOutput = true;
    device.outputChannels = 2;
    device.nominalSampleRate = 48000.0;
    device.sampleRateRanges = {{48000.0, 48000.0}};
    device.bufferFrames = {1, 512, 2, 1};
    device.direction = singz::AudioHostEndpointDirection::Output;
    device.transport = singz::AudioHostTransport::BuiltIn;
    return {{std::move(device)}, {}, "manual:output"};
  }

  singz::AudioHostResult open(const singz::AudioHostConfig &config,
                              singz::AudioHostRender render,
                              void *renderContext) override {
    lastConfig = config;
    ++opens;
    terminalCause.reset();
    if (throwOpenAfterHiddenMutation) {
      callback = render;
      context = renderContext;
      hiddenOpenResources = true;
      state = singz::AudioHostState::Closed;
      throw std::runtime_error("injected hidden open exception");
    }
    if (throwOpen)
      throw std::runtime_error("injected open exception");
    if (failOpen) {
      terminalCause.publish(singz::AudioHostTerminalReason::ProviderFailure,
                            singz::AudioHostTerminalProducer::Provider);
      state = singz::AudioHostState::Error;
      return {false, singz::AudioHostError::ProviderFailure,
              state, {},
              {},    "injected open failure"};
    }
    if (!config.inputDeviceUid.empty() || !config.inputChannels.empty() ||
        config.outputDeviceUid != "manual:output" ||
        config.outputChannels != std::vector<uint32_t>({0, 1}) ||
        config.requestedSampleRate != 48000.0 || render == nullptr) {
      state = singz::AudioHostState::Error;
      return {false, singz::AudioHostError::InvalidConfiguration,
              state, {},
              {},    "bad fixture config"};
    }
    callback = render;
    context = renderContext;
    if (capture != nullptr) {
      capture->callback = render;
      capture->context = renderContext;
    }
    const uint32_t openedMaximum =
        actualMaximumFrames == 0 ? config.maximumFrames : actualMaximumFrames;
    const uint32_t openedNominal = actualNominalBufferFrames == 0
                                       ? std::min<uint32_t>(2, openedMaximum)
                                       : actualNominalBufferFrames;
    format = {48000.0,
              openedMaximum,
              openedNominal,
              0,
              2,
              true,
              true,
              singz::AudioHostAccessMode::Shared};
    latency = {0, 2, 2, 0};
    state = singz::AudioHostState::Open;
    ++streamGeneration;
    if (cancelOnOpen != nullptr)
      cancelOnOpen->store(true, std::memory_order_release);
    return {true, singz::AudioHostError::None, state, format, latency, {}};
  }

  singz::AudioHostResult setBufferFrames(uint32_t frames,uint32_t maximum=0) override {
    if(maximum && frames>maximum)return {false,singz::AudioHostError::InvalidConfiguration,state,format,latency,{}};
    format.nominalBufferFrames=latency.bufferFrames=frames;
    return {true,singz::AudioHostError::None,state,format,latency,{}};
  }
  singz::AudioHostResult start() override {
    ++starts;
    if (failStart) {
      terminalCause.publish(singz::AudioHostTerminalReason::ProviderFailure,
                            singz::AudioHostTerminalProducer::Provider);
      state = singz::AudioHostState::Error;
      return {false,   singz::AudioHostError::ProviderFailure,
              state,   format,
              latency, "injected start failure"};
    }
    if (state != singz::AudioHostState::Open)
      return {false,   singz::AudioHostError::InvalidState,
              state,   format,
              latency, "not open"};
    state = singz::AudioHostState::Running;
    if (throwStartAfterHiddenMutation) {
      hiddenStartResources = true;
      state = singz::AudioHostState::Stopped;
      throw std::runtime_error("injected hidden start exception");
    }
    if (throwStart)
      throw std::runtime_error("injected start exception");
    if (renderTerminalDuringStart)
      CHECK(!drive(0));
    if (startLatch != nullptr) {
      std::unique_lock<std::mutex> lock(startLatch->mutex);
      startLatch->entered = true;
      startLatch->condition.notify_all();
      startLatch->condition.wait(lock, [&] { return startLatch->release; });
    }
    return {true, singz::AudioHostError::None, state, format, latency, {}};
  }

  // Hold and release the stream the way the Android host does: no close, no
  // reopen, the render context untouched. drive() renders nothing while held
  // (it checks Running), which is exactly the silence a real paused stream
  // gives. `refuseSuspend` models a backend that cannot hold a stream.
  singz::AudioHostResult suspend() override {
    ++suspends;
    if (refuseSuspend || state != singz::AudioHostState::Running)
      return {false,   singz::AudioHostError::InvalidState,
              state,   format,
              latency, "not running"};
    state = singz::AudioHostState::Suspended;
    return {true, singz::AudioHostError::None, state, format, latency, {}};
  }

  singz::AudioHostResult resume() override {
    ++resumes;
    if (state != singz::AudioHostState::Suspended)
      return {false,   singz::AudioHostError::InvalidState,
              state,   format,
              latency, "not suspended"};
    state = singz::AudioHostState::Running;
    return {true, singz::AudioHostError::None, state, format, latency, {}};
  }

  void stop() noexcept override {
    ++stops;
    if (renderDuringStop && state == singz::AudioHostState::Running) {
      stopRenderSucceeded = true;
      for (uint32_t i = 0; i < stopRenderCallbacks; ++i)
        stopRenderSucceeded = drive(256) && stopRenderSucceeded;
    }
    if (graphTerminalDuringStop && renderingGraph() != nullptr) {
      auto *graph = renderingGraph();
      graph->firstTerminalCause.publish(
          singz::AudioHostTerminalReason::RouteChanged,
          singz::AudioHostTerminalProducer::GraphCallback);
    }
    if (providerTerminalDuringStop) {
      terminalCause.publish(singz::AudioHostTerminalReason::Interrupted,
                            singz::AudioHostTerminalProducer::Provider);
    }
    hiddenOpenResources = false;
    hiddenStartResources = false;
    callback = nullptr;
    context = nullptr;
    state = uncertainStop ? singz::AudioHostState::Error
                          : singz::AudioHostState::Stopped;
    if (uncertainStop)
      terminalCause.publish(singz::AudioHostTerminalReason::ProviderFailure,
                            singz::AudioHostTerminalProducer::Provider);
  }

  singz::AudioHostStatus status() const noexcept override {
    ++statusCalls;
    singz::AudioHostStatus result;
    result.state = state;
    const auto terminal = terminalCause.current();
    result.terminalReason = terminal.reason;
    result.terminalOrdinal = terminal.ordinal;
    result.format = format;
    result.latency = latency;
    result.routeGeneration = routeGeneration;
    result.streamGeneration = streamGeneration;
    result.callbacks = callbacks;
    result.renderedFrames = renderedFrames;
    result.xruns = xruns;
    result.deadlineMisses = deadlineMisses;
    result.discontinuities = discontinuities;
    result.renderFailures = renderFailures;
    return result;
  }

  bool drive(uint32_t frames, uint32_t discontinuity = 0) {
    CHECK(frames <= left.size());
    const uint32_t cleared = std::max<uint32_t>(frames, 1);
    std::fill_n(left.data(), cleared, 0.0F);
    std::fill_n(right.data(), cleared, 0.0F);
    if (state != singz::AudioHostState::Running)
      return false;
    std::fill_n(left.data(), frames, 7.0F);
    std::fill_n(right.data(), frames, 7.0F);
    float *output[]{left.data(), right.data()};
    singz::AudioHostRenderBlock block{nullptr,
                                      output,
                                      0,
                                      2,
                                      frames,
                                      format.maximumFrames,
                                      48000.0,
                                      1,
                                      routeGeneration,
                                      streamGeneration,
                                      callbacks,
                                      0,
                                      0,
                                      false,
                                      false,
                                      renderedFrames,
                                      renderedFrames * 1000,
                                      true,
                                      true,
                                      renderedFrames * 1000,
                                      discontinuity,
                                      true};
    ++callbacks;
    if (discontinuity != 0)
      ++discontinuities;
    const bool ok = callback != nullptr && callback(context, block);
    if (ok) {
      if (captureOutput)
        outputTrace.insert(outputTrace.end(), left.begin(),
                           left.begin() + frames);
      renderedFrames += frames;
    } else
      ++renderFailures;
    return ok;
  }

  void seedUptime(uint64_t frame) noexcept {
    renderedFrames = frame;
    callbacks = frame / 256;
  }

  void setTerminal(singz::AudioHostTerminalReason reason) noexcept {
    terminalCause.publish(reason, singz::AudioHostTerminalProducer::Provider);
    state = reason == singz::AudioHostTerminalReason::MediaServicesLost
                ? singz::AudioHostState::DeviceLost
                : singz::AudioHostState::Error;
  }

  // The host's context is the session's render router; the generation that
  // is rendering hangs off it.
  singz::NativePlaybackCallbackState *renderingGraph() const noexcept {
    auto *router = static_cast<singz::NativePlaybackRenderRouter *>(context);
    return router == nullptr ? nullptr
                             : router->current.load(std::memory_order_acquire);
  }

  void setGraphTerminal(singz::AudioHostTerminalReason reason) noexcept {
    auto *graph = renderingGraph();
    CHECK(graph != nullptr);
    graph->firstTerminalCause.publish(
        reason, singz::AudioHostTerminalProducer::GraphCallback);
  }

  void injectHostDiagnostics() noexcept {
    xruns = 3;
    deadlineMisses = 4;
    renderFailures = 5;
  }

  void setPresentationLatency(uint32_t outputDeviceFrames,
                              uint32_t bufferFrames,
                              uint32_t externalRouteFrames) noexcept {
    latency.outputDeviceFrames = outputDeviceFrames;
    latency.bufferFrames = bufferFrames;
    latency.externalRouteFrames = externalRouteFrames;
  }

  void reanchorRouteAndStream() noexcept {
    ++routeGeneration;
    ++streamGeneration;
  }

  void advanceRouteIdentityOnly() noexcept { ++routeGeneration; }

  void advanceStreamIdentityOnly() noexcept { ++streamGeneration; }

  bool failOpen{false};
  bool failStart{false};
  bool throwOpen{false};
  bool throwOpenAfterHiddenMutation{false};
  bool throwStartAfterHiddenMutation{false};
  bool throwStart{false};
  bool uncertainStop{false};
  bool renderTerminalDuringStart{false};
  bool graphTerminalDuringStop{false};
  bool renderDuringStop{false};
  bool stopRenderSucceeded{false};
  uint32_t stopRenderCallbacks{1};
  bool providerTerminalDuringStop{false};
  bool hiddenOpenResources{false};
  bool hiddenStartResources{false};
  std::atomic<bool> *cancelOnOpen{nullptr};
  StartLatch *startLatch{nullptr};
  // Test-owned copy of what open() was handed, for a test that must keep
  // calling the callback after this backend (and its session) are gone.
  CallbackCapture *capture{nullptr};
  uint32_t actualMaximumFrames{0};
  uint32_t actualNominalBufferFrames{0};
  uint32_t stops{0};
  // Atomic because ONE test drives this fake from a second thread while the
  // main thread seeks (twoSeeksRacedAgainstTheCallbackNeverWedge): these are
  // the fields drive() writes and status() reads, and TSAN caught the race on
  // `callbacks`. std::atomic's operators keep every use site reading as it
  // did. What is NOT covered: `format`, `latency`, the buffers and the
  // control-path counters stay plain, and they are safe only because that one
  // test opens before it starts its thread and unloads after it joins, and
  // reaches no host method in between. A second threaded-drive test of a
  // different shape has to check that for itself rather than assume the class
  // is thread-safe — it is not.
  mutable std::atomic<uint32_t> statusCalls{0};
  mutable uint32_t enumerations{0};
  mutable uint32_t describes{0};
  uint32_t opens{0};
  uint32_t starts{0};
  uint32_t suspends{0};
  uint32_t resumes{0};
  bool refuseSuspend{false};
  bool captureOutput{false};
  std::vector<float> outputTrace;
  singz::AudioHostConfig lastConfig{};
  std::array<float, 1024> left{};
  std::array<float, 1024> right{};

private:
  singz::AudioHostRender callback{nullptr};
  void *context{nullptr};
  std::atomic<singz::AudioHostState> state{singz::AudioHostState::Closed};
  singz::AudioHostTerminalCauseLatch terminalCause{};
  singz::AudioHostFormat format{};
  singz::AudioHostLatency latency{};
  std::atomic<uint64_t> routeGeneration{1};
  std::atomic<uint64_t> streamGeneration{0};
  std::atomic<uint64_t> callbacks{0};
  std::atomic<uint64_t> renderedFrames{0};
  std::atomic<uint64_t> xruns{0};
  std::atomic<uint64_t> deadlineMisses{0};
  std::atomic<uint64_t> discontinuities{0};
  std::atomic<uint64_t> renderFailures{0};
};

singz::NativePlaybackPrepareConfig config() {
  singz::NativePlaybackPrepareConfig result;
  result.outputDeviceUid = "manual:output";
  result.outputChannels = {0, 1};
  result.requestedSampleRate = 48000.0;
  result.maximumFrames = 512;
  return result;
}

singz::NativePlaybackLaneSource lane(const char *id, const std::string &path,
                                     float gain = 1.0F, bool muted = false,
                                     bool solo = false) {
  return {id, singz::OwnedFileDescriptor(openRead(path)), gain, muted, solo, {}};
}

const singz::NativePlaybackGraphSnapshot &
graphSnapshot(const singz::NativePlaybackStatus &status) {
  CHECK(status.graphSnapshot != nullptr);
  CHECK(status.graphSnapshot->nodes.size() == status.graphNodeCount);
  CHECK(status.graphSnapshot->connections.size() ==
        status.graphConnectionCount);
  CHECK(status.graphSnapshot->latencyCompensatedConnectionCount ==
        status.latencyCompensatedEdgeCount);
  CHECK(status.graphSnapshot->outputLatencyFrames == status.graphLatencyFrames);
  return *status.graphSnapshot;
}

// Identical project audio must not depend on how long the output host has run.
// Exercise both host and transport frame domains, across 2^32 and at the field
// counter. A nonperiodic stereo signal exposes quantized/duplicated samples.
void playbackIsIndependentOfHostUptime() {
  std::vector<float> pcm(16384 * 2);
  for (size_t frame = 0; frame < pcm.size() / 2; ++frame) {
    pcm[2 * frame] = 0.3F * std::sin(double(frame) * 0.173);
    pcm[2 * frame + 1] = 0.2F * std::cos(double(frame) * 0.117);
  }
  const auto wav = writeWav("uptime.wav", 2, pcm);
  const auto render = [&](uint64_t origin) {
    auto backend = std::make_unique<ManualOutputBackend>();
    auto *fake = backend.get();
    fake->seedUptime(origin);
    singz::NativePlaybackTestHooks hooks;
    hooks.initialContinuousFrame = origin;
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    std::vector<singz::NativePlaybackLaneSource> lanes;
    lanes.push_back(lane("song", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok);
    std::vector<float> result;
    uint64_t elapsed = 0;
    const auto block = [&](uint32_t frames) {
      CHECK(fake->drive(frames));
      result.insert(result.end(), fake->left.begin(), fake->left.begin() + frames);
      result.insert(result.end(), fake->right.begin(), fake->right.begin() + frames);
      elapsed += frames;
      const auto status = session.status();
      CHECK(status.continuousFrame == origin + elapsed);
      CHECK(status.host.renderFailures == 0);
    };
    for (unsigned index = 0; index < 16; ++index) block(256);
    CHECK(session.pause(1).ok);
    block(256);
    CHECK(session.resume(1).ok);
    block(256);
    CHECK(session.seek(1, 768).ok);
    block(127);
    CHECK(session.setLoop(1, 512, 1536).ok);
    for (unsigned index = 0; index < 12; ++index) block(256);
    CHECK(session.status().loopCount > 0);
    CHECK(session.unload(1).ok);
    return result;
  };
  const auto reference = render(0);
  for (uint64_t origin : {uint64_t{3000000000}, uint64_t{4071732224},
                          (uint64_t{1} << 32) - 512,
                          (uint64_t{1} << 32) + 257})
    CHECK(render(origin) == reference);
  std::remove(wav.c_str());
  std::puts("Playback uptime: 4 large offsets, stereo output bit-identical");
}

// A mono recording and a mono stem traverse the same channel matrix. Assert
// absolute per-channel gain too: equal but jointly attenuated lanes is a bug.
void monoStemAndVoiceTakeHaveIdenticalChannelLevels() {
  const std::string wav=writeWav("mono-lane-parity.wav",1,std::vector<float>(4096,1.0F));
  std::array<std::array<float,2>,2> levels{};
  const char *ids[]{"stem","voice:take"};
  for(size_t index=0;index<2;++index) {
    auto backend=std::make_unique<ManualOutputBackend>();auto *fake=backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto request=config();request.masterGain=0.25F;
    std::vector<singz::NativePlaybackLaneSource> lanes;lanes.push_back(lane(ids[index],wav));
    CHECK(session.prepare(std::move(request),std::move(lanes),1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok);
    CHECK(fake->drive(128));
    for(size_t frame=0;frame<128;++frame) {
      CHECK(near(fake->left[frame],pcm16(1.0F)*0.25F,0.000001F));
      CHECK(near(fake->right[frame],pcm16(1.0F)*0.25F,0.000001F));
    }
    levels[index]={fake->left[127],fake->right[127]};
    CHECK(session.unload(1).ok);
  }
  CHECK(levels[0]==levels[1]);
  std::remove(wav.c_str());
}

void outputMeterSeparatesStereoEnergyFromPeaks() {
  std::vector<float> pcm(4096, 0.0F);
  for (size_t frame = 0; frame < pcm.size() / 2; frame += 4) {
    pcm[frame * 2] = 0.5F;
    pcm[frame * 2 + 1] = -0.5F;
  }
  const auto wav = writeWav("meter-energy.wav", 2, pcm);
  auto backend = std::make_unique<ManualOutputBackend>();
  auto *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  std::vector<singz::NativePlaybackLaneSource> lanes;
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  CHECK(fake->drive(512, singz::AudioHostDiscontinuityStart));
  const auto meter = session.outputMeter();
  CHECK(meter.available && near(meter.peak, 0.5F, 0.002F));
  CHECK(near(meter.rms, 0.25F, 0.002F));
  CHECK(meter.clippedBlocks == 0);
  CHECK(session.unload(1).ok);
  std::remove(wav.c_str());
}

const singz::NativePlaybackGraphNodeStatus *
graphNode(const singz::NativePlaybackGraphSnapshot &graph,
          const char *label) {
  const auto found = std::find_if(
      graph.nodes.begin(), graph.nodes.end(), [&](const auto &node) {
        return node.label == label;
      });
  return found == graph.nodes.end() ? nullptr : &*found;
}

const singz::NativePlaybackGraphNodeStatus *
graphNodeById(const singz::NativePlaybackGraphSnapshot &graph, uint64_t id) {
  const auto found = std::find_if(
      graph.nodes.begin(), graph.nodes.end(),
      [id](const auto &node) { return node.id == id; });
  return found == graph.nodes.end() ? nullptr : &*found;
}

const singz::NativePlaybackGraphNode *documentNode(
    const singz::NativePlaybackGraphDocument &document, zdsp::NodeTypeId type,
    const char *bindingKind = nullptr, const char *laneId = nullptr,
    const char *inputPort = nullptr) {
  const auto found = std::find_if(
      document.nodes.begin(), document.nodes.end(), [&](const auto &node) {
        if (!singz::nativePlaybackGraphTypeEqual(node.type, type))
          return false;
        if (bindingKind != nullptr &&
            (!node.binding.has_value() ||
             node.binding->kind != bindingKind))
          return false;
        if (laneId != nullptr &&
            (!node.binding.has_value() || node.binding->laneId != laneId))
          return false;
        return inputPort == nullptr ||
               std::any_of(node.inputs.begin(), node.inputs.end(),
                           [inputPort](const auto &port) {
                             return port.id == inputPort;
                           });
      });
  return found == document.nodes.end() ? nullptr : &*found;
}

const singz::NativePlaybackGraphConnectionStatus *
graphConnection(const singz::NativePlaybackGraphSnapshot &graph,
                uint64_t sourceNode, uint64_t destinationNode,
                uint32_t destinationBus = 0) {
  const auto found = std::find_if(
      graph.connections.begin(), graph.connections.end(),
      [&](const auto &connection) {
        return connection.sourceNodeId == sourceNode &&
               connection.destinationNodeId == destinationNode &&
               connection.destinationBus == destinationBus;
      });
  return found == graph.connections.end() ? nullptr : &*found;
}

// Streamed lanes against decoded lanes, through the whole session.
//
// The pieces below this have their own tests; what only the session can answer
// is whether a singer hears the same song. So the SAME flac is played twice
// through the same graph — once decoded, once streamed — and the two captured
// outputs must agree sample for sample. Anything less and the two paths are
// not interchangeable, whatever the benchmarks say.
// Seeks, loop wraps, a seek while paused and a mid-song start never play a
// streamed lane's silence. Measured on the RK3588 Box before this: ~20-27
// starved blocks per lane per seek, ~10-14 per lane per wrap of a 4 s loop and
// 2-8 per lane on a Play, every one of them a render block of silence the
// singer hears as a dropout while the transport, the bar and every hard
// counter say all is well. The feeder used to learn of a jump only from the
// first block that played silence at the target; now the session stages the
// target before it queues a seek, the feeder keeps a loop's head ready, and
// the transport swaps each lane's window at the slice the position jumps.
// 44.1 kHz stems into a 48 kHz device and 256-frame callbacks, as the Box
// plays them; the feeder runs on its own thread at ~10x realtime.
// Stop cancels streamed position changes, but a decoded seek already owns
// its source move. Its time-pitch plan must still arm in a [Seek, Stop] drain.
void decodedSeekThenStopKeepsItsTimePitchBoundaryPrepared() {
  std::vector<float> tone(96000);
  for (size_t i = 0; i < tone.size(); ++i)
    tone[i] = 0.25F * std::sin(static_cast<double>(i) * 0.031);
  const auto path = writeWav("decoded-seek-stop.wav", 1, tone);
  for (const bool tempoOnly : {false, true}) {
    auto backend = std::make_unique<ManualOutputBackend>();
    auto* fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto request = config();
    request.streamLanes = false;
    request.transposeSemitones = tempoOnly ? 0.0 : 2.0;
    request.playbackRate = tempoOnly ? 0.75 : 1.0;
    const auto prepare = [&](uint64_t generation) {
      std::vector<singz::NativePlaybackLaneSource> lanes;
      lanes.push_back(lane("lead", path));
      return session.prepare(request, std::move(lanes), generation);
    };
    CHECK(prepare(1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok);
    for (int i = 0; i < 8; ++i) CHECK(fake->drive(256));
    const auto before = session.status();
    CHECK(before.graphLatencyFrames > 0 && !before.lanes[0].streamed);
    CHECK(session.seek(1, 24000).ok);
    fake->renderDuringStop = true;
    fake->stopRenderCallbacks = 2;
    CHECK(session.stop(1).ok);
    const auto stopped = session.status();
    std::fprintf(stderr, "decoded Seek/Stop (%s): detail=%u, failures=%llu\n",
        tempoOnly ? "tempo" : "transpose", stopped.graphStatusDetail,
        static_cast<unsigned long long>(stopped.adapterRenderFailures));
    CHECK(stopped.graphStatusDetail != 202 && stopped.adapterRenderFailures == 0);
    CHECK(fake->stopRenderSucceeded);
    CHECK(stopped.transportState == singz::NativePlaybackTransportState::Stopped);
    CHECK(stopped.renderedProjectFrame == 24000 && stopped.seekCount == 1);
    CHECK(stopped.timePitchAnchorsPublished > before.timePitchAnchorsPublished);
    CHECK(session.unload(1).ok);

    // Public Stop cancels the generation; the next Play prepares a fresh one.
    // It must start normally, advance at the requested rate, and render sound.
    fake->renderDuringStop = false;
    CHECK(prepare(2).ok);
    CHECK(session.openOutput(2).ok && session.start(2).ok);
    for (int i = 0; i < 80; ++i) CHECK(fake->drive(256));
    const auto restarted = session.status();
    CHECK(restarted.graphStatusDetail != 202 && restarted.adapterRenderFailures == 0);
    CHECK(restarted.transportState == singz::NativePlaybackTransportState::Playing);
    CHECK(restarted.renderedProjectFrame == (tempoOnly ? 15360 : 20480));
    CHECK(std::any_of(fake->left.begin(), fake->left.begin() + 256,
                      [](float sample) { return std::abs(sample) > 0.001F; }));
    CHECK(session.unload(2).ok);
  }
  std::remove(path.c_str());
}

// A streamed loop caps the feeder's fill at the loop end. Replacing the loop
// with a longer non-looping region while paused (what GPUI does when looping is
// turned off with a selection kept) must lift that cap, or playback runs past
// the old end into audio that was never decoded.
void nonLoopingRegionPastAStreamedLoopEndDoesNotStarve() {
  std::vector<float> tone(800000, 0.25F);
  const auto path = writeWav("loop-to-region.wav", 1, tone, 48000);
  auto backend = std::make_unique<ManualOutputBackend>();
  auto *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto request = config();
  request.streamLanes = true;
  std::vector<singz::NativePlaybackLaneSource> lanes;
  lanes.push_back(lane("lead", path));
  CHECK(session.prepare(std::move(request), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  for (int i = 0; i < 40; ++i) {
    CHECK(fake->drive(256));
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
  const uint64_t loopEnd = 140000;
  CHECK(session.setLoop(1, 100000, static_cast<int64_t>(loopEnd)).ok);
  // Play naturally up to just short of the loop end (a seek's own stage would
  // decode past it and hide the cap): the feeder then fills only to B + 2.
  CHECK(session.seek(1, 100000).ok);
  for (int i = 0; i < 2000 && session.status().renderedProjectFrame < static_cast<int64_t>(loopEnd) - 1500; ++i) {
    CHECK(fake->drive(256));
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
  CHECK(session.status().renderedProjectFrame >= static_cast<int64_t>(loopEnd) - 1500);
  CHECK(session.status().renderedProjectFrame < static_cast<int64_t>(loopEnd));
  CHECK(session.pause(1).ok);
  CHECK(fake->drive(256));
  std::this_thread::sleep_for(std::chrono::milliseconds(700));  // feeder idles, fill capped at the loop end
  CHECK(session.setRegion(1, 100000, 300000, false).ok);
  std::this_thread::sleep_for(std::chrono::milliseconds(15));
  CHECK(session.resume(1).ok);
  const auto before = session.status().lanes[0].starvedBlocks;
  bool soundPastEnd = false;
  for (int i = 0; i < 200; ++i) {
    CHECK(fake->drive(256));
    if (session.status().renderedProjectFrame > static_cast<int64_t>(loopEnd) + 4000)
      soundPastEnd = soundPastEnd || std::any_of(fake->left.begin(), fake->left.begin() + 256,
          [](float v) { return std::abs(v) > 0.001F; });
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  const auto status = session.status();
  CHECK(status.renderedProjectFrame > static_cast<int64_t>(loopEnd) + 4000);
  CHECK(status.lanes[0].starvedBlocks == before);
  CHECK(soundPastEnd);
  CHECK(session.unload(1).ok);
  std::remove(path.c_str());
}

void streamingSeekReturnsBeforeDecoder(bool delayed = false) {
  streaming_test::HangWatchdog watchdog(
      delayed ? "streamingSeekReturnsBeforeDecoder (1500 ms)"
              : "streamingSeekReturnsBeforeDecoder");
  streaming_test::StageGate gate;
  gate.delayed = delayed;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &gate;
  hooks.beforeStreamingStageDecode = streaming_test::StageGate::beforeDecode;
  hooks.observeStreamingStage = streaming_test::StageGate::observe;
  std::vector<float> tone(1500000, 0.25F);
  // This gate tests command ordering, not sanitizer resampler throughput.
  // Resampled seek/stage recovery is covered by streamedJumpsNeverStarve and
  // the feeder's sample-exact checkJumpsNeverStarve(44100, 48000) campaign.
  const auto path = writeWav("slow-stage.wav", 1, tone, 48000);
  auto backend = std::make_unique<ManualOutputBackend>();
  auto* fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto request = config();
  request.streamLanes = true;
  std::vector<singz::NativePlaybackLaneSource> lanes;
  lanes.push_back(lane("lead", path));
  CHECK(session.prepare(std::move(request), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  for (int i = 0; i < 8; ++i) CHECK(fake->drive(256));
  watchdog.phase("wait for valid waveform");
  gate.waitState([&] {
    const auto peaks = session.lanePeaks(1);
    return peaks.ok && peaks.lanes.size() == 1 && peaks.lanes[0].valid;
  });

  // No helper can release this gate. A returning control call proves it did
  // not wait for the in-flight stage decode. Retain the branch's latency
  // budgets as additional assertions alongside that deterministic proof.
  gate.arm();
  const auto seekCallAt = std::chrono::steady_clock::now();
  CHECK(session.seek(1, 1000000).ok);
  CHECK(std::chrono::steady_clock::now() - seekCallAt < std::chrono::milliseconds(50));
  const auto gateWaitAt = std::chrono::steady_clock::now();
  watchdog.phase("wait for initial decoder gate");
  gate.waitEntered();
  CHECK(std::chrono::steady_clock::now() - gateWaitAt < std::chrono::milliseconds(100));
  watchdog.phase("setLoop while decoder held");
  const auto loopCallAt = std::chrono::steady_clock::now();
  CHECK(session.setLoop(1, 200000, 1400000).ok);
  CHECK(std::chrono::steady_clock::now() - loopCallAt < std::chrono::milliseconds(50));
  watchdog.phase("clearLoop while decoder held");
  const auto clearLoopAt = std::chrono::steady_clock::now();
  CHECK(session.clearLoop(1).ok);
  CHECK(std::chrono::steady_clock::now() - clearLoopAt < std::chrono::milliseconds(50));
  CHECK(session.setLoop(1, 200000, 1400000).ok);
  watchdog.phase("lanePeaks while decoder held");
  const auto peaks = session.lanePeaks(1);
  CHECK(peaks.ok && peaks.lanes.size() == 1 && peaks.lanes[0].valid);
  watchdog.phase("status while decoder held");
  CHECK(session.status().generation == 1);
  watchdog.phase("scrub while decoder held");
  for (int i = 0; i < 128; ++i) {
    const auto callAt = std::chrono::steady_clock::now();
    CHECK(session.seek(1, 500000 + i * 1000).ok);
    CHECK(std::chrono::steady_clock::now() - callAt < std::chrono::milliseconds(50));
    CHECK(fake->drive(64));
  }
  const auto waiting = session.status();
  CHECK(waiting.seekCount == 0);
  CHECK(waiting.renderedProjectFrame == 2048 + 8192);
  CHECK(waiting.renderedProjectFrame < 100000);
  CHECK(!waiting.loopEnabled);
  CHECK(waiting.lanes[0].starvedBlocks == 0);
  CHECK(gate.entryCount() == 1);

  const auto landStaged = [&](uint64_t frame, uint64_t expectedSeekCount) {
    const auto previousSeekCount = session.status().seekCount;
    uint64_t serial = 0;
    for (;;) {
      watchdog.phase("wait for Armed landing");
      serial = gate.waitEvent(1, frame, serial);
      CHECK(fake->drive(256));
      const auto landed = session.status();
      if (landed.seekCount == expectedSeekCount) {
        CHECK(landed.renderedProjectFrame == static_cast<int64_t>(frame + 256));
        return landed;
      }
      // kStageStale can reclaim a stage before the callback claims it. Only a
      // newer Armed event permits another callback; retries spend no timeout
      // frames while waiting for the feeder.
      CHECK(landed.seekCount == previousSeekCount);
    }
  };
  gate.release();
  auto after = landStaged(627000, 129);
  CHECK(after.seekCount == 129);
  CHECK(after.renderedProjectFrame == 627000 + 256);
  CHECK(after.renderedProjectFrame >= 627000 && after.renderedProjectFrame < 700000);
  CHECK(after.lanes[0].stagedJumps <= 3);
  CHECK(after.lanes[0].stagedJumps > 0 && after.lanes[0].starvedBlocks == 0);
  CHECK(after.loopEnabled);
  watchdog.phase("wait for Adopted final scrub");
  gate.waitEvent(2, 627000);
  CHECK(session.status().lanes[0].stagedJumps == waiting.lanes[0].stagedJumps + 1);
  watchdog.phase("render inside staged window");
  for (int i = 0; i < 100; ++i) CHECK(fake->drive(256));
  after = session.status();
  CHECK(after.renderedProjectFrame == 627256 + 25600);
  CHECK(after.lanes[0].starvedBlocks == 0);

  CHECK(session.clearLoop(1).ok && fake->drive(256));
  const auto parkedFrame = session.status().renderedProjectFrame;
  gate.arm();
  CHECK(session.seek(1, 1100000).ok);
  const auto pauseGateAt = std::chrono::steady_clock::now();
  watchdog.phase("wait for pause decoder gate");
  gate.waitEntered();
  CHECK(std::chrono::steady_clock::now() - pauseGateAt < std::chrono::seconds(1));
  watchdog.phase("pause and resume while decoder held");
  CHECK(session.pause(1).ok && fake->drive(256));
  const auto checkPaused = [&] {
    const auto paused = session.status();
    CHECK(paused.transportState == singz::NativePlaybackTransportState::Paused);
    CHECK(paused.seekCount == 129);
    CHECK(paused.renderedProjectFrame == parkedFrame);
    CHECK(paused.renderedProjectFrame < 700000);
  };
  checkPaused();
  CHECK(std::all_of(fake->left.begin(), fake->left.begin() + 256,
                    [](float sample) { return sample == 0.0F; }));
  CHECK(std::all_of(fake->right.begin(), fake->right.begin() + 256,
                    [](float sample) { return sample == 0.0F; }));
  CHECK(session.resume(1).ok);
  for (int i = 0; i < 2; ++i) {
    CHECK(fake->drive(256));
    checkPaused();
  }
  gate.release();
  const auto resumed = landStaged(1100000, 130);
  CHECK(resumed.transportState == singz::NativePlaybackTransportState::Playing);
  CHECK(resumed.renderedProjectFrame == 1100256);
  CHECK(resumed.seekCount == 130 && resumed.renderedProjectFrame >= 1100000 &&
        resumed.renderedProjectFrame < 1200000);
  CHECK(resumed.lanes[0].starvedBlocks == 0);

  // The host's final callback is silent even while the next seek is blocked.
  const auto beforeStop = session.status();
  gate.arm();
  CHECK(session.seek(1, 200000).ok);
  const auto stopGateAt = std::chrono::steady_clock::now();
  watchdog.phase("wait for stop decoder gate");
  gate.waitEntered();
  CHECK(std::chrono::steady_clock::now() - stopGateAt < std::chrono::seconds(1));
  watchdog.phase("stop while decoder held");
  fake->renderDuringStop = true;
  CHECK(session.stop(1).ok);
  CHECK(fake->stopRenderSucceeded);
  CHECK(std::all_of(fake->left.begin(), fake->left.begin() + 256,
                    [](float sample) { return sample == 0.0F; }));
  CHECK(std::all_of(fake->right.begin(), fake->right.begin() + 256,
                    [](float sample) { return sample == 0.0F; }));
  const auto stopped = session.status();
  CHECK(stopped.transportState == singz::NativePlaybackTransportState::Stopped);
  CHECK(stopped.seekCount == 131);
  CHECK(stopped.renderedProjectFrame == beforeStop.renderedProjectFrame);
  CHECK(stopped.lanes[0].starvedBlocks == beforeStop.lanes[0].starvedBlocks);
  gate.release();
  watchdog.phase("unload after stop");
  CHECK(session.unload(1).ok);
  std::remove(path.c_str());
}

void streamingJumpTimeoutLandsUnstagedAtExactFrame() {
  streaming_test::HangWatchdog watchdog("streamingJumpTimeoutLandsUnstagedAtExactFrame");
  streaming_test::StageGate gate;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &gate;
  hooks.beforeStreamingStageDecode = streaming_test::StageGate::beforeDecode;
  hooks.observeStreamingStage = streaming_test::StageGate::observe;
  std::vector<float> tone(1500000, 0.25F);
  const auto path = writeWav("stage-timeout.wav", 1, tone, 44100);
  auto backend = std::make_unique<ManualOutputBackend>();
  auto* fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto request = config();
  request.streamLanes = true;
  std::vector<singz::NativePlaybackLaneSource> lanes;
  lanes.push_back(lane("lead", path));
  CHECK(session.prepare(std::move(request), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  for (int i = 0; i < 8; ++i) CHECK(fake->drive(256));
  CHECK(session.pause(1).ok && fake->drive(256));
  const auto baseline = session.status();
  CHECK(baseline.seekCount == 0);
  CHECK(baseline.renderedProjectFrame == 2048);
  gate.arm();
  CHECK(session.seek(1, 1400000).ok);
  watchdog.phase("wait for timeout decoder gate");
  gate.waitEntered();
  // The feeder adopts any prepared-start swap before entering this decode.
  // Snapshot here so a delayed initial adoption is not counted as a timeout
  // landing, and a reclaimed prepared-start stage need not be adopted at all.
  const auto stagedBeforeTimeout = session.status().lanes[0].stagedJumps;
  watchdog.phase("drive to timeout boundary");
  for (int i = 0; i < 187; ++i) CHECK(fake->drive(256));
  CHECK(fake->drive(127));
  const auto checkWaiting = [&] {
    const auto waiting = session.status();
    CHECK(waiting.seekCount == 0);
    CHECK(waiting.renderedProjectFrame == 2048);
    CHECK(waiting.transportState == singz::NativePlaybackTransportState::Paused);
  };
  checkWaiting();
  CHECK(fake->drive(1));  // Starts at 47999: still strictly below the timeout.
  checkWaiting();
  CHECK(fake->drive(1));  // Starts at 48000: exactly the first timed-out frame.
  const auto timedOut = session.status();
  CHECK(timedOut.seekCount == 1);
  CHECK(timedOut.renderedProjectFrame == 1400000);
  CHECK(timedOut.transportState == singz::NativePlaybackTransportState::Paused);
  CHECK(timedOut.lanes[0].starvedBlocks == 0);
  CHECK(timedOut.lanes[0].stagedJumps == stagedBeforeTimeout);
  CHECK(gate.entryCount() == 1);
  CHECK(!gate.hasArmed());
  gate.release();
  watchdog.phase("wait for Armed after timeout");
  gate.waitEvent(1, 1400000);
  watchdog.phase("stop and unload after timeout");
  CHECK(session.stop(1).ok);
  CHECK(session.unload(1).ok);
  std::remove(path.c_str());
}

void streamedJumpsNeverStarve() {
  const size_t sourceFrames = 1500000;  // 34 s at 44.1 kHz
  std::vector<float> tone(sourceFrames, 0.0F);
  for (size_t i = 0; i < tone.size(); i++)
    tone[i] = 0.4F * std::sin(static_cast<double>(i) * 0.011) +
              0.1F * std::sin(static_cast<double>(i) * 0.0007);
  const std::string toneWav = writeWav("jumps-44k.wav", 1, tone, 44100);
  const std::string toneFlac = scratch("jumps-44k.flac");
  std::remove(toneFlac.c_str());
  CHECK(singz::compactStem(toneWav, toneFlac).ok);

  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  constexpr uint32_t kCallback = 256;
  // TSan instruments every resampler sample. It proves ordering/races, not
  // decoder throughput, so give its feeder device-time (256/48000 = 5.33 ms)
  // between callbacks. Release retains the roughly 10x-realtime stress pace.
  constexpr auto callbackPace = std::chrono::microseconds(
#if defined(__SANITIZE_THREAD__)
      6000
#elif defined(__has_feature)
#if __has_feature(thread_sanitizer)
      6000
#else
      500
#endif
#else
      500
#endif
  );
  bool first = true;
  auto play = [&](uint64_t callbacks) {
    for (uint64_t i = 0; i < callbacks; ++i) {
      CHECK(fake->drive(kCallback, first ? singz::AudioHostDiscontinuityStart
                                         : singz::AudioHostDiscontinuityNone));
      first = false;
      std::this_thread::sleep_for(callbackPace);
    }
  };
  auto starved = [&](const char *what) {
    const singz::NativePlaybackStatus status = session.status();
    CHECK(status.lanes.size() == 2);
    uint64_t sum = 0;
    for (const auto &laneStatus : status.lanes) {
      CHECK(laneStatus.streamed);
      sum += laneStatus.starvedBlocks;
      if (laneStatus.starvedBlocks)
        std::fprintf(stderr, "lane %s staged=%llu starved=%llu frame=%lld loops=%llu seeks=%llu\n",
            laneStatus.id.c_str(), static_cast<unsigned long long>(laneStatus.stagedJumps),
            static_cast<unsigned long long>(laneStatus.starvedBlocks),
            static_cast<long long>(status.renderedProjectFrame),
            static_cast<unsigned long long>(status.loopCount),
            static_cast<unsigned long long>(status.seekCount));
    }
    if (sum != 0)
      std::fprintf(stderr, "streamed jumps: %s starved %llu blocks\n", what,
                   static_cast<unsigned long long>(sum));
    CHECK(sum == 0);
    return status;
  };
  auto open = [&](uint64_t generation, std::optional<int64_t> start) {
    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = true;
    request.preparedStartProjectFrame = start;
    std::vector<singz::NativePlaybackLaneSource> lanes;
    lanes.push_back(lane("lead", toneFlac));
    lanes.push_back(lane("band", toneFlac));
    const auto prepared = session.prepare(std::move(request), std::move(lanes),
                                          generation);
    CHECK(prepared.ok);
    CHECK(session.openOutput(generation).ok && session.start(generation).ok);
    first = true;
  };

  auto awaitSeek = [&](uint64_t before) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
    do {
      play(1);
      if (session.status().seekCount > before) return;
    } while (std::chrono::steady_clock::now() < deadline);
    CHECK(false && "the asynchronously staged seek must settle before its deadline");
  };
  auto seekApplied = [&](int64_t target) {
    const uint64_t before = session.status().seekCount;
    CHECK(session.seek(1, target).ok);
    awaitSeek(before);
  };

  open(1, std::nullopt);
  const uint64_t total = session.status().durationFrames;
  CHECK(total > 1600000);
  play(200);
  const auto started = starved("playing from the top");
  CHECK(started.lanes[0].stagedJumps > 0);

  seekApplied(1000000);
  play(200);
  starved("a far seek while playing");

  // A 4 s loop, entered the way the Box enters one: set it, seek to its
  // start. It exceeds the bounded live ring, so every wrap stages its head.
  const int64_t shortStart = 400000;
  const int64_t shortEnd = shortStart + 192000;
  CHECK(session.setLoop(1, shortStart, shortEnd).ok);
  // Exact field order: SetLoop while already beyond B, let callbacks observe
  // it, THEN seek to A. The implicit fold and all later wraps need audio.
  play(12);
  starved("SetLoop while past B, before the following seek to A");
  seekApplied(shortStart);
  play(3 * 192000 / kCallback + 20);
  const auto shortLoop = starved("three wraps of a 4 s loop");
  CHECK(shortLoop.loopCount >= 3);

  // Reverse command order must preserve the queued seek's position, rather
  // than fold the stale far-away telemetry position over the seek to A.
  CHECK(session.clearLoop(1).ok);
  seekApplied(1000000);
  const uint64_t beforeReverse = session.status().seekCount;
  CHECK(session.seek(1, shortStart).ok);
  CHECK(session.setLoop(1, shortStart, shortEnd).ok);
  awaitSeek(beforeReverse);
  const auto reverse = starved("Seek A before SetLoop while telemetry is past B");
  CHECK(reverse.loopEnabled && reverse.renderedProjectFrame >= shortStart &&
        reverse.renderedProjectFrame < shortStart + 4096);

  // A 10 s loop, longer than the ring: every wrap lands on a staged head.
  const int64_t longStart = 600000;
  const int64_t longEnd = longStart + 480000;
  CHECK(session.setLoop(1, longStart, longEnd).ok);
  seekApplied(longStart);
  play(2 * 480000 / kCallback + 20);
  const auto longLoop = starved("two wraps of a 10 s loop");
  CHECK(longLoop.loopCount >= shortLoop.loopCount + 2);

  // A seek while paused: no block plays to tell the feeder where to go.
  CHECK(session.clearLoop(1).ok);
  CHECK(session.pause(1).ok);
  play(8);
  seekApplied(1300000);
  play(8);
  CHECK(session.resume(1).ok);
  play(200);
  starved("Play after a seek while paused");
  seekApplied(static_cast<int64_t>(total - 4096));
  play(100);
  CHECK(session.status().transportState == singz::NativePlaybackTransportState::Completed);
  CHECK(session.pause(1).ok);
  play(4);
  const auto ended = starved("the song ran out");
  CHECK(session.seek(1, 0).ok);
  CHECK(session.resume(1).ok);
  play(200);
  const auto replayed = starved("Play after the song ran out: seek(0), resume");
  CHECK(replayed.renderedProjectFrame > 0 && replayed.renderedProjectFrame < 100000);
  for (size_t i = 0; i < replayed.lanes.size(); ++i)
    CHECK(replayed.lanes[i].stagedJumps > ended.lanes[i].stagedJumps);
  CHECK(session.unload(1).ok);

  // A graph prepared to start mid-song — a Play from a paused spot, a
  // rebuild for a metronome or pitch change — plays its first block there.
  open(2, int64_t{900000});
  play(200);
  const auto midStart = starved("a mid-song start");
  CHECK(midStart.renderedProjectFrame >= 900000);
  CHECK(session.unload(2).ok);

  std::remove(toneWav.c_str());
  std::remove(toneFlac.c_str());
}

void streamedLanesPlayTheSameAudioAsDecodedOnes() {
  // Long enough to cross several refills and force the ring to wrap at the
  // small window this configures, which is where an append/retire mistake
  // would show up rather than in the first block.
  // Long enough that the ring is genuinely smaller than the song — about 31 s
  // against a ~6 s window. A song shorter than the window is a real case and
  // handled (the ring is clamped to it), but it proves nothing about
  // residency, because then the ring IS the song.
  std::vector<float> tone(1500000, 0.0F);
  for (size_t i = 0; i < tone.size(); i++)
    tone[i] = 0.45F * std::sin(static_cast<double>(i) * 0.013);
  const std::string toneWav = writeWav("streamed.wav", 1, tone);
  const std::string toneFlac = scratch("streamed.flac");
  std::remove(toneFlac.c_str());
  CHECK(singz::compactStem(toneWav, toneFlac).ok);

  const uint32_t total = 24000;
  // ONE session, two generations. Playback ownership is a process-global
  // claim held for the life of a session, so two sessions cannot take it in
  // turn inside one test — the first version of this did exactly that and
  // failed on ownership, which said nothing about streaming.
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));

  size_t decodedRetained = 0;
  size_t streamedRetained = 0;
  auto play = [&](bool streamed, uint64_t generation) {
    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = streamed;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", toneFlac));
    const auto prepareResult =
        session.prepare(std::move(request), std::move(lanes), generation);
    if (!prepareResult.ok)
      std::fprintf(stderr, "[diag] streamed=%d gen=%llu error=%s message=%s\n",
                   streamed ? 1 : 0, (unsigned long long)generation,
                   singz::nativePlaybackErrorName(prepareResult.error),
                   prepareResult.message.c_str());
    CHECK(prepareResult.ok);
    const singz::NativePlaybackStatus prepared = session.status();
    CHECK(prepared.lanes.size() == 1);
    CHECK(prepared.durationFrames == tone.size());
    (streamed ? streamedRetained : decodedRetained) = prepared.retainedBytes;
    CHECK(session.openOutput(generation).ok &&
          session.start(generation).ok);
    fake->captureOutput = true;
    fake->outputTrace.clear();
    uint32_t rendered = 0;
    bool first = true;
    while (rendered < total) {
      const uint32_t block = std::min<uint32_t>(512, total - rendered);
      CHECK(fake->drive(block, first ? singz::AudioHostDiscontinuityStart
                                     : singz::AudioHostDiscontinuityNone));
      first = false;
      rendered += block;
      // A streamed lane is fed by its own thread; give it the same wall-clock
      // room a device would. Without this the loop renders far faster than
      // realtime and asks the decoder for something no device ever asks for.
      if (streamed)
        std::this_thread::sleep_for(std::chrono::microseconds(200));
    }
    fake->captureOutput = false;
    const singz::NativePlaybackStatus played = session.status();
    CHECK(played.lanes[0].cursorFrames == total);
    std::vector<float> out = fake->outputTrace;
    CHECK(session.unload(generation).ok);
    return out;
  };

  // A stem at a DIFFERENT rate to the device is the ORDINARY case, not an edge
  // one: our stems are 44.1 kHz and a phone's session runs at 48. The feeder
  // resamples into the device rate as it fills, so such a song streams like
  // any other — and its duration is reported in DEVICE frames, which is the
  // part that would silently mistime a whole song if it were wrong.
  {
    std::vector<float> offRate(200000, 0.0F);
    for (size_t i = 0; i < offRate.size(); i++)
      offRate[i] = 0.3F * std::sin(static_cast<double>(i) * 0.01);
    const std::string offWav = writeWav("streamed-44k.wav", 1, offRate, 44100);
    const std::string offFlac = scratch("streamed-44k.flac");
    std::remove(offFlac.c_str());
    CHECK(singz::compactStem(offWav, offFlac).ok);

    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = true;  // the device stays at 48000
    auto offLanes = std::vector<singz::NativePlaybackLaneSource>{};
    offLanes.push_back(lane("song", offFlac));
    const auto opened = session.prepare(std::move(request), std::move(offLanes), 1);
    CHECK(opened.ok);
    const singz::NativePlaybackStatus status = session.status();
    CHECK(status.lanes.size() == 1);
    // 200000 frames at 44.1 kHz is 4.535 s, which at 48 kHz is 217687 frames.
    // Reported in SOURCE frames the song would be 9% short and every cue in it
    // would land early.
    const uint64_t expected = static_cast<uint64_t>(200000.0 * 48000.0 / 44100.0);
    const uint64_t reported = status.lanes[0].totalFrames;
    CHECK(reported > expected - 64 && reported < expected + 64);
    CHECK(status.durationFrames == reported);
    CHECK(session.unload(1).ok);
    std::remove(offWav.c_str());
    std::remove(offFlac.c_str());
  }

  // The WAVEFORM a streamed song eventually draws must be the same picture the
  // decoded one draws immediately. It arrives late by design — a linear pass
  // over every sample is exactly what streaming does not pay up front — so
  // this waits for it, which is what the app does by caching it against the
  // stem's hash and not asking again.
  {
    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = true;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", toneFlac));
    CHECK(session.prepare(std::move(request), std::move(lanes), 4).ok);
    singz::NativePlaybackLanePeaksResult streamedPeaks;
    for (int attempt = 0; attempt < 400; attempt++) {
      streamedPeaks = session.lanePeaks(4);
      if (streamedPeaks.ok && streamedPeaks.lanes.size() == 1 &&
          streamedPeaks.lanes[0].valid)
        break;
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    CHECK(streamedPeaks.ok && streamedPeaks.lanes.size() == 1);
    CHECK(streamedPeaks.lanes[0].valid);
    CHECK(session.unload(4).ok);

    singz::NativePlaybackPrepareConfig decodedRequest = config();
    decodedRequest.streamLanes = false;
    auto decodedLanes = std::vector<singz::NativePlaybackLaneSource>{};
    decodedLanes.push_back(lane("song", toneFlac));
    CHECK(session.prepare(std::move(decodedRequest), std::move(decodedLanes), 5).ok);
    const auto decodedPeaks = session.lanePeaks(5);
    CHECK(decodedPeaks.ok && decodedPeaks.lanes.size() == 1 &&
          decodedPeaks.lanes[0].valid);
    // To rounding, not bit for bit: the streamed pass accumulates frame by
    // frame where the decoded one goes channel by channel, so the sums differ
    // in their last bits. Far below anything a drawn bar can show.
    double worst = 0.0;
    double loudest = 0.0;
    for (size_t i = 0; i < decodedPeaks.lanes[0].peaks.size(); i++) {
      const double a2 = decodedPeaks.lanes[0].peaks[i];
      const double b2 = streamedPeaks.lanes[0].peaks[i];
      worst = std::max(worst, std::fabs(a2 - b2));
      loudest = std::max(loudest, a2);
    }
    CHECK(loudest > 0.05);  // the fixture really has a waveform to compare
    CHECK(worst < 1e-5);
    CHECK(session.unload(5).ok);
  }

  // SIX lanes, which is what a song actually is — and the only shape that can
  // catch this. The concurrent decode pool declines a set of fewer than two
  // lanes, so every single-lane case above streams whether or not the pool
  // would have taken the set first. On a phone the pool won every open, the
  // song decoded whole, and the log said 515-796 MB retained with streaming
  // switched on. Nothing in this file could see it.
  {
    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = true;
    auto six = std::vector<singz::NativePlaybackLaneSource>{};
    for (const char *id : {"vocals", "drums", "bass", "guitar", "piano", "other"})
      six.push_back(lane(id, toneFlac));
    CHECK(session.prepare(std::move(request), std::move(six), 6).ok);
    const singz::NativePlaybackStatus streamedSix = session.status();
    CHECK(streamedSix.lanes.size() == 6);
    const size_t streamedBytes = streamedSix.retainedBytes;
    CHECK(session.unload(6).ok);

    singz::NativePlaybackPrepareConfig decodedRequest = config();
    decodedRequest.streamLanes = false;
    auto sixDecoded = std::vector<singz::NativePlaybackLaneSource>{};
    for (const char *id : {"vocals", "drums", "bass", "guitar", "piano", "other"})
      sixDecoded.push_back(lane(id, toneFlac));
    CHECK(session.prepare(std::move(decodedRequest), std::move(sixDecoded), 7).ok);
    const size_t decodedBytes = session.status().retainedBytes;
    CHECK(session.unload(7).ok);

    // Six lanes of a 31 s song is ~36 MB decoded against six rings. Anything
    // close to the decoded figure means the pool took the set first.
    CHECK(decodedBytes > streamedBytes * 2);
  }

  const std::vector<float> decodedOut = play(false, 8);
  const std::vector<float> streamedOut = play(true, 9);

  // And SIX streamed lanes must each produce a waveform. The single-lane case
  // above proves the pass runs; it cannot prove it runs for every lane, and a
  // seek bar draws nothing unless they all do.
  {
    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = true;
    auto six = std::vector<singz::NativePlaybackLaneSource>{};
    for (const char *id : {"vocals", "drums", "bass", "guitar", "piano", "other"})
      six.push_back(lane(id, toneFlac));
    CHECK(session.prepare(std::move(request), std::move(six), 10).ok);
    singz::NativePlaybackLanePeaksResult peaks;
    for (int attempt = 0; attempt < 600; attempt++) {
      peaks = session.lanePeaks(10);
      if (peaks.ok && peaks.lanes.size() == 6 &&
          std::all_of(peaks.lanes.begin(), peaks.lanes.end(),
                      [](const auto &l) { return l.valid; }))
        break;
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    CHECK(peaks.ok && peaks.lanes.size() == 6);
    size_t valid = 0;
    for (const auto &entry : peaks.lanes)
      if (entry.valid) valid++;
    CHECK(valid == 6);
    CHECK(session.unload(10).ok);
  }

  CHECK(decodedOut.size() == total && streamedOut.size() == total);
  // The reference must actually carry the tone, or "identical" would only be
  // proving that two silences match.
  double energy = 0.0;
  for (const float value : decodedOut)
    energy += std::fabs(static_cast<double>(value));
  CHECK(energy > static_cast<double>(total) * 0.05);
  // PROOF THE FLAG DID SOMETHING. Identical audio is exactly what a silently
  // ignored streamLanes would also produce, so the cheap half of the bargain
  // has to be asserted too: the streamed generation holds a ring per lane,
  // the decoded one holds the whole song.
  CHECK(decodedRetained > streamedRetained);
  CHECK(decodedRetained - streamedRetained >= tone.size() * sizeof(float) / 2);

  size_t differing = 0;
  for (uint32_t i = 0; i < total; i++)
    if (decodedOut[i] != streamedOut[i])
      differing++;
  CHECK(differing == 0);

  // A REBUILD must keep the waveform, and a different song must not inherit it.
  //
  // Every cue, pitch and tempo change rebuilds the graph. Each rebuild used to
  // construct a fresh streaming group that began measuring at the first lane
  // again, so a singer adjusting the metronome and the pitch in the first
  // seconds — which is when they do it — restarted the pass over and over and
  // saw no bar at all. Each attempt looked healthy on its own.
  {
    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = true;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    auto one = lane("song", toneFlac);
    one.sourceKey = "md5:" + std::string(32, '1');
    lanes.push_back(std::move(one));
    CHECK(session.prepare(std::move(request), std::move(lanes), 11).ok);
    singz::NativePlaybackLanePeaksResult first;
    for (int attempt = 0; attempt < 600; attempt++) {
      first = session.lanePeaks(11);
      if (first.ok && first.lanes.size() == 1 && first.lanes[0].valid) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    CHECK(first.ok && first.lanes.size() == 1 && first.lanes[0].valid);
    CHECK(session.unload(11).ok);

    // The rebuild: same stems, new generation. Its waveform must be there on
    // the FIRST ask, not after another pass.
    singz::NativePlaybackPrepareConfig again = config();
    again.streamLanes = true;
    auto rebuilt = std::vector<singz::NativePlaybackLaneSource>{};
    auto second = lane("song", toneFlac);
    second.sourceKey = "md5:" + std::string(32, '1');
    rebuilt.push_back(std::move(second));
    CHECK(session.prepare(std::move(again), std::move(rebuilt), 12).ok);
    const auto carried = session.lanePeaks(12);
    CHECK(carried.ok && carried.lanes.size() == 1);
    CHECK(carried.lanes[0].valid);
    // And it is the SAME picture, not merely some picture.
    double worst = 0.0;
    for (size_t i = 0; i < carried.lanes[0].peaks.size(); i++)
      worst = std::max(worst, std::fabs(static_cast<double>(carried.lanes[0].peaks[i]) -
                                        static_cast<double>(first.lanes[0].peaks[i])));
    CHECK(worst == 0.0);
    CHECK(session.unload(12).ok);

    // A DIFFERENT song, whose lane has the same id and different bytes, must
    // measure its own. Every song has a lane called "vocals", so a cache keyed
    // by lane id would draw the last song's waveform here — perfectly, and
    // wrong.
    const std::string otherWav = writeWav("carry-other.wav", 1,
                                          std::vector<float>(60000, 0.02F));
    const std::string otherFlac = scratch("carry-other.flac");
    std::remove(otherFlac.c_str());
    CHECK(singz::compactStem(otherWav, otherFlac).ok);
    singz::NativePlaybackPrepareConfig third = config();
    third.streamLanes = true;
    auto otherLanes = std::vector<singz::NativePlaybackLaneSource>{};
    auto otherLane = lane("song", otherFlac);
    otherLane.sourceKey = "md5:" + std::string(32, '2');
    otherLanes.push_back(std::move(otherLane));
    CHECK(session.prepare(std::move(third), std::move(otherLanes), 13).ok);
    singz::NativePlaybackLanePeaksResult fresh;
    for (int attempt = 0; attempt < 600; attempt++) {
      fresh = session.lanePeaks(13);
      if (fresh.ok && fresh.lanes.size() == 1 && fresh.lanes[0].valid) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    CHECK(fresh.ok && fresh.lanes.size() == 1 && fresh.lanes[0].valid);
    double apart = 0.0;
    for (size_t i = 0; i < fresh.lanes[0].peaks.size(); i++)
      apart = std::max(apart, std::fabs(static_cast<double>(fresh.lanes[0].peaks[i]) -
                                        static_cast<double>(first.lanes[0].peaks[i])));
    CHECK(apart > 0.01);
    CHECK(session.unload(13).ok);
    std::remove(otherWav.c_str());
    std::remove(otherFlac.c_str());
  }

  // Persisted envelopes seed per lane. A valid seed is available on the FIRST
  // read, while an unseeded lane still measures. Invalid policy/version data
  // and a different content key on the same path cannot reuse that answer.
  {
    const std::string seededKey = "md5:" + std::string(32, 'a');
    singz::NativePlaybackPrepareConfig request = config();
    request.streamLanes = true;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    auto seeded = lane("seeded", toneFlac);
    seeded.sourceKey = seededKey;
    singz::NativePlaybackLaneWaveformSeed seed;
    seed.contentKey = seededKey;
    seed.peaks.fill(0.75F);
    seeded.waveform = seed;
    lanes.push_back(std::move(seeded));
    auto measuring = lane("measuring", toneFlac);
    measuring.sourceKey = "md5:" + std::string(32, 'b');
    lanes.push_back(std::move(measuring));
    CHECK(session.prepare(std::move(request), std::move(lanes), 14).ok);
    const auto immediate = session.lanePeaks(14);
    CHECK(immediate.ok && immediate.lanes.size() == 2);
    CHECK(immediate.lanes[0].valid);
    CHECK(std::all_of(immediate.lanes[0].peaks.begin(),
                      immediate.lanes[0].peaks.end(),
                      [](float peak) { return peak == 0.75F; }));
    // Negative control: without the seed this first answer would require the
    // background scan. The second lane is not frozen or faked from the seed.
    CHECK(immediate.waveformDiagnostics.find("seeded") == std::string::npos);
    singz::NativePlaybackLanePeaksResult measured;
    for (int attempt = 0; attempt < 600; ++attempt) {
      measured = session.lanePeaks(14);
      if (measured.ok && measured.lanes.size() == 2 && measured.lanes[1].valid)
        break;
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    CHECK(measured.ok && measured.lanes.size() == 2 && measured.lanes[1].valid);
    CHECK(std::any_of(measured.lanes[1].peaks.begin(),
                      measured.lanes[1].peaks.end(),
                      [](float peak) { return peak != 0.75F; }));
    CHECK(session.unload(14).ok);

    singz::NativePlaybackPrepareConfig changed = config();
    changed.streamLanes = true;
    auto changedLanes = std::vector<singz::NativePlaybackLaneSource>{};
    auto differentContent = lane("seeded", toneFlac);
    differentContent.sourceKey = "md5:" + std::string(32, 'c');
    changedLanes.push_back(std::move(differentContent));
    CHECK(session.prepare(std::move(changed), std::move(changedLanes), 15).ok);
    const auto changedFirst = session.lanePeaks(15);
    CHECK(changedFirst.ok && changedFirst.lanes.size() == 1);
    CHECK(std::any_of(changedFirst.lanes[0].peaks.begin(),
                      changedFirst.lanes[0].peaks.end(),
                      [](float peak) { return peak != 0.75F; }));
    CHECK(session.unload(15).ok);

    singz::NativePlaybackPrepareConfig invalid = config();
    invalid.streamLanes = true;
    auto invalidLanes = std::vector<singz::NativePlaybackLaneSource>{};
    auto invalidSeedLane = lane("invalid", toneFlac);
    invalidSeedLane.sourceKey = "md5:" + std::string(32, 'd');
    singz::NativePlaybackLaneWaveformSeed invalidSeed;
    invalidSeed.version = singz::kNativePlaybackWaveformSeedVersion + 1;
    invalidSeed.contentKey = invalidSeedLane.sourceKey;
    invalidSeed.peaks.fill(0.9F);
    invalidSeedLane.waveform = invalidSeed;
    invalidLanes.push_back(std::move(invalidSeedLane));
    CHECK(session.prepare(std::move(invalid), std::move(invalidLanes), 16).ok);
    singz::NativePlaybackLanePeaksResult measuredInstead;
    for (int attempt = 0; attempt < 600; ++attempt) {
      measuredInstead = session.lanePeaks(16);
      if (measuredInstead.ok && measuredInstead.lanes.size() == 1 &&
          measuredInstead.lanes[0].valid)
        break;
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    CHECK(measuredInstead.ok && measuredInstead.lanes.size() == 1 &&
          measuredInstead.lanes[0].valid);
    CHECK(std::any_of(measuredInstead.lanes[0].peaks.begin(),
                      measuredInstead.lanes[0].peaks.end(),
                      [](float peak) { return peak != 0.9F; }));
    CHECK(session.unload(16).ok);
  }

  {
    auto request = config();
    request.streamLanes = true;
    auto measured = lane("desktop", toneFlac);
    measured.sourceKey = "measure:" + std::string(64, 'f');
    singz::NativePlaybackLaneWaveformSeed seed;
    seed.contentKey = measured.sourceKey;
    seed.peaks.fill(0.625F);
    measured.waveform = seed;
    std::vector<singz::NativePlaybackLaneSource> lanes;
    lanes.push_back(std::move(measured));
    CHECK(session.prepare(std::move(request), std::move(lanes), 17).ok);
    const auto ready = session.lanePeaks(17);
    CHECK(ready.ok && ready.lanes.size() == 1 && ready.lanes[0].valid);
    CHECK(std::all_of(ready.lanes[0].peaks.begin(), ready.lanes[0].peaks.end(),
                      [](float value) { return value == 0.625F; }));
    CHECK(session.unload(17).ok);
  }

  // Path-only callers cannot prove content identity. Rewriting the same file
  // must produce a fresh answer rather than inherit its old measured level.
  {
    const std::string rewritten = scratch("waveform-rewritten.flac");
    const std::string quietWav = writeWav("waveform-quiet.wav", 1,
                                         std::vector<float>(60000, 0.01F));
    const std::string quietFlac = scratch("waveform-quiet.flac");
    std::remove(quietFlac.c_str());
    CHECK(singz::compactStem(quietWav, quietFlac).ok);
    const auto prepare = [&](uint64_t generation, const std::string &source) {
      std::filesystem::copy_file(source, rewritten,
                                std::filesystem::copy_options::overwrite_existing);
      auto request = config();
      request.streamLanes = true;
      auto input = lane("rewritten", rewritten);
      input.sourceKey = rewritten;
      std::vector<singz::NativePlaybackLaneSource> lanes;
      lanes.push_back(std::move(input));
      CHECK(session.prepare(std::move(request), std::move(lanes), generation).ok);
      singz::NativePlaybackLanePeaksResult result;
      for (int attempt = 0; attempt < 600; ++attempt) {
        result = session.lanePeaks(generation);
        if (result.ok && result.lanes.size() == 1 && result.lanes[0].valid) break;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
      }
      CHECK(result.ok && result.lanes.size() == 1 && result.lanes[0].valid);
      CHECK(session.unload(generation).ok);
      return result;
    };
    const auto before = prepare(18, toneFlac);
    const auto after = prepare(19, quietFlac);
    CHECK(*std::max_element(before.lanes[0].peaks.begin(), before.lanes[0].peaks.end()) > 0.05F);
    CHECK(*std::max_element(after.lanes[0].peaks.begin(), after.lanes[0].peaks.end()) < 0.02F);
    std::remove(rewritten.c_str());
    std::remove(quietWav.c_str());
    std::remove(quietFlac.c_str());
  }

  std::remove(toneWav.c_str());
  std::remove(toneFlac.c_str());
}

void waveformEvictionPreservesPreparedCacheHits() {
  const auto wav = writeWav("waveform-eviction.wav", 1, std::vector<float>(4096, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession session(std::move(backend));
  // Fill the bounded memo, then insert a seed before adopting an older lane.
  // Eviction must not strand a lane whose analysis descriptor was omitted.
  {
    const auto key = [](unsigned number) {
      const auto digits = std::to_string(number);
      return "md5:" + std::string(32 - digits.size(), '0') + digits;
    };
    const auto seededLane = [&](const std::string &id, const std::string &identity) {
      auto source = lane(id.c_str(), wav);
      source.sourceKey = identity;
      singz::NativePlaybackLaneWaveformSeed seed;
      seed.contentKey = identity;
      seed.peaks.fill(0.625F);
      source.waveform = seed;
      return source;
    };
    for (unsigned batch = 0; batch < 4; ++batch) {
      auto request = config();
      request.streamLanes = true;
      std::vector<singz::NativePlaybackLaneSource> lanes;
      for (unsigned index = 0; index < 16; ++index) {
        const auto number = batch * 16 + index + 1;
        lanes.push_back(seededLane("fill-" + std::to_string(index), key(number)));
      }
      CHECK(session.prepare(std::move(request), std::move(lanes), 20 + batch).ok);
      CHECK(session.unload(20 + batch).ok);
    }
    auto request = config();
    request.streamLanes = true;
    std::vector<singz::NativePlaybackLaneSource> lanes;
    lanes.push_back(seededLane("new", "md5:" + std::string(32, 'f')));
    auto cached = lane("cached", wav);
    cached.sourceKey = key(1);
    lanes.push_back(std::move(cached));
    CHECK(session.prepare(std::move(request), std::move(lanes), 24).ok);
    const auto result = session.lanePeaks(24);
    CHECK(result.ok && result.lanes.size() == 2);
    CHECK(result.lanes[1].valid);
    CHECK(std::all_of(result.lanes[1].peaks.begin(), result.lanes[1].peaks.end(),
                      [](float peak) { return peak == 0.625F; }));
    CHECK(session.unload(24).ok);
  }

  std::remove(wav.c_str());
}

// A fader can emit hundreds of updates before Play or while the host is held.
// No audio callback exists to drain those updates in either state.
void mixerEditsWithoutCallbacksKeepTheLatestValues() {
  const std::string wav = writeWav("idle-mixer.wav", 1,
                                  std::vector<float>(4096, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  std::vector<singz::NativePlaybackLaneSource> lanes;
  for (uint32_t index = 0; index < 6; ++index)
    lanes.push_back(lane(std::to_string(index).c_str(), wav));
  CHECK(session.prepare(config(), std::move(lanes), 98).ok);
  const auto edit = [&] {
    for (uint32_t index = 0; index < 2000; ++index) {
      CHECK(session.setLaneControl(98, "0", (index % 100) / 100.0F,
                                   false, false).ok);
      CHECK(session.setMasterGain(98, (index % 100) / 100.0F).ok);
    }
    CHECK(session.setLaneControl(98, "0", 0.5F, false, true).ok);
    CHECK(session.setLaneControl(98, "1", 1.0F, true, false).ok);
    CHECK(session.setMasterGain(98, 0.5F).ok);
    const auto status = session.status();
    CHECK(status.lanes[0].gain == 0.5F && status.lanes[0].solo &&
          status.lanes[1].muted && status.masterGain == 0.5F);
  };
  edit();
  CHECK(fake->starts == 0);
  CHECK(session.openOutput(98).ok);
  edit();
  CHECK(session.start(98).ok && fake->drive(256));
  CHECK(near(fake->left[255], pcm16(0.1F) * 0.25F, 0.001F));
  CHECK(session.pause(98).ok && fake->drive(1));
  CHECK(session.suspendOutput(98).ok);
  edit();
  CHECK(session.resumeOutput(98).ok && session.resume(98).ok);
  CHECK(fake->drive(256));
  CHECK(near(fake->left[255], pcm16(0.1F) * 0.25F, 0.001F));
  CHECK(session.unload(98).ok);
  std::remove(wav.c_str());
}

void compositionAndLifetime() {
  std::vector<float> a(256, 0.1F);
  std::vector<float> b(384, 0.2F);
  const std::string wav = writeWav("a.wav", 1, a);
  const std::string flacWav = writeWav("b.wav", 1, b);
  const std::string flac = scratch("b.flac");
  std::remove(flac.c_str());
  CHECK(singz::compactStem(flacWav, flac).ok);

  constexpr size_t expectedArenaBytes =
      4u * 1024u * 1024u + 16u * 2u * 512u * sizeof(float);
  constexpr size_t expectedPcmBytes = (256u + 384u) * sizeof(float);
  {
    auto limitedBackend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *limitedFake = limitedBackend.get();
    singz::NativePlaybackSession limited(std::move(limitedBackend));
    singz::NativePlaybackPrepareConfig limitedConfig = config();
    limitedConfig.maximumRetainedBytes =
        expectedArenaBytes + expectedPcmBytes - 1;
    auto limitedLanes = std::vector<singz::NativePlaybackLaneSource>{};
    limitedLanes.push_back(lane("a", wav));
    limitedLanes.push_back(lane("b", flac));
    const auto rejected =
        limited.prepare(std::move(limitedConfig), std::move(limitedLanes), 9);
    CHECK(!rejected.ok &&
          rejected.error == singz::NativePlaybackError::LimitExceeded &&
          limited.status().retainedBytes == 0 && limitedFake->opens == 0);
  }

  Trace trace;
  singz::NativePlaybackTestHooks hooks{observe, &trace};
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("a", wav));
  lanes.push_back(lane("b", flac));
  singz::NativePlaybackGraphContext plainContext;
  plainContext.outputChannels = 2;
  plainContext.lanes = {{"a", 1, false}, {"b", 1, false}};
  const auto plainDocument =
      singz::synthesizeNativePlaybackGraphDocument(plainContext);
  const auto *expectedSourceA = documentNode(
      plainDocument, singz::kGraphTypeProjectLaneSource, "project-lane", "a");
  const auto *expectedMapA = documentNode(
      plainDocument, singz::kGraphTypeChannelMap, "project-lane", "a");
  const auto *expectedGainA = documentNode(
      plainDocument, singz::kGraphTypeGain, "project-lane", "a");
  const auto *expectedSongMix =
      documentNode(plainDocument, singz::kGraphTypeMix, nullptr, nullptr,
                   "lane:a");
  const auto *expectedSongGain = documentNode(
      plainDocument, singz::kGraphTypeGain, "song-master");
  const auto *expectedLimiter =
      documentNode(plainDocument, singz::kGraphTypeSafetyLimiter);
  const auto *expectedOutput = documentNode(
      plainDocument, singz::kGraphTypePhysicalOutput, "project-output");
  CHECK(expectedSourceA != nullptr && expectedMapA != nullptr &&
        expectedGainA != nullptr && expectedSongMix != nullptr &&
        expectedSongGain != nullptr && expectedLimiter != nullptr &&
        expectedOutput != nullptr && plainDocument.nodes.size() == 10 &&
        plainDocument.connections.size() == 9);
  CHECK(session.prepare(config(), std::move(lanes), 10).ok);
  auto status = session.status();
  CHECK(status.state == singz::NativePlaybackState::Prepared &&
        status.generation == 10 && status.lanes.size() == 2 &&
        status.lanes[0].cursorFrames == 0 &&
        status.lanes[1].cursorFrames == 0 && status.durationFrames == 384 &&
        status.transportGeneration == 10 &&
        status.transportState == singz::NativePlaybackTransportState::Stopped &&
        status.graphArenaBytes == expectedArenaBytes &&
        status.retainedBytes == expectedArenaBytes + expectedPcmBytes);
  CHECK(fake->enumerations == 0 && fake->opens == 0 && fake->starts == 0);
  const auto &plainGraph = graphSnapshot(status);
  CHECK(plainGraph.generation == 10 && plainGraph.formatVersion == 1 &&
        plainGraph.sampleRate == 48000.0 && plainGraph.maximumFrames == 512 &&
        plainGraph.nodes.size() == plainDocument.nodes.size() &&
        plainGraph.connections.size() == plainDocument.connections.size());
  const auto *sourceA = graphNode(plainGraph, "lane source[a]");
  const auto *mapA = graphNode(plainGraph, "channel map[a]");
  const auto *gainA = graphNode(plainGraph, "lane gain[a]");
  const auto *songMix = graphNode(plainGraph, "song mix");
  const auto *limiter = graphNode(plainGraph, "safety limiter");
  const auto *output = graphNode(plainGraph, "physical output");
  CHECK(sourceA != nullptr && sourceA->id == expectedSourceA->id &&
        sourceA->kind == singz::NativePlaybackGraphNodeKind::DecodedSource &&
        sourceA->typeHigh == singz::kGraphTypeProjectLaneSource.high &&
        sourceA->typeLow == singz::kGraphTypeProjectLaneSource.low &&
        sourceA->outputBusCount == 1 &&
        sourceA->outputBusChannels[0] == 1 && mapA != nullptr &&
        mapA->id == expectedMapA->id && mapA->id != sourceA->id &&
        mapA->kind == singz::NativePlaybackGraphNodeKind::ChannelMap &&
        mapA->inputBusChannels[0] == 1 && mapA->outputBusChannels[0] == 2 &&
        gainA != nullptr && gainA->id == expectedGainA->id &&
        gainA->id != mapA->id && songMix != nullptr &&
        songMix->id == expectedSongMix->id &&
        songMix->inputBusCount == 2 && songMix->inputBusChannels[0] == 2 &&
        songMix->inputBusChannels[1] == 2 && limiter != nullptr &&
        limiter->id == expectedLimiter->id && output != nullptr &&
        output->id == expectedOutput->id &&
        output->role == singz::NativePlaybackGraphNodeRole::Output &&
        output->kind == singz::NativePlaybackGraphNodeKind::PhysicalOutput);
  CHECK(graphNode(plainGraph, "prepared cue source") == nullptr &&
        graphNode(plainGraph, "reference gain") == nullptr &&
        graphNode(plainGraph, "Signalsmith time/pitch") == nullptr &&
        graphConnection(plainGraph, gainA->id, songMix->id, 0) != nullptr &&
        graphConnection(plainGraph, expectedSongGain->id, limiter->id) !=
            nullptr &&
        graphConnection(plainGraph, limiter->id, output->id) != nullptr);
  CHECK(session.openOutput(10).ok);
  status = session.status();
  CHECK(status.state == singz::NativePlaybackState::OutputOpen &&
        status.graphArenaBytes == expectedArenaBytes &&
        status.retainedBytes == expectedArenaBytes + expectedPcmBytes &&
        fake->enumerations == 1 && fake->opens == 1 && fake->starts == 0);
  CHECK(fake->lastConfig.inputDeviceUid.empty() &&
        fake->lastConfig.inputChannels.empty());
  // Output open but not started: every region/loop command answers with the
  // TRANSPORT's state, never as though the (valid) frames were wrong.
  CHECK(session.setRegion(10, 0, 32, false).error ==
        singz::NativePlaybackError::InvalidState);
  CHECK(session.setRegion(10, 0, 32, true).error ==
        singz::NativePlaybackError::InvalidState);
  CHECK(session.setLoop(10, 0, 32).error ==
        singz::NativePlaybackError::InvalidState);
  CHECK(session.clearRegion(10).error ==
        singz::NativePlaybackError::InvalidState);
  CHECK(session.start(10).ok);
  status = session.status();
  CHECK(status.state == singz::NativePlaybackState::Running &&
        status.graphArenaBytes == expectedArenaBytes &&
        status.retainedBytes == expectedArenaBytes + expectedPcmBytes);

  zdsp::test::resetAllocationTrap();
  zdsp::test::setAllocationTrapEnabled(true);
  CHECK(fake->drive(64, singz::AudioHostDiscontinuityStart));
  zdsp::test::setAllocationTrapEnabled(false);
  CHECK(zdsp::test::trappedAllocationCount() == 0);
  const float initial = pcm16(0.1F) + pcm16(0.2F);
  CHECK(near(fake->left[0], initial) && near(fake->right[0], initial));
  CHECK(session.start(10).error == singz::NativePlaybackError::InvalidState);

  CHECK(session.setLaneControl(10, "a", 1.0F, true, false).ok);
  CHECK(fake->drive(128));
  CHECK(fake->left[0] > pcm16(0.2F) &&
        near(fake->left[127], pcm16(0.2F), 0.001F));
  CHECK(session.setLaneControl(10, "a", 1.0F, false, false).ok);
  CHECK(session.setLaneControl(10, "b", 1.0F, false, true).ok);
  CHECK(session.setMasterGain(10, 0.5F).ok);
  CHECK(fake->drive(128));
  CHECK(near(fake->left[127], pcm16(0.2F) * 0.5F, 0.002F));
  status = session.status();
  CHECK(status.renderedFrames == 320 && status.audibleFrames == 316 &&
        status.lanes[0].cursorFrames == 256 &&
        status.lanes[1].cursorFrames == 320 && status.lanes[0].muted == false &&
        status.lanes[1].solo && status.masterGain == 0.5F);
  CHECK(fake->drive(128));
  status = session.status();
  CHECK(status.lanes[0].cursorFrames == 256 &&
        status.lanes[1].cursorFrames == 384 && near(fake->left[64], 0.0F) &&
        near(fake->right[127], 0.0F));

  CHECK(session.stop(10).ok);
  status = session.status();
  CHECK(status.state == singz::NativePlaybackState::Stopped &&
        status.graphArenaBytes == expectedArenaBytes &&
        status.retainedBytes == expectedArenaBytes + expectedPcmBytes);
  CHECK(session.start(10).error ==
        singz::NativePlaybackError::InvalidGeneration);
  CHECK(session.unload(10).ok);
  status = session.status();
  CHECK(status.generation == 0 && status.retainedBytes == 0 &&
        status.graphArenaBytes == 0 &&
        status.lanes.empty() && status.graphSnapshot == nullptr);
  const auto hostStop =
      std::find(trace.events.begin(), trace.events.end(),
                singz::NativePlaybackLifecycleEvent::HostStopComplete);
  const auto runner =
      std::find(trace.events.begin(), trace.events.end(),
                singz::NativePlaybackLifecycleEvent::RunnerShutdown);
  const auto graph =
      std::find(trace.events.begin(), trace.events.end(),
                singz::NativePlaybackLifecycleEvent::GraphDeactivate);
  const auto release =
      std::find(trace.events.begin(), trace.events.end(),
                singz::NativePlaybackLifecycleEvent::DecodedRelease);
  CHECK(hostStop < runner && runner < graph && graph < release);
  CHECK(session.start(10).error ==
        singz::NativePlaybackError::InvalidGeneration);

  std::remove(wav.c_str());
  std::remove(flacWav.c_str());
  std::remove(flac.c_str());
}

void trainingDuckComposition() {
  const std::string vocals =
      writeWav("training-vocals.wav", 1, std::vector<float>(768, 0.2F));
  const std::string guitar =
      writeWav("training-guitar.wav", 1, std::vector<float>(768, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));

  singz::NativePlaybackPrepareConfig prepared = config();
  singz::NativePlaybackTrainingDuckConfig training;
  training.mode = singz::NativePlaybackTrainingMode::Period;
  training.periodFrames = 128;
  training.laneIds = {"vocals"};
  training.enabled = true;
  prepared.trainingDuck = training;

  // The default graph is now an in-memory portable document. Lane processor
  // IDs are stable functions of logical lane + role, not the old positional
  // 1300 + lane-index IDs. Prove that reordering sources cannot retarget a
  // generation-bound training control to another singer lane.
  singz::NativePlaybackGraphContext graphContext;
  graphContext.outputChannels = 2;
  graphContext.hasTraining = true;
  graphContext.lanes = {{"vocals", 1, true}, {"guitar", 1, false}};
  const auto expectedDocument =
      singz::synthesizeNativePlaybackGraphDocument(graphContext);
  std::reverse(graphContext.lanes.begin(), graphContext.lanes.end());
  const auto reorderedDocument =
      singz::synthesizeNativePlaybackGraphDocument(graphContext);
  const auto laneNodeId = [](const singz::NativePlaybackGraphDocument &document,
                             zdsp::NodeTypeId type,
                             const char *laneId) -> uint64_t {
    const auto found = std::find_if(
        document.nodes.begin(), document.nodes.end(), [&](const auto &node) {
          return singz::nativePlaybackGraphTypeEqual(node.type, type) &&
                 node.binding.has_value() &&
                 node.binding->kind == "project-lane" &&
                 node.binding->laneId == laneId;
        });
    return found == document.nodes.end() ? 0 : found->id;
  };
  const uint64_t expectedTrainingId =
      laneNodeId(expectedDocument, singz::kGraphTypeTrainingDuck, "vocals");
  CHECK(expectedTrainingId != 0 &&
        expectedTrainingId == laneNodeId(reorderedDocument,
                                         singz::kGraphTypeTrainingDuck,
                                         "vocals") &&
        laneNodeId(expectedDocument, singz::kGraphTypeProjectLaneSource,
                   "vocals") ==
            laneNodeId(reorderedDocument,
                       singz::kGraphTypeProjectLaneSource, "vocals") &&
        laneNodeId(expectedDocument, singz::kGraphTypeGain, "vocals") ==
            laneNodeId(reorderedDocument, singz::kGraphTypeGain, "vocals") &&
        singz::synthesizedNativePlaybackGraphNodeCount(graphContext) == 11 &&
        expectedDocument.nodes.size() == 11 &&
        expectedDocument.connections.size() == 10);
  std::vector<singz::NativePlaybackLaneSource> lanes;
  lanes.push_back(lane("vocals", vocals));
  lanes.push_back(lane("guitar", guitar));
  CHECK(session.prepare(std::move(prepared), std::move(lanes), 1).ok);
  auto status = session.status();
  CHECK(status.trainingEnabled && status.trainingLanes.size() == 1 &&
        status.trainingLanes[0] == "vocals" &&
        status.topology.find("prepared training duck") != std::string::npos);
  const auto &trainingGraph = graphSnapshot(status);
  const auto *vocalsGain = graphNode(trainingGraph, "lane gain[vocals]");
  const auto *vocalsTraining =
      graphNode(trainingGraph, "prepared training duck[vocals]");
  const auto *guitarGain = graphNode(trainingGraph, "lane gain[guitar]");
  const auto *trainingMix = graphNode(trainingGraph, "song mix");
  CHECK(trainingGraph.nodes.size() == expectedDocument.nodes.size() &&
        trainingGraph.connections.size() ==
            expectedDocument.connections.size() &&
        vocalsGain != nullptr &&
        vocalsTraining != nullptr &&
        vocalsTraining->id == expectedTrainingId &&
        vocalsTraining->kind ==
            singz::NativePlaybackGraphNodeKind::ScheduledGain &&
        vocalsTraining->typeHigh == singz::kGraphTypeTrainingDuck.high &&
        vocalsTraining->typeLow == singz::kGraphTypeTrainingDuck.low &&
        vocalsTraining->inputBusCount == 1 &&
        vocalsTraining->inputBusChannels[0] == 2 &&
        vocalsTraining->outputBusChannels[0] == 2 && guitarGain != nullptr &&
        trainingMix != nullptr);
  CHECK(graphConnection(trainingGraph, vocalsGain->id, vocalsTraining->id) !=
            nullptr &&
        graphConnection(trainingGraph, vocalsTraining->id, trainingMix->id,
                        0) != nullptr &&
        graphConnection(trainingGraph, guitarGain->id, trainingMix->id, 1) !=
            nullptr &&
        graphNode(trainingGraph, "prepared training duck[guitar]") == nullptr);
  CHECK(session.openOutput(1).ok && session.start(1).ok);

  zdsp::test::resetAllocationTrap();
  zdsp::test::setAllocationTrapEnabled(true);
  CHECK(fake->drive(128, singz::AudioHostDiscontinuityStart));
  zdsp::test::setAllocationTrapEnabled(false);
  CHECK(zdsp::test::trappedAllocationCount() == 0 &&
        near(fake->left[0], pcm16(0.3F), 0.0002F));
  CHECK(fake->drive(128));
  CHECK(near(fake->left[127], pcm16(0.1F), 0.002F));

  // Disarming is a scalar parameter event on the already prepared graph. It
  // restores only the independent training layer; user lane state is intact.
  CHECK(session.setTrainingEnabled(1, false).ok);
  CHECK(session.seek(1, 128).ok && fake->drive(128));
  CHECK(near(fake->left[0], pcm16(0.3F), 0.002F) &&
        near(fake->left[127], pcm16(0.3F), 0.002F));
  status = session.status();
  CHECK(!status.trainingEnabled && status.lanes[0].gain == 1.0F &&
        !status.lanes[0].muted && !status.lanes[0].solo);
  CHECK(session.setTrainingEnabled(1, true).ok);
  CHECK(session.seek(1, 128).ok && fake->drive(128));
  CHECK(near(fake->left[0], pcm16(0.1F), 0.002F) &&
        near(fake->left[127], pcm16(0.1F), 0.002F));

  const auto unloaded = session.unloadWithCleanup(1);
  CHECK(unloaded.playback.ok && unloaded.cleanup.globallyComplete());

  singz::NativePlaybackPrepareConfig invalid = config();
  invalid.handoffLease = unloaded.cleanup.handoffLease;
  training.mode = singz::NativePlaybackTrainingMode::Windows;
  training.periodFrames = 0;
  training.windows = {{20, 40}, {39, 60}};
  invalid.trainingDuck = training;
  std::vector<singz::NativePlaybackLaneSource> invalidLanes;
  invalidLanes.push_back(lane("vocals", vocals));
  CHECK(session.prepare(std::move(invalid), std::move(invalidLanes), 2).error ==
        singz::NativePlaybackError::InvalidConfiguration);
  CHECK(session.unload(2).ok);
  std::remove(vocals.c_str());
  std::remove(guitar.c_str());
}

singz::PlaybackCuePlanRequest cueRequest(bool click, uint32_t countInBars,
                                         double volume) {
  singz::PlaybackCuePlanRequest request;
  request.beatGrid.beats = {0.0, 0.2, 0.4, 0.6, 0.8};
  request.beatGrid.beatsPerBar = 2;
  request.beatGrid.downbeat = 0;
  request.beatGrid.downbeats = {0, 2, 4};
  request.click = click;
  request.countInBars = countInBars;
  request.volume = volume;
  request.accent = true;
  request.entrySeconds = 0.4;
  request.durationSeconds = 0.8;
  request.sampleRate = 48000.0;
  request.playbackRate = 1.0;
  return request;
}

float rangePeak(const std::vector<float> &samples, size_t first, size_t last,
                float baseline = 0.0F) {
  CHECK(first <= last && last <= samples.size());
  float peak = 0.0F;
  for (size_t index = first; index < last; ++index)
    peak = std::max(peak, std::fabs(samples[index] - baseline));
  return peak;
}

// The envelope is generation-exact and lives off the status poll now, so a
// test asks for it the same way the facade will.
singz::NativePlaybackLanePeaksResult
peaksOf(const singz::NativePlaybackSession &session, uint64_t generation) {
  const singz::NativePlaybackLanePeaksResult result =
      session.lanePeaks(generation);
  CHECK(result.ok && result.error == singz::NativePlaybackError::None &&
        result.generation == generation &&
        result.bucketCount == singz::kNativePlaybackLaneSummaryBuckets);
  return result;
}

// Samples what the session is holding at the moment the replacement decode
// starts. A declining prepare that freed its parked lanes only afterwards
// would be holding two copies of a song at once — ~1.7 GB for a six-lane
// five-minute project, which is a jetsam kill rather than a slow rebuild.
struct ParkedPeakWatch {
  singz::NativePlaybackSession *session{nullptr};
  std::mutex mutex;
  bool sampled{false};
  size_t parkedAtFirstDecodePoll{0};
  size_t retainedAtFirstDecodePoll{0};
};

bool watchParkedAtDecode(void *opaque) noexcept {
  auto *watch = static_cast<ParkedPeakWatch *>(opaque);
  try {
    std::lock_guard<std::mutex> lock(watch->mutex);
    if (!watch->sampled && watch->session != nullptr) {
      // prepare() holds no session lock while decoding, so this is the
      // ordinary status any observer would read at that instant.
      const singz::NativePlaybackStatus status = watch->session->status();
      watch->parkedAtFirstDecodePoll = status.parkedLaneBytes;
      watch->retainedAtFirstDecodePoll = status.retainedBytes;
      watch->sampled = true;
    }
  } catch (...) {
  }
  return false;
}

singz::NativePlaybackLaneSource keyedLane(const char *id,
                                          const std::string &path,
                                          const char *key = nullptr) {
  singz::NativePlaybackLaneSource source =
      lane(id, path);
  source.sourceKey = key == nullptr ? path : std::string(key);
  return source;
}

// A tempo or transpose change rebuilds the graph over the same six files. The
// decode is the expensive half, so a retaining unload parks it — and every
// claim that makes about what the session is holding has to be true.
void decodedLaneRetentionAcrossRebuild() {
  const std::vector<float> original(2400, 0.4F);
  const std::vector<float> replacement(2400, 0.1F);
  const std::string first = writeWav("retain-a.wav", 1, original);
  const std::string second = writeWav("retain-b.wav", 1, original);
  const float originalPeak = std::fabs(pcm16(0.4F));
  const float replacementPeak = std::fabs(pcm16(0.1F));
  CHECK(originalPeak != replacementPeak);

  constexpr size_t arenaBytes =
      4u * 1024u * 1024u + 16u * 2u * 512u * sizeof(float);
  constexpr size_t laneBytes = 2400u * sizeof(float);
  constexpr size_t parkedBytes = 2u * laneBytes;

  // Rewriting the files after the park is what makes adoption visible: an
  // adopted lane still carries the audio it was decoded from, a re-decoded
  // one carries what is on disk now.
  const auto rewriteFiles = [&](const std::vector<float> &samples) {
    CHECK(writeWav("retain-a.wav", 1, samples) == first);
    CHECK(writeWav("retain-b.wav", 1, samples) == second);
  };

  // A cleanup that proves the session empty hands the process fallback lease
  // away, and the next prepare has to hand it back. Threading it here is the
  // same bookkeeping the product bridge does.
  uint64_t handoffLease = 0;
  const auto adoptLease = [&](const singz::NativePlaybackCleanupResult &proof) {
    if (proof.globallyComplete())
      handoffLease = proof.handoffLease;
  };
  const auto prepareTwo = [&](singz::NativePlaybackSession &session,
                              uint64_t generation, const char *firstId,
                              const char *secondId, const char *firstKey,
                              double sampleRate) {
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane(firstId, first, firstKey));
    lanes.push_back(keyedLane(secondId, second));
    singz::NativePlaybackPrepareConfig request = config();
    request.requestedSampleRate = sampleRate;
    request.handoffLease = handoffLease;
    handoffLease = 0;
    return session.prepare(std::move(request), std::move(lanes), generation);
  };

  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, 901, "a", "b", nullptr, 48000.0).ok);
    auto status = session.status();
    CHECK(status.parkedLaneBytes == 0 && status.parkedLaneCount == 0 &&
          status.retainedBytes == arenaBytes + parkedBytes &&
          peaksOf(session, 901).lanes[0].peaks[0] == originalPeak);

    // Default retention is exactly today's: nothing is kept.
    CHECK(session.unload(901).ok);
    CHECK(session.status().parkedLaneBytes == 0 &&
          session.status().retainedBytes == 0);
    const auto releasedProof = session.cleanupProof(901);
    CHECK(releasedProof.parkedLaneBytes == 0 &&
          releasedProof.retainedBytes == 0 &&
          releasedProof.globallyComplete());
    adoptLease(releasedProof);
  }

  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, 911, "a", "b", nullptr, 48000.0).ok);
    CHECK(session.unload(911, singz::NativePlaybackLaneRetention::Park).ok);
    auto parked = session.status();
    // The graph is gone; the PCM is not, and the status says so rather than
    // reporting an empty session that is still holding a song.
    CHECK(parked.state == singz::NativePlaybackState::Unloaded &&
          parked.generation == 0 && parked.graphArenaBytes == 0 &&
          parked.lanes.empty() && parked.parkedLaneCount == 2 &&
          parked.parkedLaneBytes == parkedBytes &&
          parked.retainedBytes == parkedBytes);
    const auto proof = session.cleanupProof(911);
    CHECK(proof.parkedLaneBytes == parkedBytes &&
          proof.retainedBytes == parkedBytes && !proof.globallyComplete() &&
          proof.handoffLease == 0);

    rewriteFiles(replacement);
    CHECK(prepareTwo(session, 912, "a", "b", nullptr, 48000.0).ok);
    auto adopted = session.status();
    const auto adoptedPeaks = peaksOf(session, 912);
    CHECK(adopted.parkedLaneBytes == 0 && adopted.parkedLaneCount == 0 &&
          adopted.retainedBytes == arenaBytes + parkedBytes &&
          adopted.lanes.size() == 2 && adoptedPeaks.lanes.size() == 2 &&
          adoptedPeaks.lanes[0].peaks[0] == originalPeak &&
          adoptedPeaks.lanes[1].peaks[0] == originalPeak &&
          adopted.durationFrames == 2400);
    CHECK(session.unload(912).ok);
    CHECK(session.status().retainedBytes == 0);
  }

  // Every way of not being the same lane set decodes instead of adopting.
  struct Mismatch {
    const char *firstId;
    const char *secondId;
    const char *firstKey;
    double sampleRate;
    bool dropSecondLane;
  };
  const Mismatch mismatches[]{
      {"renamed", "b", nullptr, 48000.0, false},
      {"a", "b", "a-different-key", 48000.0, false},
      {"a", "b", "", 48000.0, false},
      {"a", "b", nullptr, 44100.0, false},
      {"a", "b", nullptr, 48000.0, true},
  };
  uint64_t generation = 921;
  for (const Mismatch &mismatch : mismatches) {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, generation, "a", "b", nullptr, 48000.0).ok);
    CHECK(
        session.unload(generation, singz::NativePlaybackLaneRetention::Park).ok);
    CHECK(session.status().parkedLaneBytes == parkedBytes);
    ++generation;
    rewriteFiles(replacement);
    if (mismatch.dropSecondLane) {
      auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
      lanes.push_back(keyedLane("a", first));
      singz::NativePlaybackPrepareConfig request = config();
      request.handoffLease = handoffLease;
      handoffLease = 0;
      CHECK(session.prepare(std::move(request), std::move(lanes), generation)
                .ok);
    } else {
      CHECK(prepareTwo(session, generation, mismatch.firstId,
                       mismatch.secondId, mismatch.firstKey,
                       mismatch.sampleRate)
                .ok);
    }
    const auto status = session.status();
    const auto mismatchPeaks = peaksOf(session, generation);
    // Not adopted: the lane carries what is on disk now. At a rate the parked
    // lane was not decoded at, the re-decode also resamples, so the exact
    // value is only asserted where no resampling is involved.
    CHECK(status.parkedLaneBytes == 0 && status.parkedLaneCount == 0 &&
          mismatchPeaks.lanes[0].peaks[0] != originalPeak &&
          (mismatch.sampleRate != 48000.0 ||
           mismatchPeaks.lanes[0].peaks[0] == replacementPeak));
    CHECK(session.unload(generation).ok);
    ++generation;
  }

  // A declining prepare must free the parked lanes BEFORE it allocates the
  // replacement, not after. The decode cancellation token is polled by the
  // decoding thread immediately before the first lane is read, so what the
  // session reports there is the peak this rebuild ever reaches.
  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, 931, "a", "b", nullptr, 48000.0).ok);
    CHECK(session.unload(931, singz::NativePlaybackLaneRetention::Park).ok);
    CHECK(session.status().parkedLaneBytes == parkedBytes);
    rewriteFiles(replacement);
    ParkedPeakWatch watch;
    watch.session = &session;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("a", first, "a-different-key"));
    lanes.push_back(keyedLane("b", second));
    singz::NativePlaybackPrepareConfig request = config();
    request.handoffLease = handoffLease;
    handoffLease = 0;
    CHECK(session
              .prepare(std::move(request), std::move(lanes), 932,
                       {&watch, watchParkedAtDecode})
              .ok);
    // Sampled at all (the decline really did decode), and holding nothing:
    // the old song's PCM is gone and the new graph's arena is not yet
    // reserved, so one song is the high-water mark, never two.
    CHECK(watch.sampled && watch.parkedAtFirstDecodePoll == 0 &&
          watch.retainedAtFirstDecodePoll == 0);
    const auto status = session.status();
    CHECK(status.parkedLaneBytes == 0 &&
          peaksOf(session, 932).lanes[0].peaks[0] == replacementPeak &&
          status.retainedBytes == arenaBytes + parkedBytes);
    CHECK(session.unload(932).ok);
  }

  // Anything that is not the adopting prepare hands the memory back. The
  // commands are driven through a live generation so each one is a real call
  // rather than a rejected one.
  const auto releasedBy =
      [&](uint64_t base,
          const std::function<void(singz::NativePlaybackSession &, uint64_t)>
              &command) {
        rewriteFiles(original);
        auto backend = std::make_unique<ManualOutputBackend>();
        singz::NativePlaybackSession session(std::move(backend));
        CHECK(prepareTwo(session, base, "a", "b", nullptr, 48000.0).ok);
        CHECK(session.unload(base, singz::NativePlaybackLaneRetention::Park).ok);
        CHECK(session.status().parkedLaneBytes == parkedBytes);
        command(session, base);
        CHECK(session.status().parkedLaneBytes == 0 &&
              session.status().parkedLaneCount == 0 &&
              session.status().retainedBytes == 0);
      };
  releasedBy(941, [](singz::NativePlaybackSession &session, uint64_t base) {
    CHECK(session.unload(base).ok);
  });
  releasedBy(943, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.openOutput(base);
  });
  releasedBy(945, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.start(base);
  });
  releasedBy(947, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.stop(base);
  });
  releasedBy(949, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.pause(base);
  });
  releasedBy(951, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.resume(base);
  });
  releasedBy(953, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.seek(base, 0);
  });
  releasedBy(955, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.setLoop(base, 0, 100);
  });
  releasedBy(957, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.clearLoop(base);
  });
  releasedBy(959, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.reanchorTransport(base);
  });
  releasedBy(961, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.setLaneControl(base, "a", 1.0F, true, false);
  });
  releasedBy(963, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.setMasterGain(base, 0.5F);
  });
  releasedBy(965, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.setTrainingEnabled(base, true);
  });
  releasedBy(967, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.previewClick(base);
  });
  releasedBy(969, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.requestCancellation(base);
  });
  releasedBy(973, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.failPrepareAdmission(base + 1,
                                       singz::NativePlaybackError::HostFailure);
  });
  releasedBy(975, [&](singz::NativePlaybackSession &session, uint64_t base) {
    // This one proves cleanup on the way through, so it takes the process
    // fallback lease with it; the next prepare has to hand it back.
    adoptLease(session.abortPrepareDelivery(base));
  });
  releasedBy(977, [&](singz::NativePlaybackSession &session, uint64_t base) {
    const auto proof = session.cleanupProof(base);
    adoptLease(proof);
    // cleanupProof only observes; the parked bytes must survive it, and the
    // unload below is what actually releases them.
    CHECK(session.status().parkedLaneBytes != 0);
    CHECK(session.unload(base).ok);
  });
  releasedBy(979, [](singz::NativePlaybackSession &session, uint64_t base) {
    (void)session.replaceAudioHostBackend(
        std::make_unique<ManualOutputBackend>());
    (void)base;
  });

  // A lane nobody named can never be recognized again, so it is not parked at
  // all — the retaining unload refuses the whole set rather than parking
  // something that a later prepare might adopt on an empty-equals-empty
  // match. This is the only thing standing between an unnamed lane and a
  // wrong adoption, so it is checked on the PARK side, where it acts.
  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("a", first, ""));
    lanes.push_back(keyedLane("b", second, ""));
    singz::NativePlaybackPrepareConfig request = config();
    request.handoffLease = handoffLease;
    handoffLease = 0;
    CHECK(session.prepare(std::move(request), std::move(lanes), 981).ok);
    CHECK(session.unload(981, singz::NativePlaybackLaneRetention::Park).ok);
    CHECK(session.status().parkedLaneBytes == 0 &&
          session.status().parkedLaneCount == 0 &&
          session.status().retainedBytes == 0);

    rewriteFiles(replacement);
    auto again = std::vector<singz::NativePlaybackLaneSource>{};
    again.push_back(keyedLane("a", first, ""));
    again.push_back(keyedLane("b", second, ""));
    CHECK(session.prepare(config(), std::move(again), 982).ok);
    CHECK(peaksOf(session, 982).lanes[0].peaks[0] == replacementPeak);
    CHECK(session.unload(982).ok);
  }

  // THE SEQUENCE THE PRODUCT ACTUALLY ISSUES. All three bridges claim the
  // next generation before preparing it, so a claim that released the parked
  // lanes would free them microseconds before the only call that can adopt
  // them — which is what happened, and it made retention dead code in the
  // product while a test that never claimed went on passing.
  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, 971, "a", "b", nullptr, 48000.0).ok);
    CHECK(session.openOutput(971).ok && session.start(971).ok);
    CHECK(fake->drive(128, singz::AudioHostDiscontinuityStart));
    CHECK(session.stop(971).ok);
    CHECK(session.unload(971, singz::NativePlaybackLaneRetention::Park).ok);
    CHECK(session.status().parkedLaneBytes == parkedBytes);

    // The claim is the first half of a prepare, and the only command that
    // leaves the parked lanes alone.
    CHECK(session.claimGeneration(972));
    CHECK(session.status().parkedLaneBytes == parkedBytes &&
          session.status().parkedLaneCount == 2 &&
          session.status().retainedBytes == parkedBytes);

    rewriteFiles(replacement);
    CHECK(prepareTwo(session, 972, "a", "b", nullptr, 48000.0).ok);
    // Adopted: the lanes still carry the audio they were decoded from, not
    // what is on disk now.
    CHECK(peaksOf(session, 972).lanes[0].peaks[0] == originalPeak &&
          peaksOf(session, 972).lanes[1].peaks[0] == originalPeak);
    CHECK(session.status().parkedLaneBytes == 0 &&
          session.status().retainedBytes == arenaBytes + parkedBytes);
    CHECK(session.unload(972).ok);
  }

  // ...and the same sequence with lanes that do not match still decodes, so
  // the claim's exemption cannot smuggle a stale song into a new one.
  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, 973, "a", "b", nullptr, 48000.0).ok);
    CHECK(session.unload(973, singz::NativePlaybackLaneRetention::Park).ok);
    CHECK(session.claimGeneration(974));
    CHECK(session.status().parkedLaneBytes == parkedBytes);
    rewriteFiles(replacement);
    CHECK(prepareTwo(session, 974, "a", "b", "a-different-key", 48000.0).ok);
    CHECK(peaksOf(session, 974).lanes[0].peaks[0] == replacementPeak &&
          session.status().parkedLaneBytes == 0);
    CHECK(session.unload(974).ok);
  }

  // THE RELEASE EVERY BRIDGE ACTUALLY ISSUES. All three call
  // unloadWithCleanup and none calls unload, and unloadWithCleanup can return
  // a journaled receipt without ever reaching unload() — which was the only
  // caller that released a park. A park receipt can never be Complete
  // (parked bytes ARE retained bytes), so it would have replayed forever and
  // the memory would never have come back through the product's own path.
  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, 985, "a", "b", nullptr, 48000.0).ok);
    const auto parked = session.unloadWithCleanup(
        985, singz::NativePlaybackLaneRetention::Park);
    CHECK(parked.playback.ok &&
          parked.cleanup.parkedLaneBytes == parkedBytes &&
          !parked.cleanup.globallyComplete());
    CHECK(session.status().parkedLaneBytes == parkedBytes);

    // The same generation, released through the same entry point the bridges
    // use. It must free the park AND stop replaying the park's verdict.
    const auto released = session.unloadWithCleanup(985);
    CHECK(session.status().parkedLaneBytes == 0 &&
          session.status().parkedLaneCount == 0 &&
          session.status().retainedBytes == 0);
    CHECK(released.cleanup.parkedLaneBytes == 0 &&
          released.cleanup.retainedBytes == 0);
    // Not the park's receipt handed back a second time: the desktop addon
    // only releases its ownership when this says the session is empty.
    CHECK(released.cleanup.globallyComplete());
    adoptLease(released.cleanup);
  }

  // The receipt an exceptional bridge delivery reads must carry the same fact.
  {
    rewriteFiles(original);
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    CHECK(prepareTwo(session, 991, "a", "b", nullptr, 48000.0).ok);
    const auto receipt = session.unloadWithCleanup(
        991, singz::NativePlaybackLaneRetention::Park);
    CHECK(receipt.playback.ok &&
          receipt.cleanup.parkedLaneBytes == parkedBytes &&
          receipt.cleanup.retainedBytes == parkedBytes &&
          !receipt.cleanup.globallyComplete() &&
          receipt.cleanup.handoffLease == 0);
    rewriteFiles(replacement);
    CHECK(prepareTwo(session, 992, "a", "b", nullptr, 48000.0).ok);
    CHECK(peaksOf(session, 992).lanes[0].peaks[0] == originalPeak &&
          session.status().parkedLaneBytes == 0);
    const auto released = session.unloadWithCleanup(992);
    CHECK(released.playback.ok && released.cleanup.parkedLaneBytes == 0 &&
          released.cleanup.retainedBytes == 0 &&
          released.cleanup.globallyComplete());
    adoptLease(released.cleanup);
  }

  // Hand back the process fallback lease this test acquired, so the suites
  // after it start from the same Available coordinator it found.
  if (handoffLease != 0) {
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("a", first));
    singz::NativePlaybackPrepareConfig request = config();
    request.handoffLease = handoffLease;
    handoffLease = 0;
    CHECK(session.prepare(std::move(request), std::move(lanes), 999).ok);
    CHECK(session.unload(999).ok);
  }

  std::remove(first.c_str());
  std::remove(second.c_str());
}

// The bounded pool's admission decision, as the pool itself reports it.
struct LaneDecodePoolDecision {
  std::mutex mutex;
  uint32_t claims{0};
  uint32_t workers{0};
  uint64_t laneBudget{0};
  uint64_t smallestDecodedBytes{UINT64_MAX};
  uint64_t largestDecodedBytes{0};
  uint64_t largestWorkingBytes{0};
  // THE number: the largest sum of allowances held by decodes in flight at
  // once. Any single lane's allowance is the adjacent quantity, and a pool
  // that hands out too many perfectly reasonable allowances passes on it.
  uint64_t peakInFlightBytes{0};
  bool workingMatchesDecoded{true};
};

// Called from the pool's own worker threads, once per lane claim.
void observeLaneDecodePool(void *opaque, uint32_t workers, uint64_t laneBudget,
                           uint64_t laneDecodedBytes,
                           uint64_t laneWorkingBytes,
                           uint64_t inFlightDecodedBytes) noexcept {
  auto *decision = static_cast<LaneDecodePoolDecision *>(opaque);
  std::lock_guard<std::mutex> lock(decision->mutex);
  ++decision->claims;
  decision->workers = workers;
  decision->laneBudget = laneBudget;
  decision->smallestDecodedBytes =
      std::min(decision->smallestDecodedBytes, laneDecodedBytes);
  decision->largestDecodedBytes =
      std::max(decision->largestDecodedBytes, laneDecodedBytes);
  decision->largestWorkingBytes =
      std::max(decision->largestWorkingBytes, laneWorkingBytes);
  decision->peakInFlightBytes =
      std::max(decision->peakInFlightBytes, inFlightDecodedBytes);
  // Bounded relative to what the lane may publish, and never above the
  // caller's own per-decode working budget.
  const singz::DecodedAudioPrepareOptions defaults{};
  const uint64_t expected = std::min<uint64_t>(
      defaults.maximumWorkingBytes,
      laneDecodedBytes *
          singz::kNativePlaybackLaneWorkingBytesPerDecodedByte);
  if (laneWorkingBytes != expected)
    decision->workingMatchesDecoded = false;
}

// A command carrying a generation that is not the live one must be refused,
// and — this is the part that matters — must leave the generation that IS
// live exactly as it was. Getting this wrong reaches a singer as "the audio
// stopped for no reason": a late stop from a superseded generation tears down
// a graph that is happily playing, and every log line looks healthy.
//
// Two shapes, because the guards are two. A generation that never existed
// probes stop()'s and unload()'s own inline checks. A NEWER generation that
// the bridge has claimed but not yet prepared probes the shared
// currentForCommand() equality — until that prepare publishes a graph, the
// only graph in the session belongs to the older generation.
void staleGenerationCommandsCannotDisturbTheLiveOne() {
  const std::string wav =
      writeWav("stale-command.wav", 1, std::vector<float>(8192, 0.25F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1101).ok);
  CHECK(session.openOutput(1101).ok && session.start(1101).ok);
  CHECK(fake->drive(128, singz::AudioHostDiscontinuityStart));
  CHECK(session.setMasterGain(1101, 0.75F).ok);
  CHECK(session.setLaneControl(1101, "song", 0.5F, false, false).ok);

  const auto stillLive = [&](const char *what) {
    const singz::NativePlaybackStatus status = session.status();
    CHECK(status.generation == 1101);
    CHECK(status.state == singz::NativePlaybackState::Running);
    CHECK(status.masterGain == 0.75F);
    CHECK(status.lanes.size() == 1 && status.lanes[0].gain == 0.5F);
    CHECK(status.transportState ==
          singz::NativePlaybackTransportState::Playing);
    // Still rendering: a graph that was quietly torn down cannot do this.
    const uint64_t before = status.renderedFrames;
    CHECK(fake->drive(128));
    CHECK(session.status().renderedFrames > before);
    (void)what;
  };
  stillLive("baseline");

  const auto refused = [&](const singz::NativePlaybackResult &result) {
    CHECK(!result.ok &&
          result.error == singz::NativePlaybackError::InvalidGeneration);
  };

  // A generation this session has never seen.
  const uint64_t ghost = 990001;
  refused(session.stop(ghost));
  stillLive("stop(ghost)");
  refused(session.unload(ghost));
  stillLive("unload(ghost)");
  refused(session.unload(ghost, singz::NativePlaybackLaneRetention::Park));
  stillLive("unload(ghost, park)");
  refused(session.pause(ghost));
  refused(session.resume(ghost));
  refused(session.seek(ghost, 0));
  refused(session.setLoop(ghost, 0, 1024));
  refused(session.clearLoop(ghost));
  refused(session.reanchorTransport(ghost));
  refused(session.setLaneControl(ghost, "song", 1.0F, true, false));
  refused(session.setMasterGain(ghost, 0.1F));
  refused(session.setTrainingEnabled(ghost, true));
  refused(session.previewClick(ghost));
  refused(session.openOutput(ghost));
  refused(session.start(ghost));
  stillLive("ghost command sweep");
  CHECK(session.unloadWithCleanup(ghost).playback.ok == false);
  stillLive("unloadWithCleanup(ghost)");

  // A newer generation the bridge has claimed but not yet prepared. Its
  // commands must not reach the graph that is still playing under 1101.
  CHECK(session.claimGeneration(1102));
  const uint64_t claimed = 1102;
  // ORDER MATTERS HERE, and getting it wrong hid the very defect this covers:
  // stop() and unload() advance the cancellation epoch to the generation they
  // are handed before anything else looks at it, so probing stop() first
  // leaves every command after it refused by the epoch rather than by the
  // generation equality under test. The shared-guard commands go first.
  refused(session.pause(claimed));
  refused(session.resume(claimed));
  refused(session.seek(claimed, 0));
  refused(session.setLoop(claimed, 0, 1024));
  refused(session.clearLoop(claimed));
  refused(session.reanchorTransport(claimed));
  refused(session.setLaneControl(claimed, "song", 1.0F, true, false));
  refused(session.setMasterGain(claimed, 0.1F));
  refused(session.setTrainingEnabled(claimed, true));
  refused(session.previewClick(claimed));
  refused(session.openOutput(claimed));
  refused(session.start(claimed));
  // Last, for the reason above.
  refused(session.stop(claimed));
  const singz::NativePlaybackStatus afterClaim = session.status();
  CHECK(afterClaim.generation == 1101 &&
        afterClaim.state == singz::NativePlaybackState::Running &&
        afterClaim.masterGain == 0.75F &&
        afterClaim.lanes.size() == 1 && afterClaim.lanes[0].gain == 0.5F);

  CHECK(session.unload(1101).ok);
  std::remove(wav.c_str());
}

// Concurrent decoding is bounded by memory, not by the core count. Six
// five-minute 44.1 kHz stems resampled to 48 kHz measured 881 MB peak decoded
// one at a time and 1940 MB decoded all six at once; the bound holds it to
// 1097 MB. This pins the arithmetic that produces that, from the numbers the
// pool actually used rather than from a stopwatch or an RSS reading.
void laneDecodePoolStaysInsideTheMemoryBudget() {
  // Lanes sized so that one lane's bytes are a MEANINGFUL fraction of its
  // share of the budget. With a default 1 GB budget and 16 kB lanes the share
  // is ten thousand times the lane, and every accounting slip rounds to
  // nothing — which is how a pool that returned each reservation in full
  // instead of minus what it published went unnoticed.
  constexpr size_t laneFrames = 4096;
  constexpr size_t laneBytes = laneFrames * sizeof(float);
  std::vector<std::string> files;
  for (int index = 0; index < 6; ++index) {
    files.push_back(writeWav(("pool-bound-" + std::to_string(index)).c_str(), 1,
                             std::vector<float>(laneFrames, 0.1F)));
  }
  const auto laneSet = [&]() {
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    for (int index = 0; index < 6; ++index)
      lanes.push_back(lane(("lane" + std::to_string(index)).c_str(),
                           files[static_cast<size_t>(index)]));
    return lanes;
  };

  // Measure the graph arena first, so the tight budget below can be stated in
  // lanes rather than guessed.
  size_t arenaBytes = 0;
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession probe(std::move(backend));
    CHECK(probe.prepare(config(), laneSet(), 1000).ok);
    const auto status = probe.status();
    CHECK(status.retainedBytes > 6u * laneBytes);
    arenaBytes = status.retainedBytes - 6u * laneBytes;
    CHECK(probe.unload(1000).ok);
  }

  LaneDecodePoolDecision decision;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &decision;
  hooks.observeLaneDecodePool = observeLaneDecodePool;
  auto backend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = laneSet();
  singz::NativePlaybackPrepareConfig request = config();
  // Nine lanes' worth of budget for six lanes: every lane fits its share of
  // one and a half, and a reservation the pool forgets to reclaim is visible
  // within two claims instead of within ten thousand.
  request.maximumRetainedBytes = arenaBytes + 9u * laneBytes;
  const size_t budget = request.maximumRetainedBytes;
  CHECK(session.prepare(std::move(request), std::move(lanes), 1001).ok);
  CHECK(decision.claims == 6 && decision.workers != 0 &&
        decision.laneBudget == 9u * laneBytes &&
        decision.laneBudget <= budget);

  // THE CEILING, asserted on the sum rather than on any one allowance: at no
  // moment was more of the budget spoken for — by lanes already decoded plus
  // every decode in flight — than there is. The version this replaced handed
  // out 1x, 1x, 2x, 3x, 4x, 5x the share and peaked at 1.49x the budget, and
  // passed a test that looked at one lane at a time.
  CHECK(decision.peakInFlightBytes <= decision.laneBudget);
  // Every lane really did get decoded inside that ceiling.
  CHECK(session.status().retainedBytes == arenaBytes + 6u * laneBytes);
  // Not vacuous: more than one lane really was in flight at once, so the sum
  // above is a sum and not a single allowance wearing its name.
  if (decision.workers > 1)
    CHECK(decision.peakInFlightBytes > decision.largestDecodedBytes);
  // Every individual allowance is inside the budget too, necessarily.
  CHECK(decision.largestDecodedBytes <= decision.laneBudget &&
        decision.smallestDecodedBytes != 0);
  // Each lane's transient is bounded relative to what it may publish, not by
  // the 2 GB per-decode default no caller ever chose.
  const singz::DecodedAudioPrepareOptions decodeDefaults{};
  CHECK(decision.workingMatchesDecoded &&
        decision.largestWorkingBytes <= decodeDefaults.maximumWorkingBytes);
  // Concurrency is the declared constant, not the core count.
  CHECK(decision.workers <=
        singz::kNativePlaybackMaximumConcurrentLaneDecodes);
  if (std::thread::hardware_concurrency() >=
      singz::kNativePlaybackMaximumConcurrentLaneDecodes) {
    CHECK(decision.workers ==
          singz::kNativePlaybackMaximumConcurrentLaneDecodes);
  }
  CHECK(session.unload(1001).ok);
  for (const std::string &file : files)
    std::remove(file.c_str());
  (void)laneBytes;
}

// Records which threads polled the cancellation token, which is how this
// suite proves the bounded decode pool actually ran rather than trusting a
// stopwatch. Also flips to cancelled after a chosen number of polls.
struct DecodeWatch {
  std::mutex mutex;
  std::condition_variable condition;
  std::vector<std::thread::id> threads; // distinct, in arrival order
  uint32_t polls{0};
  uint32_t cancelAfter{0};
  // Hold the first caller until a second one arrives. Whether two threads
  // decode at once is the thing being asserted, and counting arrivals after
  // the fact is a race: with four small lanes the calling thread can take
  // every one of them before a spawned worker is ever scheduled.
  bool rendezvous{false};

  size_t distinctThreads() {
    std::lock_guard<std::mutex> lock(mutex);
    return threads.size();
  }
};

bool watchDecode(void *opaque) noexcept {
  auto *watch = static_cast<DecodeWatch *>(opaque);
  try {
    std::unique_lock<std::mutex> lock(watch->mutex);
    if (std::find(watch->threads.begin(), watch->threads.end(),
                  std::this_thread::get_id()) == watch->threads.end())
      watch->threads.push_back(std::this_thread::get_id());
    ++watch->polls;
    watch->condition.notify_all();
    // A machine with one core has no second thread to wait for, so this is
    // bounded rather than a barrier.
    if (watch->rendezvous && watch->threads.size() < 2) {
      (void)watch->condition.wait_for(lock, std::chrono::seconds(5), [&] {
        return watch->threads.size() >= 2;
      });
    }
    return watch->cancelAfter != 0 && watch->polls > watch->cancelAfter;
  } catch (...) {
    return false;
  }
}

bool forceSequentialDecode(void *opaque) noexcept {
  return *static_cast<const bool *>(opaque);
}

// Lanes decoded on the pool must be the same audio, admitted by the same
// accounting, refused in the same words as lanes decoded one at a time.
void parallelLaneDecodeMatchesSequential() {
  const std::string wavA =
      writeWav("parallel-a.wav", 1, std::vector<float>(3000, 0.11F));
  std::vector<float> stereo(2 * 2500);
  for (size_t frame = 0; frame < 2500; ++frame) {
    stereo[frame * 2] = 0.2F * static_cast<float>((frame % 7) + 1) / 7.0F;
    stereo[frame * 2 + 1] = -0.3F * static_cast<float>((frame % 5) + 1) / 5.0F;
  }
  const std::string wavB = writeWav("parallel-b.wav", 2, stereo);
  const std::string wavC =
      writeWav("parallel-c.wav", 1, std::vector<float>(1800, -0.07F));
  const std::string flacSource =
      writeWav("parallel-d-source.wav", 1, std::vector<float>(2200, 0.23F));
  const std::string flacD = scratch("parallel-d.flac");
  std::remove(flacD.c_str());
  CHECK(singz::compactStem(flacSource, flacD).ok);

  bool sequential = false;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &sequential;
  hooks.forceSequentialLaneDecode = forceSequentialDecode;

  struct Observed {
    singz::NativePlaybackStatus status;
    singz::NativePlaybackLanePeaksResult peaks;
    std::vector<float> left;
    std::vector<float> right;
    size_t decodeThreads{0};
  };
  const auto run = [&](uint64_t generation, bool forceSequential) {
    sequential = forceSequential;
    DecodeWatch watch;
    watch.rendezvous = !forceSequential;
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wavA));
    lanes.push_back(lane("b", wavB));
    lanes.push_back(lane("c", wavC));
    lanes.push_back(lane("d", flacD));
    const singz::DecodeCancellation cancellation{&watch, watchDecode};
    CHECK(session
              .prepare(config(), std::move(lanes), generation, cancellation)
              .ok);
    Observed observed;
    observed.status = session.status();
    observed.peaks = peaksOf(session, generation);
    observed.decodeThreads = watch.distinctThreads();
    CHECK(session.openOutput(generation).ok && session.start(generation).ok);
    CHECK(fake->drive(512, singz::AudioHostDiscontinuityStart));
    observed.left.assign(fake->left.begin(), fake->left.begin() + 512);
    observed.right.assign(fake->right.begin(), fake->right.begin() + 512);
    CHECK(session.unload(generation).ok);
    return observed;
  };

  const Observed pooled = run(801, false);
  const Observed serial = run(802, true);
  // Not a stopwatch: the token is polled by whichever thread is decoding, so
  // more than one caller is the pool itself. A single-core machine has no
  // pool to prove, and the value equality below is the point either way.
  if (std::thread::hardware_concurrency() > 1)
    CHECK(pooled.decodeThreads > 1);
  CHECK(serial.decodeThreads == 1);
  CHECK(pooled.status.lanes.size() == 4 &&
        serial.status.lanes.size() == 4 &&
        pooled.status.retainedBytes == serial.status.retainedBytes &&
        pooled.status.durationFrames == serial.status.durationFrames &&
        pooled.status.durationFrames == 3000);
  for (size_t index = 0; index < 4; ++index) {
    CHECK(pooled.status.lanes[index].id == serial.status.lanes[index].id &&
          pooled.status.lanes[index].totalFrames ==
              serial.status.lanes[index].totalFrames &&
          pooled.peaks.lanes[index].id == serial.peaks.lanes[index].id &&
          pooled.peaks.lanes[index].valid ==
              serial.peaks.lanes[index].valid &&
          pooled.peaks.lanes[index].peaks == serial.peaks.lanes[index].peaks);
  }
  CHECK(pooled.left == serial.left && pooled.right == serial.right);
  // The mixed lanes must actually be audible, or the comparison above is a
  // comparison of two silences.
  CHECK(std::any_of(pooled.left.begin(), pooled.left.end(),
                    [](float value) { return value != 0.0F; }));

  // Aggregate refusals: same code AND same words on both paths. The first is
  // a budget exhausted before a lane starts, the second a lane larger than
  // the cap that budget leaves its decoder.
  constexpr size_t arenaBytes =
      4u * 1024u * 1024u + 16u * 2u * 512u * sizeof(float);
  const auto refuse = [&](uint64_t generation, bool forceSequential,
                          size_t maximumRetainedBytes) {
    sequential = forceSequential;
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wavA));
    lanes.push_back(lane("b", wavB));
    singz::NativePlaybackPrepareConfig request = config();
    request.maximumRetainedBytes = maximumRetainedBytes;
    const auto result =
        session.prepare(std::move(request), std::move(lanes), generation);
    CHECK(!result.ok && session.status().retainedBytes == 0);
    CHECK(session.unload(generation).ok);
    return result;
  };
  const auto exhausted = refuse(803, false, arenaBytes);
  const auto exhaustedSerial = refuse(804, true, arenaBytes);
  CHECK(exhausted.error == singz::NativePlaybackError::LimitExceeded &&
        exhausted.message ==
            "Prepared playback lanes reached the aggregate memory limit" &&
        exhausted.error == exhaustedSerial.error &&
        exhausted.message == exhaustedSerial.message);
  const size_t squeezed = arenaBytes + 3000u * sizeof(float) + 16u;
  const auto tooBig = refuse(805, false, squeezed);
  const auto tooBigSerial = refuse(806, true, squeezed);
  CHECK(tooBig.error == singz::NativePlaybackError::LimitExceeded &&
        tooBig.message == "A WAV/FLAC playback lane could not be prepared" &&
        tooBig.error == tooBigSerial.error &&
        tooBig.message == tooBigSerial.message);

  // The pool's own per-lane budget is not the only door: two lanes that each
  // fit the whole budget can still not fit TOGETHER, and only the ordered
  // admission that follows the pool can see that. Making the first lane much
  // slower to decode than the second is what puts the second lane's decode
  // before the first lane's commit, so the pool cannot refuse this on its own
  // and the ordered pass is the thing under test. (On a single-core machine
  // the pool refuses it first instead; the refusal is the same either way.)
  const std::string bigSource =
      writeWav("parallel-big-source.wav", 1, std::vector<float>(400000, 0.3F));
  const std::string bigFlac = scratch("parallel-big.flac");
  std::remove(bigFlac.c_str());
  CHECK(singz::compactStem(bigSource, bigFlac).ok);
  const std::string tinyWav =
      writeWav("parallel-tiny.wav", 1, std::vector<float>(64, 0.2F));
  const size_t together =
      arenaBytes + 400000u * sizeof(float) + 64u * sizeof(float) - 4u;
  const auto refusePair = [&](uint64_t generation, bool forceSequential) {
    sequential = forceSequential;
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("big", bigFlac));
    lanes.push_back(lane("tiny", tinyWav));
    singz::NativePlaybackPrepareConfig request = config();
    request.maximumRetainedBytes = together;
    const auto result =
        session.prepare(std::move(request), std::move(lanes), generation);
    CHECK(!result.ok && session.status().retainedBytes == 0);
    CHECK(session.unload(generation).ok);
    return result;
  };
  const auto pair = refusePair(809, false);
  const auto pairSerial = refusePair(810, true);
  CHECK(pair.error == singz::NativePlaybackError::LimitExceeded &&
        pair.message == "A WAV/FLAC playback lane could not be prepared" &&
        pair.error == pairSerial.error && pair.message == pairSerial.message);

  // THE CLIFF, and the line that explains it. Lanes are not all the same
  // length here — a singer's own added track can be any length beside six
  // equal stems — so a lane larger than its share of the budget is a real
  // shape. The pool declines it and the whole open drops to one lane at a
  // time, which is correct and costs seconds; silent, it is unexplainable
  // from a log. The status must name the lane that caused it.
  {
    sequential = false;
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("oversized", bigFlac));
    lanes.push_back(lane("small", tinyWav));
    singz::NativePlaybackPrepareConfig request = config();
    // Room for both lanes with a little to spare, so the SEQUENTIAL path
    // admits them comfortably — but each lane's share is about half of that,
    // which the big lane alone exceeds.
    const size_t bigBytes = 400000u * sizeof(float);
    const size_t smallBytes = 64u * sizeof(float);
    request.maximumRetainedBytes =
        arenaBytes + bigBytes + smallBytes + 64u * 1024u;
    const auto prepared =
        session.prepare(std::move(request), std::move(lanes), 811);
    CHECK(prepared.ok);
    const singz::NativePlaybackStatus status = session.status();
    // It opened — just the slow way, and it says which lane made it so.
    CHECK(status.lanes.size() == 2 &&
          status.retainedBytes == arenaBytes + bigBytes + smallBytes);
    CHECK(!status.laneDecodeFallback.empty());
    CHECK(status.laneDecodeFallback.find("oversized") != std::string::npos);
    CHECK(status.laneDecodeFallback.find("share of the decode budget") !=
          std::string::npos);
    CHECK(session.unload(811).ok);
  }

  // An ordinary open says nothing, because there is nothing to explain.
  {
    sequential = false;
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wavA));
    lanes.push_back(lane("b", wavB));
    CHECK(session.prepare(config(), std::move(lanes), 812).ok);
    CHECK(session.status().laneDecodeFallback.empty());
    CHECK(session.unload(812).ok);
  }

  // Cancellation is answered by the pool's own workers, so it aborts without
  // waiting for the slowest lane, and it says exactly what it always said.
  const auto cancel = [&](uint64_t generation, bool forceSequential) {
    sequential = forceSequential;
    DecodeWatch watch;
    watch.cancelAfter = 1;
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wavA));
    lanes.push_back(lane("b", wavB));
    lanes.push_back(lane("c", wavC));
    lanes.push_back(lane("d", flacD));
    const singz::DecodeCancellation cancellation{&watch, watchDecode};
    const auto result = session.prepare(config(), std::move(lanes), generation,
                                        cancellation);
    CHECK(!result.ok && session.status().retainedBytes == 0 &&
          session.status().lanes.empty() &&
          session.status().state == singz::NativePlaybackState::Unloaded);
    CHECK(session.unload(generation).ok);
    return result;
  };
  const auto cancelled = cancel(807, false);
  const auto cancelledSerial = cancel(808, true);
  CHECK(cancelled.error == singz::NativePlaybackError::Cancelled &&
        cancelled.message == "Native playback preparation was superseded" &&
        cancelled.error == cancelledSerial.error &&
        cancelled.message == cancelledSerial.message);

  std::remove(wavA.c_str());
  std::remove(wavB.c_str());
  std::remove(wavC.c_str());
  std::remove(flacSource.c_str());
  std::remove(flacD.c_str());
  std::remove(bigSource.c_str());
  std::remove(bigFlac.c_str());
  std::remove(tinyWav.c_str());
}

// The two facts a facade cannot recover from telemetry alone: how many
// count-in beats there are and what the bars are, and what each lane's audio
// looks like when nothing decodes the stems in JavaScript.
void laneWaveformSummaryAndCountInMeter() {
  constexpr size_t buckets = singz::kNativePlaybackLaneSummaryBuckets;
  static_assert(buckets == 96, "the phones draw exactly 96 slivers");
  constexpr size_t framesPerBucket = 400;
  constexpr size_t frames = buckets * framesPerBucket; // 0.8 s at 48 kHz
  constexpr size_t spikeOffset = 137;
  constexpr size_t stereoBucket = 7;
  constexpr float stereoSpike = -0.75F;

  // One spike per bucket, alternating sign and rising in amplitude: a bucket
  // that reads the wrong span, drops the sign or normalizes the envelope
  // cannot reproduce this shape.
  std::vector<float> mono(frames, 0.0F);
  for (size_t bucket = 0; bucket < buckets; ++bucket) {
    mono[bucket * framesPerBucket + spikeOffset] =
        (bucket % 2 == 0 ? 1.0F : -1.0F) *
        (0.01F * static_cast<float>(bucket + 1));
  }
  const std::string monoWav = writeWav("summary-mono.wav", 1, mono);

  // The same shape on channel 0 plus one louder spike on channel 1: the
  // bucket peak is taken across every channel, not from the first one.
  std::vector<float> stereo(frames * 2, 0.0F);
  for (size_t frame = 0; frame < frames; ++frame)
    stereo[frame * 2] = mono[frame];
  stereo[(stereoBucket * framesPerBucket + 200) * 2 + 1] = stereoSpike;
  const std::string stereoWav = writeWav("summary-stereo.wav", 2, stereo);

  // Fewer frames than buckets: every bucket must still be defined.
  const std::vector<float> shortSamples = {0.5F, -0.25F, 0.125F, 0.0625F,
                                           0.03125F};
  const std::string shortWav = writeWav("summary-short.wav", 1, shortSamples);
  const std::string silentWav =
      writeWav("summary-silent.wav", 1, std::vector<float>(framesPerBucket));

  struct Summary {
    singz::NativePlaybackStatus status;
    singz::NativePlaybackLanePeaksResult peaks;
  };
  const auto summarize =
      [&](uint64_t generation,
          const std::optional<singz::PlaybackCuePlanRequest> &cue) {
        auto backend = std::make_unique<ManualOutputBackend>();
        singz::NativePlaybackSession session(std::move(backend));
        auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
        lanes.push_back(lane("mono", monoWav));
        lanes.push_back(lane("stereo", stereoWav));
        lanes.push_back(lane("short", shortWav));
        lanes.push_back(lane("silent", silentWav));
        singz::NativePlaybackPrepareConfig request = config();
        request.cuePlan = cue;
        CHECK(session.prepare(std::move(request), std::move(lanes), generation)
                  .ok);
        Summary summary;
        summary.status = session.status();
        summary.peaks = peaksOf(session, generation);
        // A second read of the same generation returns the same bytes.
        const singz::NativePlaybackLanePeaksResult again =
            peaksOf(session, generation);
        CHECK(summary.peaks.lanes.size() == again.lanes.size());
        for (size_t index = 0; index < again.lanes.size(); ++index)
          CHECK(summary.peaks.lanes[index].peaks == again.lanes[index].peaks);
        // A stale generation is refused rather than answered with an older
        // envelope, so a cache keyed on the generation cannot go wrong.
        const auto stale = session.lanePeaks(generation + 1);
        CHECK(!stale.ok &&
              stale.error == singz::NativePlaybackError::InvalidGeneration &&
              stale.lanes.empty());
        CHECK(session.unload(generation).ok);
        CHECK(session.status().lanes.empty());
        CHECK(!session.lanePeaks(generation).ok);
        return summary;
      };

  const Summary plain = summarize(701, std::nullopt);
  CHECK(plain.status.preRollFrames == 0 && plain.status.cueEventCount == 0 &&
        plain.status.countInEventCount == 0 &&
        plain.status.countInBeatsPerBar == 0);

  // Click without a count-in: cues exist, the count-in meter is still empty.
  const Summary clickOnly = summarize(702, cueRequest(true, 0, 0.5));
  CHECK(clickOnly.status.cueEventCount != 0 &&
        clickOnly.status.preRollFrames == 0 &&
        clickOnly.status.countInEventCount == 0 &&
        clickOnly.status.countInBeatsPerBar == 0);

  // One count-in bar over a grid whose downbeats are every second beat: two
  // beats in the bar, two count-in events, 0.4 s of pre-roll.
  const Summary countedIn = summarize(703, cueRequest(true, 1, 0.5));
  CHECK(countedIn.status.preRollFrames == 19200 &&
        countedIn.status.countInEventCount == 2 &&
        countedIn.status.countInBeatsPerBar == 2);

  // Two count-in bars over the same grid: four events, the meter unchanged.
  singz::PlaybackCuePlanRequest twoBars = cueRequest(false, 2, 0.5);
  const Summary twoBarStatus = summarize(704, twoBars);
  CHECK(twoBarStatus.status.countInEventCount == 4 &&
        twoBarStatus.status.countInBeatsPerBar == 2 &&
        twoBarStatus.status.preRollFrames == 38400);

  CHECK(plain.status.lanes.size() == 4 && plain.peaks.lanes.size() == 4);
  const auto &monoLane = plain.peaks.lanes[0];
  const auto &stereoLane = plain.peaks.lanes[1];
  const auto &shortLane = plain.peaks.lanes[2];
  const auto &silentLane = plain.peaks.lanes[3];
  CHECK(monoLane.id == "mono" && stereoLane.id == "stereo" &&
        shortLane.id == "short" && silentLane.id == "silent");
  CHECK(monoLane.peaks.size() == buckets && monoLane.valid &&
        stereoLane.valid && shortLane.valid && silentLane.valid);

  // The envelope is the RMS over every sample of every channel in the
  // bucket — the legacy seek bar's statistic — not the peak. One spike in a
  // bucket of 400 silent frames is spike/20; the stereo lane's extra spike
  // sits in one channel of the same bucket, so both channels' 800 samples
  // carry both.
  for (size_t bucket = 0; bucket < buckets; ++bucket) {
    const double spike =
        std::fabs(pcm16(0.01F * static_cast<float>(bucket + 1)));
    const double expected = std::sqrt(spike * spike / framesPerBucket);
    CHECK(near(monoLane.peaks[bucket], static_cast<float>(expected), 1e-7F));
    const double stereoExtra =
        bucket == stereoBucket ? std::fabs(pcm16(stereoSpike)) : 0.0;
    const double expectedStereo = std::sqrt(
        (spike * spike + stereoExtra * stereoExtra) / (2.0 * framesPerBucket));
    CHECK(near(stereoLane.peaks[bucket], static_cast<float>(expectedStereo),
               1e-7F));
    CHECK(silentLane.peaks[bucket] == 0.0F);
    // Fewer frames than buckets: each bucket reads the one frame it starts
    // on rather than reporting silence the lane does not contain — and the
    // RMS of one sample is that sample's magnitude.
    const size_t frame = bucket * shortSamples.size() / buckets;
    CHECK(shortLane.peaks[bucket] == std::fabs(pcm16(shortSamples[frame])));
  }
  // The envelope is the audio's own level, never normalized to full scale.
  CHECK(monoLane.peaks[buckets - 1] < 1.0F &&
        monoLane.peaks[0] < monoLane.peaks[buckets - 1]);

  // Same input, same bytes: a second preparation of the same files.
  const Summary repeated = summarize(705, std::nullopt);
  CHECK(repeated.peaks.lanes.size() == plain.peaks.lanes.size());
  for (size_t index = 0; index < plain.peaks.lanes.size(); ++index) {
    CHECK(repeated.peaks.lanes[index].peaks ==
              plain.peaks.lanes[index].peaks &&
          repeated.peaks.lanes[index].valid ==
              plain.peaks.lanes[index].valid);
  }
  // A cue plan changes the timeline, never the lanes' own audio.
  CHECK(countedIn.peaks.lanes.size() == plain.peaks.lanes.size());
  for (size_t index = 0; index < plain.peaks.lanes.size(); ++index)
    CHECK(countedIn.peaks.lanes[index].peaks ==
          plain.peaks.lanes[index].peaks);

  std::remove(monoWav.c_str());
  std::remove(stereoWav.c_str());
  std::remove(shortWav.c_str());
  std::remove(silentWav.c_str());
}

// Legacy counts in on every Play from wherever the singer is. The native
// transport does the same through a count-in ANCHOR: the plan's pre-roll runs
// before the anchor, the transport counts down through negative frames with
// the sources silent, and on the frame the pre-roll ends it lands on the
// anchor the way a seek would. The song here is 0.1 before the anchor and 0.3
// from it on, so the first audible sample says where playback began.
void countInLandsOnAnchorMidSong() {
  constexpr uint32_t landing = 19200; // 0.4 s at 48 kHz: one two-beat bar
  constexpr uint32_t after = 3000;
  std::vector<float> song(40000, 0.1F);
  std::fill(song.begin() + landing, song.end(), 0.3F);
  const std::string wav = writeWav("count-in-anchor.wav", 1, song);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));

  singz::NativePlaybackPrepareConfig request = config();
  request.cuePlan = cueRequest(true, 1, 0.0);
  request.cuePlan->entrySeconds = 0.0;
  request.cuePlan->countInAnchorSeconds = 0.4;
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 1).ok);
  const singz::NativePlaybackStatus prepared = session.status();
  // Sources sit at the entry; the transport at minus the pre-roll; the count
  // of events is the two count-in beats plus the three from the anchor on.
  CHECK(prepared.preRollFrames == landing && prepared.cueEventCount == 5 &&
        prepared.renderedProjectFrame == -static_cast<int64_t>(landing) &&
        prepared.remainingPreRollFrames == landing &&
        prepared.durationFrames == 40000 && prepared.lanes.size() == 1 &&
        prepared.lanes[0].cursorFrames == 0);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  fake->captureOutput = true;
  fake->outputTrace.clear();
  uint32_t rendered = 0;
  bool first = true;
  while (rendered < landing + after) {
    const uint32_t block = std::min<uint32_t>(512, landing + after - rendered);
    CHECK(fake->drive(block, first ? singz::AudioHostDiscontinuityStart
                                   : singz::AudioHostDiscontinuityNone));
    first = false;
    rendered += block;
  }
  fake->captureOutput = false;
  const std::vector<float> out = fake->outputTrace;
  const singz::NativePlaybackStatus played = session.status();
  // Silence through the count-in; the song's 0.3 — the sample AT the anchor,
  // not the 0.1 before it — on the very frame the pre-roll ends; and the
  // transport reads the anchor plus what it rendered since.
  CHECK(near(out[landing - 1], 0.0F, 0.00001F));
  CHECK(near(out[landing], pcm16(0.3F), 0.0001F));
  CHECK(played.transportState == singz::NativePlaybackTransportState::Playing &&
        played.renderedProjectFrame == static_cast<int64_t>(landing + after) &&
        played.remainingPreRollFrames == 0 &&
        played.lanes[0].cursorFrames == landing + after);
  // The landing moves the source the way a seek does, but nobody issued a
  // seek: seekCount is the receipt for seek COMMANDS, and a landing counted
  // there would retire a seek the singer issued just after it before the core
  // had applied it.
  CHECK(played.seekCount == 0);
  const auto unloaded = session.unloadWithCleanup(1);
  CHECK(unloaded.playback.ok && unloaded.cleanup.globallyComplete());
  // Consume the fallback lease with an ordinary unload, so the tests after
  // this one start from the Available coordinator state (as the cue test
  // above does).
  singz::NativePlaybackPrepareConfig cleanupConfig = config();
  cleanupConfig.handoffLease = unloaded.cleanup.handoffLease;
  auto cleanupLanes = std::vector<singz::NativePlaybackLaneSource>{};
  cleanupLanes.push_back(lane("cleanup", wav));
  CHECK(session.prepare(std::move(cleanupConfig), std::move(cleanupLanes), 2).ok);
  CHECK(session.unload(2).ok);
  std::remove(wav.c_str());
}

// A count-in paused part-way keeps its landing pending. That must not keep the
// graph rendering silence forever, and Resume must still land on the anchor.
void pausedMidSongCountInGoesQuietAndStillLands() {
  constexpr uint32_t landing = 19200;
  std::vector<float> song(40000, 0.1F);
  std::fill(song.begin() + landing, song.end(), 0.3F);
  const std::string wav = writeWav("count-in-pause-quiet.wav", 1, song);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  singz::NativePlaybackPrepareConfig request = config();
  request.cuePlan = cueRequest(true, 1, 0.0);
  request.cuePlan->entrySeconds = 0.0;
  request.cuePlan->countInAnchorSeconds = 0.4;
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  CHECK(fake->drive(256, singz::AudioHostDiscontinuityStart));
  for (int i = 0; i < 7; ++i) CHECK(fake->drive(256));
  CHECK(session.pause(1).ok);
  CHECK(fake->drive(256));
  for (int i = 0; i < 230; ++i) CHECK(fake->drive(256));  // > 1 s at 48 kHz
  auto *graph = fake->renderingGraph();
  CHECK(graph != nullptr && graph->quietSkipping);
  const auto paused = session.status();
  CHECK(paused.remainingPreRollFrames > 0 && paused.remainingPreRollFrames < landing);
  CHECK(session.resume(1).ok);
  fake->captureOutput = true;
  fake->outputTrace.clear();
  const uint32_t remaining = static_cast<uint32_t>(paused.remainingPreRollFrames);
  uint32_t rendered = 0;
  while (rendered < remaining + 1000) {
    const uint32_t block = std::min<uint32_t>(256, remaining + 1000 - rendered);
    CHECK(fake->drive(block));
    rendered += block;
  }
  fake->captureOutput = false;
  CHECK(!graph->quietSkipping);
  CHECK(fake->outputTrace.size() >= remaining + 1000);
  CHECK(near(fake->outputTrace[remaining - 1], 0.0F, 0.00001F));
  CHECK(near(fake->outputTrace[remaining], pcm16(0.3F), 0.0001F));
  CHECK(session.unload(1).ok);
  std::remove(wav.c_str());
}

// The same landing, with the pre-roll ending exactly where a hardware callback
// ends. The transport jumps to the anchor at the head of the NEXT slice, and
// telemetry is published at the end of a callback — so for one whole callback
// the status said Playing at project frame 0, the top of the song, with the
// landing still to come. Every count-in on the Windows field laptop ends that
// way (WASAPI renders 480-frame callbacks, and a 120 bpm grid's beats sit on
// 24000-frame multiples), and the desktop's seek bar read it as a jump to
// 0.00 about one Space burst in five; a Pause landing in that callback parked
// the transport there and reported the top of the song as the spot the next
// Play would count in to, and a seam in it carried the song to the top. The
// status says where the transport renders next, and a seam adopts that.
void countInEndingOnACallbackBoundaryReportsTheLanding() {
  constexpr uint32_t landing = 19200; // 0.4 s: one two-beat bar of pre-roll
  constexpr uint32_t callback = 480;  // 40 callbacks of it, exactly
  using State = singz::NativePlaybackTransportState;
  std::vector<float> song(40000, 0.1F);
  std::fill(song.begin() + landing, song.end(), 0.3F);
  const std::string wav = writeWav("count-in-boundary.wav", 1, song);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));

  // Count in to the anchor and render exactly the pre-roll, reading the
  // status after every callback of it.
  const auto countInToTheBoundary = [&](uint64_t generation) {
    singz::NativePlaybackPrepareConfig request = config();
    request.cuePlan = cueRequest(false, 1, 0.0);
    request.cuePlan->entrySeconds = 0.0;
    request.cuePlan->countInAnchorSeconds = 0.4;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(request), std::move(lanes), generation).ok);
    CHECK(session.status().preRollFrames == landing);
    CHECK(session.openOutput(generation).ok && session.start(generation).ok);
    for (uint32_t rendered = callback; rendered <= landing; rendered += callback) {
      CHECK(fake->drive(callback, rendered == callback
                                      ? singz::AudioHostDiscontinuityStart
                                      : singz::AudioHostDiscontinuityNone));
      const singz::NativePlaybackStatus status = session.status();
      if (rendered < landing) {
        CHECK(status.transportState == State::PreRoll &&
              status.renderedProjectFrame ==
                  static_cast<int64_t>(rendered) - landing);
      }
    }
  };
  const auto renderOneCallback = [&]() {
    fake->captureOutput = true;
    fake->outputTrace.clear();
    CHECK(fake->drive(callback));
    fake->captureOutput = false;
    return fake->outputTrace;
  };

  // Playing through the boundary: the callback that ends the pre-roll reports
  // the landing, as a transport edge (the projection that had matured since
  // Start read a latency before frame 0), and the next one plays the anchor.
  countInToTheBoundary(1);
  const singz::NativePlaybackStatus boundary = session.status();
  CHECK(boundary.transportState == State::Playing &&
        boundary.renderedProjectFrame == static_cast<int64_t>(landing) &&
        boundary.remainingPreRollFrames == 0 &&
        boundary.audibleProjectionQuality !=
            singz::NativePlaybackAudibleProjectionQuality::Current);
  const std::vector<float> landed = renderOneCallback();
  CHECK(!landed.empty() && near(landed[0], pcm16(0.3F), 0.0001F));
  const singz::NativePlaybackStatus playing = session.status();
  CHECK(playing.transportState == State::Playing &&
        playing.renderedProjectFrame ==
            static_cast<int64_t>(landing + callback) &&
        playing.lanes[0].cursorFrames == landing + callback);
  CHECK(session.unload(1).ok);

  // Paused in that callback: parked AT the landing, and a resume plays the
  // anchor rather than the top of the song.
  countInToTheBoundary(2);
  CHECK(session.pause(2).ok);
  CHECK(fake->drive(callback));
  const singz::NativePlaybackStatus parked = session.status();
  // Parked, the projection matures on the Pause's own edge like any other.
  CHECK(parked.transportState == State::Paused &&
        parked.renderedProjectFrame == static_cast<int64_t>(landing) &&
        parked.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Current &&
        parked.audibleProjectFrame == static_cast<int64_t>(landing));
  CHECK(session.resume(2).ok);
  const std::vector<float> resumed = renderOneCallback();
  CHECK(!resumed.empty() && near(resumed[0], pcm16(0.3F), 0.0001F));
  const singz::NativePlaybackStatus afterResume = session.status();
  CHECK(afterResume.transportState == State::Playing &&
        afterResume.renderedProjectFrame ==
            static_cast<int64_t>(landing + callback));
  CHECK(session.unload(2).ok);

  // Paused in that callback and then SEAMED — a control touched while parked,
  // which the phones do as a paused swap, prepared at the frame the status
  // reported. The replacement adopts the outgoing clock and has no landing of
  // its own, so the clock it adopts has to be the landing.
  countInToTheBoundary(3);
  CHECK(session.pause(3).ok && fake->drive(callback));
  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 3;
  replacement.preparedStartProjectFrame = session.status().renderedProjectFrame;
  replacement.initialTransport.startPaused = true;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(replacement), std::move(replacementLanes), 4)
            .ok);
  CHECK(fake->drive(callback));
  const singz::NativePlaybackStatus seamed = session.status();
  CHECK(seamed.generation == 4 && seamed.transportGeneration == 4 &&
        seamed.swapLandings == 1 && seamed.transportState == State::Paused &&
        seamed.renderedProjectFrame == static_cast<int64_t>(landing));
  CHECK(session.resume(4).ok);
  const std::vector<float> afterSeam = renderOneCallback();
  CHECK(!afterSeam.empty() && near(afterSeam[0], pcm16(0.3F), 0.0001F));
  CHECK(session.status().renderedProjectFrame ==
        static_cast<int64_t>(landing + callback));
  CHECK(session.unload(4).ok);
  std::remove(wav.c_str());
}

void cueGraphTransportCompositionAndLifetime() {
  constexpr uint32_t preRoll = 19200;
  constexpr uint32_t songFramesToRender = 10000;
  constexpr float songSample = 0.1F;
  const std::string wav =
      writeWav("cue-graph.wav", 1, std::vector<float>(40000, songSample));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  uint64_t generation = 1;
  uint64_t handoffLease = 0;

  singz::NativePlaybackStatus lastRenderedStatus{};
  const auto render = [&](singz::NativePlaybackPrepareConfig request,
                          const std::vector<uint32_t> &partitions,
                          uint32_t frames, bool trapFirstCallback,
                          singz::NativePlaybackStatus *preparedStatus,
                          singz::NativePlaybackStatus *firstStatus) {
    request.handoffLease = handoffLease;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", wav));
    CHECK(session.prepare(std::move(request), std::move(lanes), generation).ok);
    *preparedStatus = session.status();
    CHECK(session.openOutput(generation).ok && session.start(generation).ok);
    fake->captureOutput = true;
    fake->outputTrace.clear();
    uint32_t rendered = 0;
    size_t partition = 0;
    bool first = true;
    while (rendered < frames) {
      const uint32_t block = std::min(
          partitions[partition++ % partitions.size()], frames - rendered);
      if (first && trapFirstCallback) {
        fake->captureOutput = false;
        zdsp::test::resetAllocationTrap();
        zdsp::test::setAllocationTrapEnabled(true);
      }
      CHECK(fake->drive(block, first ? singz::AudioHostDiscontinuityStart
                                     : singz::AudioHostDiscontinuityNone));
      if (first && trapFirstCallback) {
        zdsp::test::setAllocationTrapEnabled(false);
        CHECK(zdsp::test::trappedAllocationCount() == 0);
        fake->captureOutput = true;
        fake->outputTrace.insert(fake->outputTrace.end(), fake->left.begin(),
                                 fake->left.begin() + block);
      }
      rendered += block;
      if (first) {
        *firstStatus = session.status();
        first = false;
      }
    }
    fake->captureOutput = false;
    std::vector<float> output = fake->outputTrace;
    lastRenderedStatus = session.status();
    if (lastRenderedStatus.outputClippedBlocks > 0) {
      const auto meter = session.outputMeter();
      CHECK(meter.available && meter.generation == generation);
      CHECK(meter.peak == lastRenderedStatus.outputPeak);
      CHECK(std::isfinite(meter.rms) && meter.rms >= 0 && meter.rms <= meter.peak + 0.0001F);
      CHECK(meter.clippedBlocks == lastRenderedStatus.outputClippedBlocks);
    }
    const auto unloaded = session.unloadWithCleanup(generation);
    CHECK(unloaded.playback.ok && unloaded.cleanup.globallyComplete() &&
          unloaded.cleanup.retainedBytes == 0);
    handoffLease = unloaded.cleanup.handoffLease;
    ++generation;
    return output;
  };

  singz::NativePlaybackPrepareConfig full = config();
  full.cuePlan = cueRequest(true, 1, 0.5);
  full.cuePlan->durationSeconds = 100.0; // discarded in favor of decoded lanes
  singz::NativePlaybackStatus prepared{};
  singz::NativePlaybackStatus afterFirst{};
  const std::vector<float> coarse = render(
      full, {512}, preRoll + songFramesToRender, true, &prepared, &afterFirst);
  CHECK(
      prepared.preRollFrames == preRoll && prepared.cueEventCount == 5 &&
      prepared.renderedProjectFrame == -static_cast<int64_t>(preRoll) &&
      prepared.remainingPreRollFrames == preRoll &&
      prepared.transportState == singz::NativePlaybackTransportState::Stopped &&
      prepared.transportGeneration == 1 && prepared.durationFrames == 20800 &&
      prepared.referenceGain == 0.5F && prepared.graphNodeCount == 12 &&
      prepared.graphConnectionCount == 11 &&
      prepared.topology.find("reference gain") != std::string::npos &&
      prepared.lanes.size() == 1 && prepared.lanes[0].cursorFrames == preRoll);
  singz::NativePlaybackGraphContext referenceContext;
  referenceContext.outputChannels = 2;
  referenceContext.hasReference = true;
  referenceContext.lanes = {{"song", 1, false}};
  const auto referenceDocument =
      singz::synthesizeNativePlaybackGraphDocument(referenceContext);
  const auto *expectedCueSource = documentNode(
      referenceDocument, singz::kGraphTypeCueSource, "reference-cues");
  const auto *expectedReferenceMap = documentNode(
      referenceDocument, singz::kGraphTypeChannelMap, "reference-map");
  const auto *expectedReferenceGain = documentNode(
      referenceDocument, singz::kGraphTypeGain, "reference-gain");
  const auto *expectedOutputMix =
      documentNode(referenceDocument, singz::kGraphTypeMix, nullptr, nullptr,
                   "reference");
  const auto *expectedOutputGain = documentNode(
      referenceDocument, singz::kGraphTypeGain, "output-gain");
  const auto *expectedReferenceLimiter =
      documentNode(referenceDocument, singz::kGraphTypeSafetyLimiter);
  const auto *expectedReferenceOutput = documentNode(
      referenceDocument, singz::kGraphTypePhysicalOutput, "project-output");
  CHECK(expectedCueSource != nullptr && expectedReferenceMap != nullptr &&
        expectedReferenceGain != nullptr && expectedOutputMix != nullptr &&
        expectedOutputGain != nullptr && expectedReferenceLimiter != nullptr &&
        expectedReferenceOutput != nullptr &&
        referenceDocument.nodes.size() == 12 &&
        referenceDocument.connections.size() == 11);
  const auto &referenceGraph = graphSnapshot(prepared);
  const auto *cueSource = graphNodeById(referenceGraph, expectedCueSource->id);
  const auto *referenceMap =
      graphNodeById(referenceGraph, expectedReferenceMap->id);
  const auto *referenceGain =
      graphNodeById(referenceGraph, expectedReferenceGain->id);
  const auto *outputMix =
      graphNodeById(referenceGraph, expectedOutputMix->id);
  const auto *outputGain =
      graphNodeById(referenceGraph, expectedOutputGain->id);
  const auto *referenceLimiter =
      graphNodeById(referenceGraph, expectedReferenceLimiter->id);
  const auto *referenceOutput =
      graphNodeById(referenceGraph, expectedReferenceOutput->id);
  CHECK(referenceGraph.nodes.size() == referenceDocument.nodes.size() &&
        referenceGraph.connections.size() ==
            referenceDocument.connections.size() &&
        cueSource != nullptr && cueSource->label == "prepared cue source" &&
        cueSource->kind ==
            singz::NativePlaybackGraphNodeKind::ScheduledCueSource &&
        cueSource->inputBusCount == 0 && cueSource->outputBusChannels[0] == 1 &&
        referenceMap != nullptr && referenceMap->label == "reference map" &&
        referenceMap->inputBusChannels[0] == 1 &&
        referenceMap->outputBusChannels[0] == 2 && referenceGain != nullptr &&
        referenceGain->label == "reference gain" && outputMix != nullptr &&
        outputMix->label == "output mix" && outputMix->inputBusCount == 2 &&
        outputGain != nullptr && outputGain->label == "output gain" &&
        referenceLimiter != nullptr && referenceOutput != nullptr);
  CHECK(graphConnection(referenceGraph, cueSource->id, referenceMap->id) !=
            nullptr &&
        graphConnection(referenceGraph, referenceMap->id, referenceGain->id) !=
            nullptr &&
        graphConnection(referenceGraph, referenceGain->id, outputMix->id, 1) !=
            nullptr &&
        graphConnection(referenceGraph, outputMix->id, outputGain->id) !=
            nullptr &&
        graphConnection(referenceGraph, outputGain->id,
                        referenceLimiter->id) != nullptr &&
        graphConnection(referenceGraph, referenceLimiter->id,
                        referenceOutput->id) != nullptr);
  CHECK(afterFirst.lanes[0].cursorFrames == preRoll);
  CHECK(
      afterFirst.renderedProjectFrame == -static_cast<int64_t>(preRoll - 512) &&
      afterFirst.audibleProjectFrame == -static_cast<int64_t>(preRoll - 508) &&
      afterFirst.continuousFrame == 512 &&
      afterFirst.remainingPreRollFrames == preRoll - 512 &&
      afterFirst.cueEventsCompleted == 1 && afterFirst.nextCueEventIndex == 1 &&
      afterFirst.presentationLatencyFrames == 4 &&
      afterFirst.transportState ==
          singz::NativePlaybackTransportState::PreRoll);
  CHECK(rangePeak(coarse, 1, 256) > 0.05F);
  CHECK(near(coarse[preRoll - 1], 0.0F, 0.00001F));
  CHECK(near(coarse[preRoll], pcm16(songSample), 0.0001F));
  CHECK(rangePeak(coarse, preRoll + 1, preRoll + 512, pcm16(songSample)) >
        0.05F);
  const float accent =
      rangePeak(coarse, preRoll, preRoll + 2048, pcm16(songSample));
  const float ordinary =
      rangePeak(coarse, preRoll + 9600, preRoll + 10000, pcm16(songSample));
  CHECK(accent > ordinary * 1.2F && ordinary > 0.05F);

  singz::NativePlaybackStatus finePrepared{};
  singz::NativePlaybackStatus fineFirst{};
  const std::vector<float> fine =
      render(full, {127, 251, 61, 509}, preRoll + songFramesToRender, false,
             &finePrepared, &fineFirst);
  CHECK(fine.size() == coarse.size());
  for (size_t index = 0; index < coarse.size(); ++index)
    CHECK(near(fine[index], coarse[index], 0.00001F));

  singz::NativePlaybackPrepareConfig mutedSong = config();
  mutedSong.masterGain = 0.0F;
  mutedSong.cuePlan = cueRequest(false, 1, 0.5);
  singz::NativePlaybackStatus countInPrepared{};
  singz::NativePlaybackStatus countInFirst{};
  const std::vector<float> countIn = render(
      mutedSong, {257}, preRoll + 3000, false, &countInPrepared, &countInFirst);
  CHECK(rangePeak(countIn, 1, 1024) > 0.05F);
  CHECK(rangePeak(countIn, preRoll, countIn.size()) < 0.00001F);

  singz::NativePlaybackPrepareConfig quarterReference = config();
  quarterReference.masterGain = 0.0F;
  quarterReference.cuePlan = cueRequest(false, 1, 0.25);
  singz::NativePlaybackStatus quarterPrepared{};
  singz::NativePlaybackStatus quarterFirst{};
  const std::vector<float> quarter = render(
      quarterReference, {512}, 1024, false, &quarterPrepared, &quarterFirst);
  CHECK(quarterPrepared.referenceGain == 0.25F);
  const float halfPeak = rangePeak(countIn, 1, 1024);
  const float quarterPeak = rangePeak(quarter, 1, 1024);
  CHECK(near(halfPeak, quarterPeak * 2.0F, 0.002F));

  auto explicitlySilent=quarterReference;explicitlySilent.referenceGainOverride=0.F;
  singz::NativePlaybackStatus silentPrepared{},silentFirst{};
  const auto silentReference=render(explicitlySilent,{512},1024,false,&silentPrepared,&silentFirst);
  CHECK(silentPrepared.referenceGain==0.F && rangePeak(silentReference,0,silentReference.size())==0.F);
  auto boostedReference=quarterReference;boostedReference.referenceGainOverride=0.5F;
  const auto boosted=render(boostedReference,{512},1024,false,&silentPrepared,&silentFirst);
  CHECK(silentPrepared.referenceGain==0.5F && near(rangePeak(boosted,1,1024),quarterPeak*2.F,0.002F));

  singz::NativePlaybackPrepareConfig stretchedReference = config();
  stretchedReference.masterGain = 0.0F;
  stretchedReference.playbackRate = 0.75;
  stretchedReference.cuePlan = cueRequest(false, 1, 0.5);
  stretchedReference.cuePlan->playbackRate = 0.75;
  singz::NativePlaybackStatus stretchedPrepared{};
  singz::NativePlaybackStatus stretchedFirst{};
  const std::vector<float> stretchedCue = render(
      stretchedReference, {509, 257}, 20000, false, &stretchedPrepared,
      &stretchedFirst);
  const size_t graphLatency =
      static_cast<size_t>(stretchedPrepared.graphLatencyFrames);
  CHECK(graphLatency > 0 && graphLatency + 1024 < stretchedCue.size() &&
        stretchedPrepared.latencyCompensatedEdgeCount == 1 &&
        stretchedPrepared.topology.find("Signalsmith time/pitch") !=
            std::string::npos);
  singz::NativePlaybackGraphContext stretchedContext = referenceContext;
  stretchedContext.needsTimePitch = true;
  const auto stretchedDocument =
      singz::synthesizeNativePlaybackGraphDocument(stretchedContext);
  const auto *expectedTimePitch =
      documentNode(stretchedDocument, singz::kGraphTypeSignalsmithTimePitch);
  const auto *expectedStretchedReferenceGain = documentNode(
      stretchedDocument, singz::kGraphTypeGain, "reference-gain");
  const auto *expectedStretchedOutputMix =
      documentNode(stretchedDocument, singz::kGraphTypeMix, nullptr, nullptr,
                   "reference");
  CHECK(expectedTimePitch != nullptr &&
        expectedStretchedReferenceGain != nullptr &&
        expectedStretchedOutputMix != nullptr &&
        stretchedDocument.nodes.size() == 13 &&
        stretchedDocument.connections.size() == 12);
  const auto &stretchedGraph = graphSnapshot(stretchedPrepared);
  const auto *timePitch =
      graphNodeById(stretchedGraph, expectedTimePitch->id);
  const auto *stretchedReferenceGain =
      graphNodeById(stretchedGraph, expectedStretchedReferenceGain->id);
  const auto *stretchedOutputMix =
      graphNodeById(stretchedGraph, expectedStretchedOutputMix->id);
  CHECK(stretchedGraph.nodes.size() == stretchedDocument.nodes.size() &&
        stretchedGraph.connections.size() ==
            stretchedDocument.connections.size() &&
        timePitch != nullptr && timePitch->label == "Signalsmith time/pitch" &&
        timePitch->kind ==
            singz::NativePlaybackGraphNodeKind::SignalsmithTimePitch &&
        timePitch->typeHigh == singz::kGraphTypeSignalsmithTimePitch.high &&
        timePitch->typeLow == singz::kGraphTypeSignalsmithTimePitch.low &&
        timePitch->inputBusCount == 1 &&
        timePitch->outputBusCount == 1 &&
        timePitch->inputBusChannels[0] == 2 &&
        timePitch->outputBusChannels[0] == 2 &&
        timePitch->intrinsicLatencyFrames == graphLatency &&
        timePitch->outputLatencyFrames == graphLatency &&
        stretchedReferenceGain != nullptr && stretchedOutputMix != nullptr &&
        stretchedOutputMix->arrivalLatencyFrames == graphLatency);
  const auto *songAligned =
      graphConnection(stretchedGraph, timePitch->id, stretchedOutputMix->id, 0);
  const auto *referenceAligned = graphConnection(
      stretchedGraph, stretchedReferenceGain->id, stretchedOutputMix->id, 1);
  CHECK(songAligned != nullptr && songAligned->compensationFrames == 0 &&
        !songAligned->latencyCompensated &&
        referenceAligned != nullptr &&
        referenceAligned->compensationFrames == graphLatency &&
        referenceAligned->latencyCompensated &&
        referenceAligned->destinationArrivalLatencyFrames == graphLatency);
  CHECK(rangePeak(stretchedCue, 0, graphLatency) < 0.00001F);
  CHECK(rangePeak(stretchedCue, graphLatency, graphLatency + 1024) > 0.05F);

  singz::NativePlaybackPrepareConfig limited = config();
  limited.masterGain = 4.0F;
  limited.cuePlan = cueRequest(true, 1, 1.0);
  singz::NativePlaybackStatus limitedPrepared{};
  singz::NativePlaybackStatus limitedFirst{};
  const std::vector<float> clipped = render(
      limited, {383}, preRoll + 1024, false, &limitedPrepared, &limitedFirst);
  CHECK(lastRenderedStatus.outputPeak > singz::kNativePlaybackLimiterCeiling);
  CHECK(lastRenderedStatus.outputClippedBlocks > 0);
  const float clippedPeak = rangePeak(clipped, preRoll, clipped.size());
  CHECK(clippedPeak <= singz::kNativePlaybackLimiterCeiling + 0.00001F &&
        clippedPeak >= singz::kNativePlaybackLimiterCeiling - 0.00001F);

  singz::NativePlaybackPrepareConfig legacy = config();
  singz::NativePlaybackStatus legacyPrepared{};
  singz::NativePlaybackStatus legacyFirst{};
  const std::vector<float> ordinaryPlayback =
      render(legacy, {64}, 64, false, &legacyPrepared, &legacyFirst);
  singz::NativePlaybackGraphContext legacyContext;
  legacyContext.outputChannels = 2;
  legacyContext.lanes = {{"song", 1, false}};
  const auto legacyDocument =
      singz::synthesizeNativePlaybackGraphDocument(legacyContext);
  const auto *expectedLegacyGain =
      documentNode(legacyDocument, singz::kGraphTypeGain, "song-master");
  const auto *expectedLegacyLimiter =
      documentNode(legacyDocument, singz::kGraphTypeSafetyLimiter);
  CHECK(expectedLegacyGain != nullptr && expectedLegacyLimiter != nullptr &&
        legacyDocument.nodes.size() == 7 &&
        legacyDocument.connections.size() == 6);
  CHECK(legacyPrepared.preRollFrames == 0 &&
        legacyPrepared.cueEventCount == 0 &&
        legacyPrepared.referenceGain == 0.0F &&
        legacyPrepared.graphNodeCount == 7 &&
        legacyPrepared.graphConnectionCount == 6);
  const auto &legacyGraph = graphSnapshot(legacyPrepared);
  const auto *legacyGain =
      graphNodeById(legacyGraph, expectedLegacyGain->id);
  const auto *legacyLimiter =
      graphNodeById(legacyGraph, expectedLegacyLimiter->id);
  CHECK(legacyGraph.nodes.size() == legacyDocument.nodes.size() &&
        legacyGraph.connections.size() == legacyDocument.connections.size() &&
        legacyGraph.latencyCompensatedConnectionCount == 0 &&
        legacyGain != nullptr && legacyGain->label == "song gain" &&
        legacyLimiter != nullptr && legacyLimiter->label == "safety limiter" &&
        graphConnection(legacyGraph, legacyGain->id, legacyLimiter->id) !=
            nullptr &&
        graphNode(legacyGraph, "prepared cue source") == nullptr &&
        graphNode(legacyGraph, "reference map") == nullptr &&
        graphNode(legacyGraph, "reference gain") == nullptr &&
        graphNode(legacyGraph, "output mix") == nullptr &&
        graphNode(legacyGraph, "output gain") == nullptr);
  for (float sample : ordinaryPlayback)
    CHECK(near(sample, pcm16(songSample)));

  singz::NativePlaybackPrepareConfig loopingCues = config();
  loopingCues.handoffLease = handoffLease;
  loopingCues.cuePlan = cueRequest(true, 0, 0.5);
  auto loopingLanes = std::vector<singz::NativePlaybackLaneSource>{};
  loopingLanes.push_back(lane("song", wav));
  CHECK(
      session
          .prepare(std::move(loopingCues), std::move(loopingLanes), generation)
          .ok);
  CHECK(session.openOutput(generation).ok && session.start(generation).ok &&
        session.setLoop(generation, 0, 256).ok);
  fake->outputTrace.clear();
  fake->captureOutput = true;
  CHECK(fake->drive(512));
  fake->captureOutput = false;
  CHECK(fake->outputTrace.size() == 512);
  for (uint32_t frame = 0; frame < 256; ++frame)
    CHECK(near(fake->outputTrace[frame], fake->outputTrace[frame + 256],
               0.00001F));
  auto loopingStatus = session.status();
  CHECK(loopingStatus.loopCount == 1 &&
        loopingStatus.renderedProjectFrame == 256 &&
        loopingStatus.cueEventsCompleted == 1);
  CHECK(session.seek(generation, 0).ok);
  fake->outputTrace.clear();
  fake->captureOutput = true;
  CHECK(fake->drive(127));
  CHECK(fake->drive(129));
  CHECK(fake->drive(256));
  fake->captureOutput = false;
  CHECK(fake->outputTrace.size() == 512);
  for (uint32_t frame = 0; frame < 256; ++frame)
    CHECK(near(fake->outputTrace[frame], fake->outputTrace[frame + 256],
               0.00001F));
  const auto loopingUnload = session.unloadWithCleanup(generation);
  CHECK(loopingUnload.playback.ok && loopingUnload.cleanup.globallyComplete());
  handoffLease = loopingUnload.cleanup.handoffLease;
  ++generation;

  singz::NativePlaybackPrepareConfig controlledCountIn = config();
  controlledCountIn.handoffLease = handoffLease;
  controlledCountIn.cuePlan = cueRequest(false, 1, 0.5);
  auto controlledLanes = std::vector<singz::NativePlaybackLaneSource>{};
  controlledLanes.push_back(lane("song", wav));
  CHECK(session
            .prepare(std::move(controlledCountIn), std::move(controlledLanes),
                     generation)
            .ok);
  CHECK(session.openOutput(generation).ok && session.start(generation).ok);
  CHECK(fake->drive(100));
  CHECK(session.pause(generation).ok && fake->drive(17));
  auto controlledStatus = session.status();
  CHECK(controlledStatus.renderedProjectFrame == -19100 &&
        controlledStatus.remainingPreRollFrames == 19100 &&
        controlledStatus.transportState ==
            singz::NativePlaybackTransportState::Paused);
  CHECK(session.resume(generation).ok && fake->drive(100));
  controlledStatus = session.status();
  CHECK(controlledStatus.renderedProjectFrame == -19000 &&
        controlledStatus.remainingPreRollFrames == 19000 &&
        controlledStatus.continuousFrame == 217);
  CHECK(session.seek(generation, 0).ok && fake->drive(1));
  controlledStatus = session.status();
  CHECK(controlledStatus.renderedProjectFrame == 1 &&
        controlledStatus.remainingPreRollFrames == 0 &&
        controlledStatus.seekCount == 1 &&
        controlledStatus.transportState ==
            singz::NativePlaybackTransportState::Playing);
  const auto controlledUnload = session.unloadWithCleanup(generation);
  CHECK(controlledUnload.playback.ok &&
        controlledUnload.cleanup.globallyComplete());
  handoffLease = controlledUnload.cleanup.handoffLease;
  ++generation;

  // The integration cases deliberately exercise fallback leases between
  // generations. Consume the final lease and use an ordinary unload so the
  // rest of this process starts from the same Available coordinator state.
  singz::NativePlaybackPrepareConfig cleanupConfig = config();
  cleanupConfig.handoffLease = handoffLease;
  auto cleanupLanes = std::vector<singz::NativePlaybackLaneSource>{};
  cleanupLanes.push_back(lane("cleanup", wav));
  CHECK(session
            .prepare(std::move(cleanupConfig), std::move(cleanupLanes),
                     generation)
            .ok);
  CHECK(session.unload(generation).ok);

  std::remove(wav.c_str());
}

void nativeReferencePreviewClickContract() {
  const std::string wav = writeWav(
      "preview-click.wav", 1, std::vector<float>(40000, 0.4F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));

  singz::NativePlaybackPrepareConfig request = config();
  request.masterGain = 0.0F;
  request.cuePlan = cueRequest(false, 1, 1.0);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 31).ok);
  auto status = session.status();
  CHECK(status.cueEventCount != 0 && status.preRollFrames != 0 &&
        status.graphNodeCount == 12 &&
        status.graphConnectionCount == 11 &&
        status.topology.rfind("actual graph · nodes [", 0) == 0 &&
        status.topology.find("reference gain→output mix") !=
            std::string::npos &&
        status.topology.find("output gain→safety limiter") !=
            std::string::npos &&
        status.previewClicksEnqueued == 0 &&
        status.previewClicksPending == 0);
  const int64_t preparedProjectFrame = status.renderedProjectFrame;
  const uint64_t preparedPreRollFrames = status.remainingPreRollFrames;
  // Preview owns the already-prepared native host before first Play, but it
  // must not start song transport or synthesize a count-in.
  CHECK(session.previewClick(31).ok);
  status = session.status();
  CHECK(status.state == singz::NativePlaybackState::Running &&
        status.transportState ==
            singz::NativePlaybackTransportState::Stopped &&
        status.renderedProjectFrame == preparedProjectFrame &&
        status.remainingPreRollFrames == preparedPreRollFrames &&
        status.previewClicksEnqueued == 1 &&
        status.previewClicksStarted == 0 &&
        status.previewClicksCompleted == 0 &&
        status.previewClicksPending == 1);

  fake->outputTrace.clear();
  fake->captureOutput = false;
  zdsp::test::resetAllocationTrap();
  zdsp::test::setAllocationTrapEnabled(true);
  CHECK(fake->drive(512));
  zdsp::test::setAllocationTrapEnabled(false);
  fake->outputTrace.insert(fake->outputTrace.end(), fake->left.begin(),
                           fake->left.begin() + 512);
  CHECK(zdsp::test::trappedAllocationCount() == 0 &&
        rangePeak(fake->outputTrace, 0, fake->outputTrace.size()) > 0.1F);
  status = session.status();
  CHECK(status.previewClicksStarted == 1 &&
        status.previewClicksCompleted == 0 &&
        status.previewClicksPending == 1 &&
        status.transportState ==
            singz::NativePlaybackTransportState::Stopped &&
        status.renderedProjectFrame == preparedProjectFrame &&
        status.remainingPreRollFrames == preparedPreRollFrames);

  // Finish the ordinary click, then overlap the whole bounded accent mailbox.
  for (uint32_t remaining = 2640u - 512u; remaining != 0;) {
    const uint32_t frames = std::min<uint32_t>(remaining, 512u);
    CHECK(fake->drive(frames));
    remaining -= frames;
  }
  status = session.status();
  CHECK(status.previewClicksCompleted == 1 &&
        status.previewClicksPending == 0);
  for (uint32_t index = 0; index < zdsp::kMaximumScheduledCueOneShots;
       ++index)
    CHECK(session
              .previewClick(31,
                            singz::NativePlaybackPreviewClickSound::Accent)
              .ok);
  CHECK(session
            .previewClick(31, singz::NativePlaybackPreviewClickSound::Accent)
            .error == singz::NativePlaybackError::QueueFull);
  fake->outputTrace.clear();
  fake->captureOutput = true;
  CHECK(fake->drive(512));
  fake->captureOutput = false;
  const float peak =
      rangePeak(fake->outputTrace, 0, fake->outputTrace.size());
  CHECK(peak <= singz::kNativePlaybackLimiterCeiling + 0.00001F &&
        peak >= singz::kNativePlaybackLimiterCeiling - 0.00001F);
  status = session.status();
  CHECK(status.previewClicksEnqueued == 33 &&
        status.previewClicksStarted == 33 &&
        status.previewClicksCompleted == 1 &&
        status.previewClicksPending == 32);
  fake->setPresentationLatency(3, 5, 7);
  status = session.status();
  const uint64_t continuousBeforeStart = status.continuousFrame;
  CHECK(continuousBeforeStart > 0 &&
        status.totalPresentationLatencyFrames > 1);
  CHECK(session.start(31).ok && fake->drive(1));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::PreRoll &&
        status.renderedProjectFrame == preparedProjectFrame + 1 &&
        status.continuousFrame == continuousBeforeStart + 1 &&
        status.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Unavailable);
  uint64_t framesToMature = status.totalPresentationLatencyFrames - 1;
  while (framesToMature != 0) {
    const uint32_t frames =
        static_cast<uint32_t>(std::min<uint64_t>(framesToMature, 512));
    CHECK(fake->drive(frames));
    framesToMature -= frames;
  }
  status = session.status();
  CHECK(status.continuousFrame ==
            continuousBeforeStart + status.totalPresentationLatencyFrames &&
        status.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Current &&
        status.audibleProjectFrame == preparedProjectFrame);
  CHECK(session.setSongAndReferenceGain(31,0.F,0.F).ok && fake->drive(512));
  CHECK(session.status().masterGain==0.F && session.status().referenceGain==0.F);
  CHECK(session.setSongAndReferenceGain(31,0.2F,0.35F).ok && fake->drive(512));
  CHECK(session.status().masterGain==0.2F && session.status().referenceGain==0.35F);
  CHECK(session.setSongAndReferenceGain(31,0.3F,5.F).error==singz::NativePlaybackError::InvalidConfiguration);
  CHECK(session.status().masterGain==0.2F && session.status().referenceGain==0.35F);
  CHECK(session.previewClick(999).error ==
        singz::NativePlaybackError::InvalidGeneration);
  CHECK(session.unload(31).ok);

  singz::NativePlaybackPrepareConfig noReference = config();
  auto ordinaryLanes = std::vector<singz::NativePlaybackLaneSource>{};
  ordinaryLanes.push_back(lane("song", wav));
  CHECK(session
            .prepare(std::move(noReference), std::move(ordinaryLanes), 32)
            .ok);
  CHECK(session.openOutput(32).ok && session.start(32).ok);
  CHECK(session.previewClick(32).error ==
        singz::NativePlaybackError::InvalidConfiguration);
  CHECK(session.unload(32).ok);

  singz::NativePlaybackPrepareConfig lifecycle = config();
  lifecycle.masterGain = 0.0F;
  lifecycle.cuePlan = cueRequest(false, 0, 1.0);
  auto lifecycleLanes = std::vector<singz::NativePlaybackLaneSource>{};
  lifecycleLanes.push_back(lane("song", wav));
  CHECK(session
            .prepare(std::move(lifecycle), std::move(lifecycleLanes), 33)
            .ok);
  CHECK(session.openOutput(33).ok && session.start(33).ok && fake->drive(4));
  CHECK(session.pause(33).ok && fake->drive(1));
  status = session.status();
  const int64_t pausedFrame = status.renderedProjectFrame;
  CHECK(status.transportState ==
        singz::NativePlaybackTransportState::Paused);
  CHECK(session
            .previewClick(33,
                          singz::NativePlaybackPreviewClickSound::Accent)
            .ok &&
        fake->drive(512));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Paused &&
        status.renderedProjectFrame == pausedFrame);
  const int64_t completedFrame = static_cast<int64_t>(status.durationFrames);
  CHECK(session.resume(33).ok);
  CHECK(session.seek(33, completedFrame).ok);
  CHECK(fake->drive(1));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Completed &&
        status.renderedProjectFrame == completedFrame);
  CHECK(session.previewClick(33).ok && fake->drive(512));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Completed &&
        status.renderedProjectFrame == completedFrame);
  CHECK(session.unload(33).ok);
  std::remove(wav.c_str());
}

void transportControlKernelAndTelemetry() {
  std::vector<float> ramp(64);
  for (uint32_t frame = 0; frame < ramp.size(); ++frame)
    ramp[frame] = static_cast<float>(frame) * 0.005F;
  const std::string wav = writeWav("transport-kernel.wav", 1, ramp);
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", wav));
    CHECK(session.prepare(config(), std::move(lanes), 41).ok);
    CHECK(session.openOutput(41).ok && session.start(41).ok);
    CHECK(fake->drive(5, singz::AudioHostDiscontinuityStart));
    auto status = session.status();
    CHECK(status.transportGeneration == 41 && status.durationFrames == 64 &&
          status.renderedProjectFrame == 5 && status.audibleProjectFrame == 1 &&
          status.audibleProjectionQuality ==
              singz::NativePlaybackAudibleProjectionQuality::Current &&
          status.continuousFrame == 5 &&
          status.transportState ==
              singz::NativePlaybackTransportState::Playing &&
          status.transportDiscontinuities == 1 && status.playbackRate == 1.0 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::
                  StreamGenerationChanged &&
          status.transportTelemetryQuality ==
              singz::NativePlaybackTransportTelemetryQuality::Current);

    CHECK(session.pause(41).ok);
    CHECK(fake->drive(4));
    for (uint32_t frame = 0; frame < 4; ++frame)
      CHECK(fake->left[frame] == 0.0F && fake->right[frame] == 0.0F);
    status = session.status();
    CHECK(status.renderedProjectFrame == 5 && status.continuousFrame == 9 &&
          status.transportState == singz::NativePlaybackTransportState::Paused);

    CHECK(session.resume(41).ok);
    CHECK(fake->drive(3));
    CHECK(near(fake->left[0], pcm16(ramp[5])) &&
          near(fake->left[2], pcm16(ramp[7])));
    status = session.status();
    CHECK(status.renderedProjectFrame == 8 && status.continuousFrame == 12 &&
          status.remainingPreRollFrames == 0);

    CHECK(session.seek(41, 20).ok);
    CHECK(fake->drive(4));
    CHECK(near(fake->left[0], pcm16(ramp[20])) &&
          near(fake->left[3], pcm16(ramp[23])));
    status = session.status();
    CHECK(status.renderedProjectFrame == 24 && status.seekCount == 1 &&
          status.transportDiscontinuities == 2 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::SourceSeek);

    CHECK(session.setLoop(41, 4, 7).ok);
    CHECK(session.seek(41, 5).ok);
    fake->outputTrace.clear();
    fake->captureOutput = true;
    CHECK(fake->drive(8));
    fake->captureOutput = false;
    const std::array<uint32_t, 8> expectedFrames{5, 6, 4, 5, 6, 4, 5, 6};
    CHECK(fake->outputTrace.size() == expectedFrames.size());
    for (uint32_t index = 0; index < expectedFrames.size(); ++index)
      CHECK(near(fake->outputTrace[index], pcm16(ramp[expectedFrames[index]])));
    status = session.status();
    CHECK(status.loopEnabled && status.loopStartFrame == 4 &&
          status.loopEndFrame == 7 && status.loopCount == 2 &&
          status.renderedProjectFrame == 7 && status.seekCount == 2);

    CHECK(session.seek(41, 5).ok);
    fake->outputTrace.clear();
    fake->captureOutput = true;
    CHECK(fake->drive(1));
    CHECK(fake->drive(2));
    CHECK(fake->drive(5));
    fake->captureOutput = false;
    CHECK(fake->outputTrace.size() == expectedFrames.size());
    for (uint32_t index = 0; index < expectedFrames.size(); ++index)
      CHECK(near(fake->outputTrace[index], pcm16(ramp[expectedFrames[index]])));
    status = session.status();
    CHECK(status.renderedProjectFrame == 7 && status.loopCount == 4 &&
          status.seekCount == 3);

    CHECK(session.clearLoop(41).ok);
    CHECK(fake->drive(1));
    status = session.status();
    CHECK(!status.loopEnabled && status.renderedProjectFrame == 8);
    const int64_t renderedBeforeLatency = status.renderedProjectFrame;
    const uint64_t continuousBeforeLatency = status.continuousFrame;
    fake->setPresentationLatency(5, 7, 11);
    status = session.status();
    CHECK(status.presentationLatencyFrames == 23 &&
          status.renderedProjectFrame == renderedBeforeLatency &&
          status.continuousFrame == continuousBeforeLatency &&
          status.audibleProjectionQuality ==
              singz::NativePlaybackAudibleProjectionQuality::Unavailable);

    const uint64_t beforeExplicit = status.transportDiscontinuities;
    CHECK(session.reanchorTransport(41).ok);
    CHECK(fake->drive(1));
    status = session.status();
    CHECK(status.renderedProjectFrame == 9 &&
          status.transportDiscontinuities == beforeExplicit + 1 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::ClockReanchored);
    const uint64_t beforeRoute = status.transportDiscontinuities;
    fake->reanchorRouteAndStream();
    CHECK(fake->drive(1));
    status = session.status();
    CHECK(status.renderedProjectFrame == 10 &&
          status.transportDiscontinuities == beforeRoute + 1 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::
                  RouteGenerationChanged);

    // Multiple same-callback control facts become one emitted reset boundary.
    // Reanchor outranks the two overwritten seek reasons, while the final seek
    // position is still the actual rendered source position. Both seeks were
    // applied, so both count: seekCount is the receipt for seek commands, not
    // a count of SourceSeek boundaries (aSeekIsCountedWhateverItSharesItsCallbackWith).
    const uint64_t beforeCoalesced = status.transportDiscontinuities;
    const uint64_t seeksBeforeCoalesced = status.seekCount;
    CHECK(session.seek(41, 11).ok && session.seek(41, 13).ok &&
          session.reanchorTransport(41).ok);
    CHECK(fake->drive(1));
    status = session.status();
    CHECK(status.renderedProjectFrame == 14 &&
          status.transportDiscontinuities == beforeCoalesced + 1 &&
          status.seekCount == seeksBeforeCoalesced + 2 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::ClockReanchored);

    // A hardware clock reset owns a simultaneous seek boundary; one reset is
    // emitted and counted, but the absolute seek still takes effect — and is
    // still receipted.
    const uint64_t beforeHostSeek = status.transportDiscontinuities;
    const uint64_t seeksBeforeHostSeek = status.seekCount;
    CHECK(session.seek(41, 20).ok);
    CHECK(fake->drive(1, singz::AudioHostDiscontinuityClockReanchored));
    status = session.status();
    CHECK(status.renderedProjectFrame == 21 &&
          status.transportDiscontinuities == beforeHostSeek + 1 &&
          status.seekCount == seeksBeforeHostSeek + 1 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::ClockReanchored);

    const uint64_t beforeIdentity = status.transportDiscontinuities;
    fake->advanceRouteIdentityOnly();
    CHECK(fake->drive(1));
    status = session.status();
    CHECK(status.transportDiscontinuities == beforeIdentity + 1 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::
                  RouteGenerationChanged);
    fake->advanceStreamIdentityOnly();
    CHECK(fake->drive(1));
    status = session.status();
    CHECK(status.transportDiscontinuities == beforeIdentity + 2 &&
          status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::ClockReanchored);

    CHECK(session.pause(999).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.resume(999).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.seek(999, 0).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.setLoop(999, 1, 2).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.clearLoop(999).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.reanchorTransport(999).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.pause(41).ok);
    CHECK(session.seek(41, 2).ok);
    CHECK(fake->drive(3));
    status = session.status();
    CHECK(status.renderedProjectFrame == 2 &&
          status.continuousFrame == continuousBeforeLatency + 9 &&
          status.transportState == singz::NativePlaybackTransportState::Paused);
    for (uint32_t frame = 0; frame < 3; ++frame)
      CHECK(fake->left[frame] == 0.0F);
    CHECK(session.resume(41).ok);
    CHECK(fake->drive(2));
    CHECK(near(fake->left[0], pcm16(ramp[2])) &&
          near(fake->left[1], pcm16(ramp[3])));

    CHECK(session.stop(41).ok);
    status = session.status();
    CHECK(status.transportState ==
          singz::NativePlaybackTransportState::Stopped);
    CHECK(session.unload(41).ok);
    status = session.status();
    CHECK(status.generation == 0 && status.retainedBytes == 0 &&
          status.transportGeneration == 0);
  }

  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    singz::NativePlaybackPrepareConfig rateAware = config();
    rateAware.playbackRate = 0.75;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", wav));
    const auto result =
        session.prepare(std::move(rateAware), std::move(lanes), 42);
    CHECK(result.ok && session.openOutput(42).ok && session.start(42).ok);
    CHECK(fake->drive(4, singz::AudioHostDiscontinuityStart));
    const auto rateStatus = session.status();
    CHECK(rateStatus.renderedProjectFrame == 3 &&
          rateStatus.playbackRate == 0.75 && rateStatus.graphLatencyFrames > 0 &&
          rateStatus.timePitchAnchorsPublished == 1 &&
          rateStatus.timePitchAnchorMisses == 0 &&
          rateStatus.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::
                  StreamGenerationChanged &&
          rateStatus.topology.find("Signalsmith time/pitch") !=
              std::string::npos &&
          fake->left[0] == 0.0F && fake->left[1] == 0.0F);
    singz::NativePlaybackGraphContext rateContext;
    rateContext.outputChannels = 2;
    rateContext.needsTimePitch = true;
    rateContext.lanes = {{"song", 1, false}};
    const auto rateDocument =
        singz::synthesizeNativePlaybackGraphDocument(rateContext);
    const auto *expectedRateTimePitch =
        documentNode(rateDocument, singz::kGraphTypeSignalsmithTimePitch);
    const auto *expectedRateLimiter =
        documentNode(rateDocument, singz::kGraphTypeSafetyLimiter);
    CHECK(expectedRateTimePitch != nullptr && expectedRateLimiter != nullptr &&
          rateDocument.nodes.size() == 8 &&
          rateDocument.connections.size() == 7);
    const auto &rateGraph = graphSnapshot(rateStatus);
    const auto *rateTimePitch =
        graphNodeById(rateGraph, expectedRateTimePitch->id);
    const auto *rateLimiter =
        graphNodeById(rateGraph, expectedRateLimiter->id);
    CHECK(rateGraph.nodes.size() == rateDocument.nodes.size() &&
          rateGraph.connections.size() == rateDocument.connections.size() &&
          rateTimePitch != nullptr &&
          rateTimePitch->label == "Signalsmith time/pitch" &&
          rateLimiter != nullptr && rateLimiter->label == "safety limiter" &&
          rateGraph.latencyCompensatedConnectionCount == 0 &&
          graphConnection(rateGraph, rateTimePitch->id, rateLimiter->id) !=
              nullptr &&
          graphNode(rateGraph, "prepared cue source") == nullptr &&
          graphNode(rateGraph, "reference gain") == nullptr &&
          graphNode(rateGraph, "output mix") == nullptr);
    CHECK(session.setLoop(42, 0, 1).error ==
          singz::NativePlaybackError::InvalidConfiguration);
    CHECK(session.unload(42).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    singz::NativePlaybackPrepareConfig capped = config();
    capped.playbackRate = 0.75;
    const singz::SignalsmithTimePitchConfig estimateConfig{
        {710}, {capped.requestedSampleRate},
        static_cast<uint32_t>(capped.outputChannels.size()),
        capped.maximumFrames,
        static_cast<float>(-12.0 * std::log2(capped.playbackRate))};
    capped.maximumRetainedBytes =
        singz::signalsmithTimePitchRetainedBytes(estimateConfig) - 1u;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", wav));
    const auto result =
        session.prepare(std::move(capped), std::move(lanes), 43);
    CHECK(!result.ok &&
          result.error == singz::NativePlaybackError::LimitExceeded &&
          session.status().retainedBytes == 0);
    CHECK(session.unload(43).ok);
  }
  std::remove(wav.c_str());
}

/* Play on a song that ran out is `seek(0); resume()` back to back, with no
   callback between them. resume() used to resolve Playing or Completed from the
   frame the callback last PUBLISHED — still the end — so the callback applied
   the seek and then a Resume that said the song was over: Completed at frame
   zero, no sound, and Play looked ignored (measured on the iOS simulator,
   2026-09-04; Android passed the same step on timing alone). */
void resumeAfterAQueuedSeekPlaysFromWhereTheSeekLands() {
  std::vector<float> ramp(64);
  for (uint32_t frame = 0; frame < ramp.size(); ++frame)
    ramp[frame] = static_cast<float>(frame) * 0.005F;
  const std::string wav = writeWav("resume-after-seek.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 43).ok);
  CHECK(session.openOutput(43).ok && session.start(43).ok);

  // Let the song run out on its own.
  CHECK(fake->drive(5, singz::AudioHostDiscontinuityStart));
  CHECK(fake->drive(60));
  auto status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Completed &&
        status.renderedProjectFrame == 64);
  // The park: accepted, because the control domain still says Playing.
  CHECK(session.pause(43).ok && fake->drive(1));
  status = session.status();
  CHECK(status.transportState == singz::NativePlaybackTransportState::Paused &&
        status.renderedProjectFrame == 64);

  // Play again — the seek is still in the mailbox when resume() decides.
  CHECK(session.seek(43, 0).ok);
  CHECK(session.resume(43).ok);
  CHECK(fake->drive(3));
  // ramp[0] is zero, so left[0] alone would pass on silence: the teeth are
  // the two non-zero frames.
  CHECK(near(fake->left[0], pcm16(ramp[0])) &&
        near(fake->left[1], pcm16(ramp[1])) &&
        near(fake->left[2], pcm16(ramp[2])));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Playing &&
        status.renderedProjectFrame == 3 && status.seekCount == 1);
  // And the restarted song is pausable: both domains agree it is playing.
  CHECK(session.pause(43).ok && fake->drive(1));
  status = session.status();
  CHECK(status.transportState == singz::NativePlaybackTransportState::Paused &&
        status.renderedProjectFrame == 3);

  // A resume genuinely AT the end still ends the song — one block later, the
  // way running out does — and that completion is the natural shape: the
  // control domain says Playing, so pause() is accepted rather than refused.
  CHECK(session.seek(43, 64).ok && fake->drive(1));
  status = session.status();
  CHECK(status.transportState == singz::NativePlaybackTransportState::Paused &&
        status.renderedProjectFrame == 64);
  CHECK(session.resume(43).ok && fake->drive(1));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Completed &&
        status.renderedProjectFrame == 64);
  CHECK(session.pause(43).ok);
  CHECK(session.unload(43).ok);
  std::remove(wav.c_str());
}

/* Play on a song that ran out, on a graph WITH a time/pitch stage, and the
   seek arrives twice: the screen's own seek(0) and then the facade's, which
   restarts a parked song by seeking before it resumes (the two came 54 ms
   apart on an iPhone 13, 2026-09-05, and the second's boundary never
   rendered: 73 refused callbacks, graph status 202, anchor outcome 57, then
   the terminal). Each seek() primes its own Stretch replacement and the
   second prime RETIRES the first's pending slot; a callback that drains the
   first command in that window arms nothing. The contract is that the
   transport still renders once the second command arrives. */
void twoSeeksInARowAfterTheSongRanOutStillRenderWithATimePitchStage() {
  const std::string wav = writeWav("two-seeks-parked.wav", 1,
                                   std::vector<float>(4096, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  singz::NativePlaybackPrepareConfig request = config();
  request.playbackRate = 0.75;
  request.transposeSemitones = 2.0;
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 91).ok);
  CHECK(session.openOutput(91).ok && session.start(91).ok);
  CHECK(fake->drive(64, singz::AudioHostDiscontinuityStart));
  // Run out.
  for (uint32_t i = 0; i < 200; ++i)
    CHECK(fake->drive(64));
  auto status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Completed &&
        status.adapterRenderFailures == 0);
  CHECK(session.pause(91).ok && fake->drive(64));
  status = session.status();
  CHECK(status.transportState == singz::NativePlaybackTransportState::Paused);

  // Back to back, no callback between: the mailbox holds both.
  const uint64_t seeksBefore = status.seekCount;
  CHECK(session.seek(91, 0).ok);
  CHECK(session.seek(91, 0).ok);
  CHECK(session.resume(91).ok);
  for (uint32_t i = 0; i < 4; ++i)
    CHECK(fake->drive(64));
  status = session.status();
  CHECK(status.adapterRenderFailures == 0 && status.graphStatusDetail != 202 &&
        status.transportState ==
            singz::NativePlaybackTransportState::Playing &&
        status.seekCount >= seeksBefore + 1 && status.renderedProjectFrame > 0 &&
        status.renderedProjectFrame < 2000);

  // One callback between the two seeks: the first is armed and consumed
  // before the second primes.
  CHECK(session.pause(91).ok && fake->drive(64));
  CHECK(session.seek(91, 0).ok && fake->drive(64));
  CHECK(session.seek(91, 0).ok && session.resume(91).ok);
  for (uint32_t i = 0; i < 4; ++i)
    CHECK(fake->drive(64));
  status = session.status();
  CHECK(status.adapterRenderFailures == 0 && status.graphStatusDetail != 202 &&
        status.transportState ==
            singz::NativePlaybackTransportState::Playing);
  CHECK(session.unload(91).ok);
  std::remove(wav.c_str());
}

/* The interleaving the session API cannot order by itself: a callback that
   drains the first seek WHILE the second seek() is priming. On the phone the
   callback comes every 21 ms and a six-lane prime took ~50 ms, so the drain
   landed inside the prime; on this Mac the prime is microseconds, so the
   callback thread here is paced and the pair is raced 600 times. Before
   per-command seek plans this wedged within the first 20 rounds (detail 202,
   anchor 57, the session Terminal after ONE refused callback — mutation-
   checked: arm from the shared mailbox again and it fails the same way).
   Nondeterministic by nature, which is why the deterministic pair test
   above sits beside it and the processor-level plan test pins the contract. */
void twoSeeksRacedAgainstTheCallbackNeverWedge() {
  const std::string wav = writeWav("two-seeks-race.wav", 2,
                                   std::vector<float>(480000, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  singz::NativePlaybackPrepareConfig request = config();
  request.playbackRate = 0.75;
  request.transposeSemitones = 2.0;
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  for (int i = 0; i < 6; ++i)
    lanes.push_back(lane(("lane" + std::to_string(i)).c_str(), wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 92).ok);
  CHECK(session.openOutput(92).ok && session.start(92).ok);
  CHECK(fake->drive(64, singz::AudioHostDiscontinuityStart));
  CHECK(session.pause(92).ok && fake->drive(64));
  std::atomic<bool> stop{false};
  std::atomic<uint32_t> callbacks{0};
  std::thread rt([&] {
    while (!stop.load(std::memory_order_relaxed)) {
      (void)fake->drive(64);
      callbacks.fetch_add(1, std::memory_order_relaxed);
      std::this_thread::sleep_for(std::chrono::microseconds(200));
    }
  });
  bool healthy = true;
  for (uint32_t round = 0; round < 600 && healthy; ++round) {
    const auto first = session.seek(92, 1000 + round * 7);
    const auto second = session.seek(92, 200000 + round * 7);
    const uint32_t settle = callbacks.load() + 12;
    while (callbacks.load() < settle) {
    }
    const auto status = session.status();
    healthy = first.ok && second.ok && status.adapterRenderFailures == 0 &&
              status.graphStatusDetail != 202 &&
              status.state == singz::NativePlaybackState::Running;
    if (!healthy)
      std::fprintf(stderr,
                   "round %u: first ok=%d second ok=%d ('%s') · failures %u · "
                   "detail %u · anchor %u · state %u\n",
                   round, first.ok ? 1 : 0, second.ok ? 1 : 0,
                   second.message.c_str(), status.adapterRenderFailures,
                   status.graphStatusDetail, status.timePitchAnchorOutcome,
                   static_cast<unsigned>(status.state));
  }
  stop.store(true);
  rt.join();
  CHECK(healthy);
  CHECK(session.unload(92).ok);
  std::remove(wav.c_str());
}

// The synchronous read the phones' UI clock is built on. Its whole point is
// what it does NOT do — take the control mutex, look inside the mailbox,
// assemble a status — so the test pins what it reads (the callback's last
// published frame, block by block, equal to status()'s), what it refuses (a
// generation that is not the active one: before its prepare has committed,
// after its unload), what it leaves alone (a queued seek is NOT overlaid —
// the JS side carries that intent until seekCount moves, which is what lets
// the read stay out of the mailbox), that a paused frame stays put however
// many blocks the host asks for, and that its age is a steady-clock delta
// that grows between reads with no callback in between.
// Reads positionNow() from inside a prepare's decode — the one place a
// synchronous read provably races a control-thread command — and records
// whether it ever handed out a frame while the generation was still being
// prepared. Returns false: it never asks the decode to stop.
struct PositionNowDuringPrepare {
  singz::NativePlaybackSession *session{nullptr};
  std::atomic<uint32_t> polls{0};
  std::atomic<bool> sawAvailable{false};
};

bool probePositionNowDuringPrepare(void *opaque) noexcept {
  auto *probe = static_cast<PositionNowDuringPrepare *>(opaque);
  if (probe->session->positionNow().available)
    probe->sawAvailable.store(true, std::memory_order_relaxed);
  probe->polls.fetch_add(1u, std::memory_order_relaxed);
  return false;
}

void positionNowReadsTheCallbackWithoutTheControlLock() {
  std::vector<float> ramp(128);
  for (uint32_t frame = 0; frame < ramp.size(); ++frame)
    ramp[frame] = static_cast<float>(frame) * 0.002F;
  const std::string wav = writeWav("position-now.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  // Nothing prepared: nothing to read, and it says so.
  CHECK(!session.positionNow().available);

  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 43).ok);
  // Prepared, not yet opened: the read already names THIS generation at its
  // entry frame, so a UI that asks between prepare and Play is not shown the
  // previous song's exit.
  auto now = session.positionNow();
  CHECK(now.available && now.generation == 43 &&
        now.transportState == singz::NativePlaybackTransportState::Stopped &&
        now.renderedProjectFrame == 0 && now.seekCount == 0);

  CHECK(session.openOutput(43).ok && session.start(43).ok);
  CHECK(fake->drive(5, singz::AudioHostDiscontinuityStart));
  CHECK(fake->drive(10));
  now = session.positionNow();
  auto status = session.status();
  CHECK(now.available && now.generation == 43 &&
        now.transportState == singz::NativePlaybackTransportState::Playing &&
        now.renderedProjectFrame == status.renderedProjectFrame &&
        now.renderedProjectFrame == 15 &&
        now.continuousFrame == status.continuousFrame && now.seekCount == 0 &&
        now.ageNs < 1'000'000'000ULL);
  // Age is a delta on the steady clock: it grows between two reads with no
  // callback between them, while the frame does not move.
  const auto earlier = session.positionNow();
  std::this_thread::sleep_for(std::chrono::milliseconds(2));
  const auto later = session.positionNow();
  CHECK(later.available && later.ageNs > earlier.ageNs &&
        later.renderedProjectFrame == earlier.renderedProjectFrame);

  // A queued seek is not overlaid: until the callback drains it the read
  // still says 15 with seekCount 0, and one block later it says the landing
  // frame with seekCount 1. status() overlays nothing here either, so the
  // two agree throughout.
  CHECK(session.seek(43, 60).ok);
  now = session.positionNow();
  CHECK(now.renderedProjectFrame == 15 && now.seekCount == 0);
  CHECK(fake->drive(1));
  now = session.positionNow();
  status = session.status();
  CHECK(now.seekCount == 1 && now.renderedProjectFrame == 61 &&
        status.renderedProjectFrame == 61);

  // Paused: the frame freezes at the block the pause landed on and stays
  // there however many blocks the host keeps asking for.
  CHECK(session.pause(43).ok && fake->drive(1));
  now = session.positionNow();
  CHECK(now.transportState == singz::NativePlaybackTransportState::Paused &&
        now.renderedProjectFrame == 61);
  CHECK(fake->drive(7));
  now = session.positionNow();
  CHECK(now.transportState == singz::NativePlaybackTransportState::Paused &&
        now.renderedProjectFrame == 61 && now.seekCount == 1);

  // Unloaded: the sink is cleared with the callback proven quiescent, and a
  // generation the session no longer owns is never handed out as a frame.
  CHECK(session.unload(43).ok);
  CHECK(!session.positionNow().available);

  // The next song publishes under its own number through the same sink —
  // and NOT before its prepare commits. Prepare admission makes 44 the
  // active generation before the decode starts, while the sink still says
  // nothing, and a read from inside the decode must come back unavailable
  // rather than lend the new song a frame it has not rendered (or the old
  // song's last one). It must also come back at all: the read takes no lock
  // the prepare could be holding. (The claim alone changes nothing here.)
  CHECK(session.claimGeneration(44));
  CHECK(!session.positionNow().available);
  auto second = std::vector<singz::NativePlaybackLaneSource>{};
  second.push_back(lane("song", wav));
  PositionNowDuringPrepare probe;
  probe.session = &session;
  CHECK(session
            .prepare(config(), std::move(second), 44,
                     {&probe, probePositionNowDuringPrepare})
            .ok);
  CHECK(probe.polls.load(std::memory_order_relaxed) > 0 &&
        !probe.sawAvailable.load(std::memory_order_relaxed));
  now = session.positionNow();
  CHECK(now.available && now.generation == 44 && now.renderedProjectFrame == 0);
  CHECK(session.unload(44).ok);
  CHECK(!session.positionNow().available);
  std::remove(wav.c_str());
}

// The background park on Android: pause the transport, then HOLD the stream
// — no close, no reopen, no re-prepare — and let it go at the next Play. What
// is pinned: a hold is refused while the transport advances (the stream keeps
// rendering, untouched); a hold on a parked transport stops the host asking
// for blocks while the clock stays exactly where it was; the release resumes
// the SAME stream (no second open, no second start) and the song continues
// from the held frame; a host that cannot hold refuses and the stream keeps
// rendering; and a held stream still closes on unload — the cleanup proof
// does not depend on the stream having been released first.
void aHeldStreamKeepsTheGraphAndResumesInPlace() {
  std::vector<float> ramp(128);
  for (uint32_t frame = 0; frame < ramp.size(); ++frame)
    ramp[frame] = static_cast<float>(frame) * 0.002F;
  const std::string wav = writeWav("held-stream.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 44).ok);
  CHECK(session.openOutput(44).ok && session.start(44).ok);
  CHECK(fake->drive(5, singz::AudioHostDiscontinuityStart));
  CHECK(fake->drive(10));

  // Advancing: refused, and the host was never asked.
  auto held = session.suspendOutput(44);
  CHECK(!held.ok && held.error == singz::NativePlaybackError::InvalidState &&
        fake->suspends == 0 && fake->status().state == singz::AudioHostState::Running);
  CHECK(fake->drive(1));

  // Pause ASKED but not yet rendered: still refused, host untouched — a hold
  // here would freeze the stream with the callback's transport still Playing
  // and every clock projecting forward from it.
  CHECK(session.pause(44).ok);
  held = session.suspendOutput(44);
  CHECK(!held.ok && held.error == singz::NativePlaybackError::InvalidState &&
        fake->suspends == 0);
  // Parked, then held: the host stops asking for blocks, the clock stays put.
  CHECK(fake->drive(1));
  CHECK(session.suspendOutput(44).ok && fake->suspends == 1);
  auto status = session.status();
  CHECK(status.host.state == singz::AudioHostState::Suspended &&
        status.state == singz::NativePlaybackState::Running &&
        status.renderedProjectFrame == 16);
  CHECK(!fake->drive(8));
  auto now = session.positionNow();
  CHECK(now.available && now.renderedProjectFrame == 16 &&
        now.transportState == singz::NativePlaybackTransportState::Paused);
  // Holding twice is idempotent, not a second pause.
  CHECK(session.suspendOutput(44).ok && fake->suspends == 1);

  // Released: the SAME stream — no reopen, no restart — and the song goes on
  // from the held frame once the transport resumes.
  CHECK(session.resumeOutput(44).ok && fake->resumes == 1);
  CHECK(fake->opens == 1 && fake->starts == 1);
  status = session.status();
  CHECK(status.host.state == singz::AudioHostState::Running &&
        status.renderedProjectFrame == 16);
  CHECK(session.resume(44).ok && fake->drive(4));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Playing &&
        status.renderedProjectFrame == 20);
  // Releasing what is not held is nothing to do, not an error.
  CHECK(session.resumeOutput(44).ok && fake->resumes == 1);

  // A host that cannot hold: refused, and the stream keeps rendering.
  CHECK(session.pause(44).ok && fake->drive(1));
  fake->refuseSuspend = true;
  held = session.suspendOutput(44);
  CHECK(!held.ok && held.error == singz::NativePlaybackError::InvalidState &&
        fake->suspends == 2 && fake->status().state == singz::AudioHostState::Running);
  fake->refuseSuspend = false;
  status = session.status();
  CHECK(status.state == singz::NativePlaybackState::Running &&
        status.host.state == singz::AudioHostState::Running);

  // Held at unload: the stream still closes. (Not cleanupProof here — asking
  // it after an unload mints the process-global fallback lease, and the next
  // session's plain claim is then refused; the fake's stop count and state
  // are the closure.)
  CHECK(session.suspendOutput(44).ok && fake->suspends == 3);
  CHECK(session.unload(44).ok);
  CHECK(fake->stops == 1 && fake->status().state == singz::AudioHostState::Stopped);
  std::remove(wav.c_str());
}

// --- Replacing a generation on the running stream (Step 3 of the parity
// plan). A metronome toggle, a training change, a transpose: the player used
// to stop the stream, unload, prepare, open and start again, and the singer
// heard the gap. Now the replacement is prepared while the song plays and
// the render thread hands the clock across at a block boundary.

std::vector<float> swapRamp(uint32_t frames) {
  std::vector<float> ramp(frames);
  for (uint32_t frame = 0; frame < frames; ++frame)
    ramp[frame] = pcm16(static_cast<float>(frame % 1000) * 0.0009F + 0.01F);
  return ramp;
}

uint32_t countEvents(const Trace &trace,
                     singz::NativePlaybackLifecycleEvent event) {
  return static_cast<uint32_t>(
      std::count(trace.events.begin(), trace.events.end(), event));
}

void aSwapLandsOnTheRunningStreamWithoutAGap() {
  const std::vector<float> ramp = swapRamp(4096);
  const std::string wav = writeWav("swap-seam.wav", 1, ramp);
  Trace trace;
  singz::NativePlaybackTestHooks hooks{observe, &trace};
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  // Gains are set at prepare (instant), not by command (a 128-frame ramp),
  // so every output sample below is a known multiple of the lane's.
  singz::NativePlaybackPrepareConfig original = config();
  original.masterGain = 0.5F;
  CHECK(session.prepare(std::move(original), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  fake->captureOutput = true;
  CHECK(fake->drive(5, singz::AudioHostDiscontinuityStart));
  CHECK(fake->drive(10));
  auto status = session.status();
  CHECK(status.renderedProjectFrame == 15 && status.continuousFrame == 15);
  const uint64_t discontinuitiesBefore = status.transportDiscontinuities;
  const size_t oneGraphBytes = status.retainedBytes;
  const uint32_t deactivationsBefore =
      countEvents(trace, singz::NativePlaybackLifecycleEvent::GraphDeactivate);

  // The replacement: same lanes (adopted, not decoded again), a different
  // master gain so the seam is visible in the samples.
  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 1;
  replacement.preparedStartProjectFrame = 15;
  replacement.masterGain = 0.25F;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  const auto armed =
      session.prepare(std::move(replacement), std::move(replacementLanes), 2);
  CHECK(armed.ok && armed.generation == 2 &&
        armed.state == singz::NativePlaybackState::Running);
  // Armed, not landed: the stream, its format and the old graph untouched.
  status = session.status();
  CHECK(status.generation == 2 &&
        status.state == singz::NativePlaybackState::Running &&
        status.swapPendingGeneration == 1 && status.retiringSwapGeneration == 0 &&
        status.transportGeneration == 1 && status.renderedProjectFrame == 15 &&
        status.swapLandings == 0 && status.masterGain == 0.25F);
  CHECK(status.retainedBytes > oneGraphBytes &&
        status.retainedBytes < 2 * oneGraphBytes);
  CHECK(fake->opens == 1 && fake->starts == 1 && fake->stops == 0);
  CHECK(countEvents(trace, singz::NativePlaybackLifecycleEvent::GraphDeactivate) ==
        deactivationsBefore);
  auto now = session.positionNow();
  CHECK(now.available && now.generation == 1 && now.renderedProjectFrame == 15);
  // The song is generation 2's now; generation 1 is only ever acknowledged.
  CHECK(session.pause(1).error == singz::NativePlaybackError::InvalidGeneration);
  auto proof = session.cleanupProof(1);
  CHECK(proof.safety == singz::NativePlaybackCleanupSafety::Uncertain);

  // The seam: one block. The clock carries across, the graph resets and says
  // why, and the outgoing graph is freed by the first status() after.
  CHECK(fake->drive(8));
  status = session.status();
  CHECK(status.generation == 2 && status.transportGeneration == 2 &&
        status.state == singz::NativePlaybackState::Running &&
        status.transportState == singz::NativePlaybackTransportState::Playing &&
        status.renderedProjectFrame == 23 && status.continuousFrame == 23 &&
        status.transportDiscontinuities == discontinuitiesBefore + 1 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
        status.swapLandings == 1 && status.swapLateLandings == 0 &&
        status.swapPendingGeneration == 0 &&
        status.retiringSwapGeneration == 0 &&
        status.adapterRenderFailures == 0 &&
        status.terminalRenderFailures == 0);
  CHECK(status.retainedBytes == oneGraphBytes);
  CHECK(countEvents(trace, singz::NativePlaybackLifecycleEvent::GraphDeactivate) ==
        deactivationsBefore + 1);
  CHECK(fake->opens == 1 && fake->starts == 1 && fake->stops == 0);
  now = session.positionNow();
  CHECK(now.available && now.generation == 2 && now.renderedProjectFrame == 23);
  CHECK(fake->drive(9));
  fake->captureOutput = false;
  // Every frame of the song reached the output exactly once, the first 15 at
  // the old gain and the rest at the new one: no repeat, no skip, no silence.
  CHECK(fake->outputTrace.size() == 32);
  for (uint32_t frame = 0; frame < 32; ++frame)
    CHECK(near(fake->outputTrace[frame],
               ramp[frame] * (frame < 15 ? 0.5F : 0.25F), 0.00002F));

  proof = session.cleanupProof(1);
  CHECK(proof.safety == singz::NativePlaybackCleanupSafety::NotOwned);
  CHECK(session.unload(1).ok);
  CHECK(session.seek(1, 0).error ==
        singz::NativePlaybackError::InvalidGeneration);
  status = session.status();
  CHECK(status.generation == 2 &&
        status.state == singz::NativePlaybackState::Running &&
        status.renderedProjectFrame == 32);

  // A second swap on the same stream, back to a louder mix.
  singz::NativePlaybackPrepareConfig third = config();
  third.swapFromGeneration = 2;
  third.preparedStartProjectFrame = 32;
  third.masterGain = 1.0F;
  auto thirdLanes = std::vector<singz::NativePlaybackLaneSource>{};
  thirdLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(third), std::move(thirdLanes), 3).ok);
  fake->outputTrace.clear();
  fake->captureOutput = true;
  // Two blocks with no status() between them: the render thread alone must
  // put the request down after landing it, or the second block would land
  // it again and drag the clock back to the outgoing transport's frame.
  CHECK(fake->drive(8) && fake->drive(8));
  fake->captureOutput = false;
  status = session.status();
  CHECK(status.generation == 3 && status.transportGeneration == 3 &&
        status.renderedProjectFrame == 48 && status.swapLandings == 2 &&
        status.retiringSwapGeneration == 0);
  for (uint32_t frame = 0; frame < 16; ++frame)
    CHECK(near(fake->outputTrace[frame], ramp[32 + frame], 0.00002F));
  CHECK(session.pause(3).ok && fake->drive(1));
  // A plain unload, not a cleanup proof: the proof mints the process
  // fallback lease, and the next test's plain claim would be refused.
  CHECK(session.unload(3).ok && fake->stops == 1);
  CHECK(session.cleanupProof(2).safety ==
        singz::NativePlaybackCleanupSafety::NotOwned);
  std::remove(wav.c_str());
}

void aSwapWhilePausedLandsAtTheNextBlockAndKeepsTheFrame() {
  const std::vector<float> ramp = swapRamp(2048);
  const std::string wav = writeWav("swap-paused.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 7).ok);
  CHECK(session.openOutput(7).ok && session.start(7).ok);
  CHECK(fake->drive(12, singz::AudioHostDiscontinuityStart));
  CHECK(session.pause(7).ok && fake->drive(4));
  auto status = session.status();
  CHECK(status.transportState == singz::NativePlaybackTransportState::Paused &&
        status.renderedProjectFrame == 12 && status.continuousFrame == 16);

  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 7;
  replacement.preparedStartProjectFrame = 12;
  replacement.initialTransport.startPaused = true;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(replacement), std::move(replacementLanes), 8)
            .ok);
  // Paused is carried across untouched: the seam does not move the song.
  CHECK(fake->drive(4));
  status = session.status();
  CHECK(status.generation == 8 && status.transportGeneration == 8 &&
        status.transportState == singz::NativePlaybackTransportState::Paused &&
        status.renderedProjectFrame == 12 && status.continuousFrame == 20 &&
        status.swapLandings == 1);
  auto now = session.positionNow();
  CHECK(now.available && now.generation == 8 && now.renderedProjectFrame == 12 &&
        now.transportState == singz::NativePlaybackTransportState::Paused);
  // A resume queued into the replacement plays on from the held frame.
  CHECK(session.resume(8).ok && fake->drive(5));
  status = session.status();
  CHECK(status.transportState == singz::NativePlaybackTransportState::Playing &&
        status.renderedProjectFrame == 17);
  // The stream can still be held and released, under the new generation.
  CHECK(session.pause(8).ok && fake->drive(1));
  CHECK(session.suspendOutput(8).ok && session.resumeOutput(8).ok);
  CHECK(session.unload(8).ok && fake->stops == 1);
  std::remove(wav.c_str());
}

void stoppingDuringAnArmedSwapRetiresBothGraphs() {
  const std::vector<float> ramp = swapRamp(2048);
  const std::string wav = writeWav("swap-stop.wav", 1, ramp);
  Trace trace;
  singz::NativePlaybackTestHooks hooks{observe, &trace};
  for (const bool viaStop : {false, true}) {
    trace.events.clear();
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(config(), std::move(lanes), 20).ok);
    CHECK(session.openOutput(20).ok && session.start(20).ok);
    CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = 20;
    replacement.preparedStartProjectFrame = 8;
    auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
    replacementLanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                          21)
              .ok);
    CHECK(session.status().swapPendingGeneration == 20);
    // Armed but never landed: no block was rendered. Both graphs retire on
    // the one stop, and nothing of either is left behind.
    if (viaStop) {
      CHECK(session.stop(21).ok);
      CHECK(fake->stops == 1 && session.status().state ==
                                    singz::NativePlaybackState::Stopped);
    }
    const auto unloaded = session.unloadWithCleanup(21);
    CHECK(unloaded.playback.ok && fake->stops == 1 &&
          unloaded.cleanup.globallyComplete() &&
          unloaded.cleanup.retainedBytes == 0);
    CHECK(countEvents(trace,
                      singz::NativePlaybackLifecycleEvent::GraphDeactivate) == 2);
    CHECK(session.cleanupProof(20).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          session.unload(20).ok);
    // The session is empty enough to start over.
    singz::NativePlaybackPrepareConfig fresh = config();
    fresh.handoffLease = unloaded.cleanup.handoffLease;
    auto freshLanes = std::vector<singz::NativePlaybackLaneSource>{};
    freshLanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(fresh), std::move(freshLanes), 22).ok);
    CHECK(session.unload(22).ok);
  }
  std::remove(wav.c_str());
}

void aSwapIsRefusedWhereItCouldNotLand() {
  const std::vector<float> ramp = swapRamp(2048);
  const std::string wav = writeWav("swap-refused.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  const auto swapPrepare = [&](uint64_t from, uint64_t to) {
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = from;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    return session.prepare(std::move(replacement), std::move(lanes), to);
  };
  // Every refused candidate is answered as a cancelled generation is, the
  // way the player unloads a failed prepare: nothing of it exists, and
  // asking is not an error.
  const auto refused = [&](const singz::NativePlaybackResult &result) {
    CHECK(!result.ok &&
          result.error == singz::NativePlaybackError::InvalidState);
    CHECK(session.unload(result.generation).ok);
    CHECK(session.cleanupProof(result.generation).safety ==
          singz::NativePlaybackCleanupSafety::NotOwned);
  };
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  // Merely prepared: there is no stream to land on.
  CHECK(session.prepare(config(), std::move(lanes), 30).ok);
  refused(swapPrepare(30, 31));
  auto status = session.status();
  CHECK(status.generation == 30 &&
        status.state == singz::NativePlaybackState::Prepared);
  // ...and the song it would have replaced is still the singer's to drive.
  CHECK(session.openOutput(30).ok && session.start(30).ok);
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
  // A generation this session is not rendering.
  refused(swapPrepare(29, 32));
  refused(swapPrepare(0x7777, 33));
  // A held stream renders no blocks, so the seam could never come.
  CHECK(session.pause(30).ok && fake->drive(1));
  CHECK(session.suspendOutput(30).ok);
  refused(swapPrepare(30, 34));
  CHECK(session.resumeOutput(30).ok && session.resume(30).ok);
  CHECK(fake->drive(4));
  status = session.status();
  CHECK(status.generation == 30 &&
        status.state == singz::NativePlaybackState::Running &&
        status.transportState == singz::NativePlaybackTransportState::Playing &&
        status.renderedProjectFrame == 12 && status.swapLandings == 0);
  CHECK(fake->opens == 1 && fake->starts == 1 && fake->stops == 0);
  // And once the stream is running again, a swap lands as usual.
  CHECK(swapPrepare(30, 35).ok && fake->drive(3));
  status = session.status();
  CHECK(status.generation == 35 && status.transportGeneration == 35 &&
        status.renderedProjectFrame == 15 && status.swapLandings == 1);
  CHECK(session.unload(35).ok && fake->stops == 1);
  std::remove(wav.c_str());
}

void aFailedOrCancelledSwapCandidateLeavesTheSongPlaying() {
  const std::vector<float> ramp = swapRamp(2048);
  const std::string wav = writeWav("swap-candidate.wav", 1, ramp);
  {
    // A candidate that cannot be prepared: a lane that is not there.
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(config(), std::move(lanes), 40).ok);
    CHECK(session.openOutput(40).ok && session.start(40).ok);
    CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = 40;
    auto broken = std::vector<singz::NativePlaybackLaneSource>{};
    broken.push_back(keyedLane("song", wav));
    broken.push_back(keyedLane("missing", scratch("swap-not-there.wav")));
    const auto failed =
        session.prepare(std::move(replacement), std::move(broken), 41);
    CHECK(!failed.ok && failed.error != singz::NativePlaybackError::InvalidState);
    auto status = session.status();
    CHECK(status.generation == 40 &&
          status.state == singz::NativePlaybackState::Running &&
          status.swapPendingGeneration == 0 && status.error.empty());
    // The song plays on and answers its own commands.
    CHECK(fake->drive(4) && session.pause(40).ok && fake->drive(1) &&
          session.resume(40).ok && fake->drive(3));
    status = session.status();
    CHECK(status.renderedProjectFrame == 15 &&
          status.transportState ==
              singz::NativePlaybackTransportState::Playing);
    CHECK(session.unload(41).ok && session.stop(41).ok &&
          session.cleanupProof(41).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned);
    // The next candidate is fine.
    singz::NativePlaybackPrepareConfig again = config();
    again.swapFromGeneration = 40;
    auto goodLanes = std::vector<singz::NativePlaybackLaneSource>{};
    goodLanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(again), std::move(goodLanes), 42).ok);
    CHECK(fake->drive(5));
    status = session.status();
    CHECK(status.generation == 42 && status.transportGeneration == 42 &&
          status.renderedProjectFrame == 20);
    CHECK(session.unload(42).ok);
  }
  for (const bool viaUnload : {false, true}) {
    // A candidate given up on while it is being built: cancelled by name,
    // and the song behind it never notices.
    PublicationLatch latch;
    singz::NativePlaybackTestHooks hooks{blockPublication, &latch};
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    latch.enabled = false;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(config(), std::move(lanes), 50).ok);
    CHECK(session.openOutput(50).ok && session.start(50).ok);
    CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
    latch.enabled = true;
    singz::NativePlaybackResult candidate;
    std::thread preparing([&] {
      singz::NativePlaybackPrepareConfig replacement = config();
      replacement.swapFromGeneration = 50;
      auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
      replacementLanes.push_back(keyedLane("song", wav));
      candidate = session.prepare(std::move(replacement),
                                  std::move(replacementLanes), 51);
    });
    waitUntilReady(&latch);
    // While the candidate is compiled the song keeps rendering and taking
    // commands under its own number.
    CHECK(fake->drive(4) && session.pause(50).ok && fake->drive(1) &&
          session.resume(50).ok);
    if (viaUnload)
      CHECK(session.unload(51).ok);
    else
      CHECK(session.requestCancellation(51));
    releasePublication(&latch);
    preparing.join();
    CHECK(!candidate.ok &&
          candidate.error == singz::NativePlaybackError::Cancelled);
    latch.enabled = false;
    CHECK(fake->drive(3));
    auto status = session.status();
    CHECK(status.generation == 50 &&
          status.state == singz::NativePlaybackState::Running &&
          status.transportGeneration == 50 &&
          status.renderedProjectFrame == 15 && status.swapLandings == 0 &&
          status.swapPendingGeneration == 0);
    CHECK(session.unload(51).ok &&
          session.cleanupProof(51).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned);
    CHECK(session.unload(50).ok && fake->stops == 1);
  }
  std::remove(wav.c_str());
}

// The one path a swap adds to the quarantine story: a stream that never
// proves quiescence takes BOTH graphs and the render block with it, and the
// callback it may still be running lands the seam it was armed for out of
// memory nothing freed. Its own process — the quarantine is process-global
// and terminal.
void aQuarantinedSwapKeepsRenderingAfterTheSessionIsGone() {
  const std::vector<float> ramp = swapRamp(2048);
  const std::string wav = writeWav("swap-quarantine.wav", 1, ramp);
  CallbackCapture capture;
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->capture = &capture;
    fake->uncertainStop = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(config(), std::move(lanes), 70).ok);
    CHECK(session.openOutput(70).ok && session.start(70).ok);
    CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = 70;
    replacement.preparedStartProjectFrame = 8;
    replacement.masterGain = 0.5F;
    auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
    replacementLanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                          71)
              .ok);
    CHECK(session.status().swapPendingGeneration == 70);
    // The session goes away with a host that will not confirm quiescence.
  }
  CHECK(capture.callback != nullptr && capture.context != nullptr);
  const auto proof = singz::NativePlaybackSession().cleanupProof(71);
  CHECK(proof.processQuarantinePoisoned);

  // The host keeps calling. The seam lands and the song plays on from frame
  // 8 at the replacement's gain; nothing it touches has been freed.
  std::array<float, 8> left{};
  std::array<float, 8> right{};
  float *output[]{left.data(), right.data()};
  uint64_t rendered = 8;
  for (uint32_t block = 0; block < 3; ++block) {
    std::fill(left.begin(), left.end(), 1.0F);
    std::fill(right.begin(), right.end(), 1.0F);
    singz::AudioHostRenderBlock view{
        nullptr, output, 0,     2,     8,    8,    48000.0, 1, 1, 1,
        block + 2, 0,    0,     false, false, rendered, 0, true, true,
        0,       0,      true};
    CHECK(capture.callback(capture.context, view));
    for (uint32_t frame = 0; frame < 8; ++frame)
      CHECK(near(left[frame], ramp[rendered + frame] * 0.5F, 0.00002F));
    rendered += 8;
  }
  std::remove(wav.c_str());
}

// A terminal boundary on the block after the arm: the outgoing generation
// latches it, and the swap must NOT land on top of that — the session reads
// the latch off the generation that is rendering, and both graphs retire on
// the stop that follows.
void aSwapWaitsOnAnOutgoingGenerationThatLatchedTerminal() {
  const std::vector<float> ramp = swapRamp(2048);
  const std::string wav = writeWav("swap-latched.wav", 1, ramp);
  Trace trace;
  singz::NativePlaybackTestHooks hooks{observe, &trace};
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 80).ok);
  CHECK(session.openOutput(80).ok && session.start(80).ok);
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 80;
  replacement.preparedStartProjectFrame = 8;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                        81)
            .ok);
  // The route goes away on the very block the seam was due on, and then the
  // host (as a real one would not, but the fake does) keeps calling.
  CHECK(!fake->drive(4, singz::AudioHostDiscontinuityRouteChanged));
  CHECK(!fake->drive(4));
  auto status = session.status();
  CHECK(status.swapLandings == 0 && status.swapPendingGeneration == 80 &&
        status.state == singz::NativePlaybackState::Terminal &&
        status.terminalReason == singz::AudioHostTerminalReason::RouteChanged);
  CHECK(session.unload(81).ok && fake->stops == 1);
  CHECK(countEvents(trace, singz::NativePlaybackLifecycleEvent::GraphDeactivate) ==
        2);
  // (Not the unloaded generation's own proof: that one mints the process
  // fallback lease and the next test's plain claim would be refused.)
  CHECK(session.cleanupProof(80).safety ==
        singz::NativePlaybackCleanupSafety::NotOwned);
  std::remove(wav.c_str());
}

// --- Rate and pitch swaps land on the frame their Stretch anchor was filled
// for (Step 3b). The control thread predicts where the outgoing clock will
// be a few blocks ahead, primes the incoming graph's anchor there, and the
// render thread splits the block on that stream frame.

void aRateChangeSwapLandsOnItsAnchorFrame() {
  const std::vector<float> ramp = swapRamp(4096);
  const std::string wav = writeWav("swap-rate.wav", 1, ramp);
  // The prime cost is INJECTED below the floor, not measured. This test is
  // about the anchor arithmetic — the exact frame a seam lands on — and the
  // landing budget adds 1.5x the measured prime once it crosses
  // kSwapPrimeCostFloorNs, which moves that frame. On an ordinary build the
  // real prime is under the floor and the arithmetic held; under
  // ASAN+UBSAN, where everything is several times slower, it crossed and
  // this test failed on a machine's speed rather than on the code. The floor
  // exists precisely so a host suite's frame arithmetic stays exact, and a
  // suite that relies on being fast enough is not exact.
  singz::NativePlaybackTestHooks hooks{};
  hooks.timePitchPrimeNs = 1'000'000; // 1 ms, below kSwapPrimeCostFloorNs
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 100).ok);
  CHECK(session.openOutput(100).ok && session.start(100).ok);
  // The fake's nominal buffer is 2 frames, so the landing is armed 6 stream
  // frames ahead of the last publication.
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
  CHECK(fake->drive(8));
  auto status = session.status();
  CHECK(status.renderedProjectFrame == 16 && status.continuousFrame == 16);

  // 1.0 → 0.75: the candidate gains a Stretch stage.
  const auto swapTo = [&](uint64_t from, uint64_t to, double rate) {
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = from;
    replacement.playbackRate = rate;
    replacement.preparedStartProjectFrame = session.status().renderedProjectFrame;
    auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
    replacementLanes.push_back(keyedLane("song", wav));
    return session.prepare(std::move(replacement), std::move(replacementLanes),
                           to);
  };
  CHECK(swapTo(100, 101, 0.75).ok);
  status = session.status();
  CHECK(status.swapPendingGeneration == 100 &&
        status.timePitchAnchorsPublished == 0);
  // Not in this block (4 < 6 frames ahead) …
  CHECK(fake->drive(4));
  status = session.status();
  CHECK(status.transportGeneration == 100 && status.renderedProjectFrame == 20 &&
        status.swapLandings == 0);
  // … but two frames into the next: 2 frames at 1.0 (→ 22), then 6 at 0.75
  // (→ 26.5). Exactly where the anchor was filled for.
  CHECK(fake->drive(8));
  status = session.status();
  CHECK(status.transportGeneration == 101 && status.continuousFrame == 28 &&
        status.renderedProjectFrame == 26 && status.swapLandings == 1 &&
        status.swapLateLandings == 0 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
        status.timePitchAnchorOutcome == 40 &&
        status.timePitchAnchorsPublished == 1 &&
        status.timePitchAnchorMisses == 0 && status.adapterRenderFailures == 0 &&
        status.graphStatusDetail == 0);
  CHECK(fake->drive(8));
  status = session.status();
  CHECK(status.renderedProjectFrame == 32 && status.continuousFrame == 36 &&
        status.timePitchAnchorMisses == 0);

  // 0.75 → 1.25: both graphs carry a stage; the seam is exact again and the
  // new stage publishes exactly one anchor.
  CHECK(swapTo(101, 102, 1.25).ok);
  CHECK(fake->drive(8) && fake->drive(8));
  status = session.status();
  CHECK(status.transportGeneration == 102 && status.swapLandings == 2 &&
        status.swapLateLandings == 0 && status.timePitchAnchorOutcome == 40 &&
        status.timePitchAnchorsPublished == 1 &&
        status.timePitchAnchorMisses == 0 && status.adapterRenderFailures == 0);
  // continuous 52; landing at 42 = 6 frames at 0.75 from 32.5 (→ 37.0),
  // then 10 at 1.25 (→ 49.5).
  CHECK(status.continuousFrame == 52 && status.renderedProjectFrame == 49);

  // 1.25 → 1.0: the stage goes away; no anchor to land on, nothing late.
  CHECK(swapTo(102, 103, 1.0).ok);
  CHECK(fake->drive(8));
  status = session.status();
  CHECK(status.transportGeneration == 103 && status.swapLandings == 3 &&
        status.swapLateLandings == 0 && status.timePitchAnchorOutcome == 0 &&
        status.renderedProjectFrame == 57 && status.continuousFrame == 60);

  // Paused: the seam lands on the next block at the parked frame, and that
  // IS the anchor's frame — exact, and the anchor publishes on resume.
  CHECK(session.pause(103).ok && fake->drive(4));
  CHECK(swapTo(103, 104, 0.8).ok);
  CHECK(fake->drive(4));
  status = session.status();
  CHECK(status.transportGeneration == 104 && status.swapLandings == 4 &&
        status.swapLateLandings == 0 && status.renderedProjectFrame == 57 &&
        status.transportState == singz::NativePlaybackTransportState::Paused &&
        status.timePitchAnchorOutcome == 40 &&
        status.timePitchAnchorsPublished == 1);
  CHECK(session.resume(104).ok && fake->drive(5));
  status = session.status();
  CHECK(status.renderedProjectFrame == 61 && status.timePitchAnchorMisses == 0);
  CHECK(session.unload(104).ok);
  std::remove(wav.c_str());
}

void aSwapArmedBehindAnUnappliedCommandLandsUnanchored() {
  const std::vector<float> ramp = swapRamp(4096);
  const std::string wav = writeWav("swap-unapplied.wav", 1, ramp);
  // An injected prime cost: the arm below can predict nothing, and must
  // still say what the stage cost.
  singz::NativePlaybackTestHooks hooks{};
  hooks.timePitchPrimeNs = 20'000'000;
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 110).ok);
  CHECK(session.openOutput(110).ok && session.start(110).ok);
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
  // A seek the callback has not applied yet: the prediction would be for the
  // wrong place, so none is made, and the seam lands on the next block with
  // the stage's prepared state (frame 8's, a few frames off) rather than an
  // anchor for a frame the song is not at.
  CHECK(session.seek(110, 1000).ok);
  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 110;
  replacement.playbackRate = 0.75;
  replacement.preparedStartProjectFrame = 8;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                        111)
            .ok);
  CHECK(fake->drive(8));
  auto status = session.status();
  // An unanchored seam is a counted miss on the new stage (the diagnostic
  // the Stretch keeps for a generic boundary it had nothing prepared for),
  // and nothing was late: no frame was ever asked for.
  CHECK(status.transportGeneration == 111 && status.swapLandings == 1 &&
        status.swapLateLandings == 0 && status.timePitchAnchorOutcome == 42 &&
        status.timePitchAnchorsPublished == 0 &&
        status.timePitchAnchorMisses == 1 &&
        status.renderedProjectFrame == 1006 && status.adapterRenderFailures == 0);
  // What the arm reports for a seam it could not predict: the prime cost it
  // measured, and no budget — the next block's first frame.
  CHECK(status.swapPrimeNs == 20'000'000 && status.swapLandingFrames == 0);
  // And the song is fine from there: a seek on the new generation anchors
  // as any seek does.
  CHECK(session.seek(111, 2000).ok && fake->drive(8));
  status = session.status();
  CHECK(status.renderedProjectFrame == 2006 &&
        status.timePitchAnchorsPublished == 1 &&
        status.timePitchAnchorMisses == 1);
  CHECK(session.unload(111).ok);
  std::remove(wav.c_str());
}

enum class LoopSwapShape { LoopToSongEnd, IncomingDropsLoop, SeamOnTheWrap };

void aLoopSurvivesARateSwapAcrossItsWrap() {
  const std::vector<float> ramp = swapRamp(60000);
  const std::string wav = writeWav("swap-loop.wav", 1, ramp);
  // Three loop shapes the prediction has to get right: a loop to the END of
  // the song crossed on the way to the seam (where a wrap the prediction
  // skipped would let the duration stop the advance instead); an outgoing
  // loop the incoming generation does not have (where the end wrap by the
  // incoming loop is no substitute for wrapping on the way); and a seam that
  // falls exactly on the loop end (where the outgoing transport hands over
  // the PRE-wrap frame, and the handoff itself must wrap it).
  for (const LoopSwapShape shape :
       {LoopSwapShape::LoopToSongEnd, LoopSwapShape::IncomingDropsLoop,
        LoopSwapShape::SeamOnTheWrap}) {
    const bool incomingLoops = shape != LoopSwapShape::IncomingDropsLoop;
    const bool seamOnTheWrap = shape == LoopSwapShape::SeamOnTheWrap;
    const int64_t loopEnd = shape == LoopSwapShape::LoopToSongEnd ? 60000 : 20000;
    // Injected below the floor for the same reason as the anchor-frame test
    // above: this asserts where a seam lands, and a measured prime that
    // crosses kSwapPrimeCostFloorNs moves it.
    singz::NativePlaybackTestHooks hooks{};
    hooks.timePitchPrimeNs = 1'000'000;
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    singz::NativePlaybackPrepareConfig looping = config();
    looping.playbackRate = 0.75;
    // 8 frames at 0.75 land one frame short of the loop end, or four short
    // for the seam that is to fall on it (6 × 0.75 = 4.5 → loopEnd + 0.5).
    looping.preparedStartProjectFrame = loopEnd - (seamOnTheWrap ? 10 : 7);
    looping.initialTransport.loop =
        singz::NativePlaybackInitialLoop{1000, loopEnd};
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(looping), std::move(lanes), 120).ok);
    CHECK(session.openOutput(120).ok && session.start(120).ok);
    CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
    auto status = session.status();
    const int64_t before = loopEnd - (seamOnTheWrap ? 4 : 1);
    CHECK(status.renderedProjectFrame == before && status.loopCount == 0);
    // The seam is armed 6 stream frames ahead. One frame short: 2 of them
    // reach the loop end (→ loopEnd + 0.5), the wrap lands at 1000.5, and 4
    // more at 0.75 put the seam at 1003.5. Four short: all 6 reach exactly
    // loopEnd + 0.5, the outgoing hands that over, the handoff wraps it to
    // 1000.5.
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = 120;
    replacement.playbackRate = 1.25;
    replacement.preparedStartProjectFrame = before;
    if (incomingLoops)
      replacement.initialTransport.loop =
          singz::NativePlaybackInitialLoop{1000, loopEnd};
    auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
    replacementLanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                          121)
              .ok);
    CHECK(fake->drive(8));
    status = session.status();
    CHECK(status.transportGeneration == 121 && status.swapLandings == 1 &&
          status.swapLateLandings == 0 && status.timePitchAnchorOutcome == 40 &&
          status.loopCount == 1 && status.loopEnabled == incomingLoops &&
          status.timePitchAnchorsPublished == 1 &&
          status.timePitchAnchorMisses == 0 && status.adapterRenderFailures == 0);
    // 1003.5 + 2 × 1.25 = 1006, or 1000.5 + 2 × 1.25 = 1003.
    CHECK(status.renderedProjectFrame == (seamOnTheWrap ? 1003 : 1006) &&
          status.continuousFrame == 16);
    if (incomingLoops) {
      // The new generation's loop bank is live: the next wrap is its own.
      CHECK(session.seek(121, loopEnd - 5).ok);
      CHECK(fake->drive(8) && fake->drive(8));
      status = session.status();
      CHECK(status.loopCount == 2 && status.renderedProjectFrame >= 1000 &&
            status.renderedProjectFrame < 1020 &&
            status.adapterRenderFailures == 0 &&
            status.timePitchAnchorMisses == 0 && status.timePitchLoopPriming);
    } else {
      // No loop any more: the song plays on past where the old one wrapped.
      CHECK(session.seek(121, 19995).ok && fake->drive(8));
      status = session.status();
      CHECK(status.renderedProjectFrame == 20005 && status.loopCount == 1 &&
            status.adapterRenderFailures == 0);
    }
    CHECK(session.unload(121).ok);
  }
  std::remove(wav.c_str());
}

// A phone primes a Stretch stage in tens of milliseconds where this suite
// takes microseconds, and the swap re-primes the candidate AFTER predicting
// its landing: measured on the POCO, every rate-change seam landed late by
// exactly that price. The budget therefore grows by twice the prime cost the
// candidate's prepare measured — and the seam still lands on the frame.
void aSlowStretchPrimeStretchesTheLandingBudget() {
  const std::vector<float> ramp = swapRamp(60000);
  const std::string wav = writeWav("swap-slow-prime.wav", 1, ramp);
  // Two sessions, in turn: the process coordinator owns one at a time, and a
  // session hands ownership back only when it is destroyed.
  {
  singz::NativePlaybackTestHooks hooks{};
  // 20 ms at 48 kHz: 960 frames, one and a half times that is 1440, plus
  // the three two-frame nominal buffers of the fake.
  hooks.timePitchPrimeNs = 20'000'000;
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 140).ok);
  CHECK(session.openOutput(140).ok && session.start(140).ok);
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 140;
  replacement.playbackRate = 0.75;
  replacement.preparedStartProjectFrame = 8;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                        141)
            .ok);
  // Armed for stream frame 8 + 6 + 1440 = 1454: eleven full blocks of 128
  // stay the outgoing generation's, the twelfth splits at offset 38.
  auto status = session.status();
  CHECK(status.swapPrimeNs == 20'000'000 && status.swapLandingFrames == 1446);
  for (uint32_t block = 0; block < 11; ++block)
    CHECK(fake->drive(128));
  status = session.status();
  CHECK(status.transportGeneration == 140 && status.swapLandings == 0 &&
        status.continuousFrame == 1416 && status.renderedProjectFrame == 1416);
  CHECK(fake->drive(128));
  status = session.status();
  // 1454 at 1.0, then 90 frames at 0.75 → 1521.5.
  CHECK(status.transportGeneration == 141 && status.swapLandings == 1 &&
        status.swapLateLandings == 0 && status.timePitchAnchorOutcome == 40 &&
        status.timePitchAnchorsPublished == 1 &&
        status.timePitchAnchorMisses == 0 && status.continuousFrame == 1544 &&
        status.renderedProjectFrame == 1521);
  // The cap: a prime the budget cannot afford is bought only up to the cap,
  // which stays below the facade's wait, and the seam lands (late) rather
  // than being given up.
  CHECK(session.unload(141).ok);
  }
  {
  auto capped = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *cappedFake = capped.get();
  singz::NativePlaybackTestHooks slow{};
  slow.timePitchPrimeNs = 3'000'000'000; // 3 s
  singz::NativePlaybackSession slowSession(std::move(capped), &slow);
  auto slowLanes = std::vector<singz::NativePlaybackLaneSource>{};
  slowLanes.push_back(keyedLane("song", wav));
  CHECK(slowSession.prepare(config(), std::move(slowLanes), 150).ok);
  CHECK(slowSession.openOutput(150).ok && slowSession.start(150).ok);
  CHECK(cappedFake->drive(8, singz::AudioHostDiscontinuityStart));
  singz::NativePlaybackPrepareConfig slowReplacement = config();
  slowReplacement.swapFromGeneration = 150;
  slowReplacement.playbackRate = 0.75;
  slowReplacement.preparedStartProjectFrame = 8;
  auto slowReplacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  slowReplacementLanes.push_back(keyedLane("song", wav));
  CHECK(slowSession
            .prepare(std::move(slowReplacement), std::move(slowReplacementLanes),
                     151)
            .ok);
  const auto slowStatus = slowSession.status();
  CHECK(slowStatus.swapLandingFrames == 6 + 36000);
  CHECK(slowSession.unload(151).ok);
  }
  std::remove(wav.c_str());
}

// Straight from a phone log: the seam counter climbing by hundreds a second
// after one arm, the pending generation never clearing. The host suite must
// say what a landing is: exactly one per arm, however many blocks follow it
// before anyone asks the session.
void aSeamLandsExactlyOnceHoweverManyBlocksFollow() {
  const std::vector<float> ramp = swapRamp(60000);
  const std::string wav = writeWav("swap-once.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 160).ok);
  CHECK(session.openOutput(160).ok && session.start(160).ok);
  CHECK(fake->drive(192, singz::AudioHostDiscontinuityStart));
  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 160;
  replacement.preparedStartProjectFrame = 192;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                        161)
            .ok);
  for (uint32_t block = 0; block < 100; ++block)
    CHECK(fake->drive(192));
  auto status = session.status();
  CHECK(status.swapLandings == 1 && status.swapPendingGeneration == 0 &&
        status.retiringSwapGeneration == 0 && status.transportGeneration == 161 &&
        status.renderedProjectFrame == 192 * 101 &&
        status.continuousFrame == 192 * 101 &&
        status.adapterRenderFailures == 0);
  for (uint32_t block = 0; block < 100; ++block)
    CHECK(fake->drive(192));
  status = session.status();
  CHECK(status.swapLandings == 1 && status.renderedProjectFrame == 192 * 201);
  CHECK(session.unload(161).ok);
  std::remove(wav.c_str());
}

// `seekCount` is a RECEIPT: the desktop facade and both phones draw a seek's
// target until it moves (positionNow's contract), so it must move once for
// every seek command the callback applies — never once per SourceSeek
// boundary the callback emits. A seek shares its callback with a boundary
// that outranks it whenever a seam lands, a re-anchor is drained beside it,
// the host flags a clock reset, or another seek drains with it; the one
// emitted boundary then names the other reason, and a count of boundaries
// lost the receipt. Measured on the desktop: an A-B loop armed while playing
// is a seam, the facade re-anchored after it, a seek clicked right after
// drained in the same callback as that re-anchor, and the bar held the seek's
// target for its whole one-second expiry while the song played on from it —
// 11 times in 12.
void aSeekIsCountedWhateverItSharesItsCallbackWith() {
  const std::vector<float> ramp = swapRamp(4096);
  const std::string wav = writeWav("seek-receipt.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 170).ok);
  CHECK(session.openOutput(170).ok && session.start(170).ok);
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));

  // Every case below compares with the count just before it, so each one
  // fails on its own and names the receipt it lost.
  // Alone in its callback: one boundary, one receipt.
  auto status = session.status();
  uint64_t seeks = status.seekCount;
  CHECK(session.seek(170, 100).ok && fake->drive(4));
  status = session.status();
  CHECK(status.renderedProjectFrame == 104 && status.seekCount == seeks + 1 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::SourceSeek);

  // Two seeks drained by one callback: one boundary, both applied — two.
  seeks = status.seekCount;
  const uint64_t boundariesBeforePair = status.transportDiscontinuities;
  CHECK(session.seek(170, 200).ok && session.seek(170, 300).ok &&
        fake->drive(4));
  status = session.status();
  CHECK(status.renderedProjectFrame == 304 && status.seekCount == seeks + 2 &&
        status.transportDiscontinuities == boundariesBeforePair + 1);

  // A re-anchor and a seek in one callback, the facade's own order after a
  // seam: the re-anchor's ClockReanchored outranks the seek's boundary, and
  // the seek still takes effect and still counts.
  seeks = status.seekCount;
  const uint64_t boundariesBeforeReanchor = status.transportDiscontinuities;
  CHECK(session.reanchorTransport(170).ok && session.seek(170, 400).ok &&
        fake->drive(4));
  status = session.status();
  CHECK(status.renderedProjectFrame == 404 && status.seekCount == seeks + 1 &&
        status.transportDiscontinuities == boundariesBeforeReanchor + 1 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored);

  // A seek beside a clock reset the host flagged on the same callback.
  seeks = status.seekCount;
  CHECK(session.seek(170, 500).ok &&
        fake->drive(4, singz::AudioHostDiscontinuityClockReanchored));
  status = session.status();
  CHECK(status.renderedProjectFrame == 504 && status.seekCount == seeks + 1 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored);

  // A seek sent to a seam's candidate before the seam lands. Nothing applies
  // it until the landing callback, where it drains beside the seam's own
  // ClockReanchored — and it counts on top of the count the candidate took
  // over from the transport it replaced, which is the count every read before
  // the landing showed.
  seeks = status.seekCount;
  singz::NativePlaybackPrepareConfig replacement = config();
  replacement.swapFromGeneration = 170;
  replacement.preparedStartProjectFrame = 504;
  auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
  replacementLanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                        171)
            .ok);
  CHECK(session.seek(171, 600).ok);
  status = session.status();
  CHECK(status.generation == 171 && status.transportGeneration == 170 &&
        status.seekCount == seeks);
  CHECK(fake->drive(4));
  status = session.status();
  CHECK(status.transportGeneration == 171 && status.swapLandings == 1 &&
        status.renderedProjectFrame == 604 && status.seekCount == seeks + 1 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored);
  auto now = session.positionNow();
  CHECK(now.available && now.generation == 171 &&
        now.seekCount == seeks + 1 && now.renderedProjectFrame == 604);

  // And on the landed generation a seek alone counts as it always did.
  seeks = status.seekCount;
  CHECK(session.seek(171, 700).ok && fake->drive(4));
  status = session.status();
  CHECK(status.renderedProjectFrame == 704 && status.seekCount == seeks + 1);
  CHECK(session.pause(171).ok && fake->drive(1));
  CHECK(session.unload(171).ok);
  std::remove(wav.c_str());
}

struct SwapArmingLatch {
  std::mutex mutex;
  std::condition_variable condition;
  bool enabled{false};
  bool ready{false};
  bool release{false};
};

void blockSwapArming(void *opaque,
                     singz::NativePlaybackLifecycleEvent event) noexcept {
  if (event != singz::NativePlaybackLifecycleEvent::SwapArming)
    return;
  auto *latch = static_cast<SwapArmingLatch *>(opaque);
  std::unique_lock<std::mutex> lock(latch->mutex);
  if (!latch->enabled)
    return;
  latch->ready = true;
  latch->condition.notify_all();
  latch->condition.wait(lock, [&] { return latch->release; });
}

void waitUntilArming(SwapArmingLatch *latch) {
  std::unique_lock<std::mutex> lock(latch->mutex);
  latch->condition.wait(lock, [&] { return latch->ready; });
}

void releaseArming(SwapArmingLatch *latch) {
  std::lock_guard<std::mutex> lock(latch->mutex);
  latch->release = true;
  latch->condition.notify_all();
}

// The control thread stalls between reading the clock and publishing the
// request — a phone under load — and the song passes the frame the anchor
// was filled for. The seam then lands late: on the next block, unanchored,
// counted, and never with an anchor for a frame the song is not at.
void aSwapArmedTooLateLandsUnanchoredAndSaysSo() {
  const std::vector<float> ramp = swapRamp(4096);
  const std::string wav = writeWav("swap-late.wav", 1, ramp);
  SwapArmingLatch latch;
  singz::NativePlaybackTestHooks hooks{blockSwapArming, &latch};
  // Below the floor, as in the two tests above: the LATE landing is what this
  // asserts, and a measured prime crossing kSwapPrimeCostFloorNs widens the
  // budget enough to change the frame it lands on.
  hooks.timePitchPrimeNs = 1'000'000;
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(keyedLane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 130).ok);
  CHECK(session.openOutput(130).ok && session.start(130).ok);
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
  latch.enabled = true;
  singz::NativePlaybackResult armed;
  std::thread arming([&] {
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = 130;
    replacement.playbackRate = 0.75;
    replacement.preparedStartProjectFrame = 8;
    auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
    replacementLanes.push_back(keyedLane("song", wav));
    armed = session.prepare(std::move(replacement),
                            std::move(replacementLanes), 131);
  });
  waitUntilArming(&latch);
  // The landing was armed for stream frame 14 (8 + 3 × the fake's 2-frame
  // nominal buffer). Two blocks go by first.
  CHECK(fake->drive(8) && fake->drive(8));
  releaseArming(&latch);
  arming.join();
  CHECK(armed.ok);
  latch.enabled = false;
  CHECK(fake->drive(8));
  auto status = session.status();
  CHECK(status.transportGeneration == 131 && status.swapLandings == 1 &&
        status.swapLateLandings == 1 && status.timePitchAnchorOutcome == 42 &&
        status.timePitchAnchorsPublished == 0 &&
        status.timePitchAnchorMisses == 1 && status.continuousFrame == 32 &&
        status.renderedProjectFrame == 30 && status.adapterRenderFailures == 0);
  CHECK(session.unload(131).ok);
  std::remove(wav.c_str());
}

void audibleProjectionWaitsForLatencyHistory() {
  const std::string wav = writeWav(
      "audible-projection.wav", 1, std::vector<float>(50000, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  singz::NativePlaybackPrepareConfig request = config();
  request.playbackRate = 0.75;
  request.preparedStartProjectFrame = 19998;
  request.initialTransport.loop = singz::NativePlaybackInitialLoop{1000, 20000};
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 44).ok);
  auto status = session.status();
  CHECK(status.timePitchAnchorsPrepared == 4 &&
        status.timePitchAnchorsPublished == 0 &&
        status.timePitchAnchorMisses == 0 &&
        status.timePitchReplacementReady && status.timePitchLoopPriming);
  CHECK(session.openOutput(44).ok);
  fake->setPresentationLatency(7, 11, 13);
  CHECK(session.start(44).ok);
  const auto driveFrames = [&](uint64_t frames) {
    while (frames != 0) {
      const uint32_t block =
          static_cast<uint32_t>(std::min<uint64_t>(frames, 512));
      CHECK(fake->drive(block));
      frames -= block;
    }
  };

  CHECK(fake->drive(4));
  status = session.status();
  CHECK(status.loopCount == 1 && status.renderedProjectFrame >= 1000 &&
        status.renderedProjectFrame < 20000 &&
        status.timePitchAnchorsPublished == 1 &&
        status.timePitchAnchorMisses == 0 && status.timePitchLoopPriming &&
        status.totalPresentationLatencyFrames ==
            status.graphLatencyFrames + 31 &&
        status.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Unavailable);

  driveFrames(status.totalPresentationLatencyFrames);
  status = session.status();
  CHECK(status.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Current &&
        status.audibleProjectFrame >= 1000 &&
        status.audibleProjectFrame < 20000);

  const uint64_t explicitAnchorsPublished = status.timePitchAnchorsPublished;
  const int64_t explicitProjectFrame = status.renderedProjectFrame;
  const uint64_t explicitContinuousFrame = status.continuousFrame;
  CHECK(session.reanchorTransport(44).ok && fake->drive(1));
  status = session.status();
  CHECK(status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
        status.timePitchAnchorsPublished == explicitAnchorsPublished + 1 &&
        status.timePitchAnchorMisses == 0 &&
        status.renderedProjectFrame > explicitProjectFrame &&
        status.continuousFrame == explicitContinuousFrame + 1 &&
        status.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Unavailable);
  driveFrames(status.totalPresentationLatencyFrames);
  status = session.status();
  CHECK(status.audibleProjectionQuality ==
        singz::NativePlaybackAudibleProjectionQuality::Current);

  const uint64_t routeAnchorsPublished = status.timePitchAnchorsPublished;
  const uint64_t routeContinuousFrame = status.continuousFrame;
  CHECK(session.reanchorTransport(44).ok);
  fake->reanchorRouteAndStream();
  CHECK(fake->drive(1));
  status = session.status();
  CHECK(status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::
                RouteGenerationChanged &&
        status.timePitchAnchorsPublished == routeAnchorsPublished + 1 &&
        status.timePitchAnchorMisses == 0 &&
        status.continuousFrame == routeContinuousFrame + 1 &&
        status.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Unavailable);
  driveFrames(status.totalPresentationLatencyFrames);
  CHECK(session.status().audibleProjectionQuality ==
        singz::NativePlaybackAudibleProjectionQuality::Current);

  status = session.status();
  const uint64_t streamAnchorsPublished = status.timePitchAnchorsPublished;
  const uint64_t streamContinuousFrame = status.continuousFrame;
  CHECK(session.reanchorTransport(44).ok);
  fake->advanceStreamIdentityOnly();
  CHECK(fake->drive(1));
  status = session.status();
  CHECK(status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
        status.timePitchAnchorsPublished == streamAnchorsPublished + 1 &&
        status.timePitchAnchorMisses == 0 &&
        status.continuousFrame == streamContinuousFrame + 1);

  // Only the final positional command owns the coalesced one-shot boundary.
  // A trailing reanchor is primed at the newest queued seek, not at stale
  // telemetry from before either seek.
  uint64_t orderedPublished = status.timePitchAnchorsPublished;
  CHECK(session.seek(44, 1100).ok && session.seek(44, 1300).ok &&
        session.reanchorTransport(44).ok && fake->drive(2));
  status = session.status();
  CHECK(status.renderedProjectFrame == 1301 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
        status.timePitchAnchorsPublished == orderedPublished + 1 &&
        status.timePitchAnchorMisses == 0);

  // A seek after the reanchor is authoritative and publishes the prepared
  // seek engine even though the higher-priority clock reason is emitted.
  orderedPublished = status.timePitchAnchorsPublished;
  CHECK(session.reanchorTransport(44).ok && session.seek(44, 1500).ok &&
        fake->drive(2));
  status = session.status();
  CHECK(status.renderedProjectFrame == 1501 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
        status.timePitchAnchorsPublished == orderedPublished + 1 &&
        status.timePitchAnchorMisses == 0);

  // The same final-intent rule holds when a reanchor is between two seeks;
  // its unused generation-exact replacement is retired at the callback edge.
  orderedPublished = status.timePitchAnchorsPublished;
  CHECK(session.seek(44, 1600).ok && session.reanchorTransport(44).ok &&
        session.seek(44, 1700).ok && fake->drive(2));
  status = session.status();
  CHECK(status.renderedProjectFrame == 1701 &&
        status.lastTransportBoundary ==
            singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
        status.timePitchAnchorsPublished == orderedPublished + 1 &&
        status.timePitchAnchorMisses == 0);

  CHECK(session.seek(44, 19999).ok && fake->drive(2));
  status = session.status();
  CHECK(status.timePitchAnchorsPublished >= 2 &&
        status.timePitchAnchorMisses == 0 && status.cueEventsCompleted == 0);
  bool loopAnchorReady = status.timePitchReplacementReady;
  for (uint32_t attempt = 0; attempt < 200 && !loopAnchorReady; ++attempt) {
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
    loopAnchorReady = session.status().timePitchReplacementReady;
  }
  CHECK(loopAnchorReady && fake->drive(1));
  status = session.status();
  CHECK(status.loopCount >= 2 &&
        status.timePitchAnchorMisses == 0 &&
        status.audibleProjectionQuality ==
            singz::NativePlaybackAudibleProjectionQuality::Unavailable);
  CHECK(session.unload(44).ok);
  std::remove(wav.c_str());
}

/* A loop armed AHEAD of the playhead is not heard yet. The transport plays on
   into it and wraps only at its end, as legacy does, and the desktop arms one
   wherever the singer drags it. But the audible projection folded EVERY frame
   outside the loop into it, below the start as well as past the end, so the
   moment such a loop was armed the status put the ear in the loop's tail: a
   playhead 0.75 s before A read 0.75 s before B, and one 5 s before it read
   somewhere inside a loop the song had not reached. Measured on the Mac under
   native playback (a +2 transpose, 151 ms of presentation latency): the seek
   bar jumped from 63.44 s to 64.79 s 260-280 ms after [63.76, 65.26) was
   armed, on a matured status, in 4 of 4 tries, and to 69.29 s for a loop 5 s
   ahead; with no transpose (11 ms) the jump came 52 ms after the arm.

   No matured projection needs a fold. The anchor starts over at every wrap,
   as at every seek, landing and seam, and the projection matures only a
   latency later, so the frames between the ear and the render head are one
   unbroken run of the song. What sits below the loop's start is audio from
   before the loop. Four ways in: a live SetLoop ahead of the playhead; the
   render head crossing the loop's start a latency before the ear does (the
   head is INSIDE the loop there, so "fold only when the head is in the loop"
   would still have put the ear at B); a seam that lands with the loop on,
   which is how the desktop arms one; and a count-in into a loop, whose ear is
   in the pre-roll, not in the loop. */
void aLoopArmedAheadOfTheEarIsNotHeardYet() {
  using Quality = singz::NativePlaybackAudibleProjectionQuality;
  const std::string wav =
      writeWav("loop-ahead.wav", 1, std::vector<float>(50000, 0.1F));
  const auto driver = [](ManualOutputBackend *fake) {
    return [fake](uint64_t frames) {
      while (frames != 0) {
        const uint32_t block =
            static_cast<uint32_t>(std::min<uint64_t>(frames, 512));
        CHECK(fake->drive(block));
        frames -= block;
      }
    };
  };

  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    const auto driveFrames = driver(fake);
    singz::NativePlaybackPrepareConfig request = config();
    request.preparedStartProjectFrame = 1000;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", wav));
    CHECK(session.prepare(std::move(request), std::move(lanes), 91).ok);
    CHECK(session.openOutput(91).ok);
    fake->setPresentationLatency(7, 11, 13);
    CHECK(session.start(91).ok &&
          fake->drive(64, singz::AudioHostDiscontinuityStart));
    auto status = session.status();
    const auto latency = static_cast<int64_t>(status.presentationLatencyFrames);
    CHECK(latency == 31 && status.renderedProjectFrame == 1064 &&
          status.audibleProjectionQuality == Quality::Current &&
          status.audibleProjectFrame == 1064 - latency);

    // Armed ahead of the playhead: the ear plays on toward it. Folded, this
    // read 2097, the loop's tail.
    CHECK(session.setLoop(91, 2000, 3000).ok && fake->drive(64));
    status = session.status();
    CHECK(status.loopEnabled && status.loopStartFrame == 2000 &&
          status.loopEndFrame == 3000 && status.loopCount == 0 &&
          status.renderedProjectFrame == 1128 &&
          status.audibleProjectionQuality == Quality::Current &&
          status.audibleProjectFrame == 1128 - latency);

    // The render head is inside the loop, the ear still a latency short of
    // it. Folded, this read 2989: the bar at B while the song reached A.
    driveFrames(2020 - 1128);
    status = session.status();
    CHECK(status.renderedProjectFrame == 2020 && status.loopCount == 0 &&
          status.audibleProjectionQuality == Quality::Current &&
          status.audibleProjectFrame == 2020 - latency);

    // Through the loop's end: the wrap starts the projection over, and a
    // latency later the ear is at A, with nothing to fold.
    driveFrames(1000);
    status = session.status();
    CHECK(status.loopCount == 1 && status.renderedProjectFrame == 2020 &&
          status.audibleProjectionQuality == Quality::Unavailable);
    driveFrames(latency - 20);
    status = session.status();
    CHECK(status.loopCount == 1 &&
          status.renderedProjectFrame == 2000 + latency &&
          status.audibleProjectionQuality == Quality::Current &&
          status.audibleProjectFrame == 2000);
    CHECK(session.unload(91).ok);
  }

  {
    // The desktop's way in: the loop arrives on a seam's replacement, which
    // lands with the loop on and the playhead where the old graph left it.
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    const auto driveFrames = driver(fake);
    singz::NativePlaybackPrepareConfig original = config();
    original.preparedStartProjectFrame = 1000;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(original), std::move(lanes), 92).ok);
    CHECK(session.openOutput(92).ok);
    fake->setPresentationLatency(7, 11, 13);
    CHECK(session.start(92).ok &&
          fake->drive(64, singz::AudioHostDiscontinuityStart));
    auto status = session.status();
    const auto latency = static_cast<int64_t>(status.presentationLatencyFrames);
    CHECK(status.renderedProjectFrame == 1064 &&
          status.audibleProjectionQuality == Quality::Current);
    singz::NativePlaybackPrepareConfig replacement = config();
    replacement.swapFromGeneration = 92;
    replacement.preparedStartProjectFrame = 1064;
    replacement.initialTransport.loop =
        singz::NativePlaybackInitialLoop{2000, 3000};
    auto replacementLanes = std::vector<singz::NativePlaybackLaneSource>{};
    replacementLanes.push_back(keyedLane("song", wav));
    CHECK(session.prepare(std::move(replacement), std::move(replacementLanes),
                          93)
              .ok);
    CHECK(fake->drive(8));
    status = session.status();
    CHECK(status.transportGeneration == 93 && status.swapLandings == 1 &&
          status.loopEnabled && status.loopStartFrame == 2000 &&
          status.loopEndFrame == 3000 && status.renderedProjectFrame == 1072 &&
          status.audibleProjectionQuality == Quality::Unavailable);
    // Folded, this read 2105.
    driveFrames(64);
    status = session.status();
    CHECK(status.renderedProjectFrame == 1136 && status.loopCount == 0 &&
          status.audibleProjectionQuality == Quality::Current &&
          status.audibleProjectFrame == 1136 - latency);
    CHECK(session.unload(93).ok);
  }
  std::remove(wav.c_str());

  {
    // Counting in to a loop's start: the ear is in the pre-roll, a negative
    // frame, and stays there until the count-in is heard out.
    constexpr int64_t landing = 19200; // 0.4 s: one two-beat bar of pre-roll
    const std::string song =
        writeWav("loop-count-in.wav", 1, std::vector<float>(40000, 0.1F));
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    singz::NativePlaybackPrepareConfig request = config();
    request.cuePlan = cueRequest(true, 1, 0.0);
    request.cuePlan->entrySeconds = 0.0;
    request.cuePlan->countInAnchorSeconds = 0.4;
    request.initialTransport.loop =
        singz::NativePlaybackInitialLoop{landing, landing + 4800};
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", song));
    CHECK(session.prepare(std::move(request), std::move(lanes), 94).ok);
    CHECK(session.openOutput(94).ok);
    fake->setPresentationLatency(7, 11, 13);
    CHECK(session.start(94).ok &&
          fake->drive(512, singz::AudioHostDiscontinuityStart));
    const auto status = session.status();
    const auto latency = static_cast<int64_t>(status.presentationLatencyFrames);
    // Folded, this read 19681: inside the loop, a count-in early.
    CHECK(status.transportState ==
              singz::NativePlaybackTransportState::PreRoll &&
          status.loopEnabled && status.loopStartFrame == landing &&
          status.renderedProjectFrame == 512 - landing &&
          status.audibleProjectionQuality == Quality::Current &&
          status.audibleProjectFrame == 512 - landing - latency);
    CHECK(session.unload(94).ok);
    std::remove(song.c_str());
  }
}

/* The host raises boundaries nobody asked for, and a time/pitch graph has to
   survive all of them. There is exactly ONE reanchor slot per open — the
   protocol admits a single pending plan, and nextSlice spends it on the first
   boundary it emits — so any rule that demands an anchor per boundary wedges
   the generation at its second one. That shipped: the refusal asked "is a
   boundary pending", every stream start raises the host's ClockReanchored
   when its output host time becomes valid, and so every transpose or tempo
   change killed native playback on every device.

   None of these boundaries moves the source. The Stretch state is a function
   of source-signal history alone, so rendering must simply continue, however
   many arrive and without an anchor being consumed. A seek in the middle is
   the control: that one does move the source, and it still anchors.

   Mutation-checked: restore the old "is a boundary pending" term and this
   test dies on the FIRST host boundary, with drive() returning false.

   The other half of the guard — a source move arriving with no anchor
   prepared must still refuse — is reached from the session API after all,
   and it is terminal: one refused callback ends the session. It was reached
   on an iPhone 13 (2026-09-05) by two seeks 54 ms apart, when the second
   seek's prime retired the first's replacement out of the shared mailbox
   before the first command drained. Each Seek command carries its own plan
   now (twoSeeksRacedAgainstTheCallbackNeverWedge, and the processor-level
   perCommandSeekPlans), so priming failure — refused at the command — is
   again the only way the arm can fail. */
void heldSongCapacitySurvivesSmallerGraphRequest() {
#if defined(__APPLE__)
  auto physical=std::make_unique<ManualOutputBackend>();auto* fake=physical.get();
  fake->actualMaximumFrames=4096;fake->actualNominalBufferFrames=512;
  auto& service=singz::sharedAudioService();
  CHECK(service.configureProvider(std::make_unique<ManualOutputBackend>(),"held-test-setup").ok);
  CHECK(service.configureProvider(std::move(physical),"coreaudio").ok);
  const auto path=writeWav("held-song-capacity.wav",1,std::vector<float>(20000,.1f));
  auto host=service.playbackBackend(std::make_unique<ManualOutputBackend>(),"coreaudio");
  singz::NativePlaybackSession session(std::move(host));
  auto request=config();request.maximumFrames=4096;request.requestedBufferFrames=512;
  std::vector<singz::NativePlaybackLaneSource> lanes;lanes.push_back(lane("song",path));
  const auto first=session.prepare(request,std::move(lanes),701);
  if(!first.ok)std::fprintf(stderr,"held initial prepare: %s\n",first.message.c_str());
  CHECK(first.ok);
  const auto firstOpen=session.openOutput(701);
  if(!firstOpen.ok)std::fprintf(stderr,"held initial open: %s\n",firstOpen.message.c_str());
  CHECK(firstOpen.ok);CHECK(session.start(701).ok);
  fake->setPresentationLatency(0,512,0);
  service.setVoiceMonitorRenderer([](void*,const singz::AudioHostRenderBlock&) noexcept { return true; },nullptr);
  CHECK(service.status().latency.bufferFrames==512);
  const auto opens=fake->opens,stops=fake->stops;
  CHECK(session.unload(701).ok);request.maximumFrames=2048;
  lanes.clear();lanes.push_back(lane("song",path));
  const auto prepared=session.prepare(request,std::move(lanes),702);
  CHECK(prepared.ok && prepared.format.maximumFrames==4096);
  CHECK(session.openOutput(702).ok && session.start(702).ok && fake->drive(32));
  CHECK(fake->opens==opens && fake->stops==stops && service.status().latency.bufferFrames==512);
  CHECK(session.status().renderedProjectFrame==32 && session.status().adapterRenderFailures==0);
  CHECK(session.unload(702).ok);CHECK(service.setPlaybackOutputCurrent(false));
  service.clearVoiceMonitorRenderer();service.shutdown();std::remove(path.c_str());
#endif
}
void callbackPeriodChangesKeepTheSourceContinuous() {
  std::vector<float> pcm(100000);
  for(size_t i=0;i<pcm.size();++i)pcm[i]=.1f+static_cast<float>(i%997)*.0003f;
  const auto path=writeWav("changing-callback-period.wav",1,pcm);
  auto backend=std::make_unique<ManualOutputBackend>();auto* fake=backend.get();
  singz::NativePlaybackSession session(std::move(backend));auto request=config();
  std::vector<singz::NativePlaybackLaneSource> lanes;lanes.push_back(lane("song",path));
  CHECK(session.prepare(std::move(request),std::move(lanes),301).ok);
  CHECK(session.openOutput(301).ok && session.start(301).ok);
  CHECK(fake->drive(512));const auto baseline=session.status();uint64_t delivered=512;
  fake->captureOutput=true;
  for(unsigned cycle=0;cycle<50;++cycle) {
    for(const uint32_t frames:{32u,32u,32u,32u,512u}) {
      fake->setPresentationLatency(0,frames,0);
      CHECK(fake->drive(frames));delivered+=frames;
      const auto now=session.status();
      CHECK(now.generation==301 && now.renderedProjectFrame==static_cast<int64_t>(delivered));
      CHECK(now.continuousFrame==delivered && now.host.discontinuities==baseline.host.discontinuities);
      CHECK(now.transportDiscontinuities==baseline.transportDiscontinuities && now.adapterRenderFailures==0);
    }
  }
  fake->captureOutput=false;
  for(size_t i=0;i<fake->outputTrace.size();++i)CHECK(near(fake->outputTrace[i],pcm16(pcm[i+512])));
  std::printf("period seam: 50 cycles, delivered=%llu project=%lld hostDiscDelta=0 transportDiscDelta=0\n",
    static_cast<unsigned long long>(delivered),static_cast<long long>(session.status().renderedProjectFrame));
  CHECK(session.unload(301).ok);std::remove(path.c_str());
}
void aStaleReanchorNeverRewindsTheSource() {
  const auto path=writeWav("stale-reanchor.wav",1,std::vector<float>(50000,.1f));
  auto backend=std::make_unique<ManualOutputBackend>();auto* fake=backend.get();
  singz::NativePlaybackTestHooks hooks{};hooks.context=fake;
  hooks.afterReanchorPrime=[](void* context) noexcept {
    auto* output=static_cast<ManualOutputBackend*>(context);
    for(int i=0;i<3;++i)CHECK(output->drive(512));
  };
  singz::NativePlaybackSession session(std::move(backend),&hooks);auto request=config();
  request.playbackRate=.75;request.transposeSemitones=2;
  std::vector<singz::NativePlaybackLaneSource> lanes;lanes.push_back(lane("song",path));
  CHECK(session.prepare(std::move(request),std::move(lanes),302).ok);
  CHECK(session.openOutput(302).ok && session.start(302).ok && fake->drive(512));
  CHECK(fake->drive(32,singz::AudioHostDiscontinuitySequenceGap));
  const auto before=session.status();CHECK(before.renderedProjectFrame==408);
  CHECK(session.reanchorTransport(302).ok); // three512 callbacks while priming
  const auto primed=session.status();CHECK(primed.renderedProjectFrame==1560);
  CHECK(fake->drive(32));const auto after=session.status();
  std::printf("reanchor seam: before=%lld duringPrime=%lld after=%lld expected1584; tdisc=%llu->%llu; old after432 lost1152 project frames (32ms output at rate0.75)\n",
    static_cast<long long>(before.renderedProjectFrame),static_cast<long long>(primed.renderedProjectFrame),
    static_cast<long long>(after.renderedProjectFrame),static_cast<unsigned long long>(before.transportDiscontinuities),
    static_cast<unsigned long long>(after.transportDiscontinuities));
  std::fflush(stdout);
  CHECK(after.renderedProjectFrame==1584 && after.continuousFrame==2112);
  CHECK(after.transportDiscontinuities==before.transportDiscontinuities && after.adapterRenderFailures==0);
  // A stationary recovery still consumes its exact plan; pause/resume and seek
  // remain source commands, and are covered through their normal API below.
  hooks.afterReanchorPrime=nullptr;
  CHECK(session.reanchorTransport(302).ok && fake->drive(32));
  CHECK(session.status().transportDiscontinuities==after.transportDiscontinuities+1);
  CHECK(session.pause(302).ok && fake->drive(32));const auto paused=session.status().renderedProjectFrame;
  CHECK(fake->drive(32) && session.status().renderedProjectFrame==paused);
  CHECK(session.resume(302).ok && fake->drive(32) && session.status().renderedProjectFrame==paused+24);
  CHECK(session.seek(302,400).ok && fake->drive(32) && session.status().renderedProjectFrame==424);
  CHECK(session.unload(302).ok);std::remove(path.c_str());
}
void hostBoundariesWithoutSourceMovementKeepRendering() {
  const std::string wav = writeWav("host-boundary-no-source-move.wav", 1,
                                   std::vector<float>(50000, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  singz::NativePlaybackPrepareConfig request = config();
  // Off-identity rate is what materializes the Stretch stage at all; at 1.0
  // there is no processor and this whole guard is unreachable.
  request.playbackRate = 0.75;
  request.transposeSemitones = 2.0;
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 61).ok);
  CHECK(session.openOutput(61).ok);
  CHECK(session.start(61).ok);
  CHECK(fake->drive(64));
  auto status = session.status();
  CHECK(status.renderedProjectFrame > 0 && status.adapterRenderFailures == 0 &&
        status.timePitchAnchorMisses == 0);

  // Every host boundary in turn, none of them preceded by a reanchor command,
  // and the sequence repeated so a one-anchor-per-open rule cannot pass by
  // spending its single anchor on the first one.
  const uint64_t anchorsAfterStart = status.timePitchAnchorsPublished;
  const uint64_t misses = status.timePitchAnchorMisses;
  const uint64_t discontinuities = status.transportDiscontinuities;
  for (uint32_t round = 0; round < 3; ++round) {
    const int64_t before = status.renderedProjectFrame;
    CHECK(fake->drive(64, singz::AudioHostDiscontinuityClockReanchored));
    status = session.status();
    CHECK(status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
          status.renderedProjectFrame > before &&
          status.adapterRenderFailures == 0 &&
          status.graphStatusDetail != 202);

    fake->reanchorRouteAndStream();
    CHECK(fake->drive(64));
    status = session.status();
    CHECK(status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::
                  RouteGenerationChanged &&
          status.adapterRenderFailures == 0 &&
          status.graphStatusDetail != 202);

    fake->advanceStreamIdentityOnly();
    CHECK(fake->drive(64));
    status = session.status();
    CHECK(status.lastTransportBoundary ==
              singz::NativePlaybackTransportBoundaryReason::ClockReanchored &&
          status.adapterRenderFailures == 0 &&
          status.graphStatusDetail != 202);

    CHECK(fake->drive(64, singz::AudioHostDiscontinuityXRun));
    status = session.status();
    CHECK(status.adapterRenderFailures == 0 && status.graphStatusDetail != 202);
  }
  /* Twelve boundaries, and not one anchor spent on them: they had nothing to
     anchor. A published count that moved here would mean the graph is
     re-anchoring on facts about the timestamp domain.

     Each one is a MISS, and that is the designed reading rather than a
     complaint. The boundary still has to propagate — other stages reset on a
     route change and must keep doing so — and the Stretch's own reset with no
     ready slot deliberately keeps the last valid processor and counts one
     (signalsmith_time_pitch.cpp, the reset path). So on a graph with a
     time/pitch stage, timePitchAnchorMisses tracks host boundaries and is NOT
     a health signal; renderedProjectFrame advancing and adapterRenderFailures
     staying at zero are. Nothing in the product gates on it — the desktop
     monitor and the addon bridge only report it. */
  CHECK(status.timePitchAnchorsPublished == anchorsAfterStart &&
        status.timePitchAnchorMisses == misses + 12 &&
        status.transportDiscontinuities == discontinuities + 12);

  // The control. A seek does move the source, so it anchors, and rendering
  // continues from the new position rather than refusing.
  const uint64_t anchorsBeforeSeek = status.timePitchAnchorsPublished;
  const uint64_t missesBeforeSeek = status.timePitchAnchorMisses;
  CHECK(session.seek(61, 20000).ok);
  CHECK(fake->drive(64));
  status = session.status();
  CHECK(status.renderedProjectFrame >= 20000 &&
        status.timePitchAnchorsPublished == anchorsBeforeSeek + 1 &&
        status.timePitchAnchorMisses == missesBeforeSeek &&
        status.adapterRenderFailures == 0 && status.graphStatusDetail != 202);

  // And a host boundary immediately after that seek is still free.
  CHECK(fake->drive(64, singz::AudioHostDiscontinuityClockReanchored));
  status = session.status();
  CHECK(status.adapterRenderFailures == 0 && status.graphStatusDetail != 202 &&
        status.timePitchAnchorsPublished == anchorsBeforeSeek + 1);

  CHECK(session.unload(61).ok);
  std::remove(wav.c_str());
}

void telemetryCollisionPublishesCoherentGeneration() {
  const std::string wav =
      writeWav("telemetry-collision.wav", 1, std::vector<float>(64, 0.1F));
  bool collide = true;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &collide;
  hooks.forceTransportTelemetryCollision = forceTransportTelemetryCollision;
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);

  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 51).ok);
  auto status = session.status();
  CHECK(status.transportGeneration == 51 &&
        status.transportTelemetryQuality ==
            singz::NativePlaybackTransportTelemetryQuality::Initial &&
        status.transportState == singz::NativePlaybackTransportState::Stopped &&
        status.renderedProjectFrame == 0);

  collide = false;
  status = session.status();
  CHECK(status.transportGeneration == 51 &&
        status.transportTelemetryQuality ==
            singz::NativePlaybackTransportTelemetryQuality::Current);
  CHECK(session.openOutput(51).ok && session.start(51).ok &&
        fake->drive(5, singz::AudioHostDiscontinuityStart));
  status = session.status();
  CHECK(status.renderedProjectFrame == 5 && status.transportGeneration == 51 &&
        status.transportTelemetryQuality ==
            singz::NativePlaybackTransportTelemetryQuality::Current);
  CHECK(fake->drive(3));
  collide = true;
  status = session.status();
  CHECK(status.renderedProjectFrame == 5 && status.transportGeneration == 51 &&
        status.transportTelemetryQuality ==
            singz::NativePlaybackTransportTelemetryQuality::LastGood);
  collide = false;
  status = session.status();
  CHECK(status.renderedProjectFrame == 8 && status.transportGeneration == 51 &&
        status.transportTelemetryQuality ==
            singz::NativePlaybackTransportTelemetryQuality::Current);
  CHECK(session.unload(51).ok);

  // A reader cache from the retired generation is never reused for its
  // successor. Collision before generation 52's first sample yields that
  // generation's explicit initial snapshot instead.
  auto successorLanes = std::vector<singz::NativePlaybackLaneSource>{};
  successorLanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(successorLanes), 52).ok);
  collide = true;
  status = session.status();
  CHECK(status.transportGeneration == 52 &&
        status.transportTelemetryQuality ==
            singz::NativePlaybackTransportTelemetryQuality::Initial &&
        status.renderedProjectFrame == 0 &&
        status.transportState == singz::NativePlaybackTransportState::Stopped);
  CHECK(session.unload(52).ok);
  std::remove(wav.c_str());
}

void preparedStartOverridePreservesRebuildPosition() {
  constexpr int64_t kPreRoll = 19200;
  constexpr int64_t kFinalDuration = 20800;
  constexpr int64_t kUnequalFinalDuration = 30800;
  const std::string wav = writeWav("prepared-start-override.wav", 1,
                                   std::vector<float>(40000, 0.1F));
  const std::string longerWav = writeWav("prepared-start-override-longer.wav",
                                         1, std::vector<float>(50000, 0.2F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));

  const auto prepareAt = [&](uint64_t generation,
                             std::optional<int64_t> position,
                             bool unequalLanes = false) {
    singz::NativePlaybackPrepareConfig request = config();
    request.cuePlan = cueRequest(false, 1, 0.5);
    request.preparedStartProjectFrame = position;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", wav));
    if (unequalLanes)
      lanes.push_back(lane("longer", longerWav));
    return session.prepare(std::move(request), std::move(lanes), generation);
  };

  CHECK(prepareAt(61, -9600).ok);
  auto status = session.status();
  CHECK(status.preRollFrames == kPreRoll &&
        status.preparedStartProjectFrame == -9600 &&
        status.renderedProjectFrame == -9600 &&
        status.remainingPreRollFrames == 9600 &&
        status.cueEventsCompleted == 1 && status.nextCueEventIndex == 1);
  CHECK(session.openOutput(61).ok && session.start(61).ok &&
        fake->drive(100, singz::AudioHostDiscontinuityStart));
  status = session.status();
  CHECK(status.renderedProjectFrame == -9500 &&
        status.remainingPreRollFrames == 9500 && status.seekCount == 0);
  CHECK(session.unload(61).ok);

  CHECK(prepareAt(62, 100).ok);
  status = session.status();
  CHECK(status.preparedStartProjectFrame == 100 &&
        status.renderedProjectFrame == 100 &&
        status.remainingPreRollFrames == 0 &&
        status.cueEventsCompleted == status.nextCueEventIndex);
  CHECK(session.openOutput(62).ok && session.start(62).ok && fake->drive(1));
  status = session.status();
  CHECK(status.renderedProjectFrame == 101 && status.seekCount == 0);
  CHECK(session.unload(62).ok);

  CHECK(prepareAt(63, std::nullopt).ok);
  status = session.status();
  CHECK(status.preparedStartProjectFrame == -kPreRoll &&
        status.renderedProjectFrame == -kPreRoll &&
        status.remainingPreRollFrames == static_cast<uint64_t>(kPreRoll));
  CHECK(session.unload(63).ok);

  // Cue preparation trims the entry offset from the raw source extent. The
  // final published duration is the rebuild bound, even though PCM continues
  // after that project frame.
  CHECK(prepareAt(64, kFinalDuration).ok);
  status = session.status();
  CHECK(status.durationFrames == static_cast<uint64_t>(kFinalDuration) &&
        status.preparedStartProjectFrame == kFinalDuration &&
        status.renderedProjectFrame == kFinalDuration);
  CHECK(session.unload(64).ok);
  CHECK(prepareAt(65, kFinalDuration + 1).error ==
        singz::NativePlaybackError::InvalidConfiguration);
  CHECK(session.unload(65).ok);

  CHECK(prepareAt(66, kUnequalFinalDuration, true).ok);
  status = session.status();
  CHECK(status.durationFrames == static_cast<uint64_t>(kUnequalFinalDuration) &&
        status.lanes.size() == 2 && status.lanes[0].totalFrames == 40000 &&
        status.lanes[1].totalFrames == 50000 &&
        status.preparedStartProjectFrame == kUnequalFinalDuration);
  CHECK(session.unload(66).ok);
  CHECK(prepareAt(67, kUnequalFinalDuration + 1, true).error ==
        singz::NativePlaybackError::InvalidConfiguration);
  CHECK(session.unload(67).ok);

  CHECK(prepareAt(68, -kPreRoll - 1).error ==
        singz::NativePlaybackError::InvalidConfiguration);
  CHECK(session.unload(68).ok);
  std::remove(wav.c_str());
  std::remove(longerWav.c_str());
}

void resumeTicketAcknowledgesRegionFinishInTheSameCallback() {
  const std::string wav=writeWav("resume-ticket-region.wav",1,std::vector<float>(256,0.2F));
  auto backend=std::make_unique<ManualOutputBackend>();auto* fake=backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto request=config();request.initialTransport.startPaused=true;
  request.initialTransport.region=singz::NativePlaybackInitialLoop{0,1};
  std::vector<singz::NativePlaybackLaneSource> lanes;lanes.push_back(lane("song",wav));
  CHECK(session.prepare(std::move(request),std::move(lanes),85).ok);
  CHECK(session.openOutput(85).ok && session.start(85).ok && fake->drive(4));
  const auto paused=session.status();
  CHECK(paused.transportGeneration==85 && paused.transportState==singz::NativePlaybackTransportState::Paused);
  CHECK(paused.transportCommandsQueued==paused.transportCommandsApplied);
  CHECK(session.resume(85).ok);
  const auto queued=session.status();
  CHECK(queued.transportGeneration==85 && queued.transportCommandsQueued!=queued.transportCommandsApplied);
  CHECK(fake->drive(8));
  const auto completed=session.status();
  // Resume and the one-frame non-loop region both finish inside this block.
  // State alone is still Paused; only the ticket proves this Resume ran.
  CHECK(completed.transportGeneration==85 && completed.transportState==singz::NativePlaybackTransportState::Paused);
  CHECK(completed.renderedProjectFrame==1);
  CHECK(completed.transportCommandsApplied==queued.transportCommandsQueued);
  CHECK(session.unload(85).ok);std::remove(wav.c_str());
}

void nonLoopRegionsStopOnTheActualSampleBoundary() {
  const std::string wav = writeWav("nonloop-region.wav", 1, std::vector<float>(256, 0.2F));
  auto backend = std::make_unique<ManualOutputBackend>();
  auto* fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto request = config();
  request.initialTransport.region = singz::NativePlaybackInitialLoop{8, 20};
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};lanes.push_back(lane("song", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 81).ok);
  CHECK(session.openOutput(81).ok && session.start(81).ok);
  fake->captureOutput = true;
  CHECK(fake->drive(32, singz::AudioHostDiscontinuityStart));
  fake->captureOutput = false;
  CHECK(fake->outputTrace.size() == 32);
  // Source's startOffset < end rule includes playback BEFORE selection start.
  for (size_t frame=0;frame<32;++frame) CHECK(near(fake->outputTrace[frame], frame<20 ? pcm16(.2F) : 0.F));
  auto status = session.status();
  CHECK(status.regionEnabled && status.regionStartFrame==8 && status.regionEndFrame==20 && !status.regionStopArmed && !status.loopEnabled);
  CHECK(status.transportState==singz::NativePlaybackTransportState::Paused && status.renderedProjectFrame==20);
  CHECK(fake->drive(8));CHECK(session.status().renderedProjectFrame==20);
  // Direct resume at end is disarmed, unlike the UI Play action which seeks
  // selection start first. Resizing uses this actual last Play/Seek origin.
  CHECK(session.resume(81).ok && fake->drive(4));
  CHECK(session.status().renderedProjectFrame==24 && !session.status().regionStopArmed);
  CHECK(session.setRegion(81,8,22,false).ok && fake->drive(4));
  CHECK(session.status().transportState==singz::NativePlaybackTransportState::Paused && session.status().renderedProjectFrame==22);
  CHECK(session.clearRegion(81).ok && fake->drive(1));
  CHECK(!session.status().regionEnabled && session.status().transportState==singz::NativePlaybackTransportState::Paused);
  const auto resumedAfterClear=session.resume(81);
  if(!resumedAfterClear.ok)std::fprintf(stderr,"Resume after cleared stopped region: %s\n",resumedAfterClear.message.c_str());
  CHECK(resumedAfterClear.ok);
  CHECK(fake->drive(4));CHECK(session.status().renderedProjectFrame==26);
  CHECK(!session.setRegion(80,1,2,false).ok && !session.setRegion(81,-1,2,false).ok && !session.setRegion(81,2,2,false).ok && !session.setRegion(81,2,257,false).ok);
  // Compatible old aliases remain real loops and clear the entire region.
  CHECK(session.setLoop(81,8,16).ok && fake->drive(3));
  CHECK(session.status().regionEnabled && session.status().loopEnabled && session.status().renderedProjectFrame==13);
  CHECK(session.clearLoop(81).ok && fake->drive(1));CHECK(!session.status().regionEnabled && !session.status().loopEnabled);
  CHECK(session.unload(81).ok);
  // An initial start after end must not be dragged back by a later region
  // whose end is still before that start. Growing past the old start arms it.
  request = config();request.preparedStartProjectFrame=40;
  request.initialTransport.region=singz::NativePlaybackInitialLoop{8,20};
  lanes.clear();lanes.push_back(lane("song",wav));
  CHECK(session.prepare(std::move(request),std::move(lanes),82).ok && session.openOutput(82).ok && session.start(82).ok);
  CHECK(fake->drive(8,singz::AudioHostDiscontinuityStart));
  CHECK(session.setRegion(82,8,32,false).ok && fake->drive(4));
  CHECK(session.status().renderedProjectFrame==52 && session.status().transportState==singz::NativePlaybackTransportState::Playing);
  CHECK(session.setRegion(82,8,45,false).ok && fake->drive(4));
  CHECK(session.status().renderedProjectFrame==45 && session.status().transportState==singz::NativePlaybackTransportState::Paused);
  CHECK(session.unload(82).ok);std::remove(wav.c_str());
}

void nonLoopRegionSurvivesRateSwapAndRetainedRestore() {
  const std::string wav=writeWav("region-rate-restore.wav",1,std::vector<float>(96000,.1F));
  auto backend=std::make_unique<ManualOutputBackend>();auto* fake=backend.get();
  singz::NativePlaybackTestHooks hooks{};hooks.timePitchPrimeNs=1'000'000;
  singz::NativePlaybackSession session(std::move(backend),&hooks);
  auto request=config();request.initialTransport.region=singz::NativePlaybackInitialLoop{100,80000};
  auto lanes=std::vector<singz::NativePlaybackLaneSource>{};lanes.push_back(keyedLane("song",wav));
  CHECK(session.prepare(std::move(request),std::move(lanes),83).ok && session.openOutput(83).ok && session.start(83).ok);
  CHECK(fake->drive(512,singz::AudioHostDiscontinuityStart));
  auto replacement=config();replacement.swapFromGeneration=83;replacement.playbackRate=1.5;replacement.preparedStartProjectFrame=512;
  replacement.initialTransport.region=singz::NativePlaybackInitialLoop{100,80000};
  lanes.clear();lanes.push_back(keyedLane("song",wav));
  CHECK(session.prepare(std::move(replacement),std::move(lanes),84).ok);
  for(unsigned block=0;block<128 && session.status().transportGeneration!=84;++block) CHECK(fake->drive(512));
  auto status=session.status();CHECK(status.transportGeneration==84 && status.regionEnabled && !status.loopEnabled && status.regionStopArmed && status.adapterRenderFailures==0);
  // The seam preserves original startOffset=0, not its current playhead.
  const int64_t end=status.renderedProjectFrame-5;CHECK(end>100);
  CHECK(session.setRegion(84,100,end,false).ok && fake->drive(8));
  status=session.status();CHECK(status.renderedProjectFrame==end && status.transportState==singz::NativePlaybackTransportState::Paused);
  const auto retired=session.unloadWithCleanup(84,singz::NativePlaybackLaneRetention::Park);CHECK(retired.playback.ok);
  request=config();request.playbackRate=1.5;request.preparedStartProjectFrame=end-1;request.initialTransport.startPaused=true;
  request.initialTransport.region=singz::NativePlaybackInitialLoop{100,end};request.initialTransport.regionStopArmed=true;
  lanes.clear();lanes.push_back(keyedLane("song",wav));
  CHECK(session.prepare(std::move(request),std::move(lanes),85).ok && session.openOutput(85).ok && session.start(85).ok);
  CHECK(fake->drive(8,singz::AudioHostDiscontinuityStart));status=session.status();
  CHECK(status.regionEnabled && status.regionEndFrame==end && !status.loopEnabled && status.renderedProjectFrame==end-1 && status.transportState==singz::NativePlaybackTransportState::Paused);
  CHECK(session.resume(85).ok && fake->drive(8));status=session.status();
  CHECK(status.renderedProjectFrame==end && status.transportState==singz::NativePlaybackTransportState::Paused && status.adapterRenderFailures==0);
  CHECK(fake->drive(16));CHECK(session.status().renderedProjectFrame==end);
  CHECK(session.resume(85).ok && fake->drive(8));status=session.status();
  CHECK(status.transportState==singz::NativePlaybackTransportState::Playing && status.renderedProjectFrame==end+12 && status.adapterRenderFailures==0);
  CHECK(session.unload(85).ok);std::remove(wav.c_str());
}

void preparedInitialTransportIsAtomicAtFirstCallback() {
  std::vector<float> ramp(64);
  for (size_t frame = 0; frame < ramp.size(); ++frame)
    ramp[frame] = static_cast<float>(frame + 1) / 100.0F;
  const std::string wav =
      writeWav("prepared-initial-transport.wav", 1, ramp);
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));

  const auto prepare = [&](uint64_t generation, int64_t start, bool paused,
                           int64_t loopStart, int64_t loopEnd) {
    singz::NativePlaybackPrepareConfig request = config();
    request.preparedStartProjectFrame = start;
    request.initialTransport.startPaused = paused;
    request.initialTransport.loop =
        singz::NativePlaybackInitialLoop{loopStart, loopEnd};
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("song", wav));
    return session.prepare(std::move(request), std::move(lanes), generation);
  };

  // A paused replacement graph starts its provider so ownership is real, but
  // the very first callback observes pause + loop + exact project position.
  // It cannot emit or advance a transient block while JS restores commands.
  CHECK(prepare(71, 10, true, 8, 16).ok);
  CHECK(session.openOutput(71).ok && session.start(71).ok);
  fake->captureOutput = true;
  fake->outputTrace.clear();
  CHECK(fake->drive(8, singz::AudioHostDiscontinuityStart));
  fake->captureOutput = false;
  CHECK(fake->outputTrace.size() == 8);
  for (const float sample : fake->outputTrace)
    CHECK(sample == 0.0F);
  auto status = session.status();
  CHECK(status.transportState == singz::NativePlaybackTransportState::Paused &&
        status.renderedProjectFrame == 10 && status.loopEnabled &&
        status.loopStartFrame == 8 && status.loopEndFrame == 16 &&
        status.lanes.size() == 1 && status.lanes[0].cursorFrames == 0);
  CHECK(session.unload(71).ok);

  // Playing replacement starts two frames before loop B. The loop is part of
  // the Start command, so the same first hardware callback wraps to A instead
  // of leaking frames 16+ before a later control message arrives.
  CHECK(prepare(72, 14, false, 8, 16).ok);
  CHECK(session.openOutput(72).ok && session.start(72).ok);
  fake->captureOutput = true;
  fake->outputTrace.clear();
  CHECK(fake->drive(6, singz::AudioHostDiscontinuityStart));
  fake->captureOutput = false;
  const std::array<size_t, 6> expectedFrames{14, 15, 8, 9, 10, 11};
  CHECK(fake->outputTrace.size() == expectedFrames.size());
  for (size_t index = 0; index < expectedFrames.size(); ++index)
    CHECK(near(fake->outputTrace[index],
               pcm16(ramp[expectedFrames[index]])));
  status = session.status();
  CHECK(status.transportState ==
            singz::NativePlaybackTransportState::Playing &&
        status.renderedProjectFrame == 12 && status.loopEnabled &&
        status.loopStartFrame == 8 && status.loopEndFrame == 16 &&
        status.loopCount == 1);
  CHECK(session.unload(72).ok);

  // Restored loop state is also the control-domain truth before callback one.
  // Clearing it between Start and that callback must not no-op.
  CHECK(prepare(73, 14, false, 8, 16).ok);
  CHECK(session.openOutput(73).ok && session.start(73).ok &&
        session.clearLoop(73).ok);
  fake->captureOutput = true;
  fake->outputTrace.clear();
  CHECK(fake->drive(6, singz::AudioHostDiscontinuityStart));
  fake->captureOutput = false;
  CHECK(fake->outputTrace.size() == 6);
  for (size_t index = 0; index < 6; ++index)
    CHECK(near(fake->outputTrace[index], pcm16(ramp[14 + index])));
  status = session.status();
  CHECK(!status.loopEnabled && status.renderedProjectFrame == 20 &&
        status.loopCount == 0);
  CHECK(session.unload(73).ok);

  // A seek queued against the same restored loop resolves modulo that loop,
  // even though the callback has not installed the Start command yet.
  CHECK(prepare(74, 14, false, 8, 16).ok);
  CHECK(session.openOutput(74).ok && session.start(74).ok &&
        session.seek(74, 18).ok);
  fake->captureOutput = true;
  fake->outputTrace.clear();
  CHECK(fake->drive(4));
  fake->captureOutput = false;
  CHECK(fake->outputTrace.size() == 4);
  for (size_t index = 0; index < 4; ++index)
    CHECK(near(fake->outputTrace[index], pcm16(ramp[10 + index])));
  status = session.status();
  CHECK(status.loopEnabled && status.renderedProjectFrame == 14 &&
        status.seekCount == 1 && status.loopCount == 0);
  CHECK(session.unload(74).ok);

  CHECK(prepare(75, 10, false, 8, 65).error ==
        singz::NativePlaybackError::InvalidConfiguration);
  CHECK(session.unload(75).ok);
  std::remove(wav.c_str());
}

void roundedWholeSongLoopsUseTheResampledTimeline() {
  // A measured file duration is converted to device frames with round() by
  // the desktop. The decoded path rounds its resampled frame count too, and
  // streaming must agree exactly: truncating this fixture made the timeline
  // one frame shorter and refused the whole-song loop at preparation.
  constexpr uint32_t sourceFrames = 40001;
  constexpr uint32_t sourceRate = 44100;
  constexpr uint32_t deviceRate = 48000;
  const double durationSeconds = static_cast<double>(sourceFrames) / sourceRate;
  const int64_t requestedEnd = std::llround(durationSeconds * deviceRate);
  const int64_t truncatedEnd = static_cast<int64_t>(
      static_cast<double>(sourceFrames) * deviceRate / sourceRate);
  CHECK(requestedEnd == truncatedEnd + 1);
  const int64_t mediaEnd = requestedEnd;
  const std::string wav = writeWav("rounded-loop.wav", 1,
                                  std::vector<float>(sourceFrames, 0.2F),
                                  sourceRate);
  const std::string flac = scratch("rounded-loop.flac");
  std::remove(flac.c_str());
  CHECK(singz::compactStem(wav, flac).ok);

  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  uint64_t generation = 760;
  for (const bool streamed : {false, true}) {
    const auto prepare = [&](int64_t loopStart, int64_t loopEnd) {
      singz::NativePlaybackPrepareConfig request = config();
      request.streamLanes = streamed;
      request.preparedStartProjectFrame = mediaEnd - 2;
      request.initialTransport.loop =
          singz::NativePlaybackInitialLoop{loopStart, loopEnd};
      auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
      lanes.push_back(lane("song", flac));
      return session.prepare(std::move(request), std::move(lanes), generation);
    };

    CHECK(prepare(0, requestedEnd).ok);
    CHECK(session.status().durationFrames == static_cast<uint64_t>(mediaEnd));
    CHECK(session.status().lanes.size() == 1 &&
          session.status().lanes[0].streamed == streamed);
    CHECK(session.openOutput(generation).ok && session.start(generation).ok);
    // The whole-song loop must already be installed in callback one, wrapping
    // at the media boundary rather than rendering an extra frame or stopping.
    CHECK(fake->drive(6, singz::AudioHostDiscontinuityStart));
    auto status = session.status();
    CHECK(status.loopEnabled && status.loopStartFrame == 0 &&
          status.loopEndFrame == mediaEnd && status.loopCount == 1 &&
          status.renderedProjectFrame == 4 &&
          status.transportState == singz::NativePlaybackTransportState::Playing);
    if (streamed && status.lanes[0].starvedBlocks != 0)
      std::fprintf(stderr, "short streamed Start at the tail starved %llu blocks\n",
          static_cast<unsigned long long>(status.lanes[0].starvedBlocks));
    CHECK(!streamed || status.lanes[0].starvedBlocks == 0);

    // Turning the loop on after playback starts uses the same conversion and
    // must have the same answer as the initial transport snapshot.
    CHECK(session.clearLoop(generation).ok && fake->drive(1));
    CHECK(!session.status().loopEnabled);
    CHECK(session.setLoop(generation, 1, requestedEnd).ok);
    // Use ordinary host callbacks to apply the asynchronous seek while
    // parked, then judge the exact six-frame timeline below. Six-frame
    // callbacks at a 1 ms poll would slow the output-frame timeout by 8x.
    CHECK(session.pause(generation).ok);
    const uint64_t beforeSeek = session.status().seekCount;
    CHECK(session.seek(generation, mediaEnd - 2).ok);
    const auto seekDeadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
    do {
      CHECK(fake->drive(256));
      status = session.status();
      if (status.seekCount > beforeSeek) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    } while (streamed && std::chrono::steady_clock::now() < seekDeadline);
    CHECK(status.seekCount == beforeSeek + 1);
    CHECK(status.transportState == singz::NativePlaybackTransportState::Paused &&
          status.renderedProjectFrame == mediaEnd - 2);
    CHECK(session.resume(generation).ok && fake->drive(6));
    status = session.status();
    CHECK(status.loopEnabled && status.loopStartFrame == 1 &&
          status.loopEndFrame == mediaEnd && status.loopCount == 2 &&
          status.renderedProjectFrame == 5);
    CHECK(!streamed || status.lanes[0].starvedBlocks == 0);
    CHECK(session.setLoop(generation, 0, mediaEnd + 1).error ==
          singz::NativePlaybackError::InvalidConfiguration);
    CHECK(session.setLoop(generation, mediaEnd, requestedEnd).error ==
          singz::NativePlaybackError::InvalidConfiguration);
    CHECK(session.unload(generation++).ok);

    // Rounding the media extent must not weaken loop bounds: even one frame
    // beyond it, or an empty region at its boundary, remains invalid.
    CHECK(prepare(0, mediaEnd + 1).error ==
          singz::NativePlaybackError::InvalidConfiguration);
    CHECK(session.unload(generation++).ok);
    CHECK(prepare(mediaEnd, requestedEnd).error ==
          singz::NativePlaybackError::InvalidConfiguration);
    CHECK(session.unload(generation++).ok);
  }
  std::remove(wav.c_str());
  std::remove(flac.c_str());
}

void publicationAndCancellation() {
  const std::string wav =
      writeWav("publication.wav", 1, std::vector<float>(64, 0.1F));
  {
    PublicationLatch latch;
    singz::NativePlaybackTestHooks hooks{blockPublication, &latch};
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    CHECK(session.claimGeneration(1));
    singz::NativePlaybackResult prepareResult;
    std::thread preparing([&] {
      auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
      lanes.push_back(lane("a", wav));
      prepareResult = session.prepare(config(), std::move(lanes), 1);
    });
    waitUntilReady(&latch);
    CHECK(session.claimGeneration(2));
    releasePublication(&latch);
    preparing.join();
    CHECK(prepareResult.error == singz::NativePlaybackError::Cancelled &&
          session.status().state == singz::NativePlaybackState::Unloaded &&
          fake->enumerations == 0 && fake->opens == 0);
    CHECK(session.unload(1).ok && session.unload(1).ok);

    latch.enabled = false;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 2).ok);
    CHECK(session.claimGeneration(3));
    CHECK(session.openOutput(2).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.start(2).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.setMasterGain(2, 0.5F).error ==
          singz::NativePlaybackError::InvalidGeneration);
    CHECK(session.stop(2).ok);
    CHECK(session.unload(2).ok);
    auto replacement = std::vector<singz::NativePlaybackLaneSource>{};
    replacement.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(replacement), 3).ok);
    CHECK(session.unload(3).ok);
  }
  for (bool unload : {false, true}) {
    PublicationLatch latch;
    singz::NativePlaybackTestHooks hooks{blockPublication, &latch};
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    CHECK(session.claimGeneration(1));
    singz::NativePlaybackResult prepareResult;
    std::thread preparing([&] {
      auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
      lanes.push_back(lane("a", wav));
      prepareResult = session.prepare(config(), std::move(lanes), 1);
    });
    waitUntilReady(&latch);
    const singz::NativePlaybackResult cancelResult =
        unload ? session.unload(1) : session.stop(1);
    CHECK(cancelResult.ok);
    releasePublication(&latch);
    preparing.join();
    CHECK(prepareResult.error == singz::NativePlaybackError::Cancelled &&
          fake->enumerations == 0 && fake->opens == 0);
    CHECK((unload ? session.unload(1) : session.stop(1)).ok);
    if (!unload)
      CHECK(session.unload(1).ok);
  }
  {
    StaleTeardownLatch latch;
    singz::NativePlaybackTestHooks hooks{blockStaleTeardown, &latch};
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto observerBackend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession observer(std::move(observerBackend));
    CHECK(session.claimGeneration(1));
    singz::NativePlaybackResult result;
    std::thread preparing([&] {
      auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
      lanes.push_back(lane("a", wav));
      result = session.prepare(config(), std::move(lanes), 1);
    });
    waitStaleLatch(&latch, true);
    CHECK(session.claimGeneration(2));
    releaseStaleLatch(&latch, true);
    waitStaleLatch(&latch, false);

    CHECK(session.unload(1).ok);
    const auto retiringProof = session.cleanupProof(1);
    CHECK(
        retiringProof.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
        retiringProof.error == singz::NativePlaybackError::TeardownUncertain &&
        retiringProof.retainedBytes != 0 &&
        retiringProof.processQuarantineReserved &&
        retiringProof.processQuarantineRetainedBytes != 0 &&
        !retiringProof.globallyComplete());

    auto blockedLanes = std::vector<singz::NativePlaybackLaneSource>{};
    blockedLanes.push_back(lane("blocked", wav));
    CHECK(observer.prepare(config(), std::move(blockedLanes), 1).error ==
          singz::NativePlaybackError::ResourceExhausted);
    CHECK(observer.unload(1).error ==
              singz::NativePlaybackError::InvalidGeneration &&
          observer.cleanupProof(1).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          !observer.cleanupProof(1).globallyComplete());

    std::atomic<bool> claimReturned{false};
    bool claimed = false;
    std::thread thirdClaim([&] {
      claimed = session.claimGeneration(3);
      claimReturned.store(true, std::memory_order_release);
    });
    for (uint32_t attempt = 0;
         attempt < 200 && !claimReturned.load(std::memory_order_acquire);
         ++attempt) {
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    const bool advancedBeforeTeardownRelease =
        claimReturned.load(std::memory_order_acquire);
    auto newerLanes = std::vector<singz::NativePlaybackLaneSource>{};
    newerLanes.push_back(lane("newer", wav));
    CHECK(session.prepare(config(), std::move(newerLanes), 3).error ==
          singz::NativePlaybackError::InvalidState);
    releaseStaleLatch(&latch, false);
    thirdClaim.join();
    preparing.join();
    CHECK(advancedBeforeTeardownRelease && claimed &&
          result.error == singz::NativePlaybackError::Cancelled);
    CHECK(session.cleanupProof(1).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          observer.cleanupProof(1).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          session.unload(1).ok);
  }
  std::remove(wav.c_str());
}

// A paused graph with nothing queued is silent after its tail, and the callback
// then stops rendering it. Each way back to work must end the skip.
struct QuietGateProbe {
  zdsp::AudioHostGraphAdapter adapter{};
  singz::NativePlaybackCallbackState callback;
  singz::NativePlaybackRenderRouter router;
  std::atomic<uint32_t> activity{0};
  bool atRest{true};
  std::array<float, 8> left{};
  std::array<float, 8> right{};
  QuietGateProbe() {
    // No graph behind the adapter: any render attempt is a counted failure,
    // so "the graph was asked to render" is observable without a session.
    callback.adapter = &adapter;
    callback.quietContext = &atRest;
    callback.quietPredicate = [](void *context) noexcept {
      return *static_cast<bool *>(context);
    };
    callback.quietSkipped = [](void *, const singz::AudioHostRenderBlock &) noexcept {};
    callback.quietActivity = &activity;
    callback.quietIdentityValid = true;
    callback.quietRoute = 1;
    callback.quietStream = 1;
    callback.quietSkipping = true;
    router.current.store(&callback, std::memory_order_release);
  }
  // True when the callback rendered the graph (and so ended the skip).
  bool render(uint32_t discontinuity = 0, bool withInput = false) {
    float *output[]{left.data(), right.data()};
    const float *input[]{left.data(), right.data()};
    singz::AudioHostRenderBlock block{
        withInput ? input : nullptr, output, 0, 2, 8, 8, 48000.0, 1, 1, 1, 0,
        0, 0, false, false, 0, 0, true, true, 0, discontinuity, true};
    std::fill(left.begin(), left.end(), 1.0F);
    std::fill(right.begin(), right.end(), 1.0F);
    (void)singz::nativePlaybackRender(&router, block);
    return adapter.renderFailures.load(std::memory_order_relaxed) != 0;
  }
  bool silent() const {
    return std::all_of(left.begin(), left.end(), [](float v) { return v == 0.0F; });
  }
};

void quietGateSkipsOnlyAtRestAndEndsOnAnyWork() {
  {
    QuietGateProbe probe;
    CHECK(!probe.render() && probe.silent() && probe.callback.quietSkipping);
  }
  {
    QuietGateProbe probe;
    probe.atRest = false;  // a command, a parameter, or a moving transport
    CHECK(probe.render() && !probe.callback.quietSkipping);
  }
  {
    QuietGateProbe probe;
    probe.activity.fetch_add(1);  // a preview click
    CHECK(probe.render() && !probe.callback.quietSkipping);
  }
  {
    QuietGateProbe probe;
    CHECK(probe.render(singz::AudioHostDiscontinuityStart) && !probe.callback.quietSkipping);
  }
  {
    QuietGateProbe probe;
    CHECK(probe.render(0, true) && !probe.callback.quietSkipping);  // a live input route
  }
  {
    QuietGateProbe probe;
    probe.callback.quietRoute = 2;  // the route changed under the stream
    CHECK(probe.render() && !probe.callback.quietSkipping);
  }
  {
    QuietGateProbe probe;
    probe.callback.quietPredicate = nullptr;  // a graph that never opted in
    CHECK(probe.render());
  }
}

// End to end on the real session: playing, then paused, the graph goes quiet
// after its tail, the stream clock keeps counting through skipped blocks, and
// Play's first block renders sound.
void quietSkipKeepsTheClockAndResumesWithSound() {
  const auto wav = writeWav("quiet-skip.wav", 1, std::vector<float>(96000 * 4, 0.25F));
  auto backend = std::make_unique<ManualOutputBackend>();
  auto *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  std::vector<singz::NativePlaybackLaneSource> lanes;
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  for (int i = 0; i < 8; ++i) CHECK(fake->drive(256));
  CHECK(session.pause(1).ok);
  CHECK(fake->drive(256));
  // 1.2 s of paused blocks at 48 kHz: past the tail window.
  for (int i = 0; i < 225; ++i) CHECK(fake->drive(256));
  auto *graph = fake->renderingGraph();
  CHECK(graph != nullptr && graph->quietSkipping);
  const uint64_t clockBefore = session.status().continuousFrame;
  for (int i = 0; i < 10; ++i) {
    CHECK(fake->drive(256));
    CHECK(std::all_of(fake->left.begin(), fake->left.begin() + 256,
                      [](float v) { return v == 0.0F; }));
  }
  CHECK(session.status().continuousFrame == clockBefore + 10 * 256);
  CHECK(graph->quietSkipping);
  CHECK(session.resume(1).ok);
  // The very first callback after Play must already be rendered and carry the
  // song: a skipped first block would be a gap at the start of every resume.
  CHECK(fake->drive(256));
  CHECK(!graph->quietSkipping);
  CHECK(std::any_of(fake->left.begin(), fake->left.begin() + 256,
                    [](float v) { return std::abs(v) > 0.001F; }));
  CHECK(session.status().transportState == singz::NativePlaybackTransportState::Playing);
  CHECK(session.unload(1).ok);
  std::remove(wav.c_str());
}

void quietSkipKeepsPausedPresentationHistory() {
  const auto wav = writeWav("quiet-presentation.wav", 1, std::vector<float>(48000, 0.25F));
  auto backend = std::make_unique<ManualOutputBackend>();
  auto *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  std::vector<singz::NativePlaybackLaneSource> lanes;
  lanes.push_back(lane("song", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  CHECK(fake->drive(256) && session.pause(1).ok && fake->drive(256));
  const auto paused = session.status().renderedProjectFrame;
  // Longer than both the quiet gate and the entire callback-history window.
  for (uint32_t i = 0; i < singz::PlaybackPresentationHistory::kCapacity + 225; ++i)
    CHECK(fake->drive(256));
  CHECK(fake->renderingGraph()->quietSkipping);
  zdsp::test::resetAllocationTrap();
  zdsp::test::setAllocationTrapEnabled(true);
  const bool rendered = fake->drive(256);
  zdsp::test::setAllocationTrapEnabled(false);
  CHECK(rendered && zdsp::test::trappedAllocationCount() == 0);
  // ManualOutputBackend timestamps each callback at renderedFrames * 1000.
  const auto query = session.presentationQuery((fake->status().renderedFrames - 256) * 1000 + 1);
  CHECK(query.found && query.paused && "quiet skipped callback retains paused presentation");
  CHECK(query.generation == 1 && query.sampleRate == 48000 && query.rate == 0);
  CHECK(near(query.projectFrame, static_cast<double>(paused), 1.e-6));
  CHECK(session.unload(1).ok);
  std::remove(wav.c_str());
}

void callbackTerminalLatch() {
  zdsp::AudioHostGraphAdapter adapter{};
  singz::NativePlaybackCallbackState callback;
  callback.adapter = &adapter;
  // The host's context is the router; the generation hangs off it.
  singz::NativePlaybackRenderRouter router;
  router.current.store(&callback, std::memory_order_release);
  std::array<float, 8> left{};
  std::array<float, 8> right{};
  float *output[]{left.data(), right.data()};
  singz::AudioHostRenderBlock block{
      nullptr, output, 0,     2,     8, 8, 48000.0, 1,    1, 1, 0,
      0,       0,      false, false, 0, 0, true,    true, 0, 0, true};
  std::fill(left.begin(), left.end(), 1.0F);
  std::fill(right.begin(), right.end(), 1.0F);
  // No generation at all: silence and a refusal, nothing to latch on.
  singz::NativePlaybackRenderRouter empty;
  CHECK(!singz::nativePlaybackRender(&empty, block) &&
        std::all_of(left.begin(), left.end(),
                    [](float sample) { return sample == 0.0F; }));
  std::fill(left.begin(), left.end(), 1.0F);
  CHECK(!singz::nativePlaybackRender(&router, block));
  CHECK(callback.firstTerminalCause.current().reason ==
            singz::AudioHostTerminalReason::ProviderFailure &&
        adapter.renderFailures.load(std::memory_order_relaxed) == 1 &&
        std::all_of(left.begin(), left.end(),
                    [](float sample) { return sample == 0.0F; }));
  std::fill(left.begin(), left.end(), 1.0F);
  CHECK(!singz::nativePlaybackRender(&router, block));
  CHECK(adapter.renderFailures.load(std::memory_order_relaxed) == 1 &&
        callback.terminalFailures.load(std::memory_order_relaxed) >= 2 &&
        std::all_of(left.begin(), left.end(),
                    [](float sample) { return sample == 0.0F; }));
}

void outputClampAndStartLinearization() {
  const std::string wav =
      writeWav("start-linearization.wav", 1, std::vector<float>(256, 0.25F));
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->actualMaximumFrames = 128;
    fake->actualNominalBufferFrames = 128;
    singz::NativePlaybackSession session(std::move(backend));
    singz::NativePlaybackPrepareConfig large = config();
    large.maximumFrames = 1024;
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(large, std::move(lanes), 1).ok);
    singz::NativePlaybackDeliveryToken token;
    const auto opened = session.openOutput(1, &token);
    CHECK(opened.ok && opened.format.maximumFrames == 128 &&
          opened.format.nominalBufferFrames == 128);
    const auto openedStatus = session.status();
    CHECK(openedStatus.host.format.maximumFrames == 128 &&
          openedStatus.host.format.nominalBufferFrames == 128);
    CHECK(session.start(1).ok && fake->drive(128));
    CHECK(session.stop(1).ok && session.unload(1).ok);
  }
  for (bool claimNewGeneration : {false, true}) {
    StartLatch latch;
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->startLatch = &latch;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    singz::NativePlaybackResult started;
    std::thread starting([&] { started = session.start(1); });
    waitUntilStartEntered(&latch);
    if (claimNewGeneration)
      CHECK(session.claimGeneration(2));
    else
      CHECK(session.requestCancellation(1));
    releaseStart(&latch);
    starting.join();
    CHECK(started.error == singz::NativePlaybackError::Cancelled &&
          started.state == singz::NativePlaybackState::Stopped &&
          session.status().state == singz::NativePlaybackState::Stopped);
    CHECK(!fake->drive(16) && fake->left[0] == 0.0F &&
          session.status().renderedFrames == 0);
    CHECK(session.stop(1).ok && session.unload(1).ok);
    if (claimNewGeneration) {
      auto replacement = std::vector<singz::NativePlaybackLaneSource>{};
      replacement.push_back(lane("a", wav));
      CHECK(session.prepare(config(), std::move(replacement), 2).ok);
      CHECK(session.unload(2).ok);
    }
  }
  {
    StartLatch latch;
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->startLatch = &latch;
    fake->graphTerminalDuringStop = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    singz::NativePlaybackResult result;
    std::thread starting([&] { result = session.start(1); });
    waitUntilStartEntered(&latch);
    CHECK(session.requestCancellation(1));
    releaseStart(&latch);
    starting.join();
    const auto stopped = session.status();
    CHECK(!result.ok && result.error == singz::NativePlaybackError::Cancelled &&
          result.state == singz::NativePlaybackState::Terminal &&
          stopped.state == result.state &&
          stopped.terminalReason ==
              singz::AudioHostTerminalReason::RouteChanged);
    CHECK(!fake->drive(16));
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->throwStart = true;
    fake->providerTerminalDuringStop = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    const auto result = session.start(1);
    const auto stopped = session.status();
    CHECK(!result.ok &&
          result.error == singz::NativePlaybackError::ProviderFailure &&
          result.state == singz::NativePlaybackState::Terminal &&
          stopped.state == result.state &&
          stopped.terminalReason ==
              singz::AudioHostTerminalReason::Interrupted);
    CHECK(!fake->drive(16));
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->renderTerminalDuringStart = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    const auto started = session.start(1);
    CHECK(!started.ok &&
          started.error == singz::NativePlaybackError::ProviderFailure &&
          started.state == singz::NativePlaybackState::Terminal &&
          session.status().terminalRenderFailures == 1);
    CHECK(!fake->drive(16) && fake->left[0] == 0.0F &&
          session.status().renderedFrames == 0);
    CHECK(session.unload(1).ok);
  }
  {
    PublicationLatch latch;
    singz::NativePlaybackTestHooks hooks{blockProvisionalStart, &latch};
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    singz::NativePlaybackResult result;
    std::thread starting([&] { result = session.start(1); });
    waitUntilReady(&latch);
    fake->setGraphTerminal(singz::AudioHostTerminalReason::RouteChanged);
    releasePublication(&latch);
    starting.join();
    CHECK(!result.ok &&
          result.error == singz::NativePlaybackError::ProviderFailure &&
          result.state == singz::NativePlaybackState::Terminal &&
          session.status().state == singz::NativePlaybackState::Terminal &&
          fake->stops == 1 && !fake->drive(16));
    CHECK(session.unload(1).ok);
  }
  std::remove(wav.c_str());
}

void preparedGenerationResetsHostTelemetry() {
  const std::string wav =
      writeWav("telemetry-reset.wav", 1, std::vector<float>(128, 0.15F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto first = std::vector<singz::NativePlaybackLaneSource>{};
  first.push_back(lane("a", wav));
  CHECK(session.prepare(config(), std::move(first), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  CHECK(fake->drive(32, singz::AudioHostDiscontinuityStart));
  fake->injectHostDiagnostics();
  const auto previous = session.status();
  CHECK(previous.host.streamGeneration != 0 && previous.host.callbacks != 0 &&
        previous.host.renderedFrames != 0 && previous.host.xruns != 0 &&
        previous.host.deadlineMisses != 0 &&
        previous.host.discontinuities != 0 &&
        previous.host.renderFailures != 0);
  CHECK(session.unload(1).ok);

  auto second = std::vector<singz::NativePlaybackLaneSource>{};
  second.push_back(lane("a", wav));
  CHECK(session.prepare(config(), std::move(second), 2).ok);
  const auto fresh = session.status();
  CHECK(fresh.state == singz::NativePlaybackState::Prepared &&
        fresh.generation == 2 &&
        fresh.host.state == singz::AudioHostState::Closed &&
        fresh.host.format.nominalBufferFrames == 0 &&
        fresh.host.latency.inputDeviceFrames == 0 &&
        fresh.host.latency.outputDeviceFrames == 0 &&
        fresh.host.latency.bufferFrames == 0 &&
        fresh.host.latency.externalRouteFrames == 0 &&
        fresh.host.streamGeneration == 0 && fresh.host.callbacks == 0 &&
        fresh.host.renderedFrames == 0 && fresh.host.xruns == 0 &&
        fresh.host.deadlineMisses == 0 && fresh.host.discontinuities == 0 &&
        fresh.host.renderFailures == 0 && fresh.renderedFrames == 0 &&
        fresh.audibleFrames == 0);
  CHECK(session.unload(2).ok);
  std::remove(wav.c_str());
}

void resourceAndAggregateBoundaries() {
  const std::string wav =
      writeWav("resource-boundary.wav", 1, std::vector<float>(64, 0.1F));
  for (const auto point :
       {singz::NativePlaybackAllocationPoint::AfterDecode,
        singz::NativePlaybackAllocationPoint::AfterArena,
        singz::NativePlaybackAllocationPoint::AfterGraphCompile}) {
    AllocationFault fault{point,
                          singz::NativePlaybackInjectedFailure::BadAllocation};
    singz::NativePlaybackTestHooks hooks{nullptr, &fault,
                                         injectAllocationFailure};
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    const auto result = session.prepare(config(), std::move(lanes), 1);
    CHECK(result.error == singz::NativePlaybackError::ResourceExhausted &&
          result.state == singz::NativePlaybackState::Unloaded &&
          session.status().retainedBytes == 0 && fake->opens == 0 &&
          fake->starts == 0);
    CHECK(session.unload(1).ok && session.unload(1).ok);
  }
  {
    AllocationFault fault{
        singz::NativePlaybackAllocationPoint::AfterGraphCompile,
        singz::NativePlaybackInjectedFailure::Unexpected};
    singz::NativePlaybackTestHooks hooks{nullptr, &fault,
                                         injectAllocationFailure};
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend), &hooks);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).error ==
          singz::NativePlaybackError::GraphFailure);
    CHECK(session.status().state == singz::NativePlaybackState::Unloaded &&
          session.status().retainedBytes == 0);
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto exact = config();
    exact.maximumRetainedBytes = 64u * sizeof(float);
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    lanes.push_back(lane("b", wav));
    const auto result = session.prepare(exact, std::move(lanes), 1);
    CHECK(result.error == singz::NativePlaybackError::LimitExceeded &&
          result.state == singz::NativePlaybackState::Unloaded &&
          session.status().retainedBytes == 0 && fake->enumerations == 0 &&
          fake->opens == 0);
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->throwOpen = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    const auto result = session.openOutput(1);
    CHECK(result.error == singz::NativePlaybackError::ProviderFailure &&
          result.state == singz::NativePlaybackState::Prepared &&
          session.status().retainedBytes != 0);
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->throwStart = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    const auto result = session.start(1);
    CHECK(result.error == singz::NativePlaybackError::ProviderFailure &&
          result.state == singz::NativePlaybackState::Stopped &&
          !fake->drive(16));
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto invalid = config();
    invalid.outputChannels = {singz::kAudioHostMaxChannels};
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    const auto result = session.prepare(invalid, std::move(lanes), 1);
    CHECK(result.error == singz::NativePlaybackError::InvalidConfiguration &&
          session.status().retainedBytes == 0 && fake->enumerations == 0 &&
          fake->opens == 0 && fake->starts == 0);
    CHECK(session.unload(1).ok);
  }
  CHECK(std::string(singz::nativePlaybackErrorName(
            singz::NativePlaybackError::ResourceExhausted)) ==
        "resource-exhausted");
  std::remove(wav.c_str());
}

void admittedDescriptorFailureCleansUp() {
  const std::string wav =
      writeWav("descriptor-admission.wav", 1, std::vector<float>(32, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  CHECK(session.claimGeneration(1));
  const auto failure = session.failPrepareAdmission(
      1, singz::NativePlaybackError::DecodeFailure);
  CHECK(!failure.ok &&
        failure.error == singz::NativePlaybackError::DecodeFailure &&
        failure.state == singz::NativePlaybackState::Unloaded &&
        session.status().retainedBytes == 0 && fake->opens == 0);
  const auto cleanup = session.abortPrepareDelivery(1);
  CHECK(cleanup.safety == singz::NativePlaybackCleanupSafety::Complete &&
        cleanup.globallyComplete() && cleanup.retainedBytes == 0 &&
        cleanup.handoffLease != 0 && session.unload(1).ok &&
        session.unload(1).ok);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("a", wav));
  auto reentry = config();
  reentry.handoffLease = cleanup.handoffLease;
  CHECK(session.prepare(reentry, std::move(lanes), 2).ok);
  CHECK(session.unload(2).ok);
  std::remove(wav.c_str());
}

void preconditionExceptionsDoNotRollbackActivePlayback() {
  const std::string wav =
      writeWav("precondition-exception.wav", 1, std::vector<float>(128, 0.2F));
  AllocationFault fault;
  singz::NativePlaybackTestHooks hooks{nullptr, &fault,
                                       injectAllocationFailure};
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto first = std::vector<singz::NativePlaybackLaneSource>{};
  first.push_back(lane("a", wav));
  CHECK(session.prepare(config(), std::move(first), 1).ok);

  fault = {singz::NativePlaybackAllocationPoint::PreparePreconditionResult,
           singz::NativePlaybackInjectedFailure::BadAllocation, 0};
  auto repeated = std::vector<singz::NativePlaybackLaneSource>{};
  repeated.push_back(lane("b", wav));
  CHECK(session.prepare(config(), std::move(repeated), 1).error ==
        singz::NativePlaybackError::ResourceExhausted);
  CHECK(session.status().state == singz::NativePlaybackState::Prepared &&
        session.status().retainedBytes != 0 && fake->stops == 0);

  CHECK(session.openOutput(1).ok);
  for (auto injected : {singz::NativePlaybackInjectedFailure::BadAllocation,
                        singz::NativePlaybackInjectedFailure::Unexpected}) {
    fault = {singz::NativePlaybackAllocationPoint::OpenPreconditionResult,
             injected, 0};
    const auto result = session.openOutput(1);
    CHECK(result.error ==
          (injected == singz::NativePlaybackInjectedFailure::BadAllocation
               ? singz::NativePlaybackError::ResourceExhausted
               : singz::NativePlaybackError::ProviderFailure));
    CHECK(session.status().state == singz::NativePlaybackState::OutputOpen &&
          fake->stops == 0 && fake->opens == 1);
  }

  CHECK(session.start(1).ok);
  for (auto injected : {singz::NativePlaybackInjectedFailure::BadAllocation,
                        singz::NativePlaybackInjectedFailure::Unexpected}) {
    fault = {singz::NativePlaybackAllocationPoint::StartPreconditionResult,
             injected, 0};
    const auto result = session.start(1);
    CHECK(result.error ==
          (injected == singz::NativePlaybackInjectedFailure::BadAllocation
               ? singz::NativePlaybackError::ResourceExhausted
               : singz::NativePlaybackError::ProviderFailure));
    CHECK(session.status().state == singz::NativePlaybackState::Running &&
          fake->starts == 1 && fake->stops == 0 && fake->drive(8));
  }
  CHECK(session.unload(1).ok);
  std::remove(wav.c_str());
}

void terminalFirstCauseAndPhysicalQuiescence() {
  const std::string wav =
      writeWav("terminal-first-cause.wav", 1, std::vector<float>(64, 0.1F));
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok);
    fake->setTerminal(singz::AudioHostTerminalReason::RouteChanged);
    CHECK(session.status().terminalReason ==
          singz::AudioHostTerminalReason::RouteChanged);
    fake->setTerminal(singz::AudioHostTerminalReason::MediaServicesLost);
    CHECK(session.status().terminalReason ==
          singz::AudioHostTerminalReason::RouteChanged);
    const auto stopped = session.stop(1);
    CHECK(stopped.ok && stopped.state == singz::NativePlaybackState::Terminal &&
          session.status().state == singz::NativePlaybackState::Terminal &&
          session.status().terminalReason ==
              singz::AudioHostTerminalReason::RouteChanged);
    CHECK(session.unload(1).ok);
    CHECK(session.status().state == singz::NativePlaybackState::Unloaded &&
          session.status().retainedBytes == 0 &&
          session.status().terminalReason ==
              singz::AudioHostTerminalReason::RouteChanged);

    auto next = std::vector<singz::NativePlaybackLaneSource>{};
    next.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(next), 2).ok);
    CHECK(session.status().terminalReason ==
          singz::AudioHostTerminalReason::None);
    CHECK(session.openOutput(2).ok);
    CHECK(session.status().terminalReason ==
          singz::AudioHostTerminalReason::None);
    CHECK(session.unload(2).ok);
  }

  // Independent graph and provider domains retain the publication-time
  // winner even when neither cause is sampled until both have arrived.
  for (const bool graphFirst : {true, false}) {
    auto orderedBackend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *ordered = orderedBackend.get();
    singz::NativePlaybackSession orderedSession(std::move(orderedBackend));
    auto orderedLanes = std::vector<singz::NativePlaybackLaneSource>{};
    orderedLanes.push_back(lane("a", wav));
    CHECK(orderedSession.prepare(config(), std::move(orderedLanes), 1).ok);
    CHECK(orderedSession.openOutput(1).ok && orderedSession.start(1).ok);
    if (graphFirst) {
      ordered->setGraphTerminal(singz::AudioHostTerminalReason::RouteChanged);
      ordered->setTerminal(singz::AudioHostTerminalReason::MediaServicesLost);
    } else {
      ordered->setTerminal(singz::AudioHostTerminalReason::Interrupted);
      ordered->setGraphTerminal(
          singz::AudioHostTerminalReason::ProviderFailure);
    }
    const auto orderedStatus = orderedSession.status();
    CHECK(orderedStatus.terminalReason ==
          (graphFirst ? singz::AudioHostTerminalReason::RouteChanged
                      : singz::AudioHostTerminalReason::Interrupted));
    CHECK(orderedSession.stop(1).state == singz::NativePlaybackState::Terminal);
    CHECK(orderedSession.unload(1).ok &&
          orderedSession.status().retainedBytes == 0 &&
          orderedSession.status().terminalReason ==
              orderedStatus.terminalReason);
  }
  std::remove(wav.c_str());
}

void openExceptionAndFinalStopCause() {
  const std::string wav =
      writeWav("open-stop-final-cause.wav", 1, std::vector<float>(64, 0.1F));
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->throwOpenAfterHiddenMutation = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    singz::NativePlaybackDeliveryToken token;
    const auto opened = session.openOutput(1, &token);
    CHECK(!opened.ok &&
          opened.error == singz::NativePlaybackError::ProviderFailure &&
          opened.state == singz::NativePlaybackState::Prepared &&
          fake->opens == 1 && fake->stops == 1 && !fake->hiddenOpenResources &&
          token.valid() && session.acknowledgeDelivery(token));
    CHECK(session.unload(1).ok && !fake->hiddenOpenResources);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->throwStartAfterHiddenMutation = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    singz::NativePlaybackDeliveryToken token;
    const auto started = session.start(1, &token);
    CHECK(!started.ok &&
          started.error == singz::NativePlaybackError::ProviderFailure &&
          started.state == singz::NativePlaybackState::Stopped &&
          fake->starts == 1 && fake->stops == 1 &&
          !fake->hiddenStartResources && !fake->drive(16) && token.valid() &&
          session.acknowledgeDelivery(token));
    CHECK(session.unload(1).ok && !fake->hiddenStartResources);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    fake->graphTerminalDuringStop = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok);
    CHECK(session.unload(1).ok);
    const auto unloaded = session.status();
    CHECK(unloaded.state == singz::NativePlaybackState::Unloaded &&
          unloaded.retainedBytes == 0 &&
          unloaded.terminalReason ==
              singz::AudioHostTerminalReason::RouteChanged);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto first = std::vector<singz::NativePlaybackLaneSource>{};
    first.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(first), 1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok);
    fake->setTerminal(singz::AudioHostTerminalReason::RouteChanged);
    CHECK(session.unload(1).ok);
    auto second = std::vector<singz::NativePlaybackLaneSource>{};
    second.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(second), 2).ok);
    fake->failOpen = true;
    CHECK(session.openOutput(2).error ==
          singz::NativePlaybackError::HostFailure);
    const auto failed = session.status();
    CHECK(failed.state == singz::NativePlaybackState::Prepared &&
          failed.terminalReason ==
              singz::AudioHostTerminalReason::ProviderFailure);
    CHECK(session.unload(2).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto first = std::vector<singz::NativePlaybackLaneSource>{};
    first.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(first), 1).ok);
    CHECK(session.unload(1).ok);

    // Generation 2 fails after reserving the mandatory bounded-quarantine
    // slot. Its exact unload handshake is global ownership even though public
    // state is Unloaded and retained decoded bytes are zero. Cleaning an old
    // already-unloaded generation must neither claim global completeness nor
    // consume generation 2's reservation/handshake.
    auto invalid = config();
    invalid.outputDeviceUid.clear();
    auto second = std::vector<singz::NativePlaybackLaneSource>{};
    second.push_back(lane("a", wav));
    const auto failed =
        session.prepare(std::move(invalid), std::move(second), 2);
    CHECK(!failed.ok &&
          failed.error == singz::NativePlaybackError::InvalidConfiguration &&
          failed.state == singz::NativePlaybackState::Unloaded);
    const uint32_t stopsBefore = fake->stops;
    const auto oldCleanup = session.abortPrepareDelivery(1);
    CHECK(oldCleanup.safety == singz::NativePlaybackCleanupSafety::NotOwned &&
          oldCleanup.state == singz::NativePlaybackState::Unloaded &&
          oldCleanup.retainedBytes == 0 &&
          !oldCleanup.physicalOwnershipRetained &&
          !oldCleanup.globallyComplete() && fake->stops == stopsBefore);
    CHECK(session.unload(2).ok && session.unload(2).ok &&
          session.status().state == singz::NativePlaybackState::Unloaded &&
          session.status().retainedBytes == 0);
  }
  std::remove(wav.c_str());
}

void bridgeMutationDeliveryCleanup() {
  const std::string wav =
      writeWav("bridge-delivery-cleanup.wav", 1, std::vector<float>(64, 0.1F));
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    singz::NativePlaybackDeliveryToken invalid;
    const auto notOwned = session.abortDelivery(invalid);
    CHECK(notOwned.safety == singz::NativePlaybackCleanupSafety::NotOwned &&
          !notOwned.globallyComplete());
    CHECK(session.status().state == singz::NativePlaybackState::Prepared &&
          session.status().retainedBytes != 0 && fake->stops == 0);
    singz::NativePlaybackDeliveryToken token;
    CHECK(session.openOutput(1, &token).ok && token.valid());
    const singz::NativePlaybackDeliveryToken wrong{
        token.generation, token.serial,
        singz::NativePlaybackDeliveryCommand::Start};
    CHECK(session.abortDelivery(wrong).safety ==
          singz::NativePlaybackCleanupSafety::NotOwned);
    CHECK(session.status().state == singz::NativePlaybackState::OutputOpen &&
          fake->stops == 0);
    const auto cleanup = session.abortDelivery(token);
    CHECK(cleanup.safety == singz::NativePlaybackCleanupSafety::Complete &&
          cleanup.error == singz::NativePlaybackError::None &&
          cleanup.retainedBytes == 0 && cleanup.globallyComplete());
    const auto cleaned = session.status();
    CHECK(cleaned.state == singz::NativePlaybackState::Unloaded &&
          cleaned.retainedBytes == 0 && fake->stops == 1 && !fake->drive(16));
    CHECK(session.claimGeneration(2, cleanup.handoffLease).ok &&
          session.unload(2).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    singz::NativePlaybackDeliveryToken openToken;
    CHECK(session.openOutput(1, &openToken).ok &&
          session.acknowledgeDelivery(openToken));
    const auto acknowledgedOpen = session.abortDelivery(openToken);
    CHECK(acknowledgedOpen.safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          acknowledgedOpen.state == singz::NativePlaybackState::OutputOpen &&
          acknowledgedOpen.retainedBytes != 0 &&
          acknowledgedOpen.physicalOwnershipRetained &&
          !acknowledgedOpen.globallyComplete());
    CHECK(session.status().state == singz::NativePlaybackState::OutputOpen &&
          session.status().retainedBytes != 0 && fake->stops == 0);
    singz::NativePlaybackDeliveryToken startToken;
    CHECK(session.start(1, &startToken).ok && startToken.valid());
    const auto cleanup = session.abortDelivery(startToken);
    CHECK(cleanup.safety == singz::NativePlaybackCleanupSafety::Complete &&
          cleanup.retainedBytes == 0 && cleanup.globallyComplete());
    const auto cleaned = session.status();
    CHECK(cleaned.state == singz::NativePlaybackState::Unloaded &&
          cleaned.retainedBytes == 0 && fake->stops == 1 && !fake->drive(16));
    CHECK(session.claimGeneration(2, cleanup.handoffLease).ok &&
          session.unload(2).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    singz::NativePlaybackDeliveryToken openToken;
    CHECK(session.openOutput(1, &openToken).ok &&
          session.acknowledgeDelivery(openToken));
    singz::NativePlaybackDeliveryToken duplicateOpen{
        9, 9, singz::NativePlaybackDeliveryCommand::OpenOutput};
    const auto duplicateOpenResult = session.openOutput(1, &duplicateOpen);
    CHECK(!duplicateOpenResult.ok && !duplicateOpen.valid() &&
          session.abortDelivery(duplicateOpen).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          session.status().state == singz::NativePlaybackState::OutputOpen &&
          fake->stops == 0);

    singz::NativePlaybackDeliveryToken startToken;
    CHECK(session.start(1, &startToken).ok &&
          session.acknowledgeDelivery(startToken));
    const auto acknowledgedStart = session.abortDelivery(startToken);
    CHECK(acknowledgedStart.safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          acknowledgedStart.state == singz::NativePlaybackState::Running &&
          acknowledgedStart.retainedBytes != 0 &&
          acknowledgedStart.physicalOwnershipRetained &&
          !acknowledgedStart.globallyComplete() && fake->stops == 0 &&
          fake->drive(16));
    singz::NativePlaybackDeliveryToken duplicateStart{
        9, 9, singz::NativePlaybackDeliveryCommand::Start};
    const auto duplicateStartResult = session.start(1, &duplicateStart);
    CHECK(!duplicateStartResult.ok && !duplicateStart.valid() &&
          session.abortDelivery(duplicateStart).safety ==
              singz::NativePlaybackCleanupSafety::NotOwned &&
          session.status().state == singz::NativePlaybackState::Running &&
          fake->stops == 0 && fake->drive(16));
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto first = std::vector<singz::NativePlaybackLaneSource>{};
    first.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(first), 1).ok);
    CHECK(session.openOutput(1).ok && session.unload(1).ok);
    auto second = std::vector<singz::NativePlaybackLaneSource>{};
    second.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(second), 2).ok);
    CHECK(session.openOutput(2).ok);
    const uint32_t stopsBefore = fake->stops;
    const auto oldCleanup = session.abortPrepareDelivery(1);
    CHECK(oldCleanup.safety == singz::NativePlaybackCleanupSafety::NotOwned &&
          oldCleanup.generation == 1 &&
          oldCleanup.state == singz::NativePlaybackState::OutputOpen &&
          oldCleanup.retainedBytes != 0 &&
          oldCleanup.physicalOwnershipRetained &&
          !oldCleanup.globallyComplete() && fake->stops == stopsBefore &&
          session.status().generation == 2 &&
          session.status().state == singz::NativePlaybackState::OutputOpen);
    CHECK(session.unload(2).ok);
  }
  std::remove(wav.c_str());
}

// The last gate before the handoff asks about the prepared endpoint and
// nothing else. A platform that answers that one question itself is never
// made to list its whole inventory (a Mac with a 16-channel interface paid
// ~40 ms of every first Play for that list), and every refusal still names
// the term that failed and opens nothing.
void theOpenRouteCheckAsksOnlyThePreparedEndpoint() {
  const std::string wav =
      writeWav("route-check.wav", 1, std::vector<float>(64, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::AudioHostDeviceInfo endpoint;
  endpoint.uid = "manual:output";
  endpoint.outputChannels = 2;
  endpoint.nominalSampleRate = 48000.0;
  endpoint.direction = singz::AudioHostEndpointDirection::Output;
  std::optional<singz::AudioHostDeviceInfo> answer;
  std::vector<std::string> asked;
  fake->describe = [&](const std::string &uid) {
    asked.push_back(uid);
    return answer;
  };
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("a", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1).ok);

  auto refuses = [&](std::optional<singz::AudioHostDeviceInfo> reported,
                     const char *term) {
    answer = std::move(reported);
    const auto opened = session.openOutput(1);
    CHECK(!opened.ok && opened.error == singz::NativePlaybackError::HostFailure &&
          opened.state == singz::NativePlaybackState::Prepared &&
          opened.message.find(term) != std::string::npos);
  };
  refuses(std::nullopt, "the endpoint is gone");
  auto silent = endpoint;
  silent.outputChannels = 0;
  refuses(silent, "the endpoint has no output channels");
  auto moved = endpoint;
  moved.nominalSampleRate = 44100.0;
  refuses(moved, "the endpoint rate changed");
  auto narrowed = endpoint;
  narrowed.outputChannels = 1;
  refuses(narrowed, "the endpoint lost a prepared channel");
  CHECK(fake->opens == 0);

  answer = endpoint;
  CHECK(session.openOutput(1).ok);
  CHECK(fake->opens == 1 && fake->enumerations == 0 && fake->describes == 5);
  CHECK(asked.size() == 5 &&
        std::all_of(asked.begin(), asked.end(), [](const std::string &uid) {
          return uid == "manual:output";
        }));
  CHECK(session.unload(1).ok);
  std::remove(wav.c_str());
}

void preparedWithoutOpenDoesNotTouchStaleHost() {
  const std::string wav =
      writeWav("prepared-no-host.wav", 1, std::vector<float>(64, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  auto first = std::vector<singz::NativePlaybackLaneSource>{};
  first.push_back(lane("a", wav));
  CHECK(session.prepare(config(), std::move(first), 1).ok);
  CHECK(session.openOutput(1).ok && session.start(1).ok);
  CHECK(fake->drive(16));
  fake->injectHostDiagnostics();
  fake->setTerminal(singz::AudioHostTerminalReason::RouteChanged);
  CHECK(session.unload(1).ok);

  auto second = std::vector<singz::NativePlaybackLaneSource>{};
  second.push_back(lane("a", wav));
  CHECK(session.prepare(config(), std::move(second), 2).ok);
  const uint32_t statusCallsBefore = fake->statusCalls;
  const uint32_t stopsBefore = fake->stops;
  const auto prepared = session.status();
  CHECK(prepared.state == singz::NativePlaybackState::Prepared &&
        prepared.terminalReason == singz::AudioHostTerminalReason::None &&
        prepared.host.state == singz::AudioHostState::Closed &&
        prepared.host.streamGeneration == 0 && prepared.host.callbacks == 0 &&
        prepared.host.renderedFrames == 0 && prepared.host.xruns == 0 &&
        prepared.host.deadlineMisses == 0 &&
        prepared.host.renderFailures == 0 &&
        fake->statusCalls == statusCallsBefore && fake->stops == stopsBefore);
  CHECK(session.unload(2).ok);
  CHECK(fake->statusCalls == statusCallsBefore && fake->stops == stopsBefore);
  const auto unloaded = session.status();
  CHECK(unloaded.state == singz::NativePlaybackState::Unloaded &&
        unloaded.retainedBytes == 0 &&
        unloaded.terminalReason == singz::AudioHostTerminalReason::None &&
        fake->statusCalls == statusCallsBefore && fake->stops == stopsBefore);
  std::remove(wav.c_str());
}

void generationFailureAndTerminalMatrix() {
  const std::string wav =
      writeWav("matrix.wav", 1, std::vector<float>(32, 0.1F));
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    singz::NativePlaybackSession session(std::move(backend));
    auto zero = std::vector<singz::NativePlaybackLaneSource>{};
    zero.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(zero), 0).error ==
          singz::NativePlaybackError::InvalidGeneration);
    auto malformed = std::vector<singz::NativePlaybackLaneSource>{};
    malformed.push_back(
        {"bad", singz::OwnedFileDescriptor(), 1.0F, false, false, {}});
    CHECK(session.prepare(config(), std::move(malformed), 1).error ==
          singz::NativePlaybackError::InvalidConfiguration);
    CHECK(session.status().generation == 0 &&
          session.status().state == singz::NativePlaybackState::Unloaded &&
          session.status().retainedBytes == 0);
    CHECK(session.unload(1).ok && session.unload(1).ok);

    std::atomic<bool> cancel{true};
    auto cancelFn = [](void *opaque) noexcept {
      return static_cast<std::atomic<bool> *>(opaque)->load();
    };
    auto cancelled = std::vector<singz::NativePlaybackLaneSource>{};
    cancelled.push_back(lane("a", wav));
    CHECK(
        session.prepare(config(), std::move(cancelled), 2, {&cancel, cancelFn})
            .error == singz::NativePlaybackError::Cancelled);
    CHECK(session.unload(2).ok && session.unload(2).ok);
    auto stale = std::vector<singz::NativePlaybackLaneSource>{};
    stale.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(stale), 2).error ==
          singz::NativePlaybackError::InvalidGeneration);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    backend->failOpen = true;
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).error ==
          singz::NativePlaybackError::HostFailure);
    CHECK(session.status().state == singz::NativePlaybackState::Prepared &&
          session.status().retainedBytes != 0);
    fake->failOpen = false;
    CHECK(session.openOutput(1).ok);
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    backend->failStart = true;
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    CHECK(session.start(1).error == singz::NativePlaybackError::HostFailure);
    CHECK(session.status().state == singz::NativePlaybackState::Terminal);
    CHECK(session.unload(1).ok);
  }
  for (const auto reason :
       {singz::AudioHostTerminalReason::RouteChanged,
        singz::AudioHostTerminalReason::Interrupted,
        singz::AudioHostTerminalReason::MediaServicesLost}) {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    CHECK(session.start(1).ok);
    fake->setTerminal(reason);
    const auto status = session.status();
    CHECK(status.state == singz::NativePlaybackState::Terminal &&
          status.terminalReason == reason);
    const auto rejected = session.setMasterGain(1, 0.5F);
    CHECK(rejected.error == singz::NativePlaybackError::InvalidState &&
          rejected.state == singz::NativePlaybackState::Terminal);
    CHECK(session.unload(1).ok);
  }
  {
    auto backend = std::make_unique<ManualOutputBackend>();
    ManualOutputBackend *fake = backend.get();
    singz::NativePlaybackSession session(std::move(backend));
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("a", wav));
    CHECK(session.prepare(config(), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok);
    CHECK(session.start(1).ok);
    CHECK(!fake->drive(0));
    const auto terminal = session.status();
    CHECK(terminal.state == singz::NativePlaybackState::Terminal &&
          terminal.terminalReason ==
              singz::AudioHostTerminalReason::ProviderFailure &&
          terminal.terminalRenderFailures == 1);
    CHECK(session.setMasterGain(1, 0.5F).error ==
          singz::NativePlaybackError::InvalidState);
    const uint32_t adapterFailures = terminal.adapterRenderFailures;
    CHECK(!fake->drive(8));
    CHECK(session.status().adapterRenderFailures == adapterFailures);
    CHECK(session.unload(1).ok);
  }
  std::remove(wav.c_str());
}

void processGlobalQuarantineProof() {
  const std::string wav = writeWav("process-global-quarantine.wav", 1,
                                   std::vector<float>(64, 0.1F));
  auto ownerBackend = std::make_unique<ManualOutputBackend>();
  auto observerBackend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *ownerFake = ownerBackend.get();
  ManualOutputBackend *observerFake = observerBackend.get();
  singz::NativePlaybackSession owner(std::move(ownerBackend));
  singz::NativePlaybackSession observer(std::move(observerBackend));

  auto ownerLanes = std::vector<singz::NativePlaybackLaneSource>{};
  ownerLanes.push_back(lane("a", wav));
  CHECK(owner.prepare(config(), std::move(ownerLanes), 1).ok &&
        owner.status().state == singz::NativePlaybackState::Prepared &&
        owner.status().retainedBytes != 0);

  // The observer cannot even register a claimed-but-not-admitted generation
  // while another process-native owner exists. The losing session creates no
  // unload handshake and cannot turn that token-local fact into fallback.
  auto observerLanes = std::vector<singz::NativePlaybackLaneSource>{};
  observerLanes.push_back(lane("b", wav));
  const auto failed = observer.prepare(config(), std::move(observerLanes), 1);
  CHECK(!failed.ok &&
        failed.error == singz::NativePlaybackError::ResourceExhausted &&
        observer.unload(1).error ==
            singz::NativePlaybackError::InvalidGeneration);
  const uint32_t ownerStops = ownerFake->stops;
  const auto blockedProof = observer.cleanupProof(1);
  CHECK(blockedProof.safety == singz::NativePlaybackCleanupSafety::NotOwned &&
        blockedProof.error == singz::NativePlaybackError::None &&
        blockedProof.processQuarantineReserved &&
        !blockedProof.processQuarantinePoisoned &&
        blockedProof.processQuarantineRetainedBytes ==
            owner.status().retainedBytes &&
        !blockedProof.globallyComplete() && observerFake->stops == 0 &&
        ownerFake->stops == ownerStops &&
        owner.status().state == singz::NativePlaybackState::Prepared &&
        owner.status().retainedBytes != 0);

  CHECK(owner.unload(1).ok);
  const auto releasedProof = owner.cleanupProof(1);
  const auto repeatedProof = owner.cleanupProof(1);
  CHECK(releasedProof.safety == singz::NativePlaybackCleanupSafety::Complete &&
        releasedProof.globallyComplete() && releasedProof.handoffLease != 0 &&
        repeatedProof.handoffLease == releasedProof.handoffLease &&
        repeatedProof.coordinatorEpoch == releasedProof.coordinatorEpoch &&
        observer.cleanupProof(1).safety ==
            singz::NativePlaybackCleanupSafety::NotOwned &&
        !releasedProof.processQuarantineReserved &&
        !releasedProof.processQuarantinePoisoned);
  CHECK(!observer.claimGeneration(1));
  CHECK(!observer.claimGeneration(2, releasedProof.handoffLease + 1).ok);
  CHECK(observer.claimGeneration(2, releasedProof.handoffLease).ok);
  CHECK(!owner.claimGeneration(2, releasedProof.handoffLease).ok);
  CHECK(observer.unload(2).ok);
  std::remove(wav.c_str());
}

void deferredClaimUnloadFinalizesAfterNormalRetirement() {
  const std::string wav =
      writeWav("deferred-claim-unload.wav", 1, std::vector<float>(64, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession session(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("old", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1).ok);
  CHECK(session.claimGeneration(2));

  // The newer exact unload is accepted immediately, but cannot publish a
  // fallback lease until the older decoded graph has physically retired.
  const auto deferred = session.unloadWithCleanup(2);
  CHECK(deferred.playback.ok && deferred.playback.generation == 2 &&
        deferred.cleanup.generation == 2);
  const auto pending = deferred.cleanup;
  CHECK(pending.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
        pending.error == singz::NativePlaybackError::TeardownUncertain &&
        pending.processQuarantineReserved && pending.retainedBytes != 0 &&
        !pending.globallyComplete());

  const auto retired = session.unloadWithCleanup(1);
  CHECK(retired.playback.ok && retired.playback.generation == 1 &&
        retired.playback.state == singz::NativePlaybackState::Unloaded &&
        retired.cleanup.generation == 2);
  const auto completed = session.cleanupProof(2);
  const auto repeated = session.cleanupProof(2);
  CHECK(completed.globallyComplete() && completed.handoffLease != 0 &&
        completed.generation == 2 && completed.retainedBytes == 0 &&
        !completed.physicalOwnershipRetained &&
        !completed.processQuarantineReserved &&
        completed.coordinatorState ==
            singz::NativePlaybackCoordinatorState::FallbackLeased &&
        repeated.handoffLease == completed.handoffLease &&
        repeated.coordinatorEpoch == completed.coordinatorEpoch &&
        session.cleanupProof(1).safety ==
            singz::NativePlaybackCleanupSafety::NotOwned);
  const auto retiredRetry = session.unloadWithCleanup(1);
  CHECK(retiredRetry.playback.ok && retiredRetry.playback.generation == 1 &&
        retiredRetry.playback.state == retired.playback.state &&
        retiredRetry.cleanup.generation == 2 &&
        retiredRetry.cleanup.handoffLease == retired.cleanup.handoffLease &&
        retiredRetry.cleanup.coordinatorEpoch ==
            retired.cleanup.coordinatorEpoch);
  const auto bridgeDeliveryRetry = session.abortPrepareDelivery(1);
  CHECK(bridgeDeliveryRetry.generation == 2 &&
        bridgeDeliveryRetry.handoffLease == completed.handoffLease &&
        bridgeDeliveryRetry.globallyComplete());

  // No second unload(2) is needed. The exact lease transfers directly to the
  // next native generation and cannot be replayed afterward.
  CHECK(session.claimGeneration(3, completed.handoffLease).ok);
  CHECK(session.unload(3).ok);
  std::remove(wav.c_str());
}

void deferredUnloadReceiptJournalExhaustionIsFailClosed() {
  const std::string wav = writeWav("deferred-receipt-exhaustion.wav", 1,
                                   std::vector<float>(64, 0.1F));
  bool exhaust = true;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &exhaust;
  hooks.exhaustUnloadReceiptJournal = &exhaustUnloadReceiptJournal;
  auto backend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("old", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1).ok);
  CHECK(session.claimGeneration(2));
  const auto rejected = session.unloadWithCleanup(2);
  CHECK(!rejected.playback.ok &&
        rejected.playback.error ==
            singz::NativePlaybackError::ResourceExhausted &&
        rejected.cleanup.safety ==
            singz::NativePlaybackCleanupSafety::Uncertain &&
        !rejected.cleanup.globallyComplete());
  exhaust = false;
  const auto repeated = session.unloadWithCleanup(2);
  CHECK(repeated.playback.error == rejected.playback.error &&
        repeated.cleanup.safety == rejected.cleanup.safety &&
        !repeated.cleanup.globallyComplete());
  std::remove(wav.c_str());
}

void processOwnershipCoordinatorHandoff() {
  auto backendA = std::make_unique<ManualOutputBackend>();
  auto backendB = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession a(std::move(backendA));
  singz::NativePlaybackSession b(std::move(backendB));
  std::atomic<uint32_t> ready{0};
  std::atomic<bool> go{false};
  singz::NativePlaybackResult claimA;
  singz::NativePlaybackResult claimB;
  std::thread threadA([&] {
    ready.fetch_add(1, std::memory_order_release);
    while (!go.load(std::memory_order_acquire))
      std::this_thread::yield();
    claimA = a.claimGeneration(1, 0);
  });
  std::thread threadB([&] {
    ready.fetch_add(1, std::memory_order_release);
    while (!go.load(std::memory_order_acquire))
      std::this_thread::yield();
    claimB = b.claimGeneration(1, 0);
  });
  while (ready.load(std::memory_order_acquire) != 2)
    std::this_thread::yield();
  go.store(true, std::memory_order_release);
  threadA.join();
  threadB.join();
  CHECK(claimA.ok != claimB.ok);
  singz::NativePlaybackSession *owner = claimA.ok ? &a : &b;
  singz::NativePlaybackSession *rejected = claimA.ok ? &b : &a;
  const auto rejectedClaim = claimA.ok ? claimB : claimA;
  CHECK(rejectedClaim.error == singz::NativePlaybackError::ResourceExhausted);
  CHECK(rejected->failPrepareAdmission(
                    1, singz::NativePlaybackError::DecodeFailure)
                .error == singz::NativePlaybackError::InvalidGeneration &&
        rejected->unload(1).error ==
            singz::NativePlaybackError::InvalidGeneration &&
        rejected->cleanupProof(1).safety ==
            singz::NativePlaybackCleanupSafety::NotOwned);

  CHECK(
      owner->failPrepareAdmission(1, singz::NativePlaybackError::DecodeFailure)
          .error == singz::NativePlaybackError::DecodeFailure);
  CHECK(owner->unload(1).ok);
  const auto lease = owner->cleanupProof(1);
  const auto repeated = owner->cleanupProof(1);
  CHECK(lease.globallyComplete() && lease.handoffLease != 0 &&
        lease.coordinatorState ==
            singz::NativePlaybackCoordinatorState::FallbackLeased &&
        repeated.handoffLease == lease.handoffLease &&
        repeated.coordinatorEpoch == lease.coordinatorEpoch);

  CHECK(rejected->claimGeneration(2, 0).error ==
            singz::NativePlaybackError::ResourceExhausted &&
        rejected->claimGeneration(2, lease.handoffLease + 1).error ==
            singz::NativePlaybackError::InvalidGeneration);
  const auto transferred = rejected->claimGeneration(2, lease.handoffLease);
  CHECK(transferred.ok);
  CHECK(owner->claimGeneration(2, lease.handoffLease).error ==
        singz::NativePlaybackError::ResourceExhausted);
  CHECK(rejected->unload(2).ok);
}

void handoffLeaseSerialExhaustionFailsClosed() {
  const std::string wav = writeWav("deferred-lease-exhaustion.wav", 1,
                                   std::vector<float>(64, 0.1F));
  bool exhaust = true;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &exhaust;
  hooks.exhaustHandoffLeaseSerial = &exhaustHandoffLeaseSerial;
  auto backend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("old", wav));
  CHECK(session.prepare(config(), std::move(lanes), 1).ok);
  CHECK(session.claimGeneration(2));
  CHECK(session.unloadWithCleanup(2).playback.ok);
  const auto retired = session.unloadWithCleanup(1);
  CHECK(!retired.playback.ok && retired.playback.generation == 1 &&
        retired.playback.error ==
            singz::NativePlaybackError::ResourceExhausted &&
        retired.cleanup.generation == 2);
  const auto retiredRetry = session.unloadWithCleanup(1);
  CHECK(retiredRetry.playback.error == retired.playback.error &&
        retiredRetry.cleanup.error == retired.cleanup.error &&
        retiredRetry.cleanup.coordinatorEpoch ==
            retired.cleanup.coordinatorEpoch);
  const auto exhausted = session.cleanupProof(1);
  CHECK(exhausted.safety == singz::NativePlaybackCleanupSafety::NotOwned &&
        !exhausted.globallyComplete());
  const auto newerExhausted = session.cleanupProof(2);
  CHECK(
      newerExhausted.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
      newerExhausted.error == singz::NativePlaybackError::ResourceExhausted &&
      newerExhausted.handoffLease == 0 && !newerExhausted.globallyComplete() &&
      newerExhausted.coordinatorState ==
          singz::NativePlaybackCoordinatorState::NativeOwned);
  auto otherBackend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession other(std::move(otherBackend));
  CHECK(other.claimGeneration(1, 0).error ==
        singz::NativePlaybackError::ResourceExhausted);
  std::remove(wav.c_str());
}

void staleRetirementFinalizesDeferredProofWithoutOldUnload() {
  const std::string wav =
      writeWav("stale-deferred-proof.wav", 1, std::vector<float>(64, 0.1F));
  StaleTeardownLatch latch;
  singz::NativePlaybackTestHooks hooks{blockStaleTeardown, &latch};
  auto backend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  CHECK(session.claimGeneration(1));
  singz::NativePlaybackResult preparingResult;
  std::thread preparing([&] {
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("stale", wav));
    preparingResult = session.prepare(config(), std::move(lanes), 1);
  });
  waitStaleLatch(&latch, true);
  CHECK(session.claimGeneration(2));
  releaseStaleLatch(&latch, true);
  waitStaleLatch(&latch, false);
  const auto deferred = session.unloadWithCleanup(2);
  CHECK(deferred.playback.ok && !deferred.cleanup.globallyComplete());
  releaseStaleLatch(&latch, false);
  preparing.join();
  CHECK(preparingResult.error == singz::NativePlaybackError::Cancelled);
  const auto proof = session.cleanupProof(2);
  CHECK(proof.globallyComplete() && proof.handoffLease != 0 &&
        proof.generation == 2 &&
        session.cleanupProof(1).safety ==
            singz::NativePlaybackCleanupSafety::NotOwned);
  CHECK(session.claimGeneration(3, proof.handoffLease).ok);
  CHECK(session.unload(3).ok);
  std::remove(wav.c_str());
}

void boundedQuarantinePoisonsFuturePrepare() {
  const std::string wav =
      writeWav("bounded-quarantine.wav", 1, std::vector<float>(32, 0.1F));
  StaleTeardownLatch teardown;
  teardown.failShutdown = true;
  singz::NativePlaybackTestHooks hooks{};
  hooks.context = &teardown;
  hooks.failRunnerShutdown = &failStaleRunnerShutdown;
  auto backend = std::make_unique<ManualOutputBackend>();
  auto session = std::make_unique<singz::NativePlaybackSession>(
      std::move(backend), &hooks);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("a", wav));
  CHECK(session->prepare(config(), std::move(lanes), 1).ok);
  CHECK(session->claimGeneration(2));
  CHECK(session->unload(2).ok);
  const auto failed = session->unload(1);
  CHECK(failed.error == singz::NativePlaybackError::GraphFailure &&
        failed.state == singz::NativePlaybackState::Quarantined &&
        session->status().retainedBytes != 0);
  const auto cleanup = session->cleanupProof(2);
  CHECK(cleanup.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
        cleanup.error == singz::NativePlaybackError::TeardownUncertain &&
        cleanup.state == singz::NativePlaybackState::Quarantined &&
        cleanup.retainedBytes != 0 && cleanup.processQuarantineReserved &&
        cleanup.handoffLease == 0 && !cleanup.globallyComplete());

  zdsp::test::resetAllocationTrap();
  zdsp::test::setAllocationTrapEnabled(true);
  session.reset();
  zdsp::test::setAllocationTrapEnabled(false);
  CHECK(zdsp::test::trappedAllocationCount() == 0);

  auto rejectedBackend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *rejectedFake = rejectedBackend.get();
  singz::NativePlaybackSession rejected(std::move(rejectedBackend));
  auto rejectedLanes = std::vector<singz::NativePlaybackLaneSource>{};
  rejectedLanes.push_back(lane("a", wav));
  const auto result = rejected.prepare(config(), std::move(rejectedLanes), 2);
  CHECK(result.error == singz::NativePlaybackError::TeardownUncertain &&
        result.state == singz::NativePlaybackState::Unloaded &&
        rejected.status().retainedBytes == 0 && rejectedFake->opens == 0 &&
        rejectedFake->starts == 0);
  CHECK(rejected.unload(2).error ==
        singz::NativePlaybackError::InvalidGeneration);
  const auto poisonedProof = rejected.cleanupProof(2);
  CHECK(poisonedProof.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
        poisonedProof.error == singz::NativePlaybackError::TeardownUncertain &&
        poisonedProof.processQuarantinePoisoned &&
        !poisonedProof.processQuarantineReserved &&
        poisonedProof.processQuarantineRetainedBytes != 0 &&
        poisonedProof.retainedBytes >=
            poisonedProof.processQuarantineRetainedBytes &&
        !poisonedProof.globallyComplete());
  std::remove(wav.c_str());
}

void staleRetirementFailurePoisonsExactReservation() {
  const std::string wav =
      writeWav("stale-retirement-poison.wav", 1, std::vector<float>(64, 0.1F));
  StaleTeardownLatch latch;
  latch.failShutdown = true;
  singz::NativePlaybackTestHooks hooks{blockStaleTeardown, &latch, nullptr,
                                       &failStaleRunnerShutdown};
  auto backend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession session(std::move(backend), &hooks);
  CHECK(session.claimGeneration(1));
  singz::NativePlaybackResult result;
  std::thread preparing([&] {
    auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
    lanes.push_back(lane("stale", wav));
    result = session.prepare(config(), std::move(lanes), 1);
  });
  waitStaleLatch(&latch, true);
  CHECK(session.claimGeneration(2));
  releaseStaleLatch(&latch, true);
  waitStaleLatch(&latch, false);

  CHECK(session.unload(1).ok);
  const auto retiring = session.cleanupProof(1);
  CHECK(retiring.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
        retiring.processQuarantineReserved && retiring.retainedBytes != 0 &&
        !retiring.globallyComplete());
  CHECK(session.claimGeneration(3));
  releaseStaleLatch(&latch, false);
  preparing.join();

  CHECK(result.error == singz::NativePlaybackError::GraphFailure &&
        session.status().state == singz::NativePlaybackState::Unloaded &&
        session.status().generation == 0);
  const auto poisoned = session.cleanupProof(1);
  CHECK(poisoned.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
        poisoned.error == singz::NativePlaybackError::TeardownUncertain &&
        poisoned.processQuarantinePoisoned &&
        poisoned.processQuarantineRetainedBytes != 0 &&
        !poisoned.processQuarantineReserved && !poisoned.globallyComplete());

  auto newer = std::vector<singz::NativePlaybackLaneSource>{};
  newer.push_back(lane("newer", wav));
  CHECK(session.prepare(config(), std::move(newer), 3).error ==
        singz::NativePlaybackError::TeardownUncertain);
  CHECK(session.unload(3).ok);
  const auto newerProof = session.cleanupProof(3);
  CHECK(newerProof.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
        newerProof.processQuarantinePoisoned && !newerProof.globallyComplete());
  std::remove(wav.c_str());
}

void providerDisposeFailureRetainsOwnershipAndPoisonsReopen() {
  const std::string wav =
      writeWav("provider-dispose-failure.wav", 1, std::vector<float>(64, 0.1F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  auto session =
      std::make_unique<singz::NativePlaybackSession>(std::move(backend));
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("a", wav));
  CHECK(session->prepare(config(), std::move(lanes), 1).ok);
  CHECK(session->openOutput(1).ok && session->start(1).ok);
  // The fake Error state models RemoteIO stop/dispose uncertainty. It is not
  // a quiescence proof, so the host marker and decoded graph stay owned.
  fake->uncertainStop = true;
  const auto failed = session->unloadWithCleanup(1);
  CHECK(
      !failed.playback.ok &&
      failed.playback.error == singz::NativePlaybackError::TeardownUncertain &&
      failed.cleanup.safety == singz::NativePlaybackCleanupSafety::Uncertain &&
      failed.cleanup.physicalOwnershipRetained &&
      failed.cleanup.handoffLease == 0 && !failed.cleanup.globallyComplete());
  auto observerBackend = std::make_unique<ManualOutputBackend>();
  singz::NativePlaybackSession observer(std::move(observerBackend));
  CHECK(observer.claimGeneration(1, 0).error ==
        singz::NativePlaybackError::ResourceExhausted);
  session.reset();
  auto rejectedBackend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *rejectedFake = rejectedBackend.get();
  singz::NativePlaybackSession rejected(std::move(rejectedBackend));
  auto rejectedLanes = std::vector<singz::NativePlaybackLaneSource>{};
  rejectedLanes.push_back(lane("b", wav));
  CHECK(rejected.prepare(config(), std::move(rejectedLanes), 2).error ==
            singz::NativePlaybackError::TeardownUncertain &&
        rejectedFake->opens == 0 &&
        rejected.cleanupProof(2).processQuarantinePoisoned);
  std::remove(wav.c_str());
}

void portableGraphDocumentMaterializesActualTopology() {
  singz::NativePlaybackGraphContext context;
  context.outputChannels = 2;
  context.lanes.push_back({"voice", 1, false});
  singz::NativePlaybackGraphDocument document =
      singz::synthesizeNativePlaybackGraphDocument(context);
  const auto *documentMaster =
      documentNode(document, singz::kGraphTypeGain, "song-master");
  const auto *documentLimiter =
      documentNode(document, singz::kGraphTypeSafetyLimiter);
  CHECK(documentMaster != nullptr && documentLimiter != nullptr);
  const uint64_t documentMasterId = documentMaster->id;
  const uint64_t documentLimiterId = documentLimiter->id;

  singz::NativePlaybackGraphNode trim;
  trim.id = 9000;
  trim.type = singz::kGraphTypeGain;
  trim.typeVersion = 1;
  trim.execution = "builtin";
  trim.unavailable = singz::NativePlaybackGraphUnavailablePolicy::Silence;
  trim.inputs.push_back({"in", 2});
  trim.outputs.push_back({"out", 2});
  trim.parameters.push_back({"gain", 0.5});
  document.nodes.insert(document.nodes.end() - 2, trim);
  const auto masterToLimiter = std::find_if(
      document.connections.begin(), document.connections.end(),
      [documentMasterId, documentLimiterId](const auto &connection) {
        return connection.from.node == documentMasterId &&
               connection.to.node == documentLimiterId;
      });
  CHECK(masterToLimiter != document.connections.end());
  masterToLimiter->to = {9000, "in"};
  document.connections.push_back(
      {{9000, "out"}, {documentLimiterId, "in"}});
  CHECK(document.nodes.size() == 8 && document.connections.size() == 7);

  const auto materialized =
      singz::materializeNativePlaybackGraphDocument(document, context);
  CHECK(materialized.ok() &&
        materialized.graph.nodes.size() == document.nodes.size() &&
        materialized.graph.connections.size() == document.connections.size() &&
        materialized.graph.nodes[materialized.graph.nodes.size() - 3]
                .document.id == 9000);

  const std::string wav = writeWav(
      "portable-graph-document.wav", 1, std::vector<float>(1024, 0.4F));
  auto backend = std::make_unique<ManualOutputBackend>();
  ManualOutputBackend *fake = backend.get();
  singz::NativePlaybackSession session(std::move(backend));
  singz::NativePlaybackPrepareConfig request = config();
  request.graphDocument = std::move(document);
  auto lanes = std::vector<singz::NativePlaybackLaneSource>{};
  lanes.push_back(lane("voice", wav));
  CHECK(session.prepare(std::move(request), std::move(lanes), 51).ok);
  const auto prepared = session.status();
  const auto &snapshot = graphSnapshot(prepared);
  const auto trimStatus = std::find_if(
      snapshot.nodes.begin(), snapshot.nodes.end(),
      [](const auto &value) { return value.id == 9000; });
  CHECK(trimStatus != snapshot.nodes.end() &&
        trimStatus->kind == singz::NativePlaybackGraphNodeKind::Gain &&
        graphConnection(snapshot, documentMasterId, 9000) != nullptr &&
        graphConnection(snapshot, 9000, documentLimiterId) != nullptr &&
        prepared.topology.find("song gain→gain") != std::string::npos);
  CHECK(session.openOutput(51).ok && session.start(51).ok);
  CHECK(fake->drive(64));
  CHECK(near(fake->left[0], pcm16(0.4F) * 0.5F, 0.0002F));
  CHECK(session.unload(51).ok);
  std::remove(wav.c_str());

  singz::NativePlaybackGraphDocument invalid =
      singz::synthesizeNativePlaybackGraphDocument(context);
  const auto *invalidMaster =
      documentNode(invalid, singz::kGraphTypeGain, "song-master");
  const auto *invalidLimiter =
      documentNode(invalid, singz::kGraphTypeSafetyLimiter);
  CHECK(invalidMaster != nullptr && invalidLimiter != nullptr);
  const uint64_t invalidMasterId = invalidMaster->id;
  const uint64_t invalidLimiterId = invalidLimiter->id;
  const auto songIntoMaster = std::find_if(
      invalid.connections.begin(), invalid.connections.end(),
      [invalidMasterId](const auto &connection) {
        return connection.to.node == invalidMasterId;
      });
  CHECK(songIntoMaster != invalid.connections.end());
  songIntoMaster->from = {invalidLimiterId, "out"};
  CHECK(singz::materializeNativePlaybackGraphDocument(invalid, context).error ==
        singz::NativePlaybackGraphDocumentError::UnsupportedSemanticTopology);

  invalid = singz::synthesizeNativePlaybackGraphDocument(context);
  invalid.nodes.front().outputs.front().channels = 65;
  CHECK(singz::materializeNativePlaybackGraphDocument(invalid, context).error ==
        singz::NativePlaybackGraphDocumentError::InvalidPort);

  invalid = singz::synthesizeNativePlaybackGraphDocument(context);
  invalid.nodes.front().typeVersion = 0;
  CHECK(singz::materializeNativePlaybackGraphDocument(invalid, context).error ==
        singz::NativePlaybackGraphDocumentError::InvalidNode);

  singz::NativePlaybackGraphContext timePitchContext = context;
  timePitchContext.needsTimePitch = true;
  invalid = singz::synthesizeNativePlaybackGraphDocument(timePitchContext);
  const auto *timePitchSongMix = documentNode(
      invalid, singz::kGraphTypeMix, nullptr, nullptr, "lane:voice");
  const auto *timePitchMaster =
      documentNode(invalid, singz::kGraphTypeGain, "song-master");
  CHECK(timePitchSongMix != nullptr && timePitchMaster != nullptr);
  const uint64_t timePitchSongMixId = timePitchSongMix->id;
  const uint64_t timePitchMasterId = timePitchMaster->id;
  singz::NativePlaybackGraphNode unmodelledAnchorGain = trim;
  unmodelledAnchorGain.id = 9001;
  invalid.nodes.push_back(unmodelledAnchorGain);
  const auto mixIntoMaster = std::find_if(
      invalid.connections.begin(), invalid.connections.end(),
      [timePitchSongMixId, timePitchMasterId](const auto &connection) {
        return connection.from.node == timePitchSongMixId &&
               connection.to.node == timePitchMasterId;
      });
  CHECK(mixIntoMaster != invalid.connections.end());
  mixIntoMaster->to = {9001, "in"};
  invalid.connections.push_back({{9001, "out"}, {timePitchMasterId, "in"}});
  CHECK(singz::materializeNativePlaybackGraphDocument(invalid,
                                                       timePitchContext)
            .error ==
        singz::NativePlaybackGraphDocumentError::UnsupportedSemanticTopology);

  singz::NativePlaybackGraphContext maximumContext;
  maximumContext.outputChannels = 2;
  maximumContext.hasReference = true;
  maximumContext.hasTraining = true;
  maximumContext.needsTimePitch = true;
  for (uint32_t index = 0; index < singz::kNativePlaybackMaximumLanes; ++index)
    maximumContext.lanes.push_back(
        {"lane-" + std::to_string(index), 1, true});
  const singz::NativePlaybackGraphDocument maximumDocument =
      singz::synthesizeNativePlaybackGraphDocument(maximumContext);
  CHECK(singz::synthesizedNativePlaybackGraphNodeCount(maximumContext) == 74 &&
        maximumDocument.nodes.size() == 74 &&
        maximumDocument.nodes.size() <=
            singz::kNativePlaybackMaximumGraphNodes &&
        singz::materializeNativePlaybackGraphDocument(maximumDocument,
                                                       maximumContext)
            .ok());
}

void serviceMasterPinsOnlyTheAppGainAndPreservesTiming() {
  const std::string wav = writeWav("service-master.wav", 1, std::vector<float>(65536, 0.125F));
  for (double rate : {1.0, 1.25}) {
    uint64_t expectedGraphLatency = 0, expectedPresentation = 0;
    int64_t expectedAudible = 0;
    for (bool serviceMaster : {false, true}) {
      auto backend = std::make_unique<ManualOutputBackend>();
      auto* fake = backend.get();
      singz::NativePlaybackSession session(std::move(backend));
      auto request = config(); request.masterGain = 0.25F;
      request.serviceOwnsMasterGain = serviceMaster; request.playbackRate = rate;
      std::vector<singz::NativePlaybackLaneSource> lanes;
      lanes.push_back(lane("song", wav));
      CHECK(session.prepare(std::move(request), std::move(lanes), 1).ok);
      CHECK(session.openOutput(1).ok && session.start(1).ok);
      for (unsigned i = 0; i < 24; ++i) CHECK(fake->drive(256));
      const auto status = session.status();
      if (rate == 1.0) CHECK(near(fake->left[255], pcm16(0.125F) * (serviceMaster ? 1.0F : 0.25F), 1e-6F));
      CHECK(status.masterGain == 0.25F);
      if (!serviceMaster) {
        expectedGraphLatency = status.graphLatencyFrames;
        expectedPresentation = status.presentationLatencyFrames;
        expectedAudible = status.audibleProjectFrame;
      } else {
        CHECK(status.graphLatencyFrames == expectedGraphLatency);
        CHECK(status.presentationLatencyFrames == expectedPresentation);
        CHECK(status.audibleProjectFrame == expectedAudible);
      }
      CHECK(session.setMasterGain(1, 2.0F).ok);
      CHECK(fake->drive(256));
      if (rate == 1.0) CHECK(near(fake->left[255], pcm16(0.125F) * (serviceMaster ? 1.0F : 2.0F), 1e-6F));
      CHECK(session.status().masterGain == 2.0F);
      CHECK(session.unload(1).ok);
    }
  }
  std::remove(wav.c_str());
}

void injectedServiceOwnsMasterAndMetersWithoutTouchingSingleton() {
  auto& process = singz::sharedAudioService();
  auto processBackend = std::make_unique<ManualOutputBackend>();
  auto* processFake = processBackend.get();
  CHECK(process.configureProvider(std::move(processBackend), "injection-singleton", true).ok);
  CHECK(process.setMasterGain(0.75F));
  const auto additive = [](void*, const singz::AudioHostRenderBlock& block) noexcept {
    for (uint32_t ch = 0; ch < block.outputChannels; ++ch)
      for (uint32_t f = 0; f < block.frames; ++f) block.output[ch][f] += 0.125F;
    return true;
  };
  process.setTrainingRenderer(additive, nullptr);
  CHECK(process.ensureOutput().ok && processFake->drive(256));
  const auto singletonMeter = process.outputMeter();
  const auto singletonReset = process.masterMeterState().resetEpoch.load();
  const auto path = writeWav("injected-service.wav", 1, std::vector<float>(4096, 0.4F));
  {
    auto backend = std::make_unique<ManualOutputBackend>(); auto* fake = backend.get();
    singz::SharedAudioService isolated(std::move(backend), "injection-local");
    singz::NativePlaybackSession session(isolated.playbackBackend(nullptr, "injection-local"), isolated);
    auto request = config(); request.serviceOwnsMasterGain = true; request.masterGain = 0.25F;
    std::vector<singz::NativePlaybackLaneSource> sources; sources.push_back(lane("song", path));
    CHECK(session.prepare(request, std::move(sources), 1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok && fake->drive(256));
    CHECK(near(fake->left[255], pcm16(0.4F) * 0.25F, 1e-6F));
    CHECK(near(session.outputMeter().peak, isolated.outputMeter().peak, 1e-6F));
    CHECK(near(session.status().outputPeak, isolated.outputMeter().peak, 1e-6F));
    CHECK(isolated.masterMeterState().songPeak.load() != nullptr);
    CHECK(process.masterMeterState().songPeak.load() == nullptr);
    CHECK(session.setMasterGain(1, 0.5F).ok && fake->drive(256));
    CHECK(near(fake->left[255], pcm16(0.4F) * 0.5F, 1e-6F));
    CHECK(session.unload(1).ok);
    CHECK(near(session.outputMeter().peak, isolated.outputMeter().peak, 1e-6F));
    CHECK(near(session.status().outputPeak, isolated.outputMeter().peak, 1e-6F));
  }
  CHECK(process.masterMeterState().resetEpoch.load() == singletonReset);
  CHECK(process.outputMeter().callbacks == singletonMeter.callbacks);
  CHECK(processFake->drive(256));
  CHECK(near(processFake->left[255], 0.125F * 0.75F, 1e-6F));
  // The zero-argument constructor still reads the singleton meter after a
  // service-master preparation. It never opens its platform backend here.
  {
    singz::NativePlaybackSession defaults;
    auto request = config(); request.serviceOwnsMasterGain = true;
    std::vector<singz::NativePlaybackLaneSource> sources; sources.push_back(lane("song", path));
    CHECK(defaults.prepare(request, std::move(sources), 1).ok);
    CHECK(defaults.unload(1).ok);
    CHECK(near(defaults.outputMeter().peak, process.outputMeter().peak, 1e-6F));
  }
  process.clearTrainingRenderer(); process.parkOutput(); CHECK(process.setMasterGain(1));
  std::remove(path.c_str());
}

void songVolumeIsAppliedOnceThroughTheSharedService() {
  auto physical = std::make_unique<ManualOutputBackend>();
  auto* fake = physical.get();
  auto& service = singz::sharedAudioService();
  CHECK(service.configureProvider(std::move(physical), "service-master-test").ok);
  const std::string wav = writeWav("service-master-integration.wav", 1, std::vector<float>(4096, 0.125F));
  auto host = service.playbackBackend(std::make_unique<ManualOutputBackend>(), "service-master-test");
  singz::NativePlaybackSession session(std::move(host));
  uint64_t generation = 0;
  for (float gain : {0.25F, 1.0F, 2.0F}) {
    auto request = config(); request.masterGain = gain; request.serviceOwnsMasterGain = true;
    std::vector<singz::NativePlaybackLaneSource> lanes; lanes.push_back(lane("song", wav));
    CHECK(session.prepare(std::move(request), std::move(lanes), ++generation).ok);
    CHECK(session.openOutput(generation).ok && session.start(generation).ok);
    CHECK(fake->drive(256));
    for (unsigned frame = 128; frame < 256; ++frame) {
      CHECK(near(fake->left[frame], pcm16(0.125F) * gain, 1e-6F));
      CHECK(fake->left[frame] == fake->right[frame]);
    }
    CHECK(session.setMasterGain(generation, 0.5F).ok && fake->drive(256));
    CHECK(near(fake->left[255], pcm16(0.125F) * 0.5F, 1e-6F));
    CHECK(session.unload(generation).ok);
  }
  CHECK(service.setMasterGain(1));
  std::remove(wav.c_str());
}

void hotSongIsLimitedAfterTheServiceMaster() {
  const std::string wav = writeWav("hot-service-master.wav", 1, std::vector<float>(4096, 0.95F));
  unsigned route = 0;
  const auto render = [&](bool serviceMaster, float gain,
                          std::optional<float> authoredCeiling = {},
                          unsigned laneCount = 1) {
    auto physical = std::make_unique<ManualOutputBackend>();
    auto* fake = physical.get();
    std::unique_ptr<singz::AudioHostBackend> host;
    if (serviceMaster) {
      auto& service = singz::sharedAudioService();
      const std::string provider = "hot-master-" + std::to_string(++route);
      CHECK(service.configureProvider(std::move(physical), provider).ok);
      host = service.playbackBackend(std::make_unique<ManualOutputBackend>(), provider);
    } else {
      host = std::move(physical);
    }
    singz::NativePlaybackSession session(std::move(host));
    auto request = config();
    request.masterGain = gain; request.serviceOwnsMasterGain = serviceMaster;
    std::vector<singz::NativePlaybackLaneSource> lanes;
    singz::NativePlaybackGraphContext context;
    context.outputChannels = 2;
    for (unsigned i = 0; i < laneCount; ++i) {
      const std::string name = "hot-" + std::to_string(i);
      lanes.push_back(lane(name.c_str(), wav));
      context.lanes.push_back({name, 1, false});
    }
    if (authoredCeiling) {
      auto document = singz::synthesizeNativePlaybackGraphDocument(context);
      // The synthesized output limiter is immediately before physical output.
      document.nodes[document.nodes.size() - 2].parameters = {{"ceiling", *authoredCeiling}};
      request.graphDocument = std::move(document);
    }
    CHECK(session.prepare(std::move(request), std::move(lanes), 1).ok);
    CHECK(session.openOutput(1).ok && session.start(1).ok && fake->drive(256));
    // The service meter must remain available after graph-ceiling bypass.
    CHECK(session.outputMeter().available && session.outputMeter().peak > 0.4F);
    std::array<float, 128> output{};
    std::copy_n(fake->left.begin() + 128, output.size(), output.begin());
    CHECK(session.unload(1).ok);
    return output;
  };
  const auto reduced = render(true, 0.5F);
  CHECK(near(reduced[0], pcm16(0.95F) * 0.5F, 1e-6F) && "hot master attenuation");
  for (float sample : reduced) CHECK(near(sample, 0.475F, 2e-5F));
  CHECK(reduced == render(false, 0.5F));
  // Unity is bit-identical even when the raw song exceeds the old ceiling.
  CHECK(render(true, 1.0F) == render(false, 1.0F));
  // A sum above unity must also survive until attenuation (not clamp at 1).
  CHECK(render(true, 0.25F, {}, 2) == reduced);
  // The service ceiling is final, including documents authoring 0 dBFS.
  const auto authoredUnity = render(true, 1.0F, 1.0F);
  for (float sample : authoredUnity) CHECK(sample == singz::kServiceMasterCeiling);
  CHECK(render(true, 0.5F, 1.0F) == reduced);
  const auto nonServiceAuthored = render(false, 1.0F, 1.0F);
  for (float sample : nonServiceAuthored) CHECK(sample == pcm16(0.95F));
  CHECK(singz::sharedAudioService().setMasterGain(1));
  std::remove(wav.c_str());
}

void serviceMasterMeterReportsDeviceOutput() {
  const auto hot = writeWav("service-meter-hot.wav", 1, std::vector<float>(4096, 0.95F));
  const auto quiet = writeWav("service-meter-quiet.wav", 1, std::vector<float>(4096, 0.4F));
  unsigned route = 0;
  for (const auto& [gain, path, expected, clips] : {
           std::tuple{0.5F, hot, pcm16(0.95F) * 0.5F, 0u},
           std::tuple{4.0F, quiet, singz::kServiceMasterCeiling, 1u},
           std::tuple{1.0F, quiet, pcm16(0.4F), 0u},
           std::tuple{1.0F, hot, singz::kServiceMasterCeiling, 1u}}) {
    auto physical = std::make_unique<ManualOutputBackend>(); auto* fake = physical.get();
    auto& service = singz::sharedAudioService();
    const std::string provider = "service-meter-" + std::to_string(++route);
    CHECK(service.configureProvider(std::move(physical), provider).ok);
    CHECK(service.setMasterGain(gain) && service.ensureOutput().ok);
    CHECK(fake->drive(256)); // Settle the volume ramp while the bus is silent.
    auto host = service.playbackBackend(std::make_unique<ManualOutputBackend>(), provider);
    singz::NativePlaybackSession session(std::move(host));
    const auto prepare = [&](uint64_t generation) {
      auto request = config(); request.masterGain = gain; request.serviceOwnsMasterGain = true;
      std::vector<singz::NativePlaybackLaneSource> lanes; lanes.push_back(lane("song", path));
      CHECK(session.prepare(std::move(request), std::move(lanes), generation).ok);
      CHECK(session.status().outputPeak == 0 && session.status().outputClippedBlocks == 0);
      CHECK(session.outputMeter().clippedBlocks == 0);
      CHECK(session.openOutput(generation).ok && session.start(generation).ok);
    };
    prepare(1);
    CHECK(fake->drive(256));
    const auto meter = session.outputMeter(); const auto status = session.status();
    CHECK(meter.available && near(meter.peak, expected, 1e-6F) && "service output meter peak");
    CHECK(meter.clippedBlocks == clips && "service output meter clip count");
    CHECK(status.outputPeak == meter.peak && status.outputClippedBlocks == clips);
    CHECK(near(meter.rms, expected, 1e-6F));
    CHECK(session.pause(1).ok && session.resume(1).ok);
    CHECK(session.status().outputClippedBlocks == clips); // Observations/transport never consume/reset.
    CHECK(session.outputMeter().clippedBlocks == clips);
    CHECK(fake->drive(256));
    CHECK(session.status().outputClippedBlocks == 2 * clips);
    uint64_t generation = 1;
    if (clips) {
      auto replacement = config(); replacement.masterGain = gain;
      replacement.serviceOwnsMasterGain = true; replacement.swapFromGeneration = 1;
      replacement.preparedStartProjectFrame = 512;
      std::vector<singz::NativePlaybackLaneSource> lanes; lanes.push_back(lane("song", path));
      CHECK(session.prepare(std::move(replacement), std::move(lanes), 2).ok);
      CHECK(session.status().outputClippedBlocks == 2); // Armed candidate did not reset the old meter.
      CHECK(fake->drive(256));
      CHECK(session.status().outputClippedBlocks == 1); // Reset belongs to the first incoming block.
      generation = 2;
    }
    CHECK(session.unload(generation).ok);
    CHECK(session.outputMeter().available && session.outputMeter().generation == 0);
    CHECK(session.status().outputPeak == service.outputMeter().peak);
    prepare(++generation); // A new graph starts a new counter, despite the live shared bus.
    CHECK(fake->drive(256));
    CHECK(session.status().outputClippedBlocks == clips);
    // Publications retain the graph counter's uint32 saturation semantics.
    auto* graphClips = service.masterMeterState().songClips.load(std::memory_order_relaxed);
    CHECK(graphClips != nullptr);
    graphClips->store(UINT32_MAX, std::memory_order_relaxed);
    CHECK(session.status().outputClippedBlocks == UINT32_MAX);
    CHECK(session.outputMeter().clippedBlocks == UINT32_MAX);
    CHECK(fake->drive(256) && session.status().outputClippedBlocks == UINT32_MAX);
    CHECK(session.unload(generation).ok);
    const auto idle = [](void*, const singz::AudioHostRenderBlock& block) noexcept {
      for (uint32_t channel = 0; channel < block.outputChannels; ++channel)
        for (uint32_t frame = 0; frame < block.frames; ++frame)
          block.output[channel][frame] += 0.4F;
      return true;
    };
    service.setTrainingRenderer(idle, nullptr);
    CHECK(service.ensureOutput().ok && fake->drive(256));
    CHECK(near(session.outputMeter().peak, service.outputMeter().peak, 1e-6F));
    CHECK(session.status().outputClippedBlocks == 0);
    CHECK(session.outputMeter().clippedBlocks == 0);
    service.clearTrainingRenderer();
  }
  CHECK(singz::sharedAudioService().setMasterGain(1));
  std::remove(hot.c_str()); std::remove(quiet.c_str());
}

void idleMeterDoesNotCarryClipsIntoTheNextSong() {
  const auto hot = writeWav("idle-clips-hot.wav", 1, std::vector<float>(4096, 0.95F));
  const auto clean = writeWav("idle-clips-clean.wav", 1, std::vector<float>(4096, 0.4F));
  auto physical = std::make_unique<ManualOutputBackend>(); auto* fake = physical.get();
  auto& service = singz::sharedAudioService();
  CHECK(service.configureProvider(std::move(physical), "idle-clip-window").ok);
  CHECK(service.setMasterGain(1) && service.ensureOutput().ok && fake->drive(256));
  auto host = service.playbackBackend(std::make_unique<ManualOutputBackend>(), "idle-clip-window");
  singz::NativePlaybackSession session(std::move(host));
  const auto start = [&](uint64_t generation, const std::string& path) {
    auto request = config(); request.serviceOwnsMasterGain = true;
    std::vector<singz::NativePlaybackLaneSource> lanes; lanes.push_back(lane("song", path));
    CHECK(session.prepare(std::move(request), std::move(lanes), generation).ok);
    CHECK(session.status().outputClippedBlocks == 0);
    CHECK(session.openOutput(generation).ok && session.start(generation).ok);
  };
  const auto idle = [&] {
    CHECK(session.status().outputClippedBlocks == 0 && "song clip window ended");
    CHECK(session.outputMeter().clippedBlocks == 0);
    CHECK(session.status().outputPeak == service.outputMeter().peak);
  };
  start(1, hot);
  for (unsigned i = 0; i < 3; ++i) CHECK(fake->drive(256));
  CHECK(session.status().outputClippedBlocks == 3);
  CHECK(session.unload(1).ok); idle();
  start(2, clean); CHECK(fake->drive(256));
  CHECK(session.status().outputClippedBlocks == 0);
  CHECK(session.stop(2).ok && session.status().outputClippedBlocks == 0);
  const auto training = [](void*, const singz::AudioHostRenderBlock& block) noexcept {
    for (uint32_t channel = 0; channel < block.outputChannels; ++channel)
      for (uint32_t frame = 0; frame < block.frames; ++frame) block.output[channel][frame] += 0.95F;
    return true;
  };
  const auto before = service.outputMeter().clippedBlocks;
  service.setTrainingRenderer(training, nullptr);
  CHECK(service.ensureOutput().ok && fake->drive(256));
  CHECK(session.status().outputClippedBlocks == 0 && "stopped song clip window frozen");
  CHECK(session.outputMeter().clippedBlocks == 0);
  CHECK(session.unload(2).ok); idle();
  CHECK(service.outputMeter().clippedBlocks == before + 1); idle();
  service.clearTrainingRenderer();
  start(3, clean); CHECK(fake->drive(256));
  CHECK(session.status().outputClippedBlocks == 0);
  CHECK(session.unload(3).ok); idle();
  std::remove(hot.c_str()); std::remove(clean.c_str());
}

} // namespace

int main() {
  if (std::getenv("SINGZ_QUIET_PRESENTATION_REGRESSION_ONLY")) {
    quietSkipKeepsPausedPresentationHistory();
    return 0;
  }
  if (std::getenv("SINGZ_NATIVE_PLAYBACK_REGIONS") != nullptr) {
    resumeTicketAcknowledgesRegionFinishInTheSameCallback();
    nonLoopRegionsStopOnTheActualSampleBoundary();
    nonLoopRegionSurvivesRateSwapAndRetainedRestore();
    std::puts("native playback region tests: ok");
    return 0;
  }
  if (const char* only = std::getenv("SINGZ_STREAMING_STAGE_REGRESSION_ONLY")) {
    const std::string selection(only);
    if (selection != "timeout") {
      if (selection != "delay") streamingSeekReturnsBeforeDecoder();
      streamingSeekReturnsBeforeDecoder(true);
    }
    if (selection != "seek" && selection != "delay")
      streamingJumpTimeoutLandsUnstagedAtExactFrame();
    std::puts("streaming stage regressions: ok");
    return 0;
  }
  if (std::getenv("SINGZ_SERVICE_INJECTION_REGRESSION_ONLY")) {
    injectedServiceOwnsMasterAndMetersWithoutTouchingSingleton(); return 0;
  }
  playbackIsIndependentOfHostUptime();
  if (std::getenv("SINGZ_SERVICE_MASTER_IDLE_REGRESSION_ONLY")) {
    idleMeterDoesNotCarryClipsIntoTheNextSong(); return 0;
  }
  if (std::getenv("SINGZ_SERVICE_MASTER_METER_REGRESSION_ONLY")) {
    serviceMasterMeterReportsDeviceOutput(); return 0;
  }
  if (std::getenv("SINGZ_SERVICE_MASTER_HOT_REGRESSION_ONLY")) {
    hotSongIsLimitedAfterTheServiceMaster(); return 0;
  }
  if (std::getenv("SINGZ_SERVICE_MASTER_REGRESSION_ONLY")) {
    serviceMasterPinsOnlyTheAppGainAndPreservesTiming(); songVolumeIsAppliedOnceThroughTheSharedService(); return 0;
  }
  if(std::getenv("SINGZ_MONO_PARITY_REGRESSION_ONLY")){monoStemAndVoiceTakeHaveIdenticalChannelLevels();return 0;}
  monoStemAndVoiceTakeHaveIdenticalChannelLevels();
  if(std::getenv("SINGZ_HELD_CAPACITY_REGRESSION_ONLY")){heldSongCapacitySurvivesSmallerGraphRequest();return 0;}

  if(std::getenv("SINGZ_REANCHOR_REGRESSION_ONLY")) {
    callbackPeriodChangesKeepTheSourceContinuous();aStaleReanchorNeverRewindsTheSource();return 0;
  }

  // Targeted mutation modes above must reach their own assertion before the
  // shared streaming/quiet prefix, which also exercises mono playback.
  nonLoopingRegionPastAStreamedLoopEndDoesNotStarve();
  quietGateSkipsOnlyAtRestAndEndsOnAnyWork();
  quietSkipKeepsTheClockAndResumesWithSound();
  quietSkipKeepsPausedPresentationHistory();
  pausedMidSongCountInGoesQuietAndStillLands();
  decodedSeekThenStopKeepsItsTimePitchBoundaryPrepared();
  streamingSeekReturnsBeforeDecoder();
  streamingSeekReturnsBeforeDecoder(true);
  streamingJumpTimeoutLandsUnstagedAtExactFrame();
  outputMeterSeparatesStereoEnergyFromPeaks();
  if (std::getenv("SINGZ_NATIVE_PLAYBACK_PROVIDER_DISPOSE_FAILURE") !=
      nullptr) {
    providerDisposeFailureRetainsOwnershipAndPoisonsReopen();
    std::puts("native playback provider dispose failure tests: ok");
    return 0;
  }
  if (std::getenv("SINGZ_NATIVE_PLAYBACK_STALE_RETIREMENT_FAILURE") !=
      nullptr) {
    staleRetirementFailurePoisonsExactReservation();
    std::puts("native playback stale retirement failure tests: ok");
    return 0;
  }
  if (std::getenv("SINGZ_NATIVE_PLAYBACK_QUARANTINED_SWAP") != nullptr) {
    aQuarantinedSwapKeepsRenderingAfterTheSessionIsGone();
    std::puts("native playback quarantined swap tests: ok");
    return 0;
  }
  // Repeat the shared streaming prefix without the unrelated full-session DSP
  // campaign; injected-failure modes above still execute their lifecycle test.
  if (std::getenv("SINGZ_NATIVE_PLAYBACK_STREAMING_ONLY") != nullptr) {
    std::puts("native playback streaming tests: ok");
    return 0;
  }
  injectedServiceOwnsMasterAndMetersWithoutTouchingSingleton();
  serviceMasterMeterReportsDeviceOutput();
  idleMeterDoesNotCarryClipsIntoTheNextSong();
  hotSongIsLimitedAfterTheServiceMaster();
  serviceMasterPinsOnlyTheAppGainAndPreservesTiming();
  songVolumeIsAppliedOnceThroughTheSharedService();
  heldSongCapacitySurvivesSmallerGraphRequest();
  callbackPeriodChangesKeepTheSourceContinuous();
  aStaleReanchorNeverRewindsTheSource();
  mixerEditsWithoutCallbacksKeepTheLatestValues();
  compositionAndLifetime();
  streamedLanesPlayTheSameAudioAsDecodedOnes();
  streamedJumpsNeverStarve();
  waveformEvictionPreservesPreparedCacheHits();
  laneWaveformSummaryAndCountInMeter();
  parallelLaneDecodeMatchesSequential();
  laneDecodePoolStaysInsideTheMemoryBudget();
  staleGenerationCommandsCannotDisturbTheLiveOne();
  decodedLaneRetentionAcrossRebuild();
  portableGraphDocumentMaterializesActualTopology();
  trainingDuckComposition();
  cueGraphTransportCompositionAndLifetime();
  countInLandsOnAnchorMidSong();
  countInEndingOnACallbackBoundaryReportsTheLanding();
  nativeReferencePreviewClickContract();
  transportControlKernelAndTelemetry();
  resumeAfterAQueuedSeekPlaysFromWhereTheSeekLands();
  twoSeeksInARowAfterTheSongRanOutStillRenderWithATimePitchStage();
  twoSeeksRacedAgainstTheCallbackNeverWedge();
  positionNowReadsTheCallbackWithoutTheControlLock();
  aHeldStreamKeepsTheGraphAndResumesInPlace();
  aSwapLandsOnTheRunningStreamWithoutAGap();
  aSwapWhilePausedLandsAtTheNextBlockAndKeepsTheFrame();
  stoppingDuringAnArmedSwapRetiresBothGraphs();
  aSwapIsRefusedWhereItCouldNotLand();
  aFailedOrCancelledSwapCandidateLeavesTheSongPlaying();
  aSwapWaitsOnAnOutgoingGenerationThatLatchedTerminal();
  aRateChangeSwapLandsOnItsAnchorFrame();
  aSwapArmedBehindAnUnappliedCommandLandsUnanchored();
  aLoopSurvivesARateSwapAcrossItsWrap();
  aSwapArmedTooLateLandsUnanchoredAndSaysSo();
  aSlowStretchPrimeStretchesTheLandingBudget();
  aSeamLandsExactlyOnceHoweverManyBlocksFollow();
  aSeekIsCountedWhateverItSharesItsCallbackWith();
  audibleProjectionWaitsForLatencyHistory();
  aLoopArmedAheadOfTheEarIsNotHeardYet();
  hostBoundariesWithoutSourceMovementKeepRendering();
  telemetryCollisionPublishesCoherentGeneration();
  preparedStartOverridePreservesRebuildPosition();
  resumeTicketAcknowledgesRegionFinishInTheSameCallback();
  nonLoopRegionsStopOnTheActualSampleBoundary();
  nonLoopRegionSurvivesRateSwapAndRetainedRestore();
  preparedInitialTransportIsAtomicAtFirstCallback();
  roundedWholeSongLoopsUseTheResampledTimeline();
  publicationAndCancellation();
  callbackTerminalLatch();
  outputClampAndStartLinearization();
  theOpenRouteCheckAsksOnlyThePreparedEndpoint();
  preparedGenerationResetsHostTelemetry();
  resourceAndAggregateBoundaries();
  admittedDescriptorFailureCleansUp();
  preconditionExceptionsDoNotRollbackActivePlayback();
  terminalFirstCauseAndPhysicalQuiescence();
  openExceptionAndFinalStopCause();
  bridgeMutationDeliveryCleanup();
  preparedWithoutOpenDoesNotTouchStaleHost();
  generationFailureAndTerminalMatrix();
  deferredClaimUnloadFinalizesAfterNormalRetirement();
  deferredUnloadReceiptJournalExhaustionIsFailClosed();
  staleRetirementFinalizesDeferredProofWithoutOldUnload();
  processOwnershipCoordinatorHandoff();
  processGlobalQuarantineProof();
  handoffLeaseSerialExhaustionFailsClosed();
  CHECK(std::string(singz::nativePlaybackSessionCapabilityTag()) ==
        "singz.native.playback-session.anchored-preview.v4");
  boundedQuarantinePoisonsFuturePrepare();
  std::puts("native playback session tests: ok");
  return 0;
}
