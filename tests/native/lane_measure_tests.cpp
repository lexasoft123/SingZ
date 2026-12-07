// The desktop open's lane measure against the full decode.
//
// The renderer used to take three things off Chromium's AudioBuffer for every
// lane before a song was on screen: the lane waveform (computePeaks), the
// phones' seek-bar envelope (laneEnvelope, the port of summarizeLanePeaks)
// and the silent-lane test. `measureLanes` takes the same three off the FILE
// through the streaming source, in blocks, with at most two scans in flight.
// This suite holds it to the up-front decode: the references below are the renderer's
// two algorithms transcribed literally over `prepareDecodedAudio`'s samples,
// partition and accumulation order included, so a bucket that lands one
// frame over fails here rather than as a lane that redraws when the singer
// presses Play and the Web Audio fallback decodes it for real.
#include "lane_measure.h"

#include <zcore/media/decoded_audio.h>

#include <FLAC/stream_encoder.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace {

int failures = 0;

void check(bool ok, const char* what) {
  if (!ok) {
    std::fprintf(stderr, "FAIL  %s\n", what);
    failures++;
  }
}

std::string tempPath(const char* suffix) {
  static int counter = 0;
  const std::string base =
#if defined(_WIN32)
      std::string(std::getenv("TEMP") != nullptr ? std::getenv("TEMP") : ".");
#else
      std::string("/tmp");
#endif
  return base + "/singz_measure_" + std::to_string(counter++) + suffix;
}

singz::OwnedFileDescriptor openRead(const std::string& path) {
#if defined(_WIN32)
  int fd = -1;
  _sopen_s(&fd, path.c_str(), _O_RDONLY | _O_BINARY, _SH_DENYNO, 0);
#else
  const int fd = ::open(path.c_str(), O_RDONLY);
#endif
  return singz::OwnedFileDescriptor(fd);
}

// A stereo (or mono) FLAC with a different tone per channel and a beat of
// silence in the middle, so the envelope has shape and a bucket can be empty.
std::string encodeFlac(uint64_t frames, uint32_t rate, unsigned channels,
                       double amplitude = 9000.0) {
  const std::string path = tempPath(".flac");
  FLAC__StreamEncoder* e = FLAC__stream_encoder_new();
  FLAC__stream_encoder_set_channels(e, channels);
  FLAC__stream_encoder_set_bits_per_sample(e, 16);
  FLAC__stream_encoder_set_sample_rate(e, rate);
  FLAC__stream_encoder_set_compression_level(e, 5);
  FLAC__stream_encoder_set_total_samples_estimate(e, frames);
  if (FLAC__stream_encoder_init_file(e, path.c_str(), nullptr, nullptr) !=
      FLAC__STREAM_ENCODER_INIT_STATUS_OK) {
    FLAC__stream_encoder_delete(e);
    return {};
  }
  std::vector<FLAC__int32> block(4096 * channels);
  uint64_t at = 0;
  const uint64_t quietFrom = frames / 3;
  const uint64_t quietTo = frames / 3 + frames / 10;
  while (at < frames) {
    const uint64_t n = std::min<uint64_t>(4096, frames - at);
    for (uint64_t i = 0; i < n; i++) {
      const uint64_t frame = at + i;
      const bool quiet = frame >= quietFrom && frame < quietTo;
      for (unsigned c = 0; c < channels; c++)
        block[i * channels + c] =
            quiet ? 0
                  : static_cast<FLAC__int32>(std::lround(
                        amplitude * std::sin(frame * (0.011 + 0.003 * c))));
    }
    FLAC__stream_encoder_process_interleaved(e, block.data(),
                                             static_cast<unsigned>(n));
    at += n;
  }
  FLAC__stream_encoder_finish(e);
  FLAC__stream_encoder_delete(e);
  return path;
}

std::string writeWav(uint32_t frames, uint32_t rate) {
  const std::string path = tempPath(".wav");
  std::FILE* f = std::fopen(path.c_str(), "wb");
  if (f == nullptr) return {};
  const uint32_t dataBytes = frames * 2 * 2;
  auto u32 = [&](uint32_t v) { std::fwrite(&v, 4, 1, f); };
  auto u16 = [&](uint16_t v) { std::fwrite(&v, 2, 1, f); };
  std::fwrite("RIFF", 1, 4, f);
  u32(36 + dataBytes);
  std::fwrite("WAVE", 1, 4, f);
  std::fwrite("fmt ", 1, 4, f);
  u32(16);
  u16(1);
  u16(2);
  u32(rate);
  u32(rate * 4);
  u16(4);
  u16(16);
  std::fwrite("data", 1, 4, f);
  u32(dataBytes);
  // The same silent stretch encodeFlac leaves, so compareLane's envelope check
  // has a quiet stretch and a loud one to find in a WAV lane too.
  const uint32_t quietFrom = frames / 3;
  const uint32_t quietTo = frames / 3 + frames / 10;
  for (uint32_t i = 0; i < frames * 2; i++) {
    const uint32_t frame = i / 2;
    u16(frame >= quietFrom && frame < quietTo ? 0 : static_cast<uint16_t>(i * 37));
  }
  std::fclose(f);
  return path;
}

// The lead and backing lanes every split has written since 0.23.0: 32-bit
// float, and peaks past full scale (lead = input − backing), which is why they
// are float at all. Two channels that differ, so a swap cannot pass.
std::string writeFloatWav(uint32_t frames, uint32_t rate) {
  const std::string path = tempPath(".wav");
  std::FILE* f = std::fopen(path.c_str(), "wb");
  if (f == nullptr) return {};
  const uint32_t dataBytes = frames * 2 * 4;
  auto u32 = [&](uint32_t v) { std::fwrite(&v, 4, 1, f); };
  auto u16 = [&](uint16_t v) { std::fwrite(&v, 2, 1, f); };
  std::fwrite("RIFF", 1, 4, f);
  u32(36 + dataBytes);
  std::fwrite("WAVE", 1, 4, f);
  std::fwrite("fmt ", 1, 4, f);
  u32(16);
  u16(3);
  u16(2);
  u32(rate);
  u32(rate * 8);
  u16(8);
  u16(32);
  std::fwrite("data", 1, 4, f);
  u32(dataBytes);
  const uint32_t quietFrom = frames / 3;
  const uint32_t quietTo = frames / 3 + frames / 10;
  for (uint32_t i = 0; i < frames; i++) {
    const double t = static_cast<double>(i);
    const bool quiet = i >= quietFrom && i < quietTo;
    const float left = quiet ? 0.0F : static_cast<float>(1.6 * std::sin(t * 0.021));
    const float right = quiet ? 0.0F : static_cast<float>(0.4 * std::sin(t * 0.0047 + 1.0));
    std::fwrite(&left, 4, 1, f);
    std::fwrite(&right, 4, 1, f);
  }
  std::fclose(f);
  return path;
}

std::string writeNotAudio() {
  const std::string path = tempPath(".wav");
  std::FILE* f = std::fopen(path.c_str(), "wb");
  if (f == nullptr) return {};
  std::fputs("not audio, whatever the name says", f);
  std::fclose(f);
  return path;
}

// computePeaks (src/renderer/src/audio/peaks.ts) before its normalization,
// transcribed: `step = length / buckets`, `start = floor(b * step)`,
// `end = b + 1 < buckets ? max(start + 1, floor((b + 1) * step)) : length`,
// the first two channels, `v > max`.
std::vector<float> referencePeaks(const singz::DecodedAudio& audio,
                                  uint32_t buckets) {
  std::vector<float> peaks(buckets, 0.0F);
  const uint64_t length = audio.frameCount();
  if (length == 0) return peaks;
  const double step = static_cast<double>(length) / static_cast<double>(buckets);
  const uint32_t channels = std::min<uint32_t>(2, audio.channelCount());
  for (uint32_t c = 0; c < channels; ++c) {
    const float* data = audio.channelData(c);
    for (uint32_t b = 0; b < buckets; ++b) {
      const uint64_t start =
          static_cast<uint64_t>(std::floor(static_cast<double>(b) * step));
      const uint64_t end =
          b + 1 < buckets
              ? std::max(start + 1, static_cast<uint64_t>(std::floor(
                                        static_cast<double>(b + 1) * step)))
              : length;
      float max = peaks[b];
      for (uint64_t i = start; i < end; ++i) {
        const float v = data[i] < 0 ? -data[i] : data[i];
        if (v > max) max = v;
      }
      peaks[b] = max;
    }
  }
  return peaks;
}

// summarizeLanePeaks (native_playback_session.cpp), transcribed.
std::array<float, singz::kLaneMeasureEnvelopeBuckets> referenceEnvelope(
    const singz::DecodedAudio& audio) {
  constexpr uint64_t buckets = singz::kLaneMeasureEnvelopeBuckets;
  std::array<float, buckets> out{};
  std::array<double, buckets> energy{};
  std::array<uint64_t, buckets> counted{};
  const uint64_t frames = audio.frameCount();
  for (uint32_t channel = 0; channel < audio.channelCount(); ++channel) {
    const float* samples = audio.channelData(channel);
    for (uint64_t bucket = 0; bucket < buckets; ++bucket) {
      const uint64_t begin = bucket * frames / buckets;
      uint64_t end = (bucket + 1) * frames / buckets;
      if (end <= begin) end = begin + 1;
      if (end > frames) end = frames;
      for (uint64_t frame = begin; frame < end; ++frame) {
        const float sample = samples[frame];
        if (!std::isfinite(sample)) continue;
        energy[bucket] += static_cast<double>(sample) * static_cast<double>(sample);
        ++counted[bucket];
      }
    }
  }
  for (uint64_t bucket = 0; bucket < buckets; ++bucket) {
    const double level =
        counted[bucket] == 0
            ? 0.0
            : std::sqrt(energy[bucket] / static_cast<double>(counted[bucket]));
    out[bucket] = level > 1.0 ? 1.0F : static_cast<float>(level);
  }
  return out;
}

double referenceRms(const singz::DecodedAudio& audio) {
  double sum = 0.0;
  uint64_t count = 0;
  for (uint32_t channel = 0; channel < audio.channelCount(); ++channel) {
    const float* samples = audio.channelData(channel);
    for (uint64_t frame = 0; frame < audio.frameCount(); ++frame) {
      sum += static_cast<double>(samples[frame]) * static_cast<double>(samples[frame]);
      ++count;
    }
  }
  return count == 0 ? 0.0 : std::sqrt(sum / static_cast<double>(count));
}

singz::DecodedAudioResult decodeAll(const std::string& path) {
  singz::DecodedAudioPrepareOptions options{};
  return singz::prepareDecodedAudio(openRead(path), options, {});
}

singz::LaneMeasureRequest request(const char* id, const std::string& path,
                                  singz::LaneMeasurePolicy policy = {}) {
  singz::LaneMeasureRequest r;
  r.id = id;
  r.descriptor = openRead(path);
  r.policy = policy;
  return r;
}

// Holds a measured lane against the two transcriptions and the header.
// `quietStretch`: the fixtures this suite writes itself all carry a silent
// stretch, which is what shows the envelope is not flat by accident. The
// committed MP3 fixtures are continuous music; for them the envelope is held
// to the decode bucket by bucket and that is the whole claim.
void compareLane(const singz::LaneMeasure& lane, const std::string& path,
                 uint32_t rate, uint32_t channels, const char* label,
                 bool quietStretch = true) {
  const singz::DecodedAudioResult decoded = decodeAll(path);
  check(decoded.ok(), "the reference decode succeeds");
  if (!decoded.ok()) return;
  const singz::DecodedAudio& audio = *decoded.audio;
  std::string what;
  what = std::string(label) + ": the lane measured";
  check(lane.ok && lane.status == singz::DecodedAudioStatus::Ok, what.c_str());
  what = std::string(label) + ": the rate comes from the header";
  check(lane.sampleRate == rate, what.c_str());
  what = std::string(label) + ": the channel count comes from the header";
  check(lane.channels == channels, what.c_str());
  what = std::string(label) + ": the frame count is the decode's";
  check(lane.frameCount == audio.frameCount(), what.c_str());
  what = std::string(label) + ": the duration is frames over rate";
  check(std::fabs(lane.durationSeconds -
                  static_cast<double>(audio.frameCount()) / rate) < 1e-9,
        what.c_str());

  const uint32_t buckets = singz::laneMeasurePeakBuckets(lane.durationSeconds, {});
  what = std::string(label) + ": the bucket count is computePeaks' bucketsFor";
  check(lane.peaks.size() == buckets, what.c_str());
  const std::vector<float> peaks = referencePeaks(audio, buckets);
  size_t peakMismatches = 0;
  for (size_t b = 0; b < std::min(peaks.size(), lane.peaks.size()); ++b)
    if (peaks[b] != lane.peaks[b]) ++peakMismatches;
  what = std::string(label) + ": every fine peak equals computePeaks' (max is order-free)";
  check(peakMismatches == 0 && peaks.size() == lane.peaks.size(), what.c_str());
  bool anyPeak = false;
  for (float p : lane.peaks) anyPeak = anyPeak || p > 0.0F;
  what = std::string(label) + ": the peaks are not all zero";
  check(anyPeak, what.c_str());

  const auto envelope = referenceEnvelope(audio);
  double worstEnvelope = 0.0;
  for (size_t b = 0; b < envelope.size(); ++b)
    worstEnvelope = std::max(worstEnvelope,
                             std::fabs(static_cast<double>(envelope[b]) - lane.envelope[b]));
  // Per-frame-then-channel against per-channel-then-frame: the same doubles
  // summed in a different order, which agrees to rounding and no further.
  what = std::string(label) + ": the envelope is summarizeLanePeaks' to rounding";
  check(worstEnvelope < 1e-6, what.c_str());
  what = std::string(label) + ": the envelope has a quiet stretch and a loud one";
  float lo = 1.0F, hi = 0.0F;
  for (float v : lane.envelope) {
    lo = std::min(lo, v);
    hi = std::max(hi, v);
  }
  if (quietStretch) check(lo < 0.01F && hi > 0.1F, what.c_str());

  what = std::string(label) + ": the whole-lane RMS is the decode's to rounding";
  check(std::fabs(referenceRms(audio) - lane.rms) < 1e-6, what.c_str());
}

bool alwaysCancel(void*) noexcept { return true; }

// Counts how often a measure asks whether to stop, and never says yes: the
// number of polls is the number of blocks a read stage started, so zero means
// no read stage ran at all.
bool countPoll(void* context) noexcept {
  static_cast<std::atomic<uint64_t>*>(context)->fetch_add(1, std::memory_order_relaxed);
  return false;
}

struct WorkerParticipants {
  std::mutex mutex;
  std::array<uint64_t, 16> tokens{};
  size_t count{0};
  bool overflow{false};
};

std::atomic<uint64_t> participantSerial{0};

bool observeWorkerParticipant(void* context) noexcept {
  static thread_local const uint64_t token =
      participantSerial.fetch_add(1, std::memory_order_relaxed);
  auto& participants = *static_cast<WorkerParticipants*>(context);
  std::lock_guard<std::mutex> lock(participants.mutex);
  const auto begin = participants.tokens.begin();
  const auto end = begin + participants.count;
  if (std::find(begin, end, token) == end) {
    if (participants.count == participants.tokens.size())
      participants.overflow = true;
    else
      participants.tokens[participants.count++] = token;
  }
  return false;
}

}  // namespace

int main() {
  // 1. A stereo lane the length of a short song: the streaming regime.
  {
    const std::string flac = encodeFlac(44100 * 9 + 123, 44100, 2);
    check(!flac.empty(), "the stereo fixture encodes");
    if (flac.empty()) return 1;
    const singz::LaneMeasure lane = singz::measureLane(request("vocals", flac), {});
    check(lane.id == "vocals", "the id comes back");
    compareLane(lane, flac, 44100, 2, "stereo");
    std::remove(flac.c_str());
  }

  // 2. Mono at 48 kHz: one channel of peaks, the envelope over one channel.
  {
    const std::string flac = encodeFlac(48000 * 4 + 7, 48000, 1);
    check(!flac.empty(), "the mono fixture encodes");
    if (!flac.empty()) {
      const singz::LaneMeasure lane = singz::measureLane(request("drums", flac), {});
      compareLane(lane, flac, 48000, 1, "mono");
      std::remove(flac.c_str());
    }
  }

  // 3. The overlapping regime: fewer frames than the minimum bucket count.
  //    computePeaks counts a frame toward every bucket whose range holds it.
  {
    const std::string flac = encodeFlac(1000, 44100, 2);
    check(!flac.empty(), "the tiny fixture encodes");
    if (!flac.empty()) {
      const singz::LaneMeasure lane = singz::measureLane(request("tiny", flac), {});
      check(lane.peaks.size() == 2400, "a tiny lane still gets the minimum bucket count");
      compareLane(lane, flac, 44100, 2, "tiny");
      std::remove(flac.c_str());
    }
  }

  // 4. The bucket policy is bucketsFor: clamp(round(seconds * 1000), 2400, 400000).
  {
    check(singz::laneMeasurePeakBuckets(0.0, {}) == 2400, "zero seconds takes the minimum");
    check(singz::laneMeasurePeakBuckets(1.0, {}) == 2400, "one second takes the minimum");
    check(singz::laneMeasurePeakBuckets(2.4, {}) == 2400, "2.4 s is exactly the minimum");
    check(singz::laneMeasurePeakBuckets(2.4005, {}) == 2401, "2.4005 s rounds up past it");
    check(singz::laneMeasurePeakBuckets(323.06, {}) == 323060, "a five-minute song is one bucket per ms");
    check(singz::laneMeasurePeakBuckets(400.0, {}) == 400000, "400 s is exactly the maximum");
    check(singz::laneMeasurePeakBuckets(1200.0, {}) == 400000, "a long song takes the maximum");
    singz::LaneMeasurePolicy coarse;
    coarse.peaksPerSecond = 10;
    coarse.minimumPeaks = 5;
    coarse.maximumPeaks = 50;
    check(singz::laneMeasurePeakBuckets(3.0, coarse) == 30, "the policy is the caller's");
    check(singz::laneMeasurePeakBuckets(30.0, coarse) == 50, "and so is its ceiling");
    singz::LaneMeasurePolicy inverted;
    inverted.minimumPeaks = 100;
    inverted.maximumPeaks = 10;
    check(singz::laneMeasurePeakBuckets(1000.0, inverted) == 100,
          "a ceiling below the floor is raised to it rather than emptied");
  }

  // 5. Silence measures as silence: the rule that hides a guitar/piano lane.
  {
    const std::string flac = encodeFlac(44100 * 3, 44100, 2, 0.0);
    check(!flac.empty(), "the silent fixture encodes");
    if (!flac.empty()) {
      const singz::LaneMeasure lane = singz::measureLane(request("piano", flac), {});
      check(lane.ok, "a silent lane measures");
      check(lane.rms == 0.0F, "a silent lane's RMS is zero");
      bool allZero = true;
      for (float p : lane.peaks) allZero = allZero && p == 0.0F;
      for (float p : lane.envelope) allZero = allZero && p == 0.0F;
      check(allZero, "and every bucket is zero");
      std::remove(flac.c_str());
    }
  }

  // 6. WAV lanes measure like FLAC ones — the float lead/backing pair above
  //    all, which used to be refused here and decoded in the renderer instead
  //    (2.9 s against 0.5 s to open a five-minute song). What the source still
  //    cannot open comes back refused with a status, so the caller decodes that
  //    one lane the old way.
  {
    const std::string wav = writeWav(44100 * 2, 44100);
    check(!wav.empty(), "the WAV fixture writes");
    if (!wav.empty()) {
      const singz::LaneMeasure lane = singz::measureLane(request("other", wav), {});
      compareLane(lane, wav, 44100, 2, "16-bit WAV");
      std::remove(wav.c_str());
    }
    const std::string lead = writeFloatWav(44100 * 3 + 17, 44100);
    check(!lead.empty(), "the float WAV fixture writes");
    if (!lead.empty()) {
      const singz::LaneMeasure lane = singz::measureLane(request("vocals", lead), {});
      compareLane(lane, lead, 44100, 2, "float WAV lead");
      float peak = 0.0F;
      for (float p : lane.peaks) peak = std::max(peak, p);
      check(peak > 1.0F, "a float lane's peaks past full scale are measured, not clipped");
      std::remove(lead.c_str());
    }
    // MP3 through the native decoder: an unsplit phone song's song.mp3, or an
    // MP3 custom track. One with a gapless LAME tag and one with no header at
    // all and 0xFF on the end — the field file's shape — so the measured
    // length is the trimmed one and the padding measures as nothing.
    for (const char* name : {"vbr-xing-44k.mp3", "ff-padded-44k.mp3"}) {
      const std::string mp3 = std::string(SINGZ_MP3_FIXTURE_DIR) + "/" + name;
      const singz::LaneMeasure lane = singz::measureLane(request("song", mp3), {});
      compareLane(lane, mp3, 44100, 2, name, false);
    }
    const std::string junk = writeNotAudio();
    check(!junk.empty(), "the not-audio fixture writes");
    if (!junk.empty()) {
      const singz::LaneMeasure lane = singz::measureLane(request("other", junk), {});
      check(!lane.ok, "a file that is not audio is refused");
      check(lane.status == singz::DecodedAudioStatus::UnsupportedFormat, "and says why");
      check(lane.peaks.empty(), "a refused lane carries no peaks");
      std::remove(junk.c_str());
    }
    singz::LaneMeasureRequest missing;
    missing.id = "missing";
    missing.descriptor = singz::OwnedFileDescriptor(-1);
    const singz::LaneMeasure lane = singz::measureLane(std::move(missing), {});
    check(!lane.ok && lane.id == "missing", "a lane with no descriptor is refused, and named");
  }

  // 7. Cancellation is honoured between blocks.
  {
    const std::string flac = encodeFlac(44100 * 6, 44100, 2);
    if (!flac.empty()) {
      singz::DecodeCancellation cancel;
      cancel.requested = alwaysCancel;
      const singz::LaneMeasure lane = singz::measureLane(request("bass", flac), cancel);
      check(!lane.ok && lane.status == singz::DecodedAudioStatus::Cancelled,
            "a cancelled measure reports Cancelled and nothing else");
      std::remove(flac.c_str());
    }
  }

  // 8. The bounded batch API: ordered values, per-lane errors, cancellation,
  //    and the empty/single-lane boundaries.
  {
    const std::string a = encodeFlac(44100 * 5, 44100, 2);
    const std::string b = encodeFlac(48000 * 3, 48000, 2);
    const std::string w = writeFloatWav(44100 * 2, 44100);
    const std::string c = encodeFlac(44100 * 2, 44100, 1);
    const std::string x = writeNotAudio();
    const std::vector<singz::LaneMeasure> empty = singz::measureLanes({}, {});
    check(empty.empty(), "an empty batch answers with no lanes");
    if (!a.empty() && !b.empty() && !w.empty() && !c.empty() && !x.empty()) {
      std::vector<singz::LaneMeasureRequest> requests;
      requests.push_back(request("vocals", a));
      requests.push_back(request("drums", b));
      requests.push_back(request("custom-backing-vocals", w));
      requests.push_back(request("other", x));
      requests.push_back(request("bass", c));
      WorkerParticipants participants;
      singz::DecodeCancellation participantCancel;
      participantCancel.context = &participants;
      participantCancel.requested = observeWorkerParticipant;
      const std::vector<singz::LaneMeasure> lanes =
          singz::measureLanes(std::move(requests), participantCancel);
      check(participants.count > 0 && participants.count <= 2,
            "a batch uses at most two decode participants");
      check(!participants.overflow, "participant observation stays within its fixed capacity");
      check(lanes.size() == 5, "every lane answers");
      if (lanes.size() == 5) {
        check(lanes[0].id == "vocals" && lanes[1].id == "drums" &&
                  lanes[2].id == "custom-backing-vocals" && lanes[3].id == "other" &&
                  lanes[4].id == "bass",
              "results come back in request order");
        compareLane(lanes[0], a, 44100, 2, "parallel vocals");
        compareLane(lanes[1], b, 48000, 2, "parallel drums");
        compareLane(lanes[2], w, 44100, 2, "parallel float WAV backing");
        check(!lanes[3].ok, "the file that is not audio is refused in the middle of the set");
        compareLane(lanes[4], c, 44100, 1, "parallel bass");
      }

      std::vector<singz::LaneMeasureRequest> cancelledRequests;
      cancelledRequests.push_back(request("vocals", a));
      cancelledRequests.push_back(request("other", x));
      cancelledRequests.push_back(request("drums", b));
      singz::DecodeCancellation cancel;
      cancel.requested = alwaysCancel;
      const std::vector<singz::LaneMeasure> cancelled =
          singz::measureLanes(std::move(cancelledRequests), cancel);
      check(cancelled.size() == 3, "every cancelled lane answers");
      if (cancelled.size() == 3) {
        check(cancelled[0].id == "vocals" && cancelled[1].id == "other" &&
                  cancelled[2].id == "drums",
              "cancellation preserves request order");
        check(!cancelled[0].ok &&
                  cancelled[0].status == singz::DecodedAudioStatus::Cancelled &&
                  !cancelled[2].ok &&
                  cancelled[2].status == singz::DecodedAudioStatus::Cancelled,
              "every valid lane in a cancelled batch reports Cancelled");
        check(!cancelled[1].ok &&
                  cancelled[1].status == singz::DecodedAudioStatus::UnsupportedFormat,
              "a refusal beside cancelled lanes keeps its own status");
      }

      std::vector<singz::LaneMeasureRequest> singleRequest;
      singleRequest.push_back(request("single", c));
      const std::vector<singz::LaneMeasure> single =
          singz::measureLanes(std::move(singleRequest), {});
      check(single.size() == 1, "a one-lane batch answers with one lane");
      if (single.size() == 1) {
        check(single[0].id == "single", "a one-lane batch keeps its id");
        compareLane(single[0], c, 44100, 1, "single lane");
      }
    } else {
      check(false, "the parallel fixtures encode");
    }
    for (const std::string& p : {a, b, w, c, x})
      if (!p.empty()) std::remove(p.c_str());
  }

  // 9. The header probe (`statistics = false`): what a song needs to open —
  //    its length, and whether the lane can be streamed — without reading a
  //    block. The regression behind it: a custom track's whole-file decode
  //    held a desktop open for 11.8 s, with nothing prepared and nothing
  //    playable, for a duration and a drawing.
  {
    const std::string flac = encodeFlac(44100 * 6 + 11, 44100, 2);
    check(!flac.empty(), "the probe fixture encodes");
    if (!flac.empty()) {
      std::atomic<uint64_t> probePolls{0};
      singz::DecodeCancellation counting;
      counting.context = &probePolls;
      counting.requested = countPoll;

      singz::LaneMeasureRequest probeRequest = request("custom", flac);
      probeRequest.statistics = false;
      const singz::LaneMeasure probe = singz::measureLane(std::move(probeRequest), counting);
      check(probe.ok && probe.status == singz::DecodedAudioStatus::Ok, "a probe of a healthy lane is ok");
      check(probe.id == "custom", "a probe keeps the lane's id");
      check(probe.sampleRate == 44100 && probe.channels == 2 &&
                probe.frameCount == 44100ULL * 6 + 11,
            "a probe answers the header: rate, channels and frames");
      check(std::fabs(probe.durationSeconds - (44100.0 * 6 + 11) / 44100.0) < 1e-9,
            "a probe's duration is frames over rate");
      check(!probe.statistics, "a probe says it holds no statistics");
      check(probe.peaks.empty(), "a probe carries no peaks");
      bool flat = probe.rms == 0.0F;
      for (float v : probe.envelope) flat = flat && v == 0.0F;
      check(flat, "a probe's envelope and RMS are untouched zeros");
      // The claim itself: not one block was read, so the cancellation callback
      // — polled before every block of a read — was never asked.
      check(probePolls.load() == 0, "a probe never reads a block (zero cancellation polls)");
      check(probe.openMs >= 0.0 && probe.readMs == 0.0, "a probe times its open and has no read");

      // A negative control for the counter: the same lane measured in full
      // does poll, answers the same header, and times its read.
      std::atomic<uint64_t> fullPolls{0};
      counting.context = &fullPolls;
      const singz::LaneMeasure full = singz::measureLane(request("custom", flac), counting);
      check(full.ok && full.statistics, "a full measure says it holds statistics");
      check(fullPolls.load() > 0, "a full measure polls for cancellation (the counter counts)");
      check(full.sampleRate == probe.sampleRate && full.channels == probe.channels &&
                full.frameCount == probe.frameCount &&
                full.durationSeconds == probe.durationSeconds,
            "a probe and a full measure agree on the header");
      check(!full.peaks.empty() && full.openMs >= 0.0 && full.readMs >= 0.0,
            "a full measure keeps its peaks and times both stages");

      // Cancelling cannot stop a probe — there is no read for it to stop — and
      // it must not turn into the superseded-open signal.
      singz::LaneMeasureRequest cancelledProbe = request("custom", flac);
      cancelledProbe.statistics = false;
      singz::DecodeCancellation cancel;
      cancel.requested = alwaysCancel;
      const singz::LaneMeasure unstoppable = singz::measureLane(std::move(cancelledProbe), cancel);
      check(unstoppable.ok && unstoppable.status == singz::DecodedAudioStatus::Ok,
            "a probe is not cancelled by a cancellation that arrives with it");
      std::remove(flac.c_str());
    }

    // A probe answers what the full measure would about a lane it cannot use,
    // with the same status — so the caller's refusal path is one path.
    const std::string notAudio = writeNotAudio();
    check(!notAudio.empty(), "the not-audio fixture writes");
    if (!notAudio.empty()) {
      singz::LaneMeasureRequest probeRequest = request("other", notAudio);
      probeRequest.statistics = false;
      const singz::LaneMeasure probe = singz::measureLane(std::move(probeRequest), {});
      const singz::LaneMeasure full = singz::measureLane(request("other", notAudio), {});
      check(!probe.ok && probe.status == singz::DecodedAudioStatus::UnsupportedFormat,
            "a probe refuses a file the source cannot open as unsupported");
      check(probe.status == full.status, "and with the status a full measure gives");
      check(probe.peaks.empty() && !probe.statistics && probe.frameCount == 0,
            "a refused probe has no header to report");
      std::remove(notAudio.c_str());
    }

    // A header that declares no audio is malformed, probe or not — never an
    // ok lane of zero seconds, which the renderer would take for a silent one.
    const std::string empty = writeWav(0, 44100);
    check(!empty.empty(), "the zero-frame fixture writes");
    if (!empty.empty()) {
      singz::LaneMeasureRequest probeRequest = request("empty", empty);
      probeRequest.statistics = false;
      const singz::LaneMeasure probe = singz::measureLane(std::move(probeRequest), {});
      const singz::LaneMeasure full = singz::measureLane(request("empty", empty), {});
      check(!probe.ok, "a probe of a lane with no frames is not ok");
      check(probe.status != singz::DecodedAudioStatus::Ok, "and says why");
      check(probe.status == full.status, "with the status a full measure gives");
      check(probe.frameCount == 0 && probe.durationSeconds == 0.0,
            "and reports no length for it");
      std::remove(empty.c_str());
    }

    // The batch API carries the flag per lane: a probe beside a full measure.
    const std::string a = encodeFlac(44100 * 2, 44100, 2);
    const std::string b = encodeFlac(44100 * 2, 44100, 2);
    if (!a.empty() && !b.empty()) {
      std::vector<singz::LaneMeasureRequest> mixed;
      mixed.push_back(request("probed", a));
      mixed.back().statistics = false;
      mixed.push_back(request("measured", b));
      const std::vector<singz::LaneMeasure> lanes = singz::measureLanes(std::move(mixed), {});
      check(lanes.size() == 2 && lanes[0].id == "probed" && lanes[1].id == "measured",
            "a mixed batch keeps its order");
      if (lanes.size() == 2) {
        check(lanes[0].ok && !lanes[0].statistics && lanes[0].peaks.empty(),
              "the probed lane of a mixed batch holds a header only");
        check(lanes[1].ok && lanes[1].statistics && !lanes[1].peaks.empty(),
              "the measured lane of a mixed batch holds its statistics");
      }
      // The bridge answers with whatever `measureLanes` returned and never
      // re-asks whether a job was superseded, so a probe batch is only safe
      // from a newer measure if it does not poll for cancellation at all: a
      // hot-swap's probes overlap the old song's scan being cancelled.
      std::vector<singz::LaneMeasureRequest> probes;
      probes.push_back(request("a", a));
      probes.push_back(request("b", b));
      for (singz::LaneMeasureRequest& probe : probes) probe.statistics = false;
      singz::DecodeCancellation cancel;
      cancel.requested = alwaysCancel;
      const std::vector<singz::LaneMeasure> cancelled =
          singz::measureLanes(std::move(probes), cancel);
      check(cancelled.size() == 2, "a cancelled probe batch still answers every lane");
      for (const singz::LaneMeasure& lane : cancelled) {
        check(lane.ok && lane.status == singz::DecodedAudioStatus::Ok &&
                  !lane.statistics && lane.frameCount == 44100ULL * 2,
              "a probe batch is never reported cancelled, whoever asked it to stop");
      }
      // And the same batch asking for statistics is, as ever.
      std::vector<singz::LaneMeasureRequest> scans;
      scans.push_back(request("a", a));
      scans.push_back(request("b", b));
      const std::vector<singz::LaneMeasure> stopped =
          singz::measureLanes(std::move(scans), cancel);
      check(stopped.size() == 2 && !stopped[0].ok && !stopped[1].ok &&
                stopped[0].status == singz::DecodedAudioStatus::Cancelled &&
                stopped[1].status == singz::DecodedAudioStatus::Cancelled,
            "a statistics batch under the same cancellation reports Cancelled");
    } else {
      check(false, "the mixed-batch fixtures encode");
    }
    for (const std::string& p : {a, b})
      if (!p.empty()) std::remove(p.c_str());
  }

  if (failures == 0) std::printf("lane_measure_tests: all checks passed\n");
  return failures == 0 ? 0 : 1;
}
