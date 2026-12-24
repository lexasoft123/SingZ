#include "gpui_voice.h"
#include "json_string.h"
#include <native_playback_session.h>
#include <voice_monitor_client.h>
#include <native/electron/take_writer.h>
#include <zcore/audio/capture_recording.h>
#include <zdsp/analysis/pitch_analysis_module.h>
#include <array>
#include <charconv>
#include <chrono>
#include <cmath>
#include <filesystem>
#include <iomanip>
#include <mutex>
#include <sstream>
#include <thread>
#if defined(__APPLE__)
#include <mach/mach_time.h>
extern const char* gpuiMicrophonePermission(bool);
#endif

namespace singz::tools {
namespace {
using Clock = std::chrono::steady_clock;
uint64_t hostNow() {
#if defined(__APPLE__)
  static const auto scale=[] {mach_timebase_info_data_t t{};mach_timebase_info(&t);return t;}();
  return static_cast<uint64_t>(static_cast<long double>(mach_absolute_time())*scale.numer/scale.denom);
#else
  return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch()).count();
#endif
}
bool end(std::istream& in) { in >> std::ws; return in.eof(); }
bool positive(std::istream& in,uint64_t& value) {
  std::string s;if(!(in>>s)||s.empty()||s.size()>20)return false;
  auto r=std::from_chars(s.data(),s.data()+s.size(),value);
  return r.ec==std::errc{}&&r.ptr==s.data()+s.size()&&value>0;
}
bool uid(std::istream& in,std::string& value) {
  std::string token;if(!(in>>token)||token.size()>3600)return false;
  value.clear();if(token=="-")return true;
  if(token.size()%2)return false;
  auto hex=[](char c)->int {if(c>='0'&&c<='9')return c-'0';if(c>='a'&&c<='f')return c-'a'+10;return -1;};
  for(size_t i=0;i<token.size();i+=2){auto a=hex(token[i]),b=hex(token[i+1]);if(a<0||b<0||(a==0&&b==0))return false;value.push_back(char(a*16+b));}return true;
}
std::string failure(const std::string& reason,const std::string& error) {
  return "\"ok\":false,\"reason\":"+jsonString(reason)+",\"error\":"+jsonString(error);
}
const char* quality(AudioInputTimestampQuality q) {
  return q==AudioInputTimestampQuality::Hardware?"hardware":q==AudioInputTimestampQuality::CallbackEstimate?"estimated":"unknown";
}
void takeResult(std::ostream& out,const TakeWriteResult& r) {
  out<<"\"ok\":"<<(r.error.empty()?"true":"false")<<",\"path\":"<<jsonString(r.path)
     <<",\"frames\":"<<r.frames<<",\"sampleRate\":"<<r.sampleRate
     <<",\"firstSampleHostNs\":"<<jsonString(std::to_string(r.firstSampleHostNs))
     <<",\"firstSampleQuality\":"<<jsonString(quality(r.firstSampleQuality))
     <<",\"droppedBlocks\":"<<r.droppedBlocks<<",\"gapPaddedFrames\":"<<r.gapPaddedFrames
     <<",\"gapPaddedBlocks\":"<<r.gapPaddedBlocks<<",\"gapUntrustedTimestampBlocks\":"<<r.gapUntrustedTimestampBlocks
     <<",\"gapRegressions\":"<<r.gapRegressions<<",\"gapOverflow\":"<<(r.gapOverflow?"true":"false")
     <<",\"deviceLost\":"<<(r.deviceLost?"true":"false")<<",\"error\":"<<jsonString(r.error);
}
void latency(std::ostream& o,const VoiceMonitorLatency& l) {
  o<<"{\"sampleRate\":"<<l.sampleRate<<",\"requestedFrames\":"<<l.requestedFrames<<",\"bufferFrames\":"<<l.bufferFrames
   <<",\"inputDeviceFrames\":"<<l.inputDeviceFrames<<",\"outputDeviceFrames\":"<<l.outputDeviceFrames
   <<",\"roundTripFrames\":"<<l.roundTripFrames<<",\"roundTripMs\":"<<l.roundTripMs<<",\"queueFrames\":"<<l.queueFrames
   <<",\"delayed\":"<<(l.delayed?"true":"false")<<",\"inputBufferFrames\":"<<l.inputBufferFrames
   <<",\"inputSampleRate\":"<<l.inputSampleRate<<",\"outputPeriodFrames\":"<<l.outputPeriodFrames
   <<",\"observedOutputFrames\":"<<l.observedOutputFrames<<",\"queueFloorFrames\":"<<l.queueFloorFrames<<'}';
}
void warnings(std::ostream& o,const std::vector<std::string>& notes) {
  o<<'[';for(size_t i=0;i<notes.size();++i){if(i)o<<',';o<<jsonString(notes[i]);}o<<']';
}
void monitorResult(std::ostream& o,const VoiceMonitorResult& r) {
  o<<"\"ok\":"<<(r.ok?"true":"false")<<",\"reason\":"<<jsonString(r.reason)<<",\"error\":"<<jsonString(r.error)<<",\"latency\":";
  latency(o,r.latency);o<<",\"warnings\":";warnings(o,r.warnings);if(r.gainDb)o<<",\"gainDb\":"<<*r.gainDb;
}

// Test backend uses the identical production capture tap and delivery ring.
// Its only callback work is filling stack storage and invoking the RT push.
std::atomic<uint64_t> fakeOpens{0};
std::atomic<bool> fakeConstant{false};
std::atomic<uint64_t> fakeClickNs{0};
class FakeVoiceInput final : public AudioInputBackend {
 public:
  ~FakeVoiceInput() override {stop();}
  AudioInputResult open(const AudioInputConfig& c,AudioInputPush cb,void* context) override {
    config_=c;push_=cb;context_=context;fakeOpens.fetch_add(1);return result();
  }
  AudioInputResult start() override {
    running_.store(true);
    thread_=std::thread([this] {
      std::array<float,128> pcm{};uint64_t frame=0;const auto start=Clock::now();const auto ns=hostNow();
      while(running_.load(std::memory_order_acquire)) {
        const auto first=ns+frame*1000000000/48000;
        const auto click=fakeClickNs.load(std::memory_order_relaxed);
        for(size_t i=0;i<pcm.size();++i) {
          if(click) {
            const auto time=ns+(frame+i)*1000000000/48000;
            pcm[i]=(time>=click && time-click<20834) ? .875F : 0.F;
          } else {
            pcm[i]=fakeConstant.load(std::memory_order_relaxed)?.125F:static_cast<float>(std::sin((frame+i)*2*3.14159265358979323846*220/48000)*.125);
          }
        }
        if(position_)position_(context_,pcm.data(),128,first,first,AudioInputTimestampQuality::Hardware,{double(frame),true});
        else push_(context_,pcm.data(),128,first,first,AudioInputTimestampQuality::Hardware);
        frame+=128;std::this_thread::sleep_until(start+std::chrono::nanoseconds(frame*1000000000/48000));
      }
    });return result();
  }
  void setPositionPush(AudioInputPositionPush push) override {position_=push;}
  void stop() override {running_.store(false,std::memory_order_release);if(thread_.joinable())thread_.join();}
  bool takeFailure(std::string&) override {return false;}
 private:
  AudioInputResult result() const {auto r=AudioInputResult::success(AudioInputState::Running,48000,config_.channel);r.deviceUid=config_.deviceUid;r.deviceChannels=2;r.inputBufferFrames=128;r.inputLatencySource="device";return r;}
  AudioInputConfig config_;AudioInputPush push_{};AudioInputPositionPush position_{};void* context_{};
  std::atomic<bool> running_{false};std::thread thread_;
};
std::unique_ptr<AudioInputBackend> fakeInput() {return std::make_unique<FakeVoiceInput>();}
}

struct GpuiVoice::State {
  VoiceMonitorCapture capture;
  CommonVoiceMonitor monitor;
  TakeWriter writer;
  uint64_t generation{0}, monitorGeneration{0}, takeGeneration{0};
  bool armed{false}, takePresent{false};
  std::string takeId, takeDirectory;
  TakeWriteResult lastTake;
  std::unique_ptr<zdsp::analysis::PitchAnalysisModule> analyzer;
  std::shared_ptr<CaptureRecording> recording;
  uint64_t recordingId{0};std::string recordingPath;
  std::mutex pitchMutex;
  uint64_t pitchSequence{0},pitchHostNs{0};float frequency{0},clarity{0},rms{0};double inferenceMs{0};
  State(SharedAudioService& service,VoiceMonitorCapture::BackendFactory factory)
      :capture(factory),monitor(service,capture) {}
  AudioInputSink sink() {return [this](const AudioInputBlockView& block) {
    writer.append(block);
    if(recording)recording->append(block);
    if(analyzer)analyzer->push(block,[this](const zdsp::analysis::AnalysisWindow& w) {
      std::lock_guard lock(pitchMutex);++pitchSequence;frequency=w.analysis.frequency;clarity=w.analysis.clarity;rms=w.analysis.rms;
      pitchHostNs=(w.start.flags&zdsp::CaptureTimeSampleHostValid)?w.start.sampleHostTime.value:0;
      inferenceMs=analyzer->inferenceMs();
    });
  };}
};
GpuiVoice::GpuiVoice(SharedAudioService& s,NativePlaybackSession& p,Options o):service_(s),session_(p),options_(std::move(o)) {}
GpuiVoice::~GpuiVoice() {close();}
GpuiVoice::State& GpuiVoice::ensureState() {
  if(!state_)state_=std::make_unique<State>(service_,options_.fake?fakeInput:options_.captureFactory);
  return *state_;
}
std::string GpuiVoice::permission(bool request) const {
  if(options_.fake)return "granted";
  if(options_.permission)return options_.permission(request);
#if defined(__APPLE__)
  return gpuiMicrophonePermission(request);
#else
  return "granted";
#endif
}
bool GpuiVoice::active() const {return state_&&(state_->capture.users(VoiceCaptureUser::Arm)||state_->capture.users(VoiceCaptureUser::Monitor)||state_->capture.users(VoiceCaptureUser::Take));}
bool GpuiVoice::monitoring() const {return state_&&state_->capture.users(VoiceCaptureUser::Monitor);}
bool GpuiVoice::taking() const {return state_&&state_->takePresent;}
void GpuiVoice::refreshMonitor() {
  if(state_&&state_->monitorGeneration)(void)state_->monitor.status();
}
void GpuiVoice::writeStatus(std::ostream& o, bool includeTakeState) const {
  o<<",\"voice\":1,\"voiceActive\":"<<(active()?"true":"false")
   <<",\"captureGeneration\":"<<(state_?state_->generation:0)<<",\"monitorGeneration\":"<<(state_?state_->monitorGeneration:0)
   <<",\"captureArmed\":"<<((state_&&state_->armed)?"true":"false")<<",\"monitorActive\":"<<(monitoring()?"true":"false");
  if(includeTakeState)o<<",\"takeActive\":"<<(taking()?"true":"false")
    <<",\"takeCompleted\":"<<((state_&&state_->takePresent&&state_->writer.completed())?"true":"false");
  o<<",\"takeId\":"<<jsonString(state_?state_->takeId:"")
   <<",\"takeDirectory\":"<<jsonString(state_?state_->takeDirectory:"");
  if(state_&&!state_->lastTake.path.empty()){o<<",\"lastTake\":{";takeResult(o,state_->lastTake);o<<'}';}
}
std::string GpuiVoice::finishTake(bool cancel) {
  auto& s=*state_;const auto gen=s.takeGeneration;
  if(cancel)s.writer.cancel();else s.lastTake=s.writer.finish();
  s.capture.release(VoiceCaptureUser::Take);s.takePresent=false;s.takeGeneration=0;
  if(!s.armed)s.generation=0;
  std::ostringstream o;o<<std::setprecision(17);
  if(cancel)o<<"\"ok\":true,\"cancelled\":true";else takeResult(o,s.lastTake);
  o<<",\"generation\":"<<gen;
  (void)buffers();return o.str();
}
std::string GpuiVoice::finishRecording() {
  auto& s=*state_;std::shared_ptr<CaptureRecording> take;
  s.capture.synchronizeDelivery([&]{take=std::move(s.recording);});
  if(!take)return failure("no-recording","No training recording is active");
  const auto target=std::filesystem::u8path(s.recordingPath);
  const auto staging=target.parent_path()/(".writing-"+std::to_string(s.recordingId));
  try {
    if(!std::filesystem::create_directory(staging))throw std::runtime_error("Cannot exclusively stage microphone recording");
    const auto temp=staging/target.filename();const auto u=temp.u8string();
    const auto seconds=take->save(std::string(u.begin(),u.end()));
    std::filesystem::create_hard_link(temp,target);std::filesystem::remove(temp);std::filesystem::remove(staging);
    std::ostringstream o;o<<"\"ok\":true,\"recording\":{\"id\":"<<s.recordingId<<",\"state\":\"finished\",\"filename\":"<<jsonString(target.filename().string())<<",\"seconds\":"<<seconds<<",\"sampleRate\":"<<take->rate<<'}';return o.str();
  }catch(const std::exception& e){return failure("recording-error",e.what());}
}
std::string GpuiVoice::buffers() {
#if !defined(__APPLE__)
  return failure("unsupported-platform","Buffer size requires CoreAudio");
#endif
  if(service_.providerId()!="coreaudio")return failure("unsupported-platform","Buffer size requires CoreAudio");
  bool pending=desiredBuffers_!=appliedBuffers_;
  if(pending&&!taking()) {
    SharedAudioService::BufferChangeHooks hooks;
    if(state_&&active()) {
      const auto before=state_->capture.openingResult();hooks.inputUid=before.deviceUid;
      hooks.pauseInput=[&]{return state_->capture.pauseForBufferChange();};
      hooks.resumeInput=[&,rate=before.sampleRate](uint32_t frames) {
        auto r=state_->capture.resumeAfterBufferChange(frames);
        return !r.ok?r.error:r.sampleRate!=rate?std::string("Capture sample rate changed during buffer reopen"):std::string{};
      };
    }
    hooks.prepareCues=options_.prepareCues;
    const auto r=service_.applyBufferPreferences(desiredBuffers_,hooks);
    bufferError_=r.ok?"":r.message;
    if(r.ok)appliedBuffers_=desiredBuffers_;else desiredBuffers_=appliedBuffers_;
    pending=false;
  }
  std::ostringstream o;o<<"\"ok\":"<<(bufferError_.empty()?"true":"false")<<",\"pending\":"<<(pending?"true":"false")
   <<",\"reason\":"<<jsonString(pending?"take-recording":"")<<",\"error\":"<<jsonString(bufferError_)<<",\"preferences\":{";
  bool comma=false;for(auto& [key,frames]:desiredBuffers_){if(comma)o<<',';comma=true;o<<jsonString(key)<<':'<<frames;}o<<'}';
  const auto host=service_.status();const auto input=state_?state_->capture.openingResult():AudioInputResult{};
  const auto output=service_.activeOutputUid();
  o<<",\"outputUid\":"<<jsonString(output)<<",\"outputRequestedFrames\":"<<service_.requestedBufferFrames(output)
   <<",\"outputBufferFrames\":"<<host.latency.bufferFrames<<",\"inputUid\":"<<jsonString(input.deviceUid)
   <<",\"inputRequestedFrames\":"<<service_.requestedBufferFrames(input.deviceUid)<<",\"inputBufferFrames\":"<<input.inputBufferFrames;
  return o.str();
}
bool GpuiVoice::close() {
  if(!state_)return true;
  auto& s=*state_;bool ok=true;
  if(s.takePresent){(void)finishTake(false);ok=s.lastTake.error.empty();}
  if(s.recording){const auto r=finishRecording();ok=ok&&r.find("\"ok\":true")!=std::string::npos;}
  s.monitor.close();s.monitorGeneration=0;
  s.capture.setDeliverySink({});
  if(s.analyzer)s.analyzer->cancel(s.generation);s.analyzer.reset();
  if(s.armed)s.capture.release(VoiceCaptureUser::Arm);
  s.armed=false;s.generation=0;s.capture.releasePrepared();return ok;
}
std::optional<std::string> GpuiVoice::command(const std::string& action,std::istream& in) {
  const bool recognized=action=="mic-permission"||action=="inputs"||action.starts_with("capture-")||action.starts_with("take-")||action=="presentation"||action.starts_with("monitor-")||action=="buffers"||action.starts_with("buffers-")||action=="record"||action=="finish"||action=="test-voice-constant"||action=="test-monitor-loss"||action=="test-voice-click";
  if(!recognized)return std::nullopt;
  const auto invalid=[] {return failure("invalid-command","Invalid voice command");};
  std::ostringstream o;o<<std::setprecision(17);
  try {
    if(action=="test-voice-constant"&&options_.fake&&end(in)) {fakeConstant.store(true);return "\"ok\":true";}
    if(action=="test-voice-click"&&options_.fake) {
      uint64_t ms=0;
      if(!(in>>ms)||!end(in)||ms>3600000)return invalid();
      if(ms==0) {
        fakeClickNs.store(0,std::memory_order_release);
        return "\"ok\":true";
      }
      if(!state_||!state_->writer.active())return invalid();
      // The fake microphone hears the fixture's impulse after the fake
      // output/pipeline delay. It never uses the take's measured placement.
      const auto now=hostNow();
      const auto reference=now-30000000;
      const auto point=session_.presentationQuery(reference);
      if(!point.found||point.paused||point.nonAffine||point.rate<=0||point.sampleRate<=0)return invalid();
      const double ahead=(static_cast<double>(ms)/1000.-point.songSeconds)/point.rate;
      const auto input=state_->capture.openingResult();
      if(ahead<.08||ahead>10||input.sampleRate<=0)return invalid();
      const double delay=(point.outputLatencyFrames+point.graphLatencyFrames)/point.sampleRate+
        input.inputLatencyFrames/input.sampleRate;
      fakeClickNs.store(reference+static_cast<uint64_t>(std::llround((ahead+delay)*1e9)),std::memory_order_release);
      return "\"ok\":true";
    }
    if(action=="test-monitor-loss"&&options_.fake&&end(in)) {
      if(state_)state_->monitor.refuse("error");return "\"ok\":true";
    }
    if(action=="mic-permission") {
      std::string request;in>>request;if(!end(in)||(!request.empty()&&request!="request"))return invalid();
      return "\"ok\":true,\"permission\":"+jsonString(permission(request=="request"));
    }
    if(action=="inputs"&&end(in)) {
      o<<"\"ok\":true,\"devices\":[";const auto rows=service_.inputDevices();
      for(size_t i=0;i<rows.size();++i){const auto& d=rows[i];if(i)o<<',';o<<"{\"uid\":"<<jsonString(d.uid)<<",\"label\":"<<jsonString(d.label)<<",\"isDefault\":"<<(d.isDefault?"true":"false")<<",\"sampleRate\":"<<d.sampleRate<<",\"channels\":"<<d.channels<<",\"channelLabels\":";warnings(o,d.channelLabels);o<<'}';}o<<']';return o.str();
    }
    if(action=="presentation") {
      uint64_t host=0;if(!positive(in,host)||!end(in))return invalid();const auto q=session_.presentationQuery(host);
      // The first played block may not have reached the journal. Keep the
      // current prepared identity on that miss so readiness can retry.
      const auto latest=q.latestGeneration?q.latestGeneration:session_.status().generation;
      o<<"\"ok\":true,\"found\":"<<(q.found?"true":"false")<<",\"projectFrame\":"<<q.projectFrame<<",\"songSeconds\":"<<q.songSeconds
       <<",\"rate\":"<<q.rate<<",\"sampleRate\":"<<q.sampleRate<<",\"generation\":"<<q.generation<<",\"latestGeneration\":"<<latest
       <<",\"discontinuitySerial\":"<<q.discontinuitySerial<<",\"faultSerial\":"<<q.faultSerial<<",\"mappingStartHostNs\":"<<jsonString(std::to_string(q.mappingStartHostNs))
       <<",\"mappingStartSongSeconds\":"<<q.mappingStartSongSeconds<<",\"transposeSemitones\":"<<q.transposeSemitones
       <<",\"paused\":"<<(q.paused?"true":"false")<<",\"nonAffine\":"<<(q.nonAffine?"true":"false")
       <<",\"outputLatencyFrames\":"<<q.outputLatencyFrames<<",\"graphLatencyFrames\":"<<q.graphLatencyFrames;return o.str();
    }
    if(action=="capture-begin") {
      uint64_t gen=0;std::string device;uint32_t channel=0;
      if(!positive(in,gen)||!uid(in,device)||!(in>>channel)||!end(in)||channel>=kAudioHostMaxChannels)return invalid();
      if(gen<=lastCapture_)return failure("stale-generation","Capture generation must increase");
      if(state_&&(state_->armed||taking()))return failure("busy","A capture owner or take is active");
      lastCapture_=gen;
      if(permission(true)!="granted")return failure("permission","Microphone permission must be granted");
      const auto devices=service_.inputDevices();if(device.empty())for(const auto& d:devices)if(d.isDefault){device=d.uid;break;}
      auto& s=ensureState();
      auto analyzer=std::make_unique<zdsp::analysis::PitchAnalysisModule>(zdsp::analysis::PitchAnalysisConfig{
        options_.modelPath.empty()?zdsp::analysis::PitchDetectorKind::Yin:zdsp::analysis::PitchDetectorKind::CrepeTiny,options_.modelPath,gen});
      s.capture.synchronizeDelivery([&]{s.writer.resetCaptureTelemetry();s.analyzer=std::move(analyzer);});
      auto config=service_.inputBufferConfig(AudioInputConfig{device,channel});
      const auto r=s.capture.retain(VoiceCaptureUser::Arm,config,s.sink(),&devices);
      if(!r.ok){s.capture.synchronizeDelivery([&]{s.analyzer.reset();});return failure("no-input",r.error);}
      s.generation=gen;s.armed=true;
      o<<"\"ok\":true,\"generation\":"<<gen<<",\"ownershipGeneration\":"<<gen<<",\"sampleRate\":"<<r.sampleRate
       <<",\"bufferFrames\":"<<r.inputBufferFrames<<",\"deviceUid\":"<<jsonString(r.deviceUid)<<",\"channel\":"<<channel;return o.str();
    }
    if(action=="capture-end") {
      uint64_t gen=0;if(!positive(in,gen)||!end(in))return invalid();
      if(!state_||!state_->armed||gen!=state_->generation)return failure("stale-generation","No matching capture owner");
      auto& s=*state_;
      if(s.recording)(void)finishRecording();
      s.capture.synchronizeDelivery([&]{if(s.analyzer)s.analyzer->cancel(gen);s.analyzer.reset();});
      s.capture.release(VoiceCaptureUser::Arm);s.armed=false;if(!taking())s.generation=0;
      return "\"ok\":true,\"generation\":"+std::to_string(gen);
    }
    if(action=="capture-stats"&&end(in)) {
      o<<"\"ok\":true,\"state\":"<<jsonString(state_?audioInputStateName(state_->capture.state()):"idle")
       <<",\"ownershipGeneration\":"<<(state_?state_->generation:0);
      const auto r=state_?state_->capture.openingResult():AudioInputResult{};
      const auto stats=state_?state_->capture.stats():AudioInputStats{};
      const auto level=state_?state_->writer.level():TakeInputLevel{};
      const auto stamp=state_?state_->writer.frameStamp():TakeFrameStamp{};
      const auto first=state_?state_->writer.firstSample():TakeFirstSample{};
      const auto gaps=state_?state_->writer.gapStats():TakeGapStats{};
      const bool stable=r.inputLatencySource=="reported"&&(!r.inputLatencyStable||r.inputLatencyStable->load(std::memory_order_acquire));
      o<<",\"sampleRate\":"<<r.sampleRate<<",\"bufferFrames\":"<<r.inputBufferFrames<<",\"deviceUid\":"<<jsonString(r.deviceUid)
       <<",\"peakDb\":"<<level.peakDb<<",\"rmsDb\":"<<level.rmsDb<<",\"lastSampleHostNs\":"<<jsonString(std::to_string(state_?state_->writer.lastSampleHostNs():0))
       <<",\"stampHostNs\":"<<jsonString(std::to_string(stamp.hostNs))<<",\"takeFrame\":"<<stamp.takeFrame
       <<",\"takeFrameHostNs\":"<<jsonString(std::to_string(stamp.hostNs))
       <<",\"firstSampleCaptured\":"<<((state_&&state_->takePresent&&first.captured)?"true":"false")
       <<",\"firstSampleHostNs\":"<<jsonString(std::to_string(first.hostNs))<<",\"firstSampleQuality\":"<<jsonString(quality(first.quality))
       <<",\"gapPaddedFrames\":"<<gaps.gapPaddedFrames<<",\"gapPaddedBlocks\":"<<gaps.gapPaddedBlocks
       <<",\"gapUntrustedTimestampBlocks\":"<<gaps.gapUntrustedTimestampBlocks<<",\"gapRegressions\":"<<gaps.gapRegressions
       <<",\"gapOverflow\":"<<(gaps.gapOverflow?"true":"false")
       <<",\"takeActive\":"<<((state_&&state_->writer.active())?"true":"false")
       <<",\"takeCompleted\":"<<((state_&&state_->takePresent&&state_->writer.completed())?"true":"false")
       <<",\"inputLatencyFrames\":"<<r.inputLatencyFrames<<",\"inputLatencySource\":"<<jsonString(stable?"reported":"unknown")
       <<",\"inputLatencyStable\":"<<(stable?"true":"false")
       <<",\"armUsers\":"<<(state_?state_->capture.users(VoiceCaptureUser::Arm):0)<<",\"takeUsers\":"<<(state_?state_->capture.users(VoiceCaptureUser::Take):0)
       <<",\"monitorUsers\":"<<(state_?state_->capture.users(VoiceCaptureUser::Monitor):0)
       <<",\"deliveredBlocks\":"<<stats.deliveredBlocks<<",\"deliveredFrames\":"<<stats.deliveredFrames<<",\"overruns\":"<<stats.overruns
       <<",\"bufferWarnings\":"<<stats.bufferWarnings<<",\"renderSliceDrops\":"<<stats.renderSliceDrops;
      if(options_.fake)o<<",\"captureOpens\":"<<fakeOpens.load();
      o<<",\"pitch\":{";
      if(state_){std::lock_guard lock(state_->pitchMutex);const auto& s=*state_;o<<"\"sequence\":"<<s.pitchSequence<<",\"hostTimeNs\":"<<jsonString(std::to_string(s.pitchHostNs))<<",\"frequency\":"<<s.frequency<<",\"clarity\":"<<s.clarity<<",\"rms\":"<<s.rms<<",\"inferenceMs\":"<<s.inferenceMs;}
      o<<'}';return o.str();
    }
    if(action=="take-start") {
      uint64_t gen=0;std::string id,directory;
      if(!positive(in,gen)||!(in>>id>>std::quoted(directory))||!end(in)||directory.size()>1800||id.size()>128||directory.find('\0')!=std::string::npos||!std::filesystem::u8path(directory).is_absolute())return invalid();
      if(!state_||!state_->armed||gen!=state_->generation)return failure("stale-generation","No matching armed capture");
      auto& s=*state_;if(taking())return failure("busy","A take is already active or awaiting finish");
      if(!s.capture.retainExisting(VoiceCaptureUser::Take))return failure("no-input","No running input");
      try{s.writer.start(directory,id,static_cast<uint32_t>(s.capture.openingResult().sampleRate),[&s]{return s.capture.state()!=AudioInputState::Running;});}
      catch(...){s.capture.release(VoiceCaptureUser::Take);throw;}
      s.takeGeneration=gen;s.takePresent=true;s.takeId=id;s.takeDirectory=directory;s.lastTake={};
      return "\"ok\":true,\"generation\":"+std::to_string(gen);
    }
    if(action=="take-finish"||action=="take-cancel") {
      uint64_t gen=0;if(!positive(in,gen)||!end(in))return invalid();
      if(!state_||!taking()||gen!=state_->takeGeneration)return failure("stale-generation","No matching take");
      return finishTake(action=="take-cancel");
    }
    if(action=="monitor-availability"||action=="monitor-begin") {
      uint64_t gen=0;std::string device;uint32_t channel=0;float gain=0;
      if(action=="monitor-begin"&&!positive(in,gen))return invalid();
      if(!uid(in,device)||!(in>>channel)||(action=="monitor-begin"&&(!(in>>gain)||!std::isfinite(gain)))||!end(in)||channel>=kAudioHostMaxChannels)return invalid();
#if !defined(__APPLE__)
      return failure("platform","Live monitoring is unavailable on this platform");
#endif
      const auto devices=service_.inventory();if(device.empty())device=devices.defaultInputUid;
      const auto available=classifyCommonVoiceMonitorRoute(devices,device,channel,(selectedOutput_.empty()?service_.commonOutputConfig().outputDeviceUid:selectedOutput_),permission(false)=="granted");
      if(action=="monitor-availability") {
        o<<"\"ok\":true,\"available\":"<<(available.available?"true":"false")<<",\"reason\":"<<jsonString(available.reason)<<",\"detail\":"<<jsonString(available.detail)
         <<",\"minBufferFrames\":"<<available.minBufferFrames<<",\"maxBufferFrames\":"<<available.maxBufferFrames;return o.str();
      }
      if(gen<=lastMonitor_)return failure("stale-generation","Monitor generation must increase");
      lastMonitor_=gen;
      if(permission(true)!="granted")return failure("permission","Microphone permission must be granted");
      if(!selectedOutput_.empty() && service_.activeOutputUid()!=selectedOutput_) {
        const auto output=service_.configureOutput(selectedOutput_);if(!output.ok)return failure("error",output.message);
      }
      auto& s=ensureState();const auto r=s.monitor.begin(device,channel,true,gain,gen,options_.fake?4096:0);
      // A monitor-only first open uses an empty sink; install all delivery
      // consumers after admission, without replacing the real-time tap.
      if(r.ok){s.monitorGeneration=gen;s.capture.setDeliverySink(s.sink());}
      monitorResult(o,r);return o.str();
    }
    if(action=="monitor-gain") {
      float gain=0;if(!(in>>gain)||!std::isfinite(gain)||!end(in))return invalid();
      if(!state_||!monitoring())return failure("no-monitor","No monitor is active");
      const bool ok=state_->monitor.setGain(gain);auto r=state_->monitor.status();
      o<<"\"ok\":"<<(ok?"true":"false");if(r.gainDb)o<<",\"gainDb\":"<<*r.gainDb;return o.str();
    }
    if(action=="monitor-end") {
      uint64_t gen=0;if(!positive(in,gen)||!end(in))return invalid();
      if(!state_||gen!=state_->monitorGeneration||!monitoring())return failure("stale-generation","No matching monitor");
      const auto r=state_->monitor.end(gen);if(r.ok)state_->monitorGeneration=0;monitorResult(o,r);return o.str();
    }
    if(action=="monitor-status"&&end(in)) {
      const auto r=state_?state_->monitor.status():VoiceMonitorStatus{};
      const auto stats=state_?state_->capture.source().stats():VoiceMonitorSourceStats{};
      o<<"\"ok\":true,\"running\":"<<(r.running?"true":"false")<<",\"lost\":"<<(r.lost?"true":"false")<<",\"reason\":"<<jsonString(r.reason)
       <<",\"peak\":"<<r.peak<<",\"rms\":"<<r.rms<<",\"outputRouteGeneration\":"<<service_.outputRouteGeneration()<<",\"latency\":";latency(o,r.latency);
      o<<",\"warnings\":";warnings(o,r.warnings);if(r.gainDb)o<<",\"gainDb\":"<<*r.gainDb;
      o<<",\"publishedFrames\":"<<stats.publishedFrames<<",\"missingFrames\":"<<stats.missingFrames<<",\"droppedFrames\":"<<stats.droppedFrames
       <<",\"estimatedTimestampBlocks\":"<<stats.estimatedTimestampBlocks<<",\"unknownTimestampBlocks\":"<<stats.unknownTimestampBlocks
       <<",\"rejectedIntervals\":"<<stats.rejectedIntervals<<",\"discontinuities\":"<<stats.discontinuities;return o.str();
    }
    if(action=="buffers-begin") {
      size_t count=0;bufferDraft_.reset();if(!(in>>count)||count>256||!end(in))return invalid();bufferDraft_.emplace(count,SharedAudioService::BufferPreferences{});return "\"ok\":true";
    }
    if(action=="buffers-add") {
      std::string device;uint32_t frames=0;
      if(!bufferDraft_||!uid(in,device)||device.empty()||!(in>>frames)||frames<16||frames>4096||(frames&(frames-1))||!end(in)||bufferDraft_->second.size()>=bufferDraft_->first||bufferDraft_->second.contains(device)){bufferDraft_.reset();return invalid();}
      bufferDraft_->second.emplace(device,frames);return "\"ok\":true";
    }
    if(action=="buffers-apply") {
      auto draft=std::move(bufferDraft_);bufferDraft_.reset();if(!draft||draft->second.size()!=draft->first||!end(in))return invalid();desiredBuffers_=std::move(draft->second);bufferError_.clear();return buffers();
    }
    if(action=="buffers"&&end(in))return buffers();
    if(action=="record"||action=="finish") {
      uint64_t gen=0,id=0;std::string path;
      if(!positive(in,gen)||!positive(in,id)||(action=="record"&&!(in>>std::quoted(path)))||!end(in))return invalid();
      if(!state_||!state_->armed||gen!=state_->generation)return failure("stale-generation","No matching capture owner");
      auto& s=*state_;
      if(action=="finish"){if(!s.recording||id!=s.recordingId)return failure("no-recording","No matching training recording");return finishRecording();}
      const auto target=std::filesystem::u8path(path);
      if(s.recording||!target.is_absolute()||path.size()>1800||!CaptureRecording::validName(target.filename().string())||std::filesystem::exists(std::filesystem::symlink_status(target))||!std::filesystem::is_directory(std::filesystem::symlink_status(target.parent_path())))return failure("invalid-recording","Invalid, existing or overlapping recording destination");
      auto take=std::make_shared<CaptureRecording>();take->filename=target.filename().string();s.recordingId=id;s.recordingPath=path;
      s.capture.synchronizeDelivery([&]{s.recording=std::move(take);});
      o<<"\"ok\":true,\"recording\":{\"id\":"<<id<<",\"state\":\"started\",\"filename\":"<<jsonString(target.filename().string())<<'}';return o.str();
    }
    return invalid();
  }catch(const std::exception& e){return failure("error",e.what());}
}
} // namespace singz::tools
