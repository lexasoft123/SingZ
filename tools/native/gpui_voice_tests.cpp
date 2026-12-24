#include "gpui_voice.h"
#include <native_playback_session.h>
#include <voice_monitor_client.h>
#include <zcore/media/wav.h>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <sstream>
#include <thread>
using namespace singz;
using singz::tools::GpuiVoice;
#define CHECK(x) do {if(!(x)){std::fprintf(stderr,"line %d: %s\n",__LINE__,#x);std::abort();}}while(0)
namespace {
// The helper reads paths with std::quoted, so Windows backslashes must be escaped.
std::string quotedPath(const std::filesystem::path& path) {std::ostringstream out;out<<std::quoted(path.string());return out.str();}
AudioHostInventory inventory() {
  AudioHostDeviceInfo d;d.uid="device";d.label="wired";d.inputChannels=2;d.outputChannels=2;
  d.defaultInput=d.defaultOutput=true;d.nominalSampleRate=48000;d.bufferFrames={16,4096,128,1};d.transport=AudioHostTransport::Usb;
  return {{d},"device","device"};
}
struct Output final:AudioHostBackend {
  AudioHostRender cb{};void* context{};AudioHostStatus current{};uint32_t opens{0};
  AudioHostInventory enumerate() const override{return inventory();}
  AudioHostResult open(const AudioHostConfig& c,AudioHostRender render,void* ctx) override {
    ++opens;cb=render;context=ctx;current.state=AudioHostState::Open;
    current.format={48000,c.maximumFrames,c.requestedBufferFrames?c.requestedBufferFrames:128,0,2};
    current.latency={0,0,current.format.nominalBufferFrames,0};++current.streamGeneration;return success();
  }
  AudioHostResult success(){return {true,AudioHostError::None,current.state,current.format,current.latency,{}};}
  AudioHostResult start() override{current.state=AudioHostState::Running;return success();}
  void stop() noexcept override{current.state=AudioHostState::Stopped;}
  AudioHostStatus status() const noexcept override{return current;}
};
uint32_t opens=0;uint64_t nextFrame=0;
std::string latencySource="device";
std::shared_ptr<std::atomic<bool>> latencyStable;
constexpr uint64_t origin=10000000000ULL;
struct Input final:AudioInputBackend {
  AudioInputPush cb{};AudioInputPositionPush position{};void* context{};AudioInputConfig config;
  AudioInputResult result(){auto r=AudioInputResult::success(AudioInputState::Running,48000,config.channel);r.deviceUid=config.deviceUid;r.inputBufferFrames=128;r.inputLatencySource=latencySource;r.inputLatencyStable=latencyStable;return r;}
  AudioInputResult open(const AudioInputConfig& c,AudioInputPush push,void* ctx) override{++opens;config=c;cb=push;context=ctx;nextFrame=0;return result();}
  AudioInputResult start() override{return result();}
  void stop() override{}
  bool takeFailure(std::string&) override{return false;}
  void setPositionPush(AudioInputPositionPush push) override{position=push;}
  void feed(uint32_t count) {
    std::array<float,128> pcm{};
    for(uint32_t b=0;b<count;++b){for(size_t f=0;f<pcm.size();++f)pcm[f]=float(int((nextFrame+f)%127)-63)/128;
      auto ns=origin+nextFrame*1000000000/48000;
      CHECK(position(context,pcm.data(),128,ns,ns,AudioInputTimestampQuality::Hardware,{double(nextFrame),true}));nextFrame+=128;
      // The callback never waits. This is the test's ordinary driver thread.
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
  }
};
Input* input{};
std::unique_ptr<AudioInputBackend> makeInput(){auto p=std::make_unique<Input>();input=p.get();return p;}
std::string run(GpuiVoice& v,const std::string& line) {
  std::istringstream in(line);std::string command;in>>command;auto r=v.command(command,in);CHECK(r);return *r;
}
bool ok(const std::string& r){return r.find("\"ok\":true")!=std::string::npos;}
double number(const std::string& r,const std::string& key){const auto at=r.find('"'+key+"\":");CHECK(at!=std::string::npos);return std::stod(r.substr(at+key.size()+3));}
void delivered(GpuiVoice& v,uint64_t frames){const auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(2);while(number(run(v,"capture-stats"),"deliveredFrames")<frames){CHECK(std::chrono::steady_clock::now()<deadline);std::this_thread::sleep_for(std::chrono::milliseconds(1));}}
struct Harness {
  Output* output{};SharedAudioService service;NativePlaybackSession session;GpuiVoice voice;
  static std::unique_ptr<AudioHostBackend> backend(Output*& ptr){auto b=std::make_unique<Output>();ptr=b.get();return b;}
  Harness():service(backend(output),"coreaudio"),session(service.playbackBackend(nullptr,"coreaudio"),service),
    voice(service,session,GpuiVoice::Options{false,"",makeInput,[](bool){return "granted";},{}}){}
};
std::vector<char> bytes(const std::filesystem::path& path){std::ifstream in(path,std::ios::binary);return {std::istreambuf_iterator<char>(in),{}};}
void ownershipAndTakes(const std::filesystem::path& root) {
  Harness h;CHECK(!h.voice.active());CHECK(h.output->opens==0);
  CHECK(ok(run(h.voice,"capture-stats")));CHECK(h.output->opens==0&&opens==0);
  CHECK(ok(run(h.voice,"capture-begin 100 646576696365 0")));CHECK(opens==1&&h.output->opens==0);
  CHECK(!ok(run(h.voice,"capture-begin 100 646576696365 0")));
#if defined(__APPLE__)
  CHECK(ok(run(h.voice,"monitor-begin 200 646576696365 0 0")));CHECK(opens==1);
  CHECK(!ok(run(h.voice,"monitor-end 199")));CHECK(h.voice.monitoring());
  constexpr unsigned monitorUsers=1;
#else
  CHECK(!ok(run(h.voice,"monitor-begin 200 646576696365 0 0")));
  constexpr unsigned monitorUsers=0;
#endif
  CHECK(!ok(run(h.voice,"capture-end 99")));CHECK(h.voice.active());
  const auto dir=quotedPath(root);
  CHECK(ok(run(h.voice,"take-start 100 first "+dir)));
  CHECK(!ok(run(h.voice,"take-start 100 second "+dir)));
  input->feed(32);delivered(h.voice,4096);
  auto stats=run(h.voice,"capture-stats");CHECK(number(stats,"armUsers")==1&&number(stats,"monitorUsers")==monitorUsers&&number(stats,"takeUsers")==1&&number(stats,"sequence")>0);
  CHECK(opens==1);
  CHECK(!ok(run(h.voice,"take-finish 99")));CHECK(h.voice.taking());
  auto result=run(h.voice,"take-finish 100");CHECK(ok(result)&&number(result,"frames")==4096&&number(result,"droppedBlocks")==0&&number(result,"gapPaddedFrames")==0);
#if defined(__APPLE__)
  CHECK(ok(run(h.voice,"monitor-end 200")));CHECK(!h.voice.monitoring());
#endif
  CHECK(ok(run(h.voice,"capture-end 100")));
  CHECK(ok(run(h.voice,"capture-begin 101 646576696365 0")));CHECK(opens==2);
  CHECK(ok(run(h.voice,"take-start 101 second "+dir)));
  input->feed(32);delivered(h.voice,4096);
  CHECK(ok(run(h.voice,"take-finish 101")));CHECK(bytes(root/"first.wav")==bytes(root/"second.wav"));
  CHECK(ok(run(h.voice,"take-start 101 third "+dir)));
  input->feed(4);delivered(h.voice,4608);
  CHECK(ok(run(h.voice,"capture-end 101")));CHECK(h.voice.taking());
  CHECK(ok(run(h.voice,"take-finish 101")));CHECK(!h.voice.active());
  CHECK(!ok(run(h.voice,"capture-begin 101 646576696365 0")));
  CHECK(ok(run(h.voice,"capture-begin 102 646576696365 0")));
  CHECK(ok(run(h.voice,"take-start 102 quit "+dir)));input->feed(8);delivered(h.voice,1024);
  CHECK(h.voice.close());auto wav=readWavMono((root/"quit.wav").string());CHECK(wav.ok&&wav.samples.size()==1024);
}
void captureTelemetry(const std::filesystem::path& root) {
  latencySource="reported";latencyStable=std::make_shared<std::atomic<bool>>(true);
  Harness h;CHECK(ok(run(h.voice,"capture-begin 1 646576696365 0")));
  auto before=run(h.voice,"capture-stats");
  for(const char* key:{"firstSampleCaptured","firstSampleHostNs","firstSampleQuality","gapPaddedFrames","gapPaddedBlocks","gapUntrustedTimestampBlocks","gapRegressions","gapOverflow","takeActive","takeCompleted","takeFrameHostNs"})
    CHECK(before.find(std::string("\"")+key+"\":")!=std::string::npos);
  CHECK(before.find("\"firstSampleCaptured\":false")!=std::string::npos);
  CHECK(before.find("\"inputLatencySource\":\"reported\"")!=std::string::npos);
  CHECK(before.find("\"inputLatencyStable\":true")!=std::string::npos);
  CHECK(ok(run(h.voice,"take-start 1 metadata "+quotedPath(root))));
  const auto fed=std::chrono::steady_clock::now();
  const auto deadline=fed+std::chrono::seconds(2);
  input->feed(1);delivered(h.voice,128);
  auto first=run(h.voice,"capture-stats");
  unsigned probes=1;
  // Capture delivery precedes the sink, which queues a separate disk writer.
  // deliveredFrames is therefore not a fence for first-sample publication.
  while(first.find("\"firstSampleCaptured\":true")==std::string::npos) {
    CHECK(std::chrono::steady_clock::now()<deadline);
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
    first=run(h.voice,"capture-stats");++probes;
  }
  const auto observed=std::chrono::steady_clock::now();
  CHECK(observed<deadline);
  std::printf("first sample publication: %.3f ms; probes=%u\n",
    std::chrono::duration<double,std::milli>(observed-fed).count(),probes);
  CHECK(first.find("\"firstSampleCaptured\":true")!=std::string::npos);
  CHECK(first.find("\"firstSampleHostNs\":\"10000000000\"")!=std::string::npos);
  CHECK(first.find("\"firstSampleQuality\":\"hardware\"")!=std::string::npos);
  CHECK(first.find("\"takeActive\":true")!=std::string::npos);
  CHECK(first.find("\"takeCompleted\":false")!=std::string::npos);
  CHECK(number(first,"gapPaddedFrames")==0&&number(first,"gapRegressions")==0);
  latencyStable->store(false,std::memory_order_release);
  auto unstable=run(h.voice,"capture-stats");
  CHECK(unstable.find("\"inputLatencySource\":\"unknown\"")!=std::string::npos);
  CHECK(unstable.find("\"inputLatencyStable\":false")!=std::string::npos);
  CHECK(ok(run(h.voice,"take-finish 1")));
  CHECK(run(h.voice,"capture-stats").find("\"firstSampleCaptured\":false")!=std::string::npos);
  latencySource="device";latencyStable.reset();
}
void masterAndBuffers(const std::filesystem::path& root) {
#if defined(__APPLE__)
  Harness h;CHECK(ok(run(h.voice,"capture-begin 1 646576696365 0")));
  CHECK(ok(run(h.voice,"monitor-begin 1 646576696365 0 0")));
  input->feed(32);delivered(h.voice,4096);
  std::array<float,128> left{},right{};float* planes[]{left.data(),right.data()};
  AudioHostRenderBlock b;b.output=planes;b.frames=b.maximumFrames=128;b.outputChannels=2;b.sampleRate=48000;b.outputTimestampValid=b.outputTimestampHardware=true;
  b.outputHostTimeNs=origin+3000ULL*1000000000/48000;b.outputFrame=3000;
  for(float gain:{.25F,1.F,2.F,0.F}) {
    CHECK(h.service.setMasterGain(gain));CHECK(h.output->cb(h.output->context,b));CHECK(h.output->cb(h.output->context,b));
    const auto queue=number(run(h.voice,"monitor-status"),"queueFrames");
    const auto expected=float(int(uint64_t(3000+127-queue)%127)-63)/128*gain;
    CHECK(std::abs(left[127]-expected)<1e-5);CHECK(right[127]==left[127]);
    if(gain==0)for(auto sample:left)CHECK(sample==0);
  }
  CHECK(ok(run(h.voice,"take-start 1 buffers "+quotedPath(root))));
  CHECK(ok(run(h.voice,"buffers-begin 1")));CHECK(ok(run(h.voice,"buffers-add 646576696365 256")));
  const auto deferred=run(h.voice,"buffers-apply");CHECK(ok(deferred)&&deferred.find("take-recording")!=std::string::npos);
  CHECK(h.service.requestedBufferFrames("device")==128);
  CHECK(ok(run(h.voice,"take-finish 1")));CHECK(h.service.requestedBufferFrames("device")==256);
  CHECK(ok(run(h.voice,"buffers-begin 1")));CHECK(!ok(run(h.voice,"buffers-add 646576696365 33")));CHECK(!ok(run(h.voice,"buffers-apply")));
#else
  Harness h;
  CHECK(run(h.voice,"monitor-availability 646576696365 0").find("platform")!=std::string::npos);
  CHECK(run(h.voice,"buffers").find("unsupported-platform")!=std::string::npos);
#endif
}
}
int main(){const auto root=std::filesystem::temp_directory_path()/("singz-gpui-voice-"+std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));std::filesystem::create_directory(root);
  ownershipAndTakes(root);captureTelemetry(root);masterAndBuffers(root);std::filesystem::remove_all(root);std::puts("gpui voice tests: ok");}
