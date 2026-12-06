#pragma once

// What the desktop's open needs from a lane, measured off the FILE.
//
// Until this existed the desktop decoded every lane through Chromium before a
// song was on screen, for exactly three things: the lane's length, the
// picture of it, and whether a guitar/piano lane was silent — then handed the
// samples to a native graph that had already read the same file itself, and
// let them go a few seconds after Play. Six lanes of a five-minute song is
// ~750 MB of PCM decoded for a duration and a drawing.
//
// This reads the lane ONCE through the same streaming source the graph plays
// from, in blocks, and keeps three statistics and the header:
//
//   - `peaks`: the desktop's lane waveform — per-bucket max |x| over the first
//     two channels, the bucket count the renderer's `bucketsFor` would choose
//     for this length, UNNORMALIZED (`computePeaks` in
//     src/renderer/src/audio/peaks.ts scales; that is a drawing decision).
//     The partition is computePeaks' own, floor(b * frames / buckets), so the
//     two pictures agree bucket for bucket.
//   - `envelope`: the phones' seek-bar statistic, 96 buckets of RMS over every
//     channel, `summarizeLanePeaks`' partition. It travels: the desktop writes
//     it into project.json so a phone draws its bar without decoding.
//   - `rms`: the whole lane's RMS over every channel and every frame. The open
//     hides a guitar or piano lane whose RMS is under a threshold; it used to
//     measure a strided sample of channel 0 of the decoded buffer, and a
//     silent lane is silent either way.
//
// Nothing here is retained past the return: the samples go through a block
// buffer and out. A lane the streaming source cannot open (today: anything
// that is not FLAC, WAV or MP3) comes back `ok == false` with the status, and the caller
// decodes that one lane the old way — a refusal degrades one lane, never the
// song.

#include <zcore/media/decoded_audio.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace singz {

// Matches kNativePlaybackLaneSummaryBuckets; a static_assert in
// lane_measure.cpp keeps the two honest without this header depending on
// the session.
inline constexpr size_t kLaneMeasureEnvelopeBuckets = 96;

// Upper bound on the lanes one call measures — the graph's own lane bound.
inline constexpr size_t kLaneMeasureMaximumLanes = 16;

// `bucketsFor` from peaks.ts, expressed as numbers the caller passes rather
// than constants compiled in here: the renderer owns how fine its waveform is.
//   buckets = clamp(round(durationSeconds * peaksPerSecond), minimumPeaks, maximumPeaks)
struct LaneMeasurePolicy {
  uint32_t peaksPerSecond{1000};
  uint32_t minimumPeaks{2400};
  uint32_t maximumPeaks{400000};
};

struct LaneMeasureRequest {
  std::string id;
  OwnedFileDescriptor descriptor;
  LaneMeasurePolicy policy;
  // False asks for the HEADER only: the streaming source is opened and
  // `info()` answers — frames, rate, channels, duration — and nothing is read
  // or decoded. That is what a song needs to open (its length, and whether the
  // lane can be streamed at all); the three statistics follow in a second,
  // background call. The cancellation callback is not polled on this path:
  // there is no read to stop.
  bool statistics{true};
};

struct LaneMeasure {
  std::string id;
  bool ok{false};
  DecodedAudioStatus status{DecodedAudioStatus::InvalidArgument};
  uint32_t sampleRate{0};
  uint32_t channels{0};
  // The container's frame count (STREAMINFO for FLAC). A truncated file
  // declares its original length there; the statistics cover what could be
  // read and the rest of the buckets stay zero.
  uint64_t frameCount{0};
  double durationSeconds{0.0};
  float rms{0.0F};
  std::vector<float> peaks;
  std::array<float, kLaneMeasureEnvelopeBuckets> envelope{};
  // True when `peaks`, `envelope` and `rms` were measured. A header probe
  // answers `ok` with this false and the statistics empty.
  bool statistics{false};
  // Where the time went, so a slow lane can be told apart: opening the
  // source (the header — and, for a file still being downloaded, the wait for
  // it, which MP3's whole-file frame walk shares) against reading the audio.
  // Diagnostics only; never part of the lane's identity or the cache.
  double openMs{0.0};
  double readMs{0.0};
};

// The bucket count computePeaks would choose for this length under `policy`.
[[nodiscard]] uint32_t laneMeasurePeakBuckets(
    double durationSeconds, const LaneMeasurePolicy& policy) noexcept;

// One lane, on the calling thread. `cancel` is polled between blocks; a
// cancelled lane reports DecodedAudioStatus::Cancelled and nothing else.
[[nodiscard]] LaneMeasure measureLane(LaneMeasureRequest request,
                                      const DecodeCancellation& cancel) noexcept;

// Every lane, with at most two scans in flight (one worker plus the caller),
// results in request order. Empty and single-lane batches run on the caller.
// If the worker cannot be created, the caller drains the shared queue instead
// — slower, never wrong.
[[nodiscard]] std::vector<LaneMeasure> measureLanes(
    std::vector<LaneMeasureRequest> requests,
    const DecodeCancellation& cancel) noexcept;

}  // namespace singz
