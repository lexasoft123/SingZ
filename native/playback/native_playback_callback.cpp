#include "native_playback_callback.h"

#include <array>
#include <algorithm>
#include <cmath>
#include <limits>

namespace singz {
namespace {

constexpr uint32_t kCounterUpdateAttempts = 4;

void silence(const AudioHostRenderBlock& block) noexcept {
  if (block.output == nullptr) return;
  for (uint32_t channel = 0; channel < block.outputChannels; ++channel) {
    float* samples = block.output[channel];
    if (samples == nullptr) continue;
    for (uint32_t frame = 0; frame < block.frames; ++frame)
      samples[frame] = 0.0F;
  }
}

void saturate(std::atomic<uint32_t>* value) noexcept {
  uint32_t old = value->load(std::memory_order_relaxed);
  for (uint32_t attempt = 0;
       attempt < kCounterUpdateAttempts &&
       old != std::numeric_limits<uint32_t>::max(); ++attempt) {
    if (value->compare_exchange_weak(old, old + 1,
                                     std::memory_order_relaxed,
                                     std::memory_order_relaxed))
      return;
  }
}

void latchTerminal(NativePlaybackCallbackState* state,
                   NativePlaybackCallbackTerminalReason reason) noexcept {
  AudioHostTerminalReason hostReason = AudioHostTerminalReason::ProviderFailure;
  if (reason == NativePlaybackCallbackTerminalReason::RouteChanged)
    hostReason = AudioHostTerminalReason::RouteChanged;
  else if (reason == NativePlaybackCallbackTerminalReason::DeviceLost)
    hostReason = AudioHostTerminalReason::DeviceLost;
  state->firstTerminalCause.publish(
      hostReason, AudioHostTerminalProducer::GraphCallback);
  saturate(&state->terminalFailures);
}

// Output below -140 dBFS everywhere in the block.
bool blockIsSilent(const AudioHostRenderBlock& block) noexcept {
  if (block.output == nullptr) return true;
  for (uint32_t channel = 0; channel < block.outputChannels; ++channel) {
    const float* samples = block.output[channel];
    if (samples == nullptr) continue;
    for (uint32_t frame = 0; frame < block.frames; ++frame)
      if (std::fabs(samples[frame]) > 1.0e-7F) return false;
  }
  return true;
}

// Whether this block may be skipped. Render thread only. A host discontinuity,
// a route or stream change, a live input or anything the transport still has
// queued is the graph's business, so each of them ends a skip and restarts the
// silence window.
bool quietSkipThisBlock(NativePlaybackCallbackState* state,
                        const AudioHostRenderBlock& block) noexcept {
  if (state->quietPredicate == nullptr || state->quietSkipped == nullptr) return false;
  const bool identityChanged =
      !state->quietIdentityValid || state->quietRoute != block.routeGeneration ||
      state->quietStream != block.streamGeneration;
  state->quietRoute = block.routeGeneration;
  state->quietStream = block.streamGeneration;
  state->quietIdentityValid = true;
  const uint32_t activity =
      state->quietActivity != nullptr
          ? state->quietActivity->load(std::memory_order_acquire) : 0u;
  const bool activityChanged = activity != state->quietSeenActivity;
  state->quietSeenActivity = activity;
  if (identityChanged || activityChanged || block.discontinuity != AudioHostDiscontinuityNone ||
      block.input != nullptr || !state->quietPredicate(state->quietContext)) {
    state->quietFrames = 0;
    state->quietSkipping = false;
    return false;
  }
  return state->quietSkipping;
}

// After a rendered block: count silent frames at rest, and start skipping once
// a whole second of them has passed (reverb and effect tails, meter decay).
void quietNoteRendered(NativePlaybackCallbackState* state,
                       const AudioHostRenderBlock& block) noexcept {
  if (state->quietPredicate == nullptr || state->quietSkipped == nullptr) return;
  if (block.input != nullptr || block.discontinuity != AudioHostDiscontinuityNone ||
      !state->quietPredicate(state->quietContext) || !blockIsSilent(block)) {
    state->quietFrames = 0;
    return;
  }
  state->quietFrames += block.frames;
  if (block.sampleRate > 0.0 &&
      static_cast<double>(state->quietFrames) >= block.sampleRate) {
    state->quietSkipping = true;
    state->heldOutputPeak = 0.0F;
    state->outputPeak.store(0.0F, std::memory_order_relaxed);
  }
}

void registerServiceMeter(NativePlaybackCallbackState* state) noexcept {
  if (state->serviceMeterPeakTarget != nullptr) {
    if (!state->serviceMeterStarted.load(std::memory_order_relaxed)) {
      state->serviceMeterResetEpoch->fetch_add(1, std::memory_order_release);
      state->serviceMeterStarted.store(true, std::memory_order_release);
    }
    state->serviceMeterPeakTarget->store(&state->serviceOutputPeak, std::memory_order_relaxed);
    state->serviceMeterRmsTarget->store(&state->serviceOutputRms, std::memory_order_relaxed);
    state->serviceMeterClipTarget->store(&state->serviceOutputClippedBlocks, std::memory_order_relaxed);
  }
}

// One generation's render of one (sub)block: today's whole callback body.
bool renderGeneration(NativePlaybackCallbackState* state,
                      const AudioHostRenderBlock& block) noexcept {
  registerServiceMeter(state);
  if (state->firstTerminalCause.current().reason !=
      AudioHostTerminalReason::None) {
    saturate(&state->terminalFailures);
    return false;
  }
  if (state->adapter == nullptr) {
    latchTerminal(state,
                  NativePlaybackCallbackTerminalReason::RenderUnavailable);
    return false;
  }
  if (quietSkipThisBlock(state, block)) {
    silence(block);
    state->quietSkipped(state->quietContext, block);
    return true;
  }
  if (!zdsp::renderAudioHostGraph(state->adapter, block)) {
    silence(block);
    latchTerminal(state,
                  NativePlaybackCallbackTerminalReason::RenderUnavailable);
    return false;
  }
  quietNoteRendered(state, block);
  if (state->outputLimiter.state != nullptr) {
    const auto meter = zdsp::builtinMeter(state->outputLimiter);
    // 20 dB/s release keeps short peaks visible between status polls.
    const float release = block.sampleRate > 0 ?
        static_cast<float>(std::pow(10.0, -static_cast<double>(block.frames) / block.sampleRate)) : 0.0F;
    state->heldOutputPeak = std::max(meter.peak, state->heldOutputPeak * release);
    state->outputPeak.store(state->heldOutputPeak, std::memory_order_relaxed);
    if (meter.peak >= state->outputCeiling) saturate(&state->outputClippedBlocks);
  }
  return true;
}

// The frames [offset, offset + frames) of `block` as a block of their own.
// Output-only, like every playback stream: the host has no input to shift.
bool subview(const AudioHostRenderBlock& block, uint32_t offset,
             uint32_t frames,
             std::array<float*, kAudioHostMaxChannels>* pointers,
             AudioHostRenderBlock* view) noexcept {
  if (offset > block.frames || frames == 0 || frames > block.frames - offset ||
      block.outputChannels > kAudioHostMaxChannels || block.input != nullptr ||
      block.output == nullptr)
    return false;
  *view = block;
  view->frames = frames;
  view->outputFrame = advanceAudioHostFrame(block.outputFrame, offset);
  if (block.outputTimestampValid && block.sampleRate > 0.0) {
    const double shiftNs = static_cast<double>(offset) * 1.0e9 /
                           block.sampleRate;
    const double shifted = static_cast<double>(block.outputHostTimeNs) +
                           shiftNs;
    view->outputHostTimeNs =
        shifted >= 18446744073709551616.0
            ? std::numeric_limits<uint64_t>::max()
            : static_cast<uint64_t>(shifted);
  }
  for (uint32_t channel = 0; channel < block.outputChannels; ++channel) {
    if (block.output[channel] == nullptr) return false;
    (*pointers)[channel] = block.output[channel] + offset;
  }
  view->output = pointers->data();
  return true;
}

}  // namespace

bool nativePlaybackRender(void* context,
                          const AudioHostRenderBlock& block) noexcept {
  auto* router = static_cast<NativePlaybackRenderRouter*>(context);
  // Containment starts from silence. A successful graph render overwrites it;
  // every rejected/partial/terminal path therefore remains inaudible.
  silence(block);
  if (router == nullptr) return false;
  NativePlaybackCallbackState* state =
      router->current.load(std::memory_order_acquire);
  if (state == nullptr) return false;
  NativePlaybackCallbackTerminalReason terminal =
      NativePlaybackCallbackTerminalReason::None;
  if ((block.discontinuity & AudioHostDiscontinuityDeviceLost) != 0)
    terminal = NativePlaybackCallbackTerminalReason::DeviceLost;
  else if ((block.discontinuity & AudioHostDiscontinuityRouteChanged) != 0)
    terminal = NativePlaybackCallbackTerminalReason::RouteChanged;
  if (terminal != NativePlaybackCallbackTerminalReason::None) {
    // Latched on the generation that is rendering; a waiting swap stays
    // waiting, since a stream this is happening to is about to stop.
    latchTerminal(state, terminal);
    return false;
  }
  const NativePlaybackSwapRequest* swap =
      router->swap.load(std::memory_order_acquire);
  if (swap == nullptr || swap->incoming == nullptr ||
      swap->outgoingFrames == nullptr || swap->land == nullptr)
    return renderGeneration(state, block);
  // A latched outgoing generation is a stream about to stop; the swap stays
  // waiting rather than landing on a graph whose first terminal cause the
  // session has yet to merge.
  if (state->firstTerminalCause.current().reason !=
      AudioHostTerminalReason::None)
    return renderGeneration(state, block);

  const uint32_t outgoing = swap->outgoingFrames(swap->context, block);
  if (outgoing >= block.frames) return renderGeneration(state, block);
  std::array<float*, kAudioHostMaxChannels> pointers{};
  AudioHostRenderBlock view{};
  if (outgoing != 0) {
    if (!subview(block, 0, outgoing, &pointers, &view) ||
        !renderGeneration(state, view))
      return false;
  }
  // The seam. Nothing of the outgoing graph runs after this point, and the
  // landing is published only once its last render has returned. Once it is
  // published the request may be rewritten for the next swap, so nothing of
  // it is touched after the stores below.
  NativePlaybackCallbackState* incoming = swap->incoming;
  swap->land(swap->context, outgoing);
  // Retarget before retirement becomes observable, including failed incoming
  // renders: the outgoing state may be freed as soon as swapsLanded advances.
  registerServiceMeter(incoming);
  router->current.store(incoming, std::memory_order_release);
  router->swap.store(nullptr, std::memory_order_release);
  router->swapsLanded.fetch_add(1u, std::memory_order_acq_rel);
  if (!subview(block, outgoing, block.frames - outgoing, &pointers, &view))
    return false;
  // The block's host flags were coalesced by the outgoing transport at its
  // first frame and travelled across in the handoff; the incoming graph must
  // not queue them a second time.
  view.discontinuity = AudioHostDiscontinuityNone;
  return renderGeneration(incoming, view);
}

}  // namespace singz
