#include "playback_addon_bridge.h"
#if defined(SINGZ_BOX_LOOPZ_ROUTING)
#include "../playback/box_routing_owner.h"
#endif

#include "native_audio_ownership.h"
#include "training_audio_session.h"
#include "../playback/shared_audio_service.h"

#include <lane_measure.h>
#include <file_path.h>
#include <zcore/media/decoded_audio.h>
#include <native_playback_session.h>

#include <algorithm>
#include <atomic>
#include <charconv>
#include <cmath>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <initializer_list>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace singz {
namespace {

struct DesktopPlaybackOwner {
  std::mutex mutex;
  NativePlaybackSession session;
  NativeAudioOwnership *ownership{nullptr};
  DesktopPlaybackBackendFactory backendFactory{nullptr};
  uint64_t generation{0};
  uint64_t handoffLease{0};
  std::string provider;
  // A prepare runs on a libuv worker (see preparePlayback): decoding six
  // lanes takes seconds, and doing it on the JS thread froze the whole app.
  // At most ONE is ever in flight — a second is refused under `mutex` — so
  // the "chain one outstanding" ordering the design wants is structural
  // rather than a queue. `mutex` guards the bookkeeping either side of the
  // run and is NEVER held across it; the session does its own locking and
  // holds none of it while decoding, which is what leaves status() and the
  // commands answerable meanwhile.
  bool preparePending{false};
  uint64_t preparePendingGeneration{0};
  // Signalled by the worker when the prepare call itself returns, so a
  // teardown can wait for it without the JS thread's completion callback
  // having run. Deliberately its own mutex: the worker must be able to
  // signal without contending for the bookkeeping lock.
  std::mutex prepareMutex;
  std::condition_variable prepareIdle;
  bool prepareRunning{false};
};

DesktopPlaybackOwner playback;

// Session lifetime is the addon's static owner, including graph seams. The
// training renderer stores only this function pointer; it never borrows a
// prepared graph or copies a reference-counted owner on the render thread.

/**
 * Wait out an in-flight prepare, having first asked it to stop.
 *
 * Called before an unload and from the env cleanup hook. Cancellation is what
 * bounds the wait: `requestCancellation` takes neither the session's control
 * mutex nor anything the decode holds, the lane-decode pool polls it, and the
 * prepare then unwinds promptly instead of finishing a song nobody wants. A
 * queue alone would have made this WORSE than the synchronous code it
 * replaces — an unload merely queued behind a prepare is observed only once
 * the decode has finished, which turns a cancellable prepare into an
 * uncancellable one.
 */
void drainPendingPrepare() noexcept {
  uint64_t pending = 0;
  {
    std::lock_guard<std::mutex> lock(playback.prepareMutex);
    if (!playback.prepareRunning) return;
    pending = playback.preparePendingGeneration;
  }
  if (pending != 0) playback.session.requestCancellation(pending);
  // What this waits for is the WORKER, not the completion callback — and it
  // cannot be otherwise: `prepareComplete` runs on the JS thread, which is
  // the thread calling this, so waiting for it here would deadlock outright.
  // That is enough for what the drain is for: once `session.prepare` has
  // returned, no other thread is touching the session, which is what an
  // unload and an env teardown need. The window between the worker finishing
  // and its completion callback running is closed on the JS side instead,
  // and the two cases close differently. A FRESH start has no generation on
  // record yet, so nothing can name it: `capture.ts` refuses a second prepare
  // while one is pending and never unloads a generation it has not recorded.
  // A SEAM can be unloaded in that window — the running generation is still
  // the old one — and what saves it is that `armSwap` has already moved the
  // session's active generation to the candidate, so the late unload of the
  // old one fails `currentForCommand`, ownership is NOT released, and the
  // rekey in `prepareComplete` still succeeds. A change that let a stale
  // unload release ownership would break that silently.
  std::unique_lock<std::mutex> lock(playback.prepareMutex);
  // Bounded, though every path that sets the flag also clears it. A lost
  // signal here would otherwise hang the app on quit with no way out, and a
  // hung quit is a worse outcome than a worker the process outlives — the
  // wait is long enough that expiry means something is genuinely wrong, not
  // that a decode was slow.
  playback.prepareIdle.wait_for(lock, std::chrono::seconds(30),
                                [] { return !playback.prepareRunning; });
}

// ── The desktop open's lane measure ─────────────────────────────────────
//
// `measurePlaybackLanes({lanes: [{id, path}], peaksPerSecond, minimumPeaks,
// maximumPeaks[, statistics]})` reads every lane through the streaming source
// on a worker and answers with the header, the fine peaks, the seek-bar
// envelope and the whole-lane RMS (native/playback/lane_measure.h). It is what
// lets the renderer put a song on screen without decoding it through Chromium
// first, and it is a desktop-only export: the phones open on the project doc
// and let the feeder's background pass draw the bar.
//
// `statistics: false` asks for the header alone — frames, rate, channels,
// duration, and whether the lane can be streamed — with empty peaks and
// envelope and nothing read. The open waits for that and for nothing else;
// the statistics follow in a second call. A probe never polls the
// cancellation (there is no read to stop), so a later call cannot make an
// earlier probe answer `cancelled`; it only cancels a statistics scan.
//
// Independent of the graph: it takes no generation, holds neither `mutex`
// nor the session, and may run while a prepare does. At most one measure is
// CURRENT — a later call supersedes the earlier one, whose lanes then come
// back cancelled (the singer opened another song, and the renderer's load
// guard would drop that answer anyway) — and the env teardown cancels and
// waits for whichever is still running, since a worker that outlives the
// env would complete into it.
struct LaneMeasureOwner {
  std::mutex mutex;
  std::condition_variable idle;
  uint32_t running{0};
  uint64_t issued{0};
  std::atomic<uint64_t> current{0};
  std::atomic<bool> teardown{false};
};

LaneMeasureOwner laneMeasure;

struct MeasureJob {
  napi_deferred deferred{nullptr};
  napi_async_work work{nullptr};
  std::vector<LaneMeasureRequest> requests;
  std::vector<LaneMeasure> results;
  std::vector<std::string> pathFailures;
  uint64_t epoch{0};
};

bool measureCancelled(void *context) noexcept {
  const auto *job = static_cast<const MeasureJob *>(context);
  return laneMeasure.teardown.load(std::memory_order_acquire) ||
         laneMeasure.current.load(std::memory_order_acquire) != job->epoch;
}

void drainPendingMeasures() noexcept {
  laneMeasure.teardown.store(true, std::memory_order_release);
  std::unique_lock<std::mutex> lock(laneMeasure.mutex);
  // Bounded like the prepare's drain: cancellation is polled per block, so
  // a measure unwinds within one read of one lane.
  laneMeasure.idle.wait_for(lock, std::chrono::seconds(30),
                            [] { return laneMeasure.running == 0; });
}

napi_value makeUndefined(napi_env env) {
  napi_value value{};
  napi_get_undefined(env, &value);
  return value;
}

napi_value makeNull(napi_env env) {
  napi_value value{};
  napi_get_null(env, &value);
  return value;
}

napi_value makeString(napi_env env, const std::string &text) {
  napi_value value{};
  napi_create_string_utf8(env, text.c_str(), text.size(), &value);
  return value;
}

napi_value makeNumber(napi_env env, double number) {
  napi_value value{};
  napi_create_double(env, number, &value);
  return value;
}

napi_value makeBool(napi_env env, bool value) {
  napi_value result{};
  napi_get_boolean(env, value, &result);
  return result;
}

void setValue(napi_env env, napi_value object, const char *name,
              napi_value value) {
  napi_set_named_property(env, object, name, value);
}

void setCounter(napi_env env, napi_value object, const char *name,
                uint64_t value) {
  setValue(env, object, name, makeString(env, std::to_string(value)));
}

void setSignedCounter(napi_env env, napi_value object, const char *name,
                      int64_t value) {
  setValue(env, object, name, makeString(env, std::to_string(value)));
}

const char *playbackStateName(NativePlaybackState state) noexcept {
  switch (state) {
  case NativePlaybackState::Unloaded:
    return "unloaded";
  case NativePlaybackState::Preparing:
    return "preparing";
  case NativePlaybackState::Prepared:
    return "prepared";
  case NativePlaybackState::OutputOpen:
    return "output-open";
  case NativePlaybackState::Running:
    return "running";
  case NativePlaybackState::Stopped:
    return "stopped";
  case NativePlaybackState::Terminal:
    return "terminal";
  case NativePlaybackState::Quarantined:
    return "quarantined";
  }
  return "quarantined";
}

const char *hostStateName(AudioHostState state) noexcept {
  switch (state) {
  case AudioHostState::Closed:
    return "closed";
  case AudioHostState::Open:
    return "open";
  case AudioHostState::Running:
    return "running";
  case AudioHostState::Stopped:
    return "stopped";
  case AudioHostState::DeviceLost:
    return "device-lost";
  case AudioHostState::Error:
    return "error";
  case AudioHostState::Unsupported:
    return "unsupported";
  case AudioHostState::Suspended:
    return "suspended";
  }
  return "error";
}

const char *transportStateName(NativePlaybackTransportState state) noexcept {
  switch (state) {
  case NativePlaybackTransportState::Stopped:
    return "stopped";
  case NativePlaybackTransportState::PreRoll:
    return "pre-roll";
  case NativePlaybackTransportState::Playing:
    return "playing";
  case NativePlaybackTransportState::Paused:
    return "paused";
  case NativePlaybackTransportState::Completed:
    return "completed";
  }
  return "stopped";
}

const char *telemetryQualityName(
    NativePlaybackTransportTelemetryQuality quality) noexcept {
  switch (quality) {
  case NativePlaybackTransportTelemetryQuality::Unavailable:
    return "unavailable";
  case NativePlaybackTransportTelemetryQuality::Initial:
    return "initial";
  case NativePlaybackTransportTelemetryQuality::Current:
    return "current";
  case NativePlaybackTransportTelemetryQuality::LastGood:
    return "lastGood";
  }
  return "unavailable";
}

const char *audibleProjectionQualityName(
    NativePlaybackAudibleProjectionQuality quality) noexcept {
  switch (quality) {
  case NativePlaybackAudibleProjectionQuality::Unavailable:
    return "unavailable";
  case NativePlaybackAudibleProjectionQuality::Current:
    return "current";
  }
  return "unavailable";
}

const char *boundaryName(NativePlaybackTransportBoundaryReason reason) noexcept {
  switch (reason) {
  case NativePlaybackTransportBoundaryReason::None:
    return "none";
  case NativePlaybackTransportBoundaryReason::StreamGenerationChanged:
    return "stream-generation-changed";
  case NativePlaybackTransportBoundaryReason::SequenceGap:
    return "sequence-gap";
  case NativePlaybackTransportBoundaryReason::SampleRateChanged:
    return "sample-rate-changed";
  case NativePlaybackTransportBoundaryReason::RouteGenerationChanged:
    return "route-generation-changed";
  case NativePlaybackTransportBoundaryReason::TimestampQualityChanged:
    return "timestamp-quality-changed";
  case NativePlaybackTransportBoundaryReason::ClockReanchored:
    return "clock-reanchored";
  case NativePlaybackTransportBoundaryReason::SourceSeek:
    return "source-seek";
  case NativePlaybackTransportBoundaryReason::SourceLoop:
    return "source-loop";
  case NativePlaybackTransportBoundaryReason::DeviceLost:
    return "device-lost";
  case NativePlaybackTransportBoundaryReason::SourceFrameOverflow:
    return "source-frame-overflow";
  }
  return "none";
}

const char *graphNodeRoleName(NativePlaybackGraphNodeRole role) noexcept {
  switch (role) {
  case NativePlaybackGraphNodeRole::Input:
    return "input";
  case NativePlaybackGraphNodeRole::Processor:
    return "processor";
  case NativePlaybackGraphNodeRole::Output:
    return "output";
  }
  return nullptr;
}

const char *graphNodeKindName(NativePlaybackGraphNodeKind kind) noexcept {
  switch (kind) {
  case NativePlaybackGraphNodeKind::Unknown:
    return "unknown";
  case NativePlaybackGraphNodeKind::PhysicalOutput:
    return "physical-output";
  case NativePlaybackGraphNodeKind::DecodedSource:
    return "decoded-source";
  case NativePlaybackGraphNodeKind::ChannelMap:
    return "channel-map";
  case NativePlaybackGraphNodeKind::Gain:
    return "gain";
  case NativePlaybackGraphNodeKind::Mix:
    return "mix";
  case NativePlaybackGraphNodeKind::ScheduledGain:
    return "scheduled-gain";
  case NativePlaybackGraphNodeKind::SignalsmithTimePitch:
    return "signalsmith-time-pitch";
  case NativePlaybackGraphNodeKind::ScheduledCueSource:
    return "scheduled-cue-source";
  case NativePlaybackGraphNodeKind::PeakRms:
    return "peak-rms";
  case NativePlaybackGraphNodeKind::Tap:
    return "tap";
  case NativePlaybackGraphNodeKind::Oscillator:
    return "oscillator";
  case NativePlaybackGraphNodeKind::SafetyLimiter:
    return "safety-limiter";
  case NativePlaybackGraphNodeKind::UnavailableBypass:
    return "unavailable-bypass";
  case NativePlaybackGraphNodeKind::UnavailableSilence:
    return "unavailable-silence";
  }
  return nullptr;
}

const char *terminalReasonName(AudioHostTerminalReason reason) noexcept {
  switch (reason) {
  case AudioHostTerminalReason::None:
    return "none";
  case AudioHostTerminalReason::DeviceLost:
    return "device-lost";
  case AudioHostTerminalReason::RouteChanged:
    return "route-changed";
  case AudioHostTerminalReason::Interrupted:
    return "interrupted";
  case AudioHostTerminalReason::MediaServicesLost:
    return "media-services-lost";
  case AudioHostTerminalReason::MediaServicesReset:
    return "media-services-reset";
  case AudioHostTerminalReason::ProviderFailure:
    return "provider-failure";
  }
  return "provider-failure";
}

void setFormat(napi_env env, napi_value object, const AudioHostFormat &format) {
  napi_value value{};
  napi_create_object(env, &value);
  setValue(env, value, "sampleRate", makeNumber(env, format.sampleRate));
  setValue(env, value, "maximumFrames",
           makeNumber(env, format.maximumFrames));
  setValue(env, value, "nominalBufferFrames",
           makeNumber(env, format.nominalBufferFrames));
  setValue(env, value, "inputChannels",
           makeNumber(env, format.inputChannels));
  setValue(env, value, "outputChannels",
           makeNumber(env, format.outputChannels));
  setValue(env, object, "format", value);
}

void setLatency(napi_env env, napi_value object,
                const AudioHostLatency &latency) {
  napi_value value{};
  napi_create_object(env, &value);
  setValue(env, value, "inputDeviceFrames",
           makeNumber(env, latency.inputDeviceFrames));
  setValue(env, value, "outputDeviceFrames",
           makeNumber(env, latency.outputDeviceFrames));
  setValue(env, value, "bufferFrames", makeNumber(env, latency.bufferFrames));
  setValue(env, value, "externalRouteFrames",
           makeNumber(env, latency.externalRouteFrames));
  setValue(env, object, "latency", value);
}

napi_value resultValue(napi_env env, const NativePlaybackResult &source,
                       const char *overrideError = nullptr) {
  napi_value result{};
  napi_create_object(env, &result);
  setValue(env, result, "ok", makeBool(env, source.ok));
  setValue(env, result, "errorCode",
           makeString(env, overrideError != nullptr
                               ? overrideError
                               : nativePlaybackErrorName(source.error)));
  setValue(env, result, "error", makeString(env, source.message));
  setCounter(env, result, "generation", source.generation);
  setValue(env, result, "state",
           makeString(env, playbackStateName(source.state)));
  setFormat(env, result, source.format);
  setLatency(env, result, source.latency);
  return result;
}

NativePlaybackResult simpleFailure(NativePlaybackError error,
                                   uint64_t generation,
                                   std::string message) {
  NativePlaybackResult result;
  result.error = error;
  result.generation = generation;
  result.message = std::move(message);
  return result;
}

bool named(napi_env env, napi_value object, const char *name,
           napi_value *value) {
  bool present = false;
  return napi_has_named_property(env, object, name, &present) == napi_ok &&
         present &&
         napi_get_named_property(env, object, name, value) == napi_ok;
}

bool stringValue(napi_env env, napi_value value, size_t maximumBytes,
                 std::string *result) {
  napi_valuetype type{};
  size_t length = 0;
  if (result == nullptr || napi_typeof(env, value, &type) != napi_ok ||
      type != napi_string ||
      napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > maximumBytes)
    return false;
  std::string text(length + 1, '\0');
  if (napi_get_value_string_utf8(env, value, text.data(), text.size(),
                                 &length) != napi_ok)
    return false;
  text.resize(length);
  if (text.find('\0') != std::string::npos)
    return false;
  *result = std::move(text);
  return true;
}

bool objectWithOnlyKeys(napi_env env, napi_value value,
                        std::initializer_list<const char *> allowed) {
  napi_valuetype type{};
  bool isArray = false;
  napi_value keys{};
  uint32_t length = 0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_object ||
      napi_is_array(env, value, &isArray) != napi_ok || isArray ||
      napi_get_property_names(env, value, &keys) != napi_ok ||
      napi_get_array_length(env, keys, &length) != napi_ok)
    return false;
  for (uint32_t index = 0; index < length; ++index) {
    napi_value keyValue{};
    std::string key;
    if (napi_get_element(env, keys, index, &keyValue) != napi_ok ||
        !stringValue(env, keyValue, 128, &key))
      return false;
    bool accepted = false;
    for (const char *candidate : allowed)
      accepted = accepted || key == candidate;
    if (!accepted)
      return false;
  }
  return true;
}

bool exactU64(napi_env env, napi_value value, uint64_t *result,
              bool allowZero = false) {
  napi_valuetype type{};
  if (result == nullptr || napi_typeof(env, value, &type) != napi_ok)
    return false;
  if (type == napi_bigint) {
    bool lossless = false;
    return napi_get_value_bigint_uint64(env, value, result, &lossless) ==
               napi_ok &&
           lossless && (allowZero || *result != 0);
  }
  double number = 0.0;
  if (type != napi_number ||
      napi_get_value_double(env, value, &number) != napi_ok ||
      !std::isfinite(number) || std::floor(number) != number || number < (allowZero ? 0.0 : 1.0) ||
      number > static_cast<double>(kNativePlaybackMaximumJsSafeInteger))
    return false;
  *result = static_cast<uint64_t>(number);
  return true;
}

bool numberProperty(napi_env env, napi_value object, const char *name,
                    double minimum, double maximum, double fallback,
                    bool required, double *result) {
  napi_value value{};
  if (!named(env, object, name, &value)) {
    if (required || result == nullptr)
      return false;
    *result = fallback;
    return true;
  }
  napi_valuetype type{};
  double number = 0.0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number ||
      napi_get_value_double(env, value, &number) != napi_ok ||
      !std::isfinite(number) || number < minimum || number > maximum)
    return false;
  *result = number;
  return true;
}

bool unsignedProperty(napi_env env, napi_value object, const char *name,
                      uint32_t minimum, uint32_t maximum, uint32_t fallback,
                      bool required, uint32_t *result) {
  double number = 0.0;
  if (!numberProperty(env, object, name, minimum, maximum, fallback, required,
                      &number) ||
      std::floor(number) != number)
    return false;
  *result = static_cast<uint32_t>(number);
  return true;
}

bool boolProperty(napi_env env, napi_value object, const char *name,
                  bool fallback, bool required, bool *result) {
  napi_value value{};
  if (!named(env, object, name, &value)) {
    if (required || result == nullptr)
      return false;
    *result = fallback;
    return true;
  }
  napi_valuetype type{};
  return napi_typeof(env, value, &type) == napi_ok && type == napi_boolean &&
         napi_get_value_bool(env, value, result) == napi_ok;
}

bool stringProperty(napi_env env, napi_value object, const char *name,
                    size_t maximumBytes, std::string *result) {
  napi_value value{};
  return result != nullptr && named(env, object, name, &value) &&
         stringValue(env, value, maximumBytes, result);
}

bool unsignedArray(napi_env env, napi_value object, const char *name,
                   uint32_t maximumValue, std::vector<uint32_t> *result) {
  napi_value value{};
  bool isArray = false;
  uint32_t length = 0;
  if (result == nullptr || !named(env, object, name, &value) ||
      napi_is_array(env, value, &isArray) != napi_ok || !isArray ||
      napi_get_array_length(env, value, &length) != napi_ok || length == 0 ||
      length > kAudioHostMaxChannels)
    return false;
  std::vector<uint32_t> values;
  values.reserve(length);
  for (uint32_t index = 0; index < length; ++index) {
    napi_value item{};
    napi_valuetype type{};
    double number = 0.0;
    if (napi_get_element(env, value, index, &item) != napi_ok ||
        napi_typeof(env, item, &type) != napi_ok || type != napi_number ||
        napi_get_value_double(env, item, &number) != napi_ok ||
        !std::isfinite(number) || std::floor(number) != number || number < 0 ||
        number > maximumValue)
      return false;
    values.push_back(static_cast<uint32_t>(number));
  }
  *result = std::move(values);
  return true;
}

bool doubleArray(napi_env env, napi_value object, const char *name,
                 size_t maximumLength, std::vector<double> *result) {
  napi_value value{};
  bool isArray = false;
  uint32_t length = 0;
  if (result == nullptr || !named(env, object, name, &value) ||
      napi_is_array(env, value, &isArray) != napi_ok || !isArray ||
      napi_get_array_length(env, value, &length) != napi_ok ||
      length > maximumLength)
    return false;
  std::vector<double> values;
  values.reserve(length);
  for (uint32_t index = 0; index < length; ++index) {
    napi_value item{};
    napi_valuetype type{};
    double number = 0.0;
    if (napi_get_element(env, value, index, &item) != napi_ok ||
        napi_typeof(env, item, &type) != napi_ok || type != napi_number ||
        napi_get_value_double(env, item, &number) != napi_ok ||
        !std::isfinite(number))
      return false;
    values.push_back(number);
  }
  *result = std::move(values);
  return true;
}

bool unsignedVector(napi_env env, napi_value object, const char *name,
                    size_t maximumLength, std::vector<uint32_t> *result) {
  napi_value value{};
  bool isArray = false;
  uint32_t length = 0;
  if (result == nullptr || !named(env, object, name, &value) ||
      napi_is_array(env, value, &isArray) != napi_ok || !isArray ||
      napi_get_array_length(env, value, &length) != napi_ok ||
      length > maximumLength)
    return false;
  std::vector<uint32_t> values;
  values.reserve(length);
  for (uint32_t index = 0; index < length; ++index) {
    napi_value item{};
    napi_valuetype type{};
    double number = 0.0;
    if (napi_get_element(env, value, index, &item) != napi_ok ||
        napi_typeof(env, item, &type) != napi_ok || type != napi_number ||
        napi_get_value_double(env, item, &number) != napi_ok ||
        !std::isfinite(number) || std::floor(number) != number || number < 0 ||
        number > std::numeric_limits<uint32_t>::max())
      return false;
    values.push_back(static_cast<uint32_t>(number));
  }
  *result = std::move(values);
  return true;
}

constexpr uint32_t kDesktopPlaybackContractVersion = 2;
constexpr double kMinimumPlaybackRate = 0.25;
constexpr double kMaximumPlaybackRate = 4.0;
constexpr double kMinimumBeatSeparationSeconds = 0.05;
constexpr double kMinimumBpm = 30.0;
constexpr double kMaximumBpm = 300.0;

bool exactJsSafeInt64(napi_env env, napi_value value, bool nonNegative,
                      int64_t *result) {
  napi_valuetype type{};
  double number = 0.0;
  if (result == nullptr || napi_typeof(env, value, &type) != napi_ok ||
      type != napi_number ||
      napi_get_value_double(env, value, &number) != napi_ok ||
      !std::isfinite(number) || std::floor(number) != number ||
      number < (nonNegative ? 0.0
                            : -static_cast<double>(
                                  kNativePlaybackMaximumJsSafeInteger)) ||
      number > static_cast<double>(kNativePlaybackMaximumJsSafeInteger))
    return false;
  *result = static_cast<int64_t>(number);
  return true;
}

bool parseBeatGrid(napi_env env, napi_value value, uint32_t countInBars,
                   PlaybackCueBeatGrid *result,
                   uint64_t *countInEventPotential) {
  if (result == nullptr || countInEventPotential == nullptr ||
      !objectWithOnlyKeys(env, value,
                          {"beats", "beatsPerBar", "downbeat", "downbeats"}))
    return false;
  PlaybackCueBeatGrid grid;
  if (!doubleArray(env, value, "beats", kPlaybackCueMaximumBeats,
                   &grid.beats) ||
      grid.beats.size() < 2 ||
      !unsignedProperty(env, value, "beatsPerBar", 1, 6, 4, true,
                        &grid.beatsPerBar) ||
      (grid.beatsPerBar != 2 && grid.beatsPerBar != 3 &&
       grid.beatsPerBar != 4 && grid.beatsPerBar != 6) ||
      !unsignedProperty(env, value, "downbeat", 0, 5, 0, true,
                        &grid.downbeat) ||
      grid.downbeat >= grid.beatsPerBar ||
      !unsignedVector(env, value, "downbeats", kPlaybackCueMaximumBeats,
                      &grid.downbeats) ||
      grid.downbeats.size() > grid.beats.size())
    return false;

  std::vector<double> intervals;
  intervals.reserve(grid.beats.size() - 1);
  for (size_t index = 0; index < grid.beats.size(); ++index) {
    const double beat = grid.beats[index];
    if (beat < 0.0 || beat > kPlaybackCueMaximumDurationSeconds ||
        (index != 0 &&
         beat - grid.beats[index - 1] <= kMinimumBeatSeparationSeconds))
      return false;
    if (index != 0)
      intervals.push_back(beat - grid.beats[index - 1]);
  }
  std::sort(intervals.begin(), intervals.end());
  const double bpm = 60.0 / intervals[intervals.size() / 2];
  if (!std::isfinite(bpm) || bpm < kMinimumBpm || bpm > kMaximumBpm)
    return false;

  uint32_t previous = 0;
  uint32_t maximumBarLength = grid.beatsPerBar;
  for (size_t index = 0; index < grid.downbeats.size(); ++index) {
    const uint32_t position = grid.downbeats[index];
    if (position >= grid.beats.size() || (index != 0 && position <= previous))
      return false;
    if (index != 0)
      maximumBarLength = std::max(maximumBarLength, position - previous);
    previous = position;
  }
  const uint64_t potential =
      static_cast<uint64_t>(countInBars) * maximumBarLength;
  if (potential > kPlaybackCueMaximumEvents)
    return false;
  *countInEventPotential = potential;
  *result = std::move(grid);
  return true;
}

bool parsePlayback(napi_env env, napi_value value, double sampleRate,
                   NativePlaybackPrepareConfig *config) {
  if (config == nullptr ||
      !objectWithOnlyKeys(env, value, {"version", "transport", "cues"}))
    return false;
  uint32_t version = 0;
  napi_value transport{};
  napi_value cues{};
  if (!unsignedProperty(env, value, "version", 1,
                        kDesktopPlaybackContractVersion, 0, true, &version) ||
      version != kDesktopPlaybackContractVersion ||
      !named(env, value, "transport", &transport) ||
      // The same five keys the phones accept (NativePlaybackBridgeSchema.mm,
      // native_playback_jni.cpp) and the contract doc names. This list was
      // four for a long time — without the anchor, the desktop facade could
      // only express a mid-song count-in by MOVING THE ENTRY, which made the
      // core's whole timeline relative to the paused spot while every seek
      // stayed absolute. The bridge manifest pins this method by arity, not
      // by key, so nothing went red when the desktop drifted from the phones.
      !objectWithOnlyKeys(env, transport,
                          {"entrySeconds", "countInAnchorSeconds",
                           "durationSeconds", "playbackRate",
                           "transposeSemitones"}) ||
      !named(env, value, "cues", &cues) ||
      !objectWithOnlyKeys(env, cues,
                          {"click", "countInBars", "volume", "accent",
                           "beatGrid"}))
    return false;

  PlaybackCuePlanRequest request;
  double transpose = 0.0;
  if (!numberProperty(env, transport, "entrySeconds", 0.0,
                      kPlaybackCueMaximumDurationSeconds, 0.0, true,
                      &request.entrySeconds) ||
      !numberProperty(env, transport, "playbackRate", kMinimumPlaybackRate,
                      kMaximumPlaybackRate, 1.0, true,
                      &request.playbackRate) ||
      !numberProperty(env, transport, "transposeSemitones", -24.0, 24.0,
                      0.0, true, &transpose) ||
      !boolProperty(env, cues, "click", false, true, &request.click) ||
      !unsignedProperty(env, cues, "countInBars", 0, 2, 0, true,
                        &request.countInBars) ||
      !numberProperty(env, cues, "volume", 0.0, 1.0, 0.7, true,
                      &request.volume) ||
      !boolProperty(env, cues, "accent", true, true, &request.accent))
    return false;

  // Optional, exactly as on iOS: where the count-in LANDS when that is not
  // the entry (a Play from mid-song with the count-in on). Absent leaves the
  // request's own default, -1, which the planner reads as "the count-in
  // precedes the entry itself". The planner also refuses an anchor below the
  // entry or past the song, so the range check here is the same coarse bound
  // the other transport numbers get.
  if (!numberProperty(env, transport, "countInAnchorSeconds", 0.0,
                      kPlaybackCueMaximumDurationSeconds, -1.0, false,
                      &request.countInAnchorSeconds))
    return false;

  request.durationSeconds = kPlaybackCueMaximumDurationSeconds;
  napi_value duration{};
  double checkedDuration = 0.0;
  if (named(env, transport, "durationSeconds", &duration) &&
      (!numberProperty(env, transport, "durationSeconds", 0.0,
                       kPlaybackCueMaximumDurationSeconds, 0.0, true,
                       &checkedDuration) ||
       checkedDuration <= 0.0))
    return false;

  uint64_t countInPotential = static_cast<uint64_t>(request.countInBars) * 3;
  napi_value beatGrid{};
  if (named(env, cues, "beatGrid", &beatGrid) &&
      !parseBeatGrid(env, beatGrid, request.countInBars, &request.beatGrid,
                     &countInPotential))
    return false;
  if (request.click && request.beatGrid.beats.empty())
    return false;
  if (request.click &&
      static_cast<uint64_t>(request.beatGrid.beats.size()) + 2 +
              countInPotential >
          kPlaybackCueMaximumEvents)
    return false;

  request.sampleRate = sampleRate;
  config->playbackRate = request.playbackRate;
  config->transposeSemitones = transpose;
  config->cuePlan = std::move(request);
  return true;
}

bool parseTraining(napi_env env, napi_value value,
                   NativePlaybackTrainingDuckConfig *result) {
  if (result == nullptr ||
      !objectWithOnlyKeys(env, value,
                          {"mode", "periodFrames", "windows", "laneIds",
                           "enabled"}))
    return false;
  NativePlaybackTrainingDuckConfig training;
  std::string mode;
  bool enabled = false;
  napi_value laneIds{};
  bool laneIdsArray = false;
  uint32_t laneCount = 0;
  if (!stringProperty(env, value, "mode", 16, &mode) ||
      !boolProperty(env, value, "enabled", false, true, &enabled) ||
      !named(env, value, "laneIds", &laneIds) ||
      napi_is_array(env, laneIds, &laneIdsArray) != napi_ok || !laneIdsArray ||
      napi_get_array_length(env, laneIds, &laneCount) != napi_ok ||
      laneCount == 0 || laneCount > kNativePlaybackMaximumLanes)
    return false;
  training.enabled = enabled;
  training.laneIds.reserve(laneCount);
  for (uint32_t index = 0; index < laneCount; ++index) {
    napi_value lane{};
    std::string laneId;
    if (napi_get_element(env, laneIds, index, &lane) != napi_ok ||
        !stringValue(env, lane, 96, &laneId) ||
        std::find(training.laneIds.begin(), training.laneIds.end(), laneId) !=
            training.laneIds.end())
      return false;
    training.laneIds.push_back(std::move(laneId));
  }

  napi_value periodValue{};
  napi_value windowsValue{};
  const bool hasPeriod = named(env, value, "periodFrames", &periodValue);
  const bool hasWindows = named(env, value, "windows", &windowsValue);
  if (mode == "period") {
    int64_t period = 0;
    if (!hasPeriod || hasWindows ||
        !exactJsSafeInt64(env, periodValue, true, &period) || period == 0)
      return false;
    training.mode = NativePlaybackTrainingMode::Period;
    training.periodFrames = period;
    *result = std::move(training);
    return true;
  }
  if (mode != "windows" || hasPeriod || !hasWindows)
    return false;
  bool windowsArray = false;
  uint32_t windowCount = 0;
  if (napi_is_array(env, windowsValue, &windowsArray) != napi_ok ||
      !windowsArray ||
      napi_get_array_length(env, windowsValue, &windowCount) != napi_ok ||
      windowCount == 0 || windowCount > kNativePlaybackMaximumTrainingWindows)
    return false;
  training.mode = NativePlaybackTrainingMode::Windows;
  training.windows.reserve(windowCount);
  int64_t previousEnd = 0;
  for (uint32_t index = 0; index < windowCount; ++index) {
    napi_value window{};
    napi_value start{};
    napi_value end{};
    NativePlaybackTrainingWindow parsed;
    if (napi_get_element(env, windowsValue, index, &window) != napi_ok ||
        !objectWithOnlyKeys(env, window,
                            {"startProjectFrame", "endProjectFrame"}) ||
        !named(env, window, "startProjectFrame", &start) ||
        !named(env, window, "endProjectFrame", &end) ||
        !exactJsSafeInt64(env, start, true, &parsed.startProjectFrame) ||
        !exactJsSafeInt64(env, end, true, &parsed.endProjectFrame) ||
        parsed.endProjectFrame <= parsed.startProjectFrame ||
        (index != 0 && parsed.startProjectFrame < previousEnd))
      return false;
    previousEnd = parsed.endProjectFrame;
    training.windows.push_back(parsed);
  }
  *result = std::move(training);
  return true;
}

bool parseInitialTransport(napi_env env, napi_value value,
                           NativePlaybackInitialTransportConfig *result) {
  if (result == nullptr ||
      !objectWithOnlyKeys(env, value, {"state", "loop"}))
    return false;
  std::string state;
  if (!stringProperty(env, value, "state", 16, &state) ||
      (state != "playing" && state != "paused"))
    return false;
  NativePlaybackInitialTransportConfig initial;
  initial.startPaused = state == "paused";
  napi_value loop{};
  if (named(env, value, "loop", &loop)) {
    napi_value start{};
    napi_value end{};
    NativePlaybackInitialLoop parsed;
    if (!objectWithOnlyKeys(env, loop,
                            {"startProjectFrame", "endProjectFrame"}) ||
        !named(env, loop, "startProjectFrame", &start) ||
        !named(env, loop, "endProjectFrame", &end) ||
        !exactJsSafeInt64(env, start, true, &parsed.startProjectFrame) ||
        !exactJsSafeInt64(env, end, true, &parsed.endProjectFrame) ||
        parsed.endProjectFrame <= parsed.startProjectFrame)
      return false;
    initial.loop = parsed;
  }
  *result = std::move(initial);
  return true;
}

int openReadOnly(const std::string &path,std::string *failure=nullptr) noexcept {
  try {return openNativeReadOnly(path);}
  catch(const FilePathError &e) {if(failure)*failure=e.code()==FilePathFailure::TooLong?"path-too-long":"invalid-path";return -1;}
  catch(...) {return -1;}
}

bool validMeasureWaveformKey(const std::string &key) noexcept {
  constexpr char prefix[] = "measure:";
  constexpr size_t prefixBytes = sizeof(prefix) - 1;
  if (key.size() != prefixBytes + 64 ||
      key.compare(0, prefixBytes, prefix) != 0)
    return false;
  for (size_t index = prefixBytes; index < key.size(); ++index) {
    const char value = key[index];
    if ((value < '0' || value > '9') && (value < 'a' || value > 'f'))
      return false;
  }
  return true;
}

bool parseWaveformSeed(napi_env env, napi_value value,
                       const std::string &sourceKey,
                       NativePlaybackLaneWaveformSeed *result) {
  if (result == nullptr || !validMeasureWaveformKey(sourceKey) ||
      !objectWithOnlyKeys(env, value,
                          {"version", "policy", "contentKey", "peaks"}))
    return false;
  NativePlaybackLaneWaveformSeed seed;
  if (!unsignedProperty(env, value, "version", kNativePlaybackWaveformSeedVersion,
                        kNativePlaybackWaveformSeedVersion, 0, true, &seed.version) ||
      !stringProperty(env, value, "policy", 128, &seed.policy) ||
      seed.policy != kNativePlaybackWaveformSeedPolicy ||
      !stringProperty(env, value, "contentKey", 72, &seed.contentKey) ||
      seed.contentKey != sourceKey)
    return false;
  napi_value peaks{};
  bool isArray = false;
  uint32_t count = 0;
  if (!named(env, value, "peaks", &peaks) ||
      napi_is_array(env, peaks, &isArray) != napi_ok || !isArray ||
      napi_get_array_length(env, peaks, &count) != napi_ok ||
      count != kNativePlaybackLaneSummaryBuckets)
    return false;
  for (uint32_t index = 0; index < count; ++index) {
    napi_value item{};
    napi_valuetype type{};
    double peak = 0.0;
    if (napi_get_element(env, peaks, index, &item) != napi_ok ||
        napi_typeof(env, item, &type) != napi_ok || type != napi_number ||
        napi_get_value_double(env, item, &peak) != napi_ok ||
        !std::isfinite(peak) || peak < 0.0 || peak > 1.0)
      return false;
    seed.peaks[index] = static_cast<float>(peak);
  }
  *result = std::move(seed);
  return true;
}

bool parseLanes(napi_env env, napi_value value,
                std::vector<NativePlaybackLaneSource> *result, std::string *pathFailure=nullptr) {
  bool isArray = false;
  uint32_t length = 0;
  if (result == nullptr || napi_is_array(env, value, &isArray) != napi_ok ||
      !isArray || napi_get_array_length(env, value, &length) != napi_ok ||
      length == 0 || length > kNativePlaybackMaximumLanes)
    return false;
  std::vector<NativePlaybackLaneSource> lanes;
  lanes.reserve(length);
  for (uint32_t index = 0; index < length; ++index) {
    napi_value laneValue{};
    NativePlaybackLaneSource lane;
    std::string path;
    double gain = 1.0;
    if (napi_get_element(env, value, index, &laneValue) != napi_ok ||
        !objectWithOnlyKeys(env, laneValue,
                            {"id", "path", "gain", "muted", "solo", "sourceKey", "waveform"}) ||
        !stringProperty(env, laneValue, "id", 96, &lane.id) ||
        !stringProperty(env, laneValue, "path", 131072, &path) ||
        !numberProperty(env, laneValue, "gain", 0.0,
                        kNativePlaybackMaximumLinearGain, 1.0, true, &gain) ||
        !boolProperty(env, laneValue, "muted", false, true, &lane.muted) ||
        !boolProperty(env, laneValue, "solo", false, true, &lane.solo))
      return false;
    if (std::any_of(lanes.begin(), lanes.end(), [&](const auto &prior) {
          return prior.id == lane.id;
        }))
      return false;
    const int descriptor = openReadOnly(path,pathFailure);
    if (descriptor < 0)
      return false;
    lane.descriptor = OwnedFileDescriptor(descriptor);
    lane.gain = static_cast<float>(gain);
    // Without a complete validated seed pair, the opened path remains the
    // core's opaque identity and its ordinary background measurement runs.
    lane.sourceKey = path;
    napi_value sourceKeyValue{};
    napi_value waveformValue{};
    if (named(env, laneValue, "sourceKey", &sourceKeyValue) &&
        named(env, laneValue, "waveform", &waveformValue)) {
      std::string sourceKey;
      NativePlaybackLaneWaveformSeed seed;
      if (stringValue(env, sourceKeyValue, 72, &sourceKey) &&
          parseWaveformSeed(env, waveformValue, sourceKey, &seed)) {
        lane.sourceKey = std::move(sourceKey);
        lane.waveform = std::move(seed);
      }
    }
    lanes.push_back(std::move(lane));
  }
  *result = std::move(lanes);
  return true;
}

bool decimalU64String(napi_env env, napi_value value, uint64_t *result) {
  std::string text;
  if (result == nullptr || !stringValue(env, value, 20, &text) ||
      (text.size() > 1 && text[0] == '0'))
    return false;
  uint64_t parsed = 0;
  const auto converted =
      std::from_chars(text.data(), text.data() + text.size(), parsed, 10);
  if (converted.ec != std::errc{} || converted.ptr != text.data() + text.size() ||
      parsed == 0)
    return false;
  *result = parsed;
  return true;
}

bool graphTypeId(napi_env env, napi_value value, zdsp::NodeTypeId *result) {
  std::string text;
  if (result == nullptr || !stringValue(env, value, 32, &text) ||
      text.size() != 32)
    return false;
  for (const char character : text)
    if (!((character >= '0' && character <= '9') ||
          (character >= 'a' && character <= 'f')))
      return false;
  const auto high = std::from_chars(text.data(), text.data() + 16,
                                    result->high, 16);
  const auto low = std::from_chars(text.data() + 16, text.data() + 32,
                                   result->low, 16);
  return high.ec == std::errc{} && high.ptr == text.data() + 16 &&
         low.ec == std::errc{} && low.ptr == text.data() + 32;
}

bool parseGraphPorts(napi_env env, napi_value value,
                     std::vector<NativePlaybackGraphPort> *result) {
  bool isArray = false;
  uint32_t length = 0;
  if (result == nullptr || napi_is_array(env, value, &isArray) != napi_ok ||
      !isArray || napi_get_array_length(env, value, &length) != napi_ok ||
      length > zdsp::kMaximumBusesPerProcessor)
    return false;
  std::vector<NativePlaybackGraphPort> ports;
  ports.reserve(length);
  for (uint32_t index = 0; index < length; ++index) {
    napi_value item{};
    NativePlaybackGraphPort port;
    if (napi_get_element(env, value, index, &item) != napi_ok ||
        !objectWithOnlyKeys(env, item, {"id", "channels"}) ||
        !stringProperty(env, item, "id", 128, &port.id) ||
        !unsignedProperty(env, item, "channels", 1,
                          zdsp::kMaximumChannelsPerBus, 0, true,
                          &port.channels) ||
        std::any_of(ports.begin(), ports.end(), [&](const auto &prior) {
          return prior.id == port.id;
        }))
      return false;
    ports.push_back(std::move(port));
  }
  *result = std::move(ports);
  return true;
}

bool parseGraphParameters(
    napi_env env, napi_value value,
    std::vector<NativePlaybackGraphParameter> *result) {
  napi_valuetype type{};
  bool isArray = false;
  napi_value keys{};
  uint32_t length = 0;
  if (result == nullptr || napi_typeof(env, value, &type) != napi_ok ||
      type != napi_object || napi_is_array(env, value, &isArray) != napi_ok ||
      isArray || napi_get_property_names(env, value, &keys) != napi_ok ||
      napi_get_array_length(env, keys, &length) != napi_ok ||
      length > kNativePlaybackGraphMaximumParametersPerNode)
    return false;
  std::vector<NativePlaybackGraphParameter> parameters;
  parameters.reserve(length);
  for (uint32_t index = 0; index < length; ++index) {
    napi_value keyValue{};
    napi_value numberValue{};
    NativePlaybackGraphParameter parameter;
    napi_valuetype numberType{};
    if (napi_get_element(env, keys, index, &keyValue) != napi_ok ||
        !stringValue(env, keyValue, 128, &parameter.id) ||
        napi_get_property(env, value, keyValue, &numberValue) != napi_ok ||
        napi_typeof(env, numberValue, &numberType) != napi_ok ||
        numberType != napi_number ||
        napi_get_value_double(env, numberValue,
                              &parameter.normalizedValue) != napi_ok ||
        !std::isfinite(parameter.normalizedValue) ||
        parameter.normalizedValue < 0.0 || parameter.normalizedValue > 1.0)
      return false;
    parameters.push_back(std::move(parameter));
  }
  *result = std::move(parameters);
  return true;
}

bool parseGraphDocument(napi_env env, napi_value value,
                        NativePlaybackGraphDocument *result) {
  if (result == nullptr ||
      !objectWithOnlyKeys(env, value,
                          {"format", "engine", "nodes", "connections"}))
    return false;
  NativePlaybackGraphDocument document;
  if (!unsignedProperty(env, value, "format",
                        kNativePlaybackGraphDocumentFormat,
                        kNativePlaybackGraphDocumentFormat, 0, true,
                        &document.format) ||
      !stringProperty(env, value, "engine", 32, &document.engine) ||
      document.engine != kNativePlaybackGraphDocumentEngine)
    return false;
  napi_value nodesValue{};
  napi_value connectionsValue{};
  bool nodesArray = false;
  bool connectionsArray = false;
  uint32_t nodeCount = 0;
  uint32_t connectionCount = 0;
  if (!named(env, value, "nodes", &nodesValue) ||
      napi_is_array(env, nodesValue, &nodesArray) != napi_ok || !nodesArray ||
      napi_get_array_length(env, nodesValue, &nodeCount) != napi_ok ||
      nodeCount == 0 || nodeCount > zdsp::kMaximumGraphNodes ||
      !named(env, value, "connections", &connectionsValue) ||
      napi_is_array(env, connectionsValue, &connectionsArray) != napi_ok ||
      !connectionsArray ||
      napi_get_array_length(env, connectionsValue, &connectionCount) !=
          napi_ok ||
      connectionCount > zdsp::kMaximumGraphConnections)
    return false;
  document.nodes.reserve(nodeCount);
  for (uint32_t index = 0; index < nodeCount; ++index) {
    napi_value object{};
    napi_value id{};
    napi_value type{};
    napi_value unavailable{};
    napi_value ports{};
    napi_value inputs{};
    napi_value outputs{};
    napi_value parameters{};
    NativePlaybackGraphNode node;
    std::string policy;
    if (napi_get_element(env, nodesValue, index, &object) != napi_ok ||
        !objectWithOnlyKeys(env, object,
                            {"id", "type", "typeVersion", "execution",
                             "unavailable", "ports", "parameters",
                             "binding"}) ||
        !named(env, object, "id", &id) ||
        !decimalU64String(env, id, &node.id) ||
        !named(env, object, "type", &type) ||
        !graphTypeId(env, type, &node.type) ||
        !unsignedProperty(env, object, "typeVersion", 1,
                          std::numeric_limits<uint32_t>::max(), 0, true,
                          &node.typeVersion) ||
        !stringProperty(env, object, "execution", 128, &node.execution) ||
        !named(env, object, "unavailable", &unavailable) ||
        !stringValue(env, unavailable, 16, &policy) ||
        (policy != "bypass" && policy != "silence") ||
        !named(env, object, "ports", &ports) ||
        !objectWithOnlyKeys(env, ports, {"inputs", "outputs"}) ||
        !named(env, ports, "inputs", &inputs) ||
        !named(env, ports, "outputs", &outputs) ||
        !parseGraphPorts(env, inputs, &node.inputs) ||
        !parseGraphPorts(env, outputs, &node.outputs) ||
        !named(env, object, "parameters", &parameters) ||
        !parseGraphParameters(env, parameters, &node.parameters))
      return false;
    node.unavailable = policy == "bypass"
                           ? NativePlaybackGraphUnavailablePolicy::Bypass
                           : NativePlaybackGraphUnavailablePolicy::Silence;
    napi_value bindingValue{};
    if (named(env, object, "binding", &bindingValue)) {
      if (!objectWithOnlyKeys(env, bindingValue, {"kind", "laneId"}))
        return false;
      NativePlaybackGraphBinding binding;
      if (!stringProperty(env, bindingValue, "kind", 128, &binding.kind))
        return false;
      napi_value laneValue{};
      if (named(env, bindingValue, "laneId", &laneValue) &&
          !stringValue(env, laneValue, 128, &binding.laneId))
        return false;
      node.binding = std::move(binding);
    }
    document.nodes.push_back(std::move(node));
  }
  document.connections.reserve(connectionCount);
  for (uint32_t index = 0; index < connectionCount; ++index) {
    napi_value object{};
    napi_value from{};
    napi_value to{};
    napi_value fromNode{};
    napi_value toNode{};
    NativePlaybackGraphConnection connection;
    if (napi_get_element(env, connectionsValue, index, &object) != napi_ok ||
        !objectWithOnlyKeys(env, object, {"from", "to"}) ||
        !named(env, object, "from", &from) ||
        !objectWithOnlyKeys(env, from, {"node", "port"}) ||
        !named(env, object, "to", &to) ||
        !objectWithOnlyKeys(env, to, {"node", "port"}) ||
        !named(env, from, "node", &fromNode) ||
        !decimalU64String(env, fromNode, &connection.from.node) ||
        !stringProperty(env, from, "port", 128, &connection.from.port) ||
        !named(env, to, "node", &toNode) ||
        !decimalU64String(env, toNode, &connection.to.node) ||
        !stringProperty(env, to, "port", 128, &connection.to.port))
      return false;
    document.connections.push_back(std::move(connection));
  }
  *result = std::move(document);
  return true;
}

bool parseConfig(napi_env env, napi_value value,
                 NativePlaybackPrepareConfig *result,
                 std::string *provider) {
  if (result == nullptr || provider == nullptr ||
      !objectWithOnlyKeys(
          env, value,
          {"capability", "provider", "accessMode", "outputDeviceUid", "outputChannels", "sampleRate",
           "bufferFrames", "maximumFrames", "masterGain",
           "maximumRetainedBytes", "playback", "training",
           "preparedStartProjectFrame", "initialTransport",
           "graphDocument", "swapFromGeneration", "streamLanes"}))
    return false;
  NativePlaybackPrepareConfig config;
  uint32_t sampleRate = 0;
  double masterGain = 1.0;
  std::string capability;
  std::string accessMode;
  if (!stringProperty(env, value, "capability", 128, &capability) ||
      capability != nativePlaybackSessionCapabilityTag() ||
      !stringProperty(env, value, "provider", 16, provider) ||
      !stringProperty(env, value, "accessMode", 16, &accessMode) ||
      !stringProperty(env, value, "outputDeviceUid", 1024,
                      &config.outputDeviceUid) ||
      !unsignedArray(env, value, "outputChannels",
                     kAudioHostMaxChannels - 1, &config.outputChannels) ||
      !unsignedProperty(env, value, "sampleRate", 8000, 384000, 0, true,
                        &sampleRate) ||
      !unsignedProperty(env, value, "bufferFrames", 0, kAudioHostMaxFrames,
                        0, true, &config.requestedBufferFrames) ||
      !unsignedProperty(env, value, "maximumFrames", 1, kAudioHostMaxFrames,
                        4096, true, &config.maximumFrames) ||
      !numberProperty(env, value, "masterGain", 0.0,
                      kNativePlaybackMaximumLinearGain, 1.0, true,
                      &masterGain))
    return false;
  const bool exclusiveProvider = *provider == "asio" || *provider == "alsa";
  if (accessMode != (exclusiveProvider ? "exclusive" : "shared"))
    return false;
  config.exclusive = accessMode == "exclusive";
  // The input order is semantically meaningful, so reject duplicates without
  // sorting or otherwise rewriting the caller's bounded channel map.
  for (size_t index = 0; index < config.outputChannels.size(); ++index)
    for (size_t prior = 0; prior < index; ++prior)
      if (config.outputChannels[index] == config.outputChannels[prior])
        return false;
  config.requestedSampleRate = sampleRate;
  config.masterGain = static_cast<float>(masterGain);
  config.serviceOwnsMasterGain = true;
  config.decodeOptions.requiredSampleRate = sampleRate;

  napi_value playbackValue{};
  if (!named(env, value, "playback", &playbackValue) ||
      !parsePlayback(env, playbackValue, sampleRate, &config))
    return false;

  napi_value retainedValue{};
  if (named(env, value, "maximumRetainedBytes", &retainedValue)) {
    napi_valuetype type{};
    double bytes = 0.0;
    if (napi_typeof(env, retainedValue, &type) != napi_ok ||
        type != napi_number ||
        napi_get_value_double(env, retainedValue, &bytes) != napi_ok ||
        !std::isfinite(bytes) || std::floor(bytes) != bytes || bytes < 1.0 ||
        bytes > static_cast<double>(kNativePlaybackMaximumJsSafeInteger) ||
        bytes > static_cast<double>(std::numeric_limits<size_t>::max()))
      return false;
    config.maximumRetainedBytes = static_cast<size_t>(bytes);
  }
  napi_value trainingValue{};
  if (named(env, value, "training", &trainingValue)) {
    NativePlaybackTrainingDuckConfig training;
    if (!parseTraining(env, trainingValue, &training))
      return false;
    config.trainingDuck = std::move(training);
  }
  napi_value start{};
  if (named(env, value, "preparedStartProjectFrame", &start)) {
    int64_t frame = 0;
    if (!exactJsSafeInt64(env, start, false, &frame))
      return false;
    config.preparedStartProjectFrame = frame;
  }
  napi_value initialTransport{};
  // Replace a running generation on its stream (the phones' seam): the
  // core hands the clock across at a block boundary and retires the old
  // graph itself. Absent or zero is an ordinary prepare.
  napi_value swapFrom{};
  if (named(env, value, "swapFromGeneration", &swapFrom)) {
    uint64_t swapGeneration = 0;
    if (!exactU64(env, swapFrom, &swapGeneration))
      return false;
    config.swapFromGeneration = swapGeneration;
  }
  // Stream the lanes out of their FLAC instead of decoding first — the
  // phones' default, and a plain optional bool here as on both of them
  // (parseBool on iOS, a jboolean on Android). Absent = decode, the core's
  // own default; a present non-boolean fails closed.
  if (!boolProperty(env, value, "streamLanes", false, false, &config.streamLanes))
    return false;
  if (named(env, value, "initialTransport", &initialTransport) &&
      !parseInitialTransport(env, initialTransport, &config.initialTransport)) {
    return false;
  }
  napi_value graphDocument{};
  if (named(env, value, "graphDocument", &graphDocument)) {
    NativePlaybackGraphDocument graph;
    if (!parseGraphDocument(env, graphDocument, &graph))
      return false;
    config.graphDocument = std::move(graph);
  }
  *result = std::move(config);
  return true;
}

bool consumeProviderDeviceUid(const std::string &provider,
                              std::string *deviceUid) {
  if (deviceUid == nullptr) return false;
#if defined(_WIN32)
  if (provider != "wasapi" && provider != "asio") return false;
  const std::string prefix = provider + ":";
  if (!deviceUid->starts_with(prefix) || deviceUid->size() == prefix.size())
    return false;
  deviceUid->erase(0, prefix.size());
  return true;
#elif defined(__APPLE__)
  return provider == "coreaudio";
#elif defined(__linux__) && !defined(__ANDROID__)
#if defined(SINGZ_BOX_LOOPZ_ROUTING)
  // This is the advertised driverless song endpoint, never a physical ALSA UID.
  // Admit it only after the independent Box host has installed its routing owner.
  if (boxRoutingInitialized() && provider == "alsa" && *deviceUid == "native:singz")
    return true;
#endif
  return provider == "alsa" && deviceUid->starts_with("alsa:");
#else
  (void)provider;
  return false;
#endif
}

/**
 * One prepare, carried from the JS thread to a worker and back.
 *
 * The bookkeeping either side of it stays on the JS thread under
 * `playback.mutex` — claiming the generation and acquiring ownership BEFORE
 * the run (so a second prepare is refused while this one decodes), and the
 * seam's rekey AFTER it (so the addon's notion of the active generation moves
 * only once the core has taken the candidate). Only `session.prepare` itself,
 * the part that takes seconds, runs on the worker.
 */
struct PrepareJob {
  napi_deferred deferred{nullptr};
  napi_async_work work{nullptr};
  NativePlaybackPrepareConfig config;
  std::vector<NativePlaybackLaneSource> lanes;
  uint64_t generation{0};
  // Non-zero for a SEAM: the running generation this candidate replaces.
  uint64_t replaced{0};
  NativePlaybackResult result;
};

void prepareExecute(napi_env, void *data) {
  auto *job = static_cast<PrepareJob *>(data);
  job->result = playback.session.prepare(std::move(job->config),
                                         std::move(job->lanes),
                                         job->generation);
  {
    std::lock_guard<std::mutex> lock(playback.prepareMutex);
    playback.prepareRunning = false;
  }
  playback.prepareIdle.notify_all();
}

void prepareComplete(napi_env env, napi_status status, void *data) {
  std::unique_ptr<PrepareJob> job(static_cast<PrepareJob *>(data));
  bool retained = true;
  {
    std::lock_guard<std::mutex> lock(playback.mutex);
    playback.preparePending = false;
    playback.preparePendingGeneration = 0;
    if (job->replaced != 0) {
      // Took: the lease and the addon's notion of "the active generation"
      // move forward with it; the old one is the core's to retire. Refused:
      // the candidate's claim is spent and nothing of it exists — the running
      // generation is exactly as it was, and main must not move either.
      retained = job->result.ok &&
                 playback.ownership->rekey(NativeAudioOwnerKind::Playback,
                                           job->replaced, job->generation);
      if (retained) playback.generation = job->generation;
    }
  }
  // Unreachable today — nothing calls napi_cancel_async_work — but if that
  // ever changes, prepareExecute never ran, so the flag it clears must be
  // cleared here or drainPendingPrepare would wait for a worker that never
  // started. The generation it claimed is still the bridge's to unload,
  // exactly as a failed prepare's is.
  if (status == napi_cancelled) {
    {
      std::lock_guard<std::mutex> running(playback.prepareMutex);
      playback.prepareRunning = false;
    }
    playback.prepareIdle.notify_all();
    job->result = simpleFailure(NativePlaybackError::InvalidState,
                                job->generation,
                                "Native playback prepare was cancelled");
  }
  napi_value result = resultValue(env, job->result);
  setValue(env, result, "ownershipRetained", makeBool(env, retained));
  napi_resolve_deferred(env, job->deferred, result);
  napi_delete_async_work(env, job->work);
}

/**
 * Hand `job` to a worker; the caller has already done the bookkeeping.
 *
 * CALLED WITH `playback.mutex` HELD — preparePlayback takes it for the whole
 * admission and this is its tail call. Nothing here may lock it again.
 */
napi_value runPrepareJob(napi_env env, std::unique_ptr<PrepareJob> job) {
  // Whatever goes wrong from here, the generation has already been claimed
  // and (on a fresh start) ownership acquired, so it stays main's to unload:
  // the flags come back down, and the result says ownershipRetained.
  const auto abandon = [&](const char *reason) {
    {
      std::lock_guard<std::mutex> running(playback.prepareMutex);
      playback.prepareRunning = false;
    }
    playback.prepareIdle.notify_all();
    playback.preparePending = false;
    playback.preparePendingGeneration = 0;
    napi_value failed = resultValue(
        env, simpleFailure(NativePlaybackError::InvalidState, job->generation,
                           reason));
    // A fresh start has already acquired ownership, so its generation stays
    // main's to unload. A SEAM candidate never owned anything — the running
    // generation is exactly as it was, and saying otherwise would move main
    // onto a graph that does not exist.
    setValue(env, failed, "ownershipRetained",
             makeBool(env, job->replaced == 0));
    return failed;
  };
  napi_value promise{};
  // The one exit that is not thenable, because the thing that failed IS the
  // promise. `await` on a plain object yields the object, so the caller reads
  // the same refusal shape either way.
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok)
    return abandon("Native playback could not defer prepare");
  napi_value name{};
  napi_create_string_utf8(env, "singzPreparePlayback", NAPI_AUTO_LENGTH, &name);
  PrepareJob *raw = job.get();
  if (napi_create_async_work(env, nullptr, name, prepareExecute,
                             prepareComplete, raw, &raw->work) != napi_ok) {
    napi_resolve_deferred(env, job->deferred,
                          abandon("Native playback could not schedule prepare"));
    return promise;
  }
  if (napi_queue_async_work(env, raw->work) != napi_ok) {
    napi_delete_async_work(env, raw->work);
    napi_resolve_deferred(env, job->deferred,
                          abandon("Native playback could not schedule prepare"));
    return promise;
  }
  job.release();
  return promise;
}

/** Resolve a promise immediately with a result the caller already has. */
napi_value settledPromise(napi_env env, napi_value result) {
  napi_deferred deferred{};
  napi_value promise{};
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) return result;
  napi_resolve_deferred(env, deferred, result);
  return promise;
}

napi_value preparePlayback(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  NativePlaybackPrepareConfig config;
  std::string provider;
  std::vector<NativePlaybackLaneSource> lanes;
  std::string pathFailure;
  if (argc != 3 || !exactU64(env, argv[2], &generation) ||
      !parseConfig(env, argv[0], &config, &provider) ||
      !parseLanes(env, argv[1], &lanes,&pathFailure)) {
    auto result=resultValue(env,simpleFailure(NativePlaybackError::InvalidConfiguration,generation,
      pathFailure=="path-too-long"?"A lane path exceeds the Windows extended-length limit":"Playback configuration or lane paths are invalid"));
    if(pathFailure=="path-too-long") setValue(env,result,"errorCode",makeString(env,"path-too-long"));
    return settledPromise(env,result);
  }

  std::lock_guard<std::mutex> lock(playback.mutex);
  // One at a time. The facade serializes its own calls, but the refusal is
  // what makes "at most one outstanding" a property of the bridge rather
  // than a habit of its caller — and during a SEAM the running generation is
  // still the old one, so nothing else would catch a second candidate.
  if (playback.preparePending)
    return settledPromise(
        env, resultValue(env,
                         simpleFailure(NativePlaybackError::InvalidState,
                                       generation,
                                       "A native playback prepare is already "
                                       "in flight"),
                         "native-audio-busy"));
  if (config.swapFromGeneration != 0) {
    // A SEAM: the candidate replaces the running generation on its stream.
    // No new backend, no new device lease — the stream, its format and its
    // route are the ones the song is on, and the core does the hand-over at
    // a block boundary and retires the old graph itself. Only the active
    // generation may be named, and only on the provider it runs on.
    if (playback.generation == 0 ||
        config.swapFromGeneration != playback.generation)
      return settledPromise(env, resultValue(env,
                         simpleFailure(NativePlaybackError::InvalidGeneration,
                                       generation,
                                       "A native playback seam must name the "
                                       "active generation"),
                         "invalid-generation"));
    if (provider != playback.provider ||
        !consumeProviderDeviceUid(provider, &config.outputDeviceUid))
      return settledPromise(
          env, resultValue(
                   env, simpleFailure(NativePlaybackError::InvalidConfiguration,
                                      generation,
                                      "A native playback seam keeps the running "
                                      "provider and device")));
    const uint64_t replaced = playback.generation;
    const NativePlaybackResult claimed =
        playback.session.claimGeneration(generation, 0);
    if (!claimed.ok) return settledPromise(env, resultValue(env, claimed));
    config.handoffLease = 0;
    auto job = std::make_unique<PrepareJob>();
    job->config = std::move(config);
    job->lanes = std::move(lanes);
    job->generation = generation;
    job->replaced = replaced;
    playback.preparePending = true;
    playback.preparePendingGeneration = generation;
    {
      std::lock_guard<std::mutex> running(playback.prepareMutex);
      playback.prepareRunning = true;
    }
    return runPrepareJob(env, std::move(job));
  }
  if (playback.generation != 0)
    return settledPromise(
        env, resultValue(env,
                         simpleFailure(NativePlaybackError::InvalidState,
                                       generation,
                                       "Another native playback session is active"),
                         "native-audio-busy"));
  std::string unavailableReason;
  std::unique_ptr<AudioHostBackend> backend = playback.backendFactory == nullptr
      ? nullptr
      : playback.backendFactory(provider, &unavailableReason);
  if (!backend || !consumeProviderDeviceUid(provider, &config.outputDeviceUid))
    return settledPromise(
        env,
        resultValue(
            env,
            simpleFailure(
                NativePlaybackError::InvalidConfiguration, generation,
                unavailableReason.empty()
                    ? "The requested native audio provider or device identity is unavailable"
                    : unavailableReason),
            "platform-not-ready"));
  backend = sharedPlaybackBackend(std::move(backend), provider);
  if (!playback.session.replaceAudioHostBackend(std::move(backend)))
    return settledPromise(
        env,
        resultValue(
            env, simpleFailure(NativePlaybackError::InvalidState, generation,
                               "The native audio provider cannot change while playback owns resources")));
  const NativeAudioAcquireResult acquired = playback.ownership->acquire(
      NativeAudioOwnerKind::Playback, generation);
  if (acquired != NativeAudioAcquireResult::Acquired)
    return settledPromise(
        env, resultValue(env,
                         simpleFailure(NativePlaybackError::InvalidState,
                                       generation,
                                       "Another native audio owner is active"),
                         acquired == NativeAudioAcquireResult::Busy
                             ? "native-audio-busy"
                             : "invalid-generation"));
  const uint64_t handoff = playback.handoffLease;
  NativePlaybackResult claimed =
      playback.session.claimGeneration(generation, handoff);
  if (!claimed.ok) {
    playback.ownership->release(NativeAudioOwnerKind::Playback, generation);
    return settledPromise(env, resultValue(env, claimed));
  }
  playback.handoffLease = 0;
  playback.generation = generation;
  playback.provider = provider;
  config.handoffLease = handoff;
  auto job = std::make_unique<PrepareJob>();
  job->config = std::move(config);
  job->lanes = std::move(lanes);
  job->generation = generation;
  playback.preparePending = true;
  playback.preparePendingGeneration = generation;
  {
    std::lock_guard<std::mutex> running(playback.prepareMutex);
    playback.prepareRunning = true;
  }
  return runPrepareJob(env, std::move(job));
}

template <typename Invoke>
napi_value generationCommand(napi_env env, napi_callback_info info,
                             Invoke invoke,
                             bool providerFailureForHost = false) {
  size_t argc = 1;
  napi_value argv[1]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  if (argc != 1 || !exactU64(env, argv[0], &generation))
    return resultValue(
        env, simpleFailure(NativePlaybackError::InvalidGeneration, 0,
                           "Playback generation is invalid"));
  std::lock_guard<std::mutex> lock(playback.mutex);
  const NativePlaybackResult result = invoke(generation);
  const bool explicitProviderFailure =
      providerFailureForHost && playback.provider == "asio" &&
      result.error == NativePlaybackError::HostFailure;
  return resultValue(env, result,
                     explicitProviderFailure ? "provider-failure" : nullptr);
}

napi_value openPlaybackOutput(napi_env env, napi_callback_info info) {
  return generationCommand(env, info, [&](uint64_t generation) {
    NativePlaybackDeliveryToken token;
    NativePlaybackResult result = playback.session.openOutput(generation, &token);
    if (result.ok && !playback.session.acknowledgeDelivery(token))
      return simpleFailure(NativePlaybackError::TeardownUncertain, generation,
                           "Could not acknowledge native output delivery");
    return result;
  }, true);
}

napi_value startPlayback(napi_env env, napi_callback_info info) {
  return generationCommand(env, info, [&](uint64_t generation) {
    NativePlaybackDeliveryToken token;
    NativePlaybackResult result = playback.session.start(generation, &token);
    if (result.ok && !playback.session.acknowledgeDelivery(token))
      return simpleFailure(NativePlaybackError::TeardownUncertain, generation,
                           "Could not acknowledge native start delivery");
    return result;
  });
}

napi_value pausePlayback(napi_env env, napi_callback_info info) {
  return generationCommand(env, info, [&](uint64_t generation) {
    return playback.session.pause(generation);
  });
}

napi_value resumePlayback(napi_env env, napi_callback_info info) {
  return generationCommand(env, info, [&](uint64_t generation) {
    return playback.session.resume(generation);
  });
}

napi_value stopPlayback(napi_env env, napi_callback_info info) {
  return generationCommand(env, info, [&](uint64_t generation) {
    return playback.session.stop(generation);
  });
}

napi_value reanchorPlayback(napi_env env, napi_callback_info info) {
  return generationCommand(env, info, [&](uint64_t generation) {
    return playback.session.reanchorTransport(generation);
  });
}

napi_value seekPlayback(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  napi_valuetype type{};
  double frame = 0.0;
  if (argc != 2 || !exactU64(env, argv[0], &generation) ||
      napi_typeof(env, argv[1], &type) != napi_ok || type != napi_number ||
      napi_get_value_double(env, argv[1], &frame) != napi_ok ||
      !std::isfinite(frame) || std::floor(frame) != frame ||
      std::abs(frame) > static_cast<double>(kNativePlaybackMaximumJsSafeInteger))
    return resultValue(
        env, simpleFailure(NativePlaybackError::InvalidConfiguration,
                           generation, "Playback seek frame is invalid"));
  std::lock_guard<std::mutex> lock(playback.mutex);
  return resultValue(
      env, playback.session.seek(generation, static_cast<int64_t>(frame)));
}

napi_value setPlaybackLoop(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  double start = 0.0;
  double end = 0.0;
  napi_valuetype startType{};
  napi_valuetype endType{};
  if (argc != 3 || !exactU64(env, argv[0], &generation) ||
      napi_typeof(env, argv[1], &startType) != napi_ok ||
      startType != napi_number ||
      napi_typeof(env, argv[2], &endType) != napi_ok ||
      endType != napi_number ||
      napi_get_value_double(env, argv[1], &start) != napi_ok ||
      napi_get_value_double(env, argv[2], &end) != napi_ok ||
      !std::isfinite(start) || !std::isfinite(end) ||
      std::floor(start) != start || std::floor(end) != end || start < 0 ||
      end <= start || end > static_cast<double>(kNativePlaybackMaximumJsSafeInteger))
    return resultValue(
        env, simpleFailure(NativePlaybackError::InvalidConfiguration,
                           generation, "Playback loop frames are invalid"));
  std::lock_guard<std::mutex> lock(playback.mutex);
  return resultValue(env, playback.session.setLoop(
                              generation, static_cast<int64_t>(start),
                              static_cast<int64_t>(end)));
}

napi_value clearPlaybackLoop(napi_env env, napi_callback_info info) {
  return generationCommand(env, info, [&](uint64_t generation) {
    return playback.session.clearLoop(generation);
  });
}

// Service client, deliberately independent of a prepared song/generation.
napi_value previewClick(napi_env env, napi_callback_info info) noexcept {
  const auto reply = [&](bool ok, const char* code, const std::string& message) {
    napi_value result{}; napi_create_object(env, &result);
    setValue(env, result, "ok", makeBool(env, ok));
    if (!ok) {
      setValue(env, result, "errorCode", makeString(env, code));
      setValue(env, result, "error", makeString(env, message));
    }
    return result;
  };
  try {
    size_t argc = 2; napi_value args[2]{};
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    bool accent = false; double gain = 0;
    if (argc != 2 || napi_get_value_bool(env, args[0], &accent) != napi_ok ||
        napi_get_value_double(env, args[1], &gain) != napi_ok ||
        !std::isfinite(gain) || gain < 0 || gain > 4)
      return reply(false, "invalid-configuration", "Invalid preview click configuration");
    const auto result = sharedAudioService().previewClick(accent, static_cast<float>(gain));
    using Error = SharedAudioService::PreviewClickError;
    const char* code = result.error == Error::QueueFull ? "queue-full" :
        result.error == Error::InvalidConfiguration ? "invalid-configuration" : "output-unavailable";
    return reply(result.ok, code, result.message);
  } catch (const std::exception& error) {
    return reply(false, "output-unavailable", error.what());
  } catch (...) { return reply(false, "output-unavailable", "Native click preview failed"); }
}

napi_value setPlaybackMasterGain(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  napi_valuetype type{};
  double gain = 0.0;
  if (argc != 2 || !exactU64(env, argv[0], &generation, true) ||
      napi_typeof(env, argv[1], &type) != napi_ok || type != napi_number ||
      napi_get_value_double(env, argv[1], &gain) != napi_ok ||
      !std::isfinite(gain) || gain < 0 ||
      gain > kNativePlaybackMaximumLinearGain)
    return resultValue(
        env, simpleFailure(NativePlaybackError::InvalidConfiguration,
                           generation, "Playback master gain is invalid"));
  std::lock_guard<std::mutex> lock(playback.mutex);
  // Generation zero is the process master control, also with no song loaded.
  // It never creates a host or alters song ownership/presentation state.
  if (generation == 0) {
    NativePlaybackResult result;
    result.ok = sharedAudioService().setMasterGain(static_cast<float>(gain));
    result.error = result.ok ? NativePlaybackError::None
                            : NativePlaybackError::InvalidConfiguration;
    return resultValue(env, result);
  }
  return resultValue(env, playback.session.setMasterGain(
                              generation, static_cast<float>(gain)));
}

napi_value setPlaybackLane(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  std::string id;
  napi_valuetype gainType{};
  napi_valuetype mutedType{};
  napi_valuetype soloType{};
  double gain = 0.0;
  bool muted = false;
  bool solo = false;
  napi_value wrapper{};
  napi_create_object(env, &wrapper);
  if (argc == 5)
    napi_set_named_property(env, wrapper, "id", argv[1]);
  if (argc != 5 || !exactU64(env, argv[0], &generation) ||
      !stringProperty(env, wrapper, "id", 96, &id) ||
      napi_typeof(env, argv[2], &gainType) != napi_ok ||
      gainType != napi_number ||
      napi_get_value_double(env, argv[2], &gain) != napi_ok ||
      !std::isfinite(gain) || gain < 0 ||
      gain > kNativePlaybackMaximumLinearGain ||
      napi_typeof(env, argv[3], &mutedType) != napi_ok ||
      mutedType != napi_boolean ||
      napi_get_value_bool(env, argv[3], &muted) != napi_ok ||
      napi_typeof(env, argv[4], &soloType) != napi_ok ||
      soloType != napi_boolean ||
      napi_get_value_bool(env, argv[4], &solo) != napi_ok)
    return resultValue(
        env, simpleFailure(NativePlaybackError::InvalidConfiguration,
                           generation, "Playback lane control is invalid"));
  std::lock_guard<std::mutex> lock(playback.mutex);
  return resultValue(env, playback.session.setLaneControl(
                              generation, id, static_cast<float>(gain), muted,
                              solo));
}

// The prepared lane envelopes for one generation, published once rather than
// on every status poll. Matches the phones' lanePeaks(generation), with one
// documented difference: `generation` goes out as a lossless decimal STRING
// here, as every 64-bit counter this addon publishes does, where the phones
// send a number.
napi_value playbackLanePeaks(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  napi_value result{};
  napi_create_object(env, &result);
  if (argc != 1 || !exactU64(env, argv[0], &generation)) {
    setValue(env, result, "ok", makeBool(env, false));
    setValue(env, result, "error",
             makeString(env, nativePlaybackErrorName(
                                 NativePlaybackError::InvalidGeneration)));
    setCounter(env, result, "generation", 0);
    setValue(env, result, "bucketCount",
             makeNumber(env, kNativePlaybackLaneSummaryBuckets));
    napi_value empty{};
    napi_create_array_with_length(env, 0, &empty);
    setValue(env, result, "lanes", empty);
    // The refusal path emits the SAME keys in the same order as the success
    // path. It did not, and the manifest caught it: a caller that reads a key
    // present on one path and absent on the other gets undefined exactly when
    // something has already gone wrong.
    setValue(env, result, "waveformDiagnostics", makeString(env, ""));
    setValue(env, result, "message",
             makeString(env, "Playback generation is invalid"));
    return result;
  }
  std::lock_guard<std::mutex> lock(playback.mutex);
  const NativePlaybackLanePeaksResult peaks =
      playback.session.lanePeaks(generation);
  setValue(env, result, "ok", makeBool(env, peaks.ok));
  setValue(env, result, "error",
           makeString(env, nativePlaybackErrorName(peaks.error)));
  setCounter(env, result, "generation", peaks.generation);
  setValue(env, result, "bucketCount", makeNumber(env, peaks.bucketCount));
  napi_value lanes{};
  napi_create_array_with_length(env, peaks.lanes.size(), &lanes);
  for (size_t index = 0; index < peaks.lanes.size(); ++index) {
    napi_value lane{};
    napi_create_object(env, &lane);
    setValue(env, lane, "id", makeString(env, peaks.lanes[index].id));
    setValue(env, lane, "peaksValid",
             makeBool(env, peaks.lanes[index].valid));
    const auto &values = peaks.lanes[index].peaks;
    napi_value array{};
    napi_create_array_with_length(env, values.size(), &array);
    for (size_t bucket = 0; bucket < values.size(); ++bucket)
      napi_set_element(env, array, bucket, makeNumber(env, values[bucket]));
    setValue(env, lane, "peaks", array);
    napi_set_element(env, lanes, index, lane);
  }
  setValue(env, result, "lanes", lanes);
  // Same key as both phones. The manifest exists so a key added to one bridge
  // and forgotten on another is a red test rather than a platform that quietly
  // degrades — and it caught exactly that here.
  setValue(env, result, "waveformDiagnostics",
           makeString(env, peaks.waveformDiagnostics));
  setValue(env, result, "message", makeString(env, peaks.message));
  return result;
}

napi_value unloadPlaybackWithRetention(napi_env env,
                                       napi_callback_info info,
                                       NativePlaybackLaneRetention retention) {
  size_t argc = 1;
  napi_value argv[1]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint64_t generation = 0;
  if (argc != 1 || !exactU64(env, argv[0], &generation))
    return resultValue(
        env, simpleFailure(NativePlaybackError::InvalidGeneration, 0,
                           "Playback generation is invalid"));
  // Cancel and wait out a prepare still decoding, BEFORE taking the
  // bookkeeping lock its completion also wants. Unload is the one command
  // that cannot simply run beside a prepare: it is the caller saying this
  // generation is over, and the receipt it returns must describe a session
  // that has stopped working on it.
  drainPendingPrepare();
  std::lock_guard<std::mutex> lock(playback.mutex);
  NativePlaybackUnloadReceipt receipt =
      playback.session.unloadWithCleanup(generation, retention);
  if (receipt.cleanup.globallyComplete()) {
    playback.handoffLease = receipt.cleanup.handoffLease;
    if (playback.generation != 0)
      playback.ownership->release(NativeAudioOwnerKind::Playback,
                                  playback.generation);
    playback.generation = 0;
    playback.provider.clear();
  }
  napi_value result = resultValue(env, receipt.playback);
  setValue(env, result, "cleanupComplete",
           makeBool(env, receipt.cleanup.globallyComplete()));
  setCounter(env, result, "retainedBytes", receipt.cleanup.retainedBytes);
  setCounter(env, result, "parkedLaneBytes", receipt.cleanup.parkedLaneBytes);
  setValue(env, result, "physicalOwnershipRetained",
           makeBool(env, receipt.cleanup.physicalOwnershipRetained));
  return result;
}

napi_value unloadPlayback(napi_env env, napi_callback_info info) {
  return unloadPlaybackWithRetention(env, info,
                                     NativePlaybackLaneRetention::Release);
}

// One argument and the same resolved object as unloadPlayback, matching the
// phones' unloadRetainingLanes: this generation's decoded lanes are kept for
// the very next prepare of the same files at the same rate.
napi_value unloadPlaybackRetainingLanes(napi_env env,
                                        napi_callback_info info) {
  return unloadPlaybackWithRetention(env, info,
                                     NativePlaybackLaneRetention::Park);
}

constexpr size_t kDesktopPlaybackGraphMaximumLabelBytes = 256;

bool validGraphSnapshot(const NativePlaybackStatus &status) noexcept {
  if (status.graphSnapshot == nullptr)
    return false;
  const NativePlaybackGraphSnapshot &snapshot = *status.graphSnapshot;
  if (snapshot.generation != status.generation ||
      snapshot.formatVersion == 0 || !std::isfinite(snapshot.sampleRate) ||
      snapshot.sampleRate <= 0.0 || snapshot.maximumFrames == 0 ||
      snapshot.nodes.empty() ||
      snapshot.nodes.size() > kNativePlaybackMaximumGraphNodes ||
      snapshot.connections.size() >
          kNativePlaybackMaximumGraphConnections ||
      snapshot.nodes.size() != status.graphNodeCount ||
      snapshot.connections.size() != status.graphConnectionCount ||
      snapshot.outputLatencyFrames != status.graphLatencyFrames ||
      snapshot.latencyCompensatedConnectionCount !=
          status.latencyCompensatedEdgeCount)
    return false;

  for (size_t index = 0; index < snapshot.nodes.size(); ++index) {
    const NativePlaybackGraphNodeStatus &node = snapshot.nodes[index];
    if (node.id == 0 || node.label.empty() ||
        node.label.size() > kDesktopPlaybackGraphMaximumLabelBytes ||
        graphNodeRoleName(node.role) == nullptr ||
        graphNodeKindName(node.kind) == nullptr ||
        node.inputBusCount > kNativePlaybackMaximumNodeBuses ||
        node.outputBusCount > kNativePlaybackMaximumNodeBuses ||
        node.intrinsicLatencyFrames >
            UINT32_MAX - node.arrivalLatencyFrames ||
        node.outputLatencyFrames !=
            node.arrivalLatencyFrames + node.intrinsicLatencyFrames)
      return false;
    for (size_t prior = 0; prior < index; ++prior)
      if (snapshot.nodes[prior].id == node.id)
        return false;
    for (uint32_t bus = 0; bus < node.inputBusCount; ++bus)
      if (node.inputBusChannels[bus] == 0)
        return false;
    for (uint32_t bus = 0; bus < node.outputBusCount; ++bus)
      if (node.outputBusChannels[bus] == 0)
        return false;
  }

  uint32_t inputBusTotal = 0;
  for (const NativePlaybackGraphNodeStatus &node : snapshot.nodes) {
    if (inputBusTotal > UINT32_MAX - node.inputBusCount)
      return false;
    inputBusTotal += node.inputBusCount;
  }
  if (inputBusTotal != snapshot.connections.size())
    return false;

  uint32_t compensated = 0;
  for (size_t index = 0; index < snapshot.connections.size(); ++index) {
    const NativePlaybackGraphConnectionStatus &connection =
        snapshot.connections[index];
    const auto source = std::find_if(
        snapshot.nodes.begin(), snapshot.nodes.end(), [&](const auto &node) {
          return node.id == connection.sourceNodeId;
        });
    const auto destination = std::find_if(
        snapshot.nodes.begin(), snapshot.nodes.end(), [&](const auto &node) {
          return node.id == connection.destinationNodeId;
        });
    if (source == snapshot.nodes.end() ||
        destination == snapshot.nodes.end() ||
        connection.sourceBus >= source->outputBusCount ||
        connection.destinationBus >= destination->inputBusCount ||
        connection.sourceChannels !=
            source->outputBusChannels[connection.sourceBus] ||
        connection.destinationChannels !=
            destination->inputBusChannels[connection.destinationBus] ||
        connection.sourceChannels != connection.destinationChannels ||
        connection.sourceOutputLatencyFrames != source->outputLatencyFrames ||
        connection.destinationArrivalLatencyFrames <
            connection.sourceOutputLatencyFrames ||
        connection.compensationFrames !=
            connection.destinationArrivalLatencyFrames -
                connection.sourceOutputLatencyFrames ||
        connection.latencyCompensated !=
            (connection.compensationFrames != 0))
      return false;
    for (size_t prior = 0; prior < index; ++prior)
      if (snapshot.connections[prior].destinationNodeId ==
              connection.destinationNodeId &&
          snapshot.connections[prior].destinationBus ==
              connection.destinationBus)
        return false;
    const uint32_t expectedArrival =
        destination->role == NativePlaybackGraphNodeRole::Output
            ? snapshot.outputLatencyFrames
            : destination->arrivalLatencyFrames;
    if (connection.destinationArrivalLatencyFrames != expectedArrival)
      return false;
    if (connection.latencyCompensated)
      ++compensated;
  }
  return compensated == snapshot.latencyCompensatedConnectionCount;
}

napi_value graphSnapshotValue(napi_env env,
                              const NativePlaybackStatus &status) {
  if (!validGraphSnapshot(status))
    return makeNull(env);
  const NativePlaybackGraphSnapshot &snapshot = *status.graphSnapshot;
  napi_value result{};
  napi_create_object(env, &result);
  setCounter(env, result, "generation", snapshot.generation);
  setValue(env, result, "formatVersion",
           makeNumber(env, snapshot.formatVersion));
  setValue(env, result, "sampleRate", makeNumber(env, snapshot.sampleRate));
  setValue(env, result, "maximumFrames",
           makeNumber(env, snapshot.maximumFrames));
  setValue(env, result, "outputLatencyFrames",
           makeNumber(env, snapshot.outputLatencyFrames));
  setValue(env, result, "latencyCompensatedConnectionCount",
           makeNumber(env, snapshot.latencyCompensatedConnectionCount));

  napi_value nodes{};
  napi_create_array_with_length(env, snapshot.nodes.size(), &nodes);
  for (size_t index = 0; index < snapshot.nodes.size(); ++index) {
    const NativePlaybackGraphNodeStatus &source = snapshot.nodes[index];
    napi_value node{};
    napi_create_object(env, &node);
    setCounter(env, node, "id", source.id);
    setValue(env, node, "label", makeString(env, source.label));
    setValue(env, node, "role",
             makeString(env, graphNodeRoleName(source.role)));
    setValue(env, node, "kind",
             makeString(env, graphNodeKindName(source.kind)));
    setCounter(env, node, "typeHigh", source.typeHigh);
    setCounter(env, node, "typeLow", source.typeLow);
    setValue(env, node, "schemaVersion",
             makeNumber(env, source.schemaVersion));
    setValue(env, node, "flags", makeNumber(env, source.flags));
    setValue(env, node, "inputBusCount",
             makeNumber(env, source.inputBusCount));
    setValue(env, node, "outputBusCount",
             makeNumber(env, source.outputBusCount));
    napi_value inputBuses{};
    napi_create_array_with_length(env, source.inputBusCount, &inputBuses);
    for (uint32_t bus = 0; bus < source.inputBusCount; ++bus)
      napi_set_element(env, inputBuses, bus,
                       makeNumber(env, source.inputBusChannels[bus]));
    setValue(env, node, "inputBusChannels", inputBuses);
    napi_value outputBuses{};
    napi_create_array_with_length(env, source.outputBusCount, &outputBuses);
    for (uint32_t bus = 0; bus < source.outputBusCount; ++bus)
      napi_set_element(env, outputBuses, bus,
                       makeNumber(env, source.outputBusChannels[bus]));
    setValue(env, node, "outputBusChannels", outputBuses);
    setValue(env, node, "intrinsicLatencyFrames",
             makeNumber(env, source.intrinsicLatencyFrames));
    setValue(env, node, "arrivalLatencyFrames",
             makeNumber(env, source.arrivalLatencyFrames));
    setValue(env, node, "outputLatencyFrames",
             makeNumber(env, source.outputLatencyFrames));
    napi_set_element(env, nodes, index, node);
  }
  setValue(env, result, "nodes", nodes);

  napi_value connections{};
  napi_create_array_with_length(env, snapshot.connections.size(),
                                &connections);
  for (size_t index = 0; index < snapshot.connections.size(); ++index) {
    const NativePlaybackGraphConnectionStatus &source =
        snapshot.connections[index];
    napi_value connection{};
    napi_create_object(env, &connection);
    setCounter(env, connection, "sourceNodeId", source.sourceNodeId);
    setValue(env, connection, "sourceBus", makeNumber(env, source.sourceBus));
    setValue(env, connection, "sourceChannels",
             makeNumber(env, source.sourceChannels));
    setCounter(env, connection, "destinationNodeId",
               source.destinationNodeId);
    setValue(env, connection, "destinationBus",
             makeNumber(env, source.destinationBus));
    setValue(env, connection, "destinationChannels",
             makeNumber(env, source.destinationChannels));
    setValue(env, connection, "sourceOutputLatencyFrames",
             makeNumber(env, source.sourceOutputLatencyFrames));
    setValue(env, connection, "destinationArrivalLatencyFrames",
             makeNumber(env, source.destinationArrivalLatencyFrames));
    setValue(env, connection, "compensationFrames",
             makeNumber(env, source.compensationFrames));
    setValue(env, connection, "latencyCompensated",
             makeBool(env, source.latencyCompensated));
    napi_set_element(env, connections, index, connection);
  }
  setValue(env, result, "connections", connections);
  return result;
}

napi_value presentationQuery(napi_env env, napi_callback_info info) {
  napi_value argument{};
  size_t argc = 1;
  uint64_t hostNs = 0;
  if (napi_get_cb_info(env, info, &argc, &argument, nullptr, nullptr) != napi_ok ||
      argc != 1) {
    napi_throw_type_error(env, nullptr, "presentationQuery requires host nanoseconds");
    return nullptr;
  }
  // Capture publishes nanosecond counters as decimal strings. Also accept a
  // bigint or a safe JS integer without losing timestamps to double rounding.
  bool valid = exactU64(env, argument, &hostNs);
  if (!valid) {
    std::string text;
    if (stringValue(env, argument, 20, &text) && !text.empty()) {
      const auto parsed = std::from_chars(text.data(), text.data() + text.size(), hostNs);
      valid = parsed.ec == std::errc{} && parsed.ptr == text.data() + text.size() && hostNs != 0;
    }
  }
  if (!valid) {
    napi_throw_type_error(env, nullptr, "presentationQuery requires positive host nanoseconds (decimal string, safe integer or bigint)");
    return nullptr;
  }
  std::lock_guard<std::mutex> lock(playback.mutex);
  const auto source = playback.session.presentationQuery(hostNs);
  napi_value result{};
  napi_create_object(env, &result);
  setValue(env, result, "found", makeBool(env, source.found));
  setValue(env, result, "projectFrame", makeNumber(env, source.projectFrame));
  setValue(env, result, "songSeconds", makeNumber(env, source.songSeconds));
  setValue(env, result, "rate", makeNumber(env, source.rate));
  setValue(env, result, "transposeSemitones", makeNumber(env, source.transposeSemitones));
  setValue(env, result, "sampleRate", makeNumber(env, source.sampleRate));
  setValue(env, result, "outputLatencyFrames", makeNumber(env, source.outputLatencyFrames));
  setValue(env, result, "graphLatencyFrames", makeNumber(env, source.graphLatencyFrames));
  setCounter(env, result, "discontinuitySerial", source.discontinuitySerial);
  setCounter(env, result, "faultSerial", source.faultSerial);
  setCounter(env, result, "mappingStartHostNs", source.mappingStartHostNs);
  setValue(env, result, "mappingStartSongSeconds", makeNumber(env, source.mappingStartSongSeconds));
  setCounter(env, result, "generation", source.generation);
  setValue(env, result, "paused", makeBool(env, source.paused));
  setValue(env, result, "seekDuringCallback", makeBool(env, source.nonAffine));
  return result;
}

napi_value playbackStatus(napi_env env, napi_callback_info) {
  std::lock_guard<std::mutex> lock(playback.mutex);
  NativePlaybackStatus source = playback.session.status();
  // The desktop shared bus can render training/voice before the first song.
  if (source.generation == 0) {
    const auto meter = sharedAudioService().outputMeter();
    source.outputPeak = meter.peak;
    source.outputClippedBlocks = 0; // Song consumers must not see lifetime bus clips.
  }
  napi_value result{};
  napi_create_object(env, &result);
  setCounter(env, result, "generation", source.generation);
  setValue(env, result, "state",
           makeString(env, playbackStateName(source.state)));
  setValue(env, result, "hostState",
           makeString(env, hostStateName(source.host.state)));
  setValue(env, result, "terminalReason",
           makeString(env, terminalReasonName(source.terminalReason)));
  setCounter(env, result, "terminalOrdinal", source.terminalOrdinal);
  setCounter(env, result, "transportGeneration",
             source.transportGeneration);
  setValue(env, result, "transportState",
           makeString(env, transportStateName(source.transportState)));
  setValue(env, result, "transportTelemetryQuality",
           makeString(env,
                      telemetryQualityName(source.transportTelemetryQuality)));
  setValue(env, result, "lastTransportBoundary",
           makeString(env, boundaryName(source.lastTransportBoundary)));
  setSignedCounter(env, result, "renderedProjectFrame",
                   source.renderedProjectFrame);
  setSignedCounter(env, result, "audibleProjectFrame",
                   source.audibleProjectFrame);
  setValue(env, result, "audibleProjectionQuality",
           makeString(env, audibleProjectionQualityName(
                               source.audibleProjectionQuality)));
  setCounter(env, result, "continuousFrame", source.continuousFrame);
  setCounter(env, result, "durationFrames", source.durationFrames);
  setCounter(env, result, "remainingPreRollFrames",
             source.remainingPreRollFrames);
  setValue(env, result, "cueEventsCompleted",
           makeNumber(env, source.cueEventsCompleted));
  setValue(env, result, "nextCueEventIndex",
           makeNumber(env, source.nextCueEventIndex));
  setCounter(env, result, "presentationLatencyFrames",
             source.presentationLatencyFrames);
  setCounter(env, result, "graphLatencyFrames", source.graphLatencyFrames);
  setCounter(env, result, "devicePresentationLatencyFrames",
             source.devicePresentationLatencyFrames);
  setCounter(env, result, "totalPresentationLatencyFrames",
             source.totalPresentationLatencyFrames);
  setCounter(env, result, "renderedFrames", source.renderedFrames);
  setCounter(env, result, "audibleFrames", source.audibleFrames);
  setCounter(env, result, "routeGeneration", source.host.routeGeneration);
  setCounter(env, result, "streamGeneration", source.host.streamGeneration);
  setCounter(env, result, "callbacks", source.host.callbacks);
  setCounter(env, result, "xruns", source.host.xruns);
  setCounter(env, result, "deadlineMisses", source.host.deadlineMisses);
  setCounter(env, result, "discontinuities", source.host.discontinuities);
  setCounter(env, result, "invalidCallbacks", source.host.invalidCallbacks);
  setCounter(env, result, "renderFailures", source.host.renderFailures);
  setValue(env, result, "loopEnabled", makeBool(env, source.loopEnabled));
  setSignedCounter(env, result, "loopStartFrame", source.loopStartFrame);
  setSignedCounter(env, result, "loopEndFrame", source.loopEndFrame);
  setCounter(env, result, "loopCount", source.loopCount);
  setCounter(env, result, "seekCount", source.seekCount);
  setCounter(env, result, "transportDiscontinuities",
             source.transportDiscontinuities);
  setValue(env, result, "playbackRate", makeNumber(env, source.playbackRate));
  setValue(env, result, "transposeSemitones",
           makeNumber(env, source.transposeSemitones));
  setCounter(env, result, "timePitchAnchorsPrepared",
             source.timePitchAnchorsPrepared);
  setCounter(env, result, "timePitchAnchorsPublished",
             source.timePitchAnchorsPublished);
  setCounter(env, result, "timePitchAnchorMisses",
             source.timePitchAnchorMisses);
  setValue(env, result, "timePitchReplacementReady",
           makeBool(env, source.timePitchReplacementReady));
  setValue(env, result, "timePitchLoopPriming",
           makeBool(env, source.timePitchLoopPriming));
  setSignedCounter(env, result, "preparedStartProjectFrame",
                   source.preparedStartProjectFrame);
  // The seam's own telemetry, spelled exactly as the phone bridges spell it.
  setCounter(env, result, "swapPendingGeneration", source.swapPendingGeneration);
  setCounter(env, result, "retiringSwapGeneration",
             source.retiringSwapGeneration);
  setValue(env, result, "swapLandings", makeNumber(env, source.swapLandings));
  setValue(env, result, "swapLateLandings",
           makeNumber(env, source.swapLateLandings));
  setCounter(env, result, "swapPrimeNs", source.swapPrimeNs);
  setCounter(env, result, "swapLandingFrames", source.swapLandingFrames);
  setCounter(env, result, "retainedBytes",
             static_cast<uint64_t>(source.retainedBytes));
  setCounter(env, result, "graphArenaBytes",
             static_cast<uint64_t>(source.graphArenaBytes));
  setCounter(env, result, "parkedLaneBytes",
             static_cast<uint64_t>(source.parkedLaneBytes));
  setValue(env, result, "parkedLaneCount",
           makeNumber(env, source.parkedLaneCount));
  setValue(env, result, "outputPeak", makeNumber(env, source.outputPeak));
  setValue(env, result, "outputClippedBlocks", makeNumber(env, source.outputClippedBlocks));
  setValue(env, result, "masterGain", makeNumber(env, source.masterGain));
  setValue(env, result, "referenceGain",
           makeNumber(env, source.referenceGain));
  setValue(env, result, "trainingEnabled",
           makeBool(env, source.trainingEnabled));
  napi_value trainingLanes{};
  napi_create_array_with_length(env, source.trainingLanes.size(),
                                &trainingLanes);
  for (size_t index = 0; index < source.trainingLanes.size(); ++index)
    napi_set_element(env, trainingLanes, index,
                     makeString(env, source.trainingLanes[index]));
  setValue(env, result, "trainingLanes", trainingLanes);
  setSignedCounter(env, result, "preRollFrames", source.preRollFrames);
  setValue(env, result, "cueEventCount",
           makeNumber(env, source.cueEventCount));
  setValue(env, result, "countInEventCount",
           makeNumber(env, source.countInEventCount));
  setValue(env, result, "countInBeatsPerBar",
           makeNumber(env, source.countInBeatsPerBar));
  setCounter(env, result, "previewClicksEnqueued",
             source.previewClicksEnqueued);
  setCounter(env, result, "previewClicksStarted", source.previewClicksStarted);
  setCounter(env, result, "previewClicksCompleted",
             source.previewClicksCompleted);
  setValue(env, result, "previewClicksPending",
           makeNumber(env, source.previewClicksPending));
  setValue(env, result, "laneDecodeFallback",
           makeString(env, source.laneDecodeFallback));
  setValue(env, result, "topology", makeString(env, source.topology));
  setValue(env, result, "graphNodeCount",
           makeNumber(env, source.graphNodeCount));
  setValue(env, result, "graphConnectionCount",
           makeNumber(env, source.graphConnectionCount));
  setValue(env, result, "latencyCompensatedEdgeCount",
           makeNumber(env, source.latencyCompensatedEdgeCount));
  setValue(env, result, "graphSnapshot", graphSnapshotValue(env, source));
  setValue(env, result, "adapterRenderFailures",
           makeNumber(env, source.adapterRenderFailures));
  // The same three the phones publish. Without them the desktop reads a
  // graph that refuses to render as an undifferentiated provider fault —
  // which is the state both phones were in until these were plumbed, one
  // platform further along.
  setValue(env, result, "graphStatusCode",
           makeNumber(env, source.graphStatusCode));
  setValue(env, result, "graphStatusDetail",
           makeNumber(env, source.graphStatusDetail));
  setValue(env, result, "timePitchAnchorOutcome",
           makeNumber(env, source.timePitchAnchorOutcome));
  setValue(env, result, "terminalRenderFailures",
           makeNumber(env, source.terminalRenderFailures));
  setValue(env, result, "parameterOverflows",
           makeNumber(env, source.parameterOverflows));
  setValue(env, result, "nonFiniteSamples",
           makeNumber(env, source.nonFiniteSamples));
  setValue(env, result, "rejectedBlocks",
           makeNumber(env, source.rejectedBlocks));
  setValue(env, result, "error", makeString(env, source.error));
  setFormat(env, result, source.host.format);
  setLatency(env, result, source.host.latency);
  napi_value lanes{};
  napi_create_array_with_length(env, source.lanes.size(), &lanes);
  for (size_t index = 0; index < source.lanes.size(); ++index) {
    napi_value lane{};
    napi_create_object(env, &lane);
    setValue(env, lane, "id", makeString(env, source.lanes[index].id));
    setCounter(env, lane, "cursorFrames", source.lanes[index].cursorFrames);
    setCounter(env, lane, "totalFrames", source.lanes[index].totalFrames);
    setValue(env, lane, "gain", makeNumber(env, source.lanes[index].gain));
    setValue(env, lane, "muted", makeBool(env, source.lanes[index].muted));
    setValue(env, lane, "solo", makeBool(env, source.lanes[index].solo));
    // Desktop-only for now (the phones' lane objects are pinned without
    // them): main watches these for a streamed lane that has stopped being
    // fed, and says so in the log.
    setValue(env, lane, "streamed", makeBool(env, source.lanes[index].streamed));
    setCounter(env, lane, "starvedBlocks", source.lanes[index].starvedBlocks);
    setCounter(env, lane, "stagedJumps", source.lanes[index].stagedJumps);
    // No envelope here: it never changes for a generation. playbackLanePeaks
    // publishes it once instead.
    napi_set_element(env, lanes, index, lane);
  }
  setValue(env, result, "lanes", lanes);
  setValue(env, result, "capability",
           makeString(env, nativePlaybackSessionCapabilityTag()));
  // What THIS addon's media layer decodes (decodedAudioCapabilityTag). Main
  // advertises the native MP3 decoder only when the addon it loaded says it
  // has one, so a stale addon keeps its MP3 lanes on Web Audio.
  setValue(env, result, "mediaCodecTag",
           makeString(env, decodedAudioCapabilityTag()));
  return result;
}

} // namespace

const char *decodedAudioStatusName(DecodedAudioStatus status) noexcept {
  switch (status) {
  case DecodedAudioStatus::Ok:
    return "ok";
  case DecodedAudioStatus::InvalidArgument:
    return "invalid-argument";
  case DecodedAudioStatus::Cancelled:
    return "cancelled";
  case DecodedAudioStatus::IoError:
    return "io-error";
  case DecodedAudioStatus::UnsupportedFormat:
    return "unsupported-format";
  case DecodedAudioStatus::MalformedData:
    return "malformed-data";
  case DecodedAudioStatus::LimitExceeded:
    return "limit-exceeded";
  case DecodedAudioStatus::ResourceExhausted:
    return "resource-exhausted";
  }
  return "unknown";
}

// A Float32Array of its own bytes: the peaks are up to 400k floats a lane,
// and an array of boxed numbers that size is what the structured clone over
// IPC would then have to walk element by element.
napi_value floatArray(napi_env env, const float *data, size_t count) {
  void *bytes = nullptr;
  napi_value buffer{};
  napi_create_arraybuffer(env, count * sizeof(float), &bytes, &buffer);
  if (count != 0 && bytes != nullptr && data != nullptr)
    std::memcpy(bytes, data, count * sizeof(float));
  napi_value typed{};
  napi_create_typedarray(env, napi_float32_array, count, buffer, 0, &typed);
  return typed;
}

// The shape a measure answers with, on every path — the refusal in
// measurePlaybackLanes sets the same three keys with an empty `lanes`. Keys
// pinned by tests/shared/native-playback-bridge-manifest.json (`laneMeasure`).
napi_value laneMeasureResultValue(napi_env env, const MeasureJob &job,
                                  bool ran) {
  napi_value result{};
  napi_create_object(env, &result);
  setValue(env, result, "ok", makeBool(env, ran));
  setValue(env, result, "error",
           makeString(env, ran ? "" : "Native lane measure did not run"));
  napi_value lanes{};
  napi_create_array_with_length(env, job.results.size(), &lanes);
  for (size_t index = 0; index < job.results.size(); ++index) {
    const LaneMeasure &measure = job.results[index];
    napi_value lane{};
    napi_create_object(env, &lane);
    setValue(env, lane, "id", makeString(env, measure.id));
    setValue(env, lane, "ok", makeBool(env, measure.ok));
    setValue(env, lane, "error",
             makeString(env, index<job.pathFailures.size() && !job.pathFailures[index].empty()?job.pathFailures[index]:decodedAudioStatusName(measure.status)));
    setValue(env, lane, "sampleRate", makeNumber(env, measure.sampleRate));
    setValue(env, lane, "channels", makeNumber(env, measure.channels));
    // A number, not a decimal string: this is a length the renderer does
    // arithmetic on, bounded by the decoder's 2^32 frames, never a counter.
    setValue(env, lane, "frameCount",
             makeNumber(env, static_cast<double>(measure.frameCount)));
    setValue(env, lane, "durationSeconds",
             makeNumber(env, measure.durationSeconds));
    setValue(env, lane, "rms", makeNumber(env, measure.rms));
    setValue(env, lane, "peaks",
             floatArray(env, measure.peaks.data(), measure.peaks.size()));
    // A header probe has no envelope: its zeros are not a measurement.
    setValue(env, lane, "envelope",
             floatArray(env, measure.envelope.data(),
                        measure.ok && measure.statistics
                            ? measure.envelope.size()
                            : 0));
    // Diagnostics for the owner's log line (open = the header, which a lane
    // still in the cloud spends waiting for its download; read = the decode).
    // The owner strips both before the result goes anywhere else.
    setValue(env, lane, "openMs", makeNumber(env, measure.openMs));
    setValue(env, lane, "readMs", makeNumber(env, measure.readMs));
    napi_set_element(env, lanes, index, lane);
  }
  setValue(env, result, "lanes", lanes);
  return result;
}

void measureExecute(napi_env, void *data) {
  auto *job = static_cast<MeasureJob *>(data);
  DecodeCancellation cancel;
  cancel.context = job;
  cancel.requested = measureCancelled;
  job->results = measureLanes(std::move(job->requests), cancel);
  {
    std::lock_guard<std::mutex> lock(laneMeasure.mutex);
    --laneMeasure.running;
  }
  laneMeasure.idle.notify_all();
}

void measureComplete(napi_env env, napi_status status, void *data) {
  std::unique_ptr<MeasureJob> job(static_cast<MeasureJob *>(data));
  if (status == napi_cancelled) {
    // Unreachable today (nothing cancels async work), but measureExecute
    // never ran, so the count it decrements must come down here.
    {
      std::lock_guard<std::mutex> lock(laneMeasure.mutex);
      --laneMeasure.running;
    }
    laneMeasure.idle.notify_all();
    job->results.clear();
  }
  napi_value result = laneMeasureResultValue(env, *job, status == napi_ok);
  napi_resolve_deferred(env, job->deferred, result);
  napi_delete_async_work(env, job->work);
}

napi_value measurePlaybackLanes(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1]{};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const auto refusal = [&](const char *why) {
    MeasureJob empty;
    napi_value result = laneMeasureResultValue(env, empty, false);
    setValue(env, result, "error", makeString(env, why));
    return result;
  };
  const auto refuse = [&](const char *why) {
    return settledPromise(env, refusal(why));
  };
  if (argc != 1 ||
      !objectWithOnlyKeys(env, argv[0],
                          {"lanes", "peaksPerSecond", "minimumPeaks",
                           "maximumPeaks", "statistics"}))
    return refuse("Native lane measure needs a lane list and a peaks policy");
  bool statistics = true;
  if (!boolProperty(env, argv[0], "statistics", true, false, &statistics))
    return refuse("Native lane measure statistics flag must be a boolean");
  LaneMeasurePolicy policy;
  if (!unsignedProperty(env, argv[0], "peaksPerSecond", 1, 10000, 1000, true,
                        &policy.peaksPerSecond) ||
      !unsignedProperty(env, argv[0], "minimumPeaks", 1, 1000000, 2400, true,
                        &policy.minimumPeaks) ||
      !unsignedProperty(env, argv[0], "maximumPeaks", 1, 1000000, 400000,
                        true, &policy.maximumPeaks) ||
      policy.maximumPeaks < policy.minimumPeaks)
    return refuse("Native lane measure peaks policy is out of range");
  napi_value lanesValue{};
  bool isArray = false;
  uint32_t length = 0;
  if (!named(env, argv[0], "lanes", &lanesValue) ||
      napi_is_array(env, lanesValue, &isArray) != napi_ok || !isArray ||
      napi_get_array_length(env, lanesValue, &length) != napi_ok ||
      length == 0 || length > kLaneMeasureMaximumLanes)
    return refuse("Native lane measure takes one to sixteen lanes");
  auto job = std::make_unique<MeasureJob>();
  job->requests.reserve(length);
  for (uint32_t index = 0; index < length; ++index) {
    napi_value laneValue{};
    LaneMeasureRequest request;
    std::string path;
    if (napi_get_element(env, lanesValue, index, &laneValue) != napi_ok ||
        !objectWithOnlyKeys(env, laneValue, {"id", "path"}) ||
        !stringProperty(env, laneValue, "id", 96, &request.id) ||
        !stringProperty(env, laneValue, "path", 131072, &path))
      return refuse("Native lane measure lanes failed schema validation");
    if (std::any_of(job->requests.begin(), job->requests.end(),
                    [&](const LaneMeasureRequest &prior) {
                      return prior.id == request.id;
                    }))
      return refuse("Native lane measure lanes must have distinct ids");
    // A file that will not open is that ONE lane's refusal (the source
    // reports it), not the call's: the renderer decodes it and measures the
    // rest, exactly as it would for a lane the source cannot read.
    std::string pathFailure;
    request.descriptor = OwnedFileDescriptor(openReadOnly(path,&pathFailure));
    job->pathFailures.push_back(pathFailure);
    request.policy = policy;
    request.statistics = statistics;
    job->requests.push_back(std::move(request));
  }
  {
    std::lock_guard<std::mutex> lock(laneMeasure.mutex);
    if (laneMeasure.teardown.load(std::memory_order_acquire))
      return refuse("Native lane measure is shutting down");
    job->epoch = ++laneMeasure.issued;
    laneMeasure.current.store(job->epoch, std::memory_order_release);
    ++laneMeasure.running;
  }
  // The job was counted as running above; whatever fails from here has to
  // count it back down before answering, or the teardown drain waits on a
  // measure that never started.
  const auto abandon = [&](const char *why) {
    {
      std::lock_guard<std::mutex> lock(laneMeasure.mutex);
      --laneMeasure.running;
    }
    laneMeasure.idle.notify_all();
    return refusal(why);
  };
  napi_value promise{};
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok)
    return settledPromise(env, abandon("Native lane measure could not defer"));
  napi_value name{};
  napi_create_string_utf8(env, "singzMeasurePlaybackLanes", NAPI_AUTO_LENGTH,
                          &name);
  MeasureJob *raw = job.get();
  if (napi_create_async_work(env, nullptr, name, measureExecute,
                             measureComplete, raw, &raw->work) != napi_ok) {
    napi_resolve_deferred(env, job->deferred,
                          abandon("Native lane measure could not schedule"));
    return promise;
  }
  if (napi_queue_async_work(env, raw->work) != napi_ok) {
    napi_delete_async_work(env, raw->work);
    napi_resolve_deferred(env, job->deferred,
                          abandon("Native lane measure could not schedule"));
    return promise;
  }
  job.release();
  return promise;
}

void definePlaybackExports(napi_env env, napi_value exports,
                           NativeAudioOwnership *ownership,
                           DesktopPlaybackBackendFactory backendFactory) {
  playback.ownership = ownership;
  playback.backendFactory = backendFactory;
  napi_property_descriptor properties[] = {
      {"preparePlayback", nullptr, preparePlayback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"openPlaybackOutput", nullptr, openPlaybackOutput, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"startPlayback", nullptr, startPlayback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"pausePlayback", nullptr, pausePlayback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"resumePlayback", nullptr, resumePlayback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"stopPlayback", nullptr, stopPlayback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"seekPlayback", nullptr, seekPlayback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"setPlaybackLoop", nullptr, setPlaybackLoop, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"clearPlaybackLoop", nullptr, clearPlaybackLoop, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"reanchorPlayback", nullptr, reanchorPlayback, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"setPlaybackLane", nullptr, setPlaybackLane, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"setPlaybackMasterGain", nullptr, setPlaybackMasterGain, nullptr,
       nullptr, nullptr, napi_default, nullptr},
      {"previewClick", nullptr, previewClick, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"playbackStatus", nullptr, playbackStatus, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"presentationQuery", nullptr, presentationQuery, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"unloadPlayback", nullptr, unloadPlayback, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"unloadPlaybackRetainingLanes", nullptr, unloadPlaybackRetainingLanes,
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"playbackLanePeaks", nullptr, playbackLanePeaks, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"measurePlaybackLanes", nullptr, measurePlaybackLanes, nullptr,
       nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports,
                         sizeof(properties) / sizeof(properties[0]),
                         properties);
}

void cleanupPlaybackBridge() noexcept {
  // The env is going away: a worker still decoding would outlive it, and its
  // completion callback would touch an env that is closing. The lane measure
  // is a worker of the same kind and drains the same way.
  drainPendingMeasures();
  drainPendingPrepare();
  std::lock_guard<std::mutex> lock(playback.mutex);
  const uint64_t generation = playback.generation;
  if (generation == 0 || playback.ownership == nullptr)
    return;
  NativePlaybackUnloadReceipt receipt =
      playback.session.unloadWithCleanup(generation);
  if (receipt.cleanup.globallyComplete()) {
    playback.handoffLease = receipt.cleanup.handoffLease;
    playback.ownership->release(NativeAudioOwnerKind::Playback, generation);
    playback.generation = 0;
    playback.provider.clear();
  }
}

} // namespace singz
