#pragma once

#include <native_playback_session.h>

#include <array>
#include <cstdint>
#include <memory>
#include <random>
#include <tuple>

namespace singz::tools {

// Poll arguments acknowledge snapshots already parsed on this connection.
// Zero acknowledges nothing. The session value prevents a request addressed
// to an old helper from matching the first revision in its replacement.
using GpuiStatusPollToken = std::array<uint64_t, 3>;

class GpuiStatusPoll {
public:
  void observe(const NativePlaybackStatus& status, uint64_t loadId,
               uint64_t generation, uint64_t laneRevision, bool parked) {
    if (session_ == 0) {
      std::random_device random;
      session_ = (static_cast<uint64_t>(random()) << 32) | random();
      if (session_ == 0) session_ = 1;
    }
    const auto identity = std::tuple{loadId, generation, laneRevision, status.generation, parked};
    const auto& graph = status.graphSnapshot;
    // The engine can replace a snapshot when it opens/reconfigures output
    // within the same transport generation. Compare its shared ownership
    // identity without keeping the retired graph alive.
    if (revision_ == 0 || identity != identity_ ||
        graph.owner_before(graph_) || graph_.owner_before(graph)) {
      identity_ = identity;
      graph_ = graph;
      ++revision_;
      waveformsReady_ = false;
    }
  }

  bool hasGraph(const GpuiStatusPollToken& known) const {
    return known[0] == session_ && known[1] == revision_;
  }

  bool hasWaveforms(const GpuiStatusPollToken& known) const {
    return waveformsReady_ && known[0] == session_ && known[2] == revision_;
  }

  void waveformsReady(bool ready) { waveformsReady_ = ready; }

  GpuiStatusPollToken token() const {
    return {session_, revision_, waveformsReady_ ? revision_ : 0};
  }

private:
  uint64_t session_ = 0;
  uint64_t revision_ = 0;
  std::tuple<uint64_t, uint64_t, uint64_t, uint64_t, bool> identity_{};
  std::weak_ptr<const NativePlaybackGraphSnapshot> graph_;
  // A generation's lane envelopes may become ready asynchronously, once per
  // lane. Until all are ready, each poll asks the engine for the current rows.
  bool waveformsReady_ = false;
};

} // namespace singz::tools
