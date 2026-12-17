#import <AVFAudio/AVFAudio.h>
#import <React/RCTEventEmitter.h>
#import "NativePlaybackAudioSession.h"

#include <SingzPlaybackSession/voice_monitor_client.h>
#include <zcore/device/audio_input_ios_session.h>

#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#define CHECK(expression) do { \
  if (!(expression)) { \
    std::fprintf(stderr, "%s:%d: %s\n", __func__, __LINE__, #expression); \
    std::exit(1); \
  } \
} while (false)

static unsigned categoryWrites;
static unsigned activationWrites;
static NSDictionary* lastEvent;

@implementation AVAudioSessionPortDescription
@end
@implementation AVAudioSessionRouteDescription
@end
@implementation AVAudioSession
+ (AVAudioSession*)sharedInstance {
  static AVAudioSession* session = [[self alloc] init];
  return session;
}
- (BOOL)setCategory:(NSString*)category mode:(NSString*)mode
            options:(AVAudioSessionCategoryOptions)options error:(NSError**)error {
  ++categoryWrites;
  self.category = category;
  self.mode = mode;
  self.categoryOptions = options;
  return YES;
}
- (BOOL)setActive:(BOOL)active error:(NSError**)error {
  CHECK(active);
  ++activationWrites;
  return YES;
}
@end

@implementation RCTEventEmitter
- (void)sendEventWithName:(NSString*)name body:(id)body {
  CHECK([name isEqualToString:@"voiceMonitorState"]);
  lastEvent = body;
}
- (void)invalidate {}
@end

@interface VoiceMonitor : RCTEventEmitter
- (void)startObserving;
- (void)routeFacts:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject;
- (void)setMonitorLease:(BOOL)held resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject;
- (void)begin:(NSNumber*)gainDb generation:(NSNumber*)generation
     resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject;
- (void)status:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject;
- (void)end:(NSNumber*)generation resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject;
@end

dispatch_queue_t SingzPlaybackControlQueue() {
  static auto queue = dispatch_queue_create("dev.singz.monitor-policy-test", DISPATCH_QUEUE_SERIAL);
  return queue;
}

namespace {

using namespace singz;
constexpr auto kPrepared = NativePlaybackState::Prepared;
constexpr uint64_t kGeneration = 1;
constexpr uint32_t kPeriod = 64;

class Lease final : public IosAudioInputSessionPolicy {
 public:
  IosAudioInputSessionSnapshot snapshot() const override {
    IosAudioInputSessionSnapshot result;
    result.permission = IosAudioInputPermission::Granted;
    result.leaseActive = true;
    result.leaseToken = 1;
    result.leaseDeviceUid = "ios:mic";
    result.routeGeneration = result.leaseRouteGeneration = 1;
    return result;
  }
};

AudioHostDeviceInfo device(const char* uid, uint32_t inputs, uint32_t outputs) {
  AudioHostDeviceInfo info;
  info.uid = uid;
  info.label = uid;
  info.inputChannels = inputs;
  info.outputChannels = outputs;
  info.nominalSampleRate = 48000;
  info.bufferFrames = {kPeriod, kPeriod, kPeriod, 0};
  info.transport = AudioHostTransport::Usb;
  return info;
}

class FakeOutput final : public AudioHostBackend {
 public:
  AudioHostInventory enumerate() const override {
    // Both output UIDs remain visible: the service's lost-output guard must
    // not mask re-admission onto the speaker before the observer runs.
    return {{device("ios:mic", 1, 0), device("ios-output:wired", 0, 2),
             device("ios-output:speaker", 0, 2)}, "ios:mic", "ios-output:wired"};
  }
  AudioHostResult open(const AudioHostConfig& config, AudioHostRender callback, void* context) override {
    render = callback;
    renderContext = context;
    current.state = AudioHostState::Open;
    current.format = {48000, config.maximumFrames, kPeriod, 0, 2};
    current.latency.bufferFrames = kPeriod;
    return result();
  }
  AudioHostResult start() override {
    current.state = AudioHostState::Running;
    return result();
  }
  void stop() noexcept override { current.state = AudioHostState::Stopped; }
  AudioHostStatus status() const noexcept override { return current; }

  AudioHostRender render{};
  void* renderContext{};
 private:
  AudioHostResult result() const {
    return {true, AudioHostError::None, current.state, current.format, current.latency, {}};
  }
  AudioHostStatus current{};
};

class FakeInput final : public AudioInputBackend {
 public:
  AudioInputResult open(const AudioInputConfig&, AudioInputPush callback, void* context) override {
    push = callback;
    pushContext = context;
    return start();
  }
  AudioInputResult start() override {
    auto result = AudioInputResult::success(AudioInputState::Running, 48000, 0);
    result.inputBufferFrames = kPeriod;
    return result;
  }
  void stop() override {}
  bool takeFailure(std::string&) override { return false; }

  AudioInputPush push{};
  void* pushContext{};
};

FakeInput* input;
std::unique_ptr<AudioInputBackend> makeInput() {
  auto backend = std::make_unique<FakeInput>();
  input = backend.get();
  return backend;
}

AVAudioSessionPortDescription* port(NSString* type, NSString* uid) {
  auto* value = [[AVAudioSessionPortDescription alloc] init];
  value.portType = type;
  value.UID = uid;
  return value;
}

void setRoute(NSString* type, NSString* uid) {
  AVAudioSession* session = AVAudioSession.sharedInstance;
  auto* route = [[AVAudioSessionRouteDescription alloc] init];
  route.outputs = @[port(type, uid)];
  route.inputs = @[port(@"MicrophoneBuiltIn", @"mic")];
  session.currentRoute = route;
  session.outputNumberOfChannels = 2;
  session.inputNumberOfChannels = 1;
  session.inputAvailable = YES;
  session.sampleRate = 48000;
  session.IOBufferDuration = kPeriod / 48000.0;
}

void setSession(bool capture) {
  AVAudioSession* session = AVAudioSession.sharedInstance;
  session.category = capture ? AVAudioSessionCategoryPlayAndRecord : AVAudioSessionCategoryPlayback;
  session.mode = capture ? AVAudioSessionModeMeasurement : AVAudioSessionModeDefault;
  session.categoryOptions = capture ? kSingzMonitorCaptureOptions : 0;
  categoryWrites = activationWrites = 0;
  setRoute(AVAudioSessionPortHeadphones, @"wired");
}

SingzPlaybackAudioSessionIntent intent() {
  return {kGeneration, "ios-output:wired", {0, 1}, 48000, 512};
}

SingzPlaybackAudioSessionResult configure(SingzPlaybackAudioSessionIntent request) {
  return SingzConfigurePlaybackAudioSession(kGeneration, kGeneration, 0, kPrepared, request);
}

RCTPromiseRejectBlock unexpectedReject() {
  return ^(NSString*, NSString* message, NSError*) {
    std::fprintf(stderr, "Unexpected bridge rejection: %s\n", message.UTF8String);
    std::exit(1);
  };
}

void setHeld(VoiceMonitor* monitor, BOOL held) {
  __block BOOL called = NO;
  [monitor setMonitorLease:held resolver:^(id) { called = YES; } rejecter:unexpectedReject()];
  CHECK(called);
}

void begin(VoiceMonitor* monitor) {
  __block NSDictionary* result;
  [monitor begin:@0 generation:@(kGeneration)
       resolver:^(id value) { result = value; } rejecter:unexpectedReject()];
  CHECK([result[@"ok"] boolValue]);
}

void end(VoiceMonitor* monitor) {
  __block NSDictionary* result;
  [monitor end:@(kGeneration) resolver:^(id value) { result = value; } rejecter:unexpectedReject()];
  CHECK([result[@"ok"] boolValue]);
}

NSDictionary* status(VoiceMonitor* monitor) {
  __block NSDictionary* result;
  [monitor status:^(id value) { result = value; } rejecter:unexpectedReject()];
  return result;
}

void testPlayback() {
  setSession(true);
  auto request = intent();
  CHECK(!request.monitor);
  const auto result = configure(request);
  CHECK(result.ok);
  CHECK(categoryWrites == 1 && activationWrites == 1);
  CHECK(result.session.category == "AVAudioSessionCategoryPlayback");
  CHECK(result.session.mode == "AVAudioSessionModeDefault");
  CHECK(result.session.categoryOptions == 0);
}

void testMonitor() {
  setSession(false);
  auto request = intent();
  request.monitor = true;
  const auto playback = configure(request);
  CHECK(!playback.ok && playback.error == SingzPlaybackAudioSessionError::VerificationFailed);
  CHECK(categoryWrites == 0 && activationWrites == 0);

  setSession(true);
  const auto capture = configure(request);
  CHECK(capture.ok && capture.session.categoryOptions == 108);
  CHECK(categoryWrites == 0 && activationWrites == 0);
  auto* session = AVAudioSession.sharedInstance;
  session.categoryOptions = 0;
  CHECK(!configure(request).ok);
  session.categoryOptions = kSingzMonitorCaptureOptions;
  session.outputNumberOfChannels = 1;
  CHECK(!configure(request).ok);
  session.outputNumberOfChannels = 2;
  session.sampleRate = 44100;
  CHECK(!configure(request).ok);
  CHECK(categoryWrites == 0 && activationWrites == 0);
}

void testLease() {
  dispatch_sync(SingzPlaybackControlQueue(), ^{
    setSession(true);
    auto* monitor = [[VoiceMonitor alloc] init];
    setHeld(monitor, YES);
    begin(monitor);
    end(monitor);
    CHECK(sharedVoiceMonitorCapture().users(VoiceCaptureUser::Monitor) == 0);
    auto request = intent();
    request.monitor = SingzPlaybackMonitorLeaseHeld();
    CHECK(configure(request).ok);
    CHECK(categoryWrites == 0 && activationWrites == 0);
    CHECK(SingzPlaybackMonitorLeaseHeld());
    setHeld(monitor, NO);
    request.monitor = SingzPlaybackMonitorLeaseHeld();
    CHECK(configure(request).ok);
    CHECK(categoryWrites == 1 && activationWrites == 1);
    [monitor invalidate];
  });
}

void testInvalidateLease() {
  dispatch_sync(SingzPlaybackControlQueue(), ^{
    auto* monitor = [[VoiceMonitor alloc] init];
    setHeld(monitor, YES);
    CHECK(SingzPlaybackMonitorLeaseHeld());
    [monitor invalidate];
    CHECK(!SingzPlaybackMonitorLeaseHeld());
  });
}

void testPortMapping() {
  dispatch_sync(SingzPlaybackControlQueue(), ^{
    setSession(false);
    auto* monitor = [[VoiceMonitor alloc] init];
    const auto checkRefusal = [&](NSString* label, NSString* expected) {
      __block NSDictionary* facts;
      [monitor routeFacts:^(id value) { facts = value; } rejecter:unexpectedReject()];
      NSString* refusal = facts[@"refusal"];
      if (![refusal isEqualToString:expected]) {
        std::fprintf(stderr, "%s: expected refusal '%s', got '%s'\n",
                     label.UTF8String, expected.UTF8String, refusal.UTF8String ?: "<missing>");
        std::exit(1);
      }
    };

    const struct { AVAudioSessionPort port; NSString* refusal; } cases[] = {
        {AVAudioSessionPortHeadphones, @""},
        {AVAudioSessionPortHeadsetMic, @""},
        {AVAudioSessionPortLineOut, @""},
        {AVAudioSessionPortUSBAudio, @""},
        {AVAudioSessionPortBuiltInSpeaker, @"route-speaker"},
        {AVAudioSessionPortBuiltInReceiver, @"route-speaker"},
        {AVAudioSessionPortBluetoothA2DP, @"route-bluetooth"},
        {AVAudioSessionPortBluetoothHFP, @"route-bluetooth"},
        {AVAudioSessionPortBluetoothLE, @"route-bluetooth"},
        {AVAudioSessionPortAirPlay, @"route-wireless"},
        {AVAudioSessionPortCarAudio, @"route-car"},
        {AVAudioSessionPortHDMI, @"route-unknown"},
        {@"UnrecognizedPort", @"route-unknown"},
    };
    for (const auto& test : cases) {
      setRoute(test.port, @"output");
      checkRefusal(test.port, test.refusal);
    }

    setRoute(AVAudioSessionPortHeadphones, @"wired");
    auto* route = AVAudioSession.sharedInstance.currentRoute;
    route.outputs = [route.outputs arrayByAddingObject:port(AVAudioSessionPortUSBAudio, @"usb")];
    checkRefusal(@"two outputs", @"route-unknown");
    [monitor invalidate];
  });
}

void testRoute(FakeOutput& output) {
  auto& capture = sharedVoiceMonitorCapture();
  auto& service = sharedAudioService();
  VoiceMonitor* monitor = [[VoiceMonitor alloc] init];
  auto* host = &output;
  dispatch_sync(SingzPlaybackControlQueue(), ^{
    setSession(true);
    CHECK(service.configureOutput("ios-output:wired").ok);
    [monitor startObserving];
    setHeld(monitor, YES);
    begin(monitor);
    CHECK([status(monitor)[@"running"] boolValue]);

    std::array<float, kPeriod> mono{}, left{}, right{};
    mono.fill(0.1f);
    float* planes[]{left.data(), right.data()};
    AudioHostRenderBlock block;
    block.output = planes;
    block.outputChannels = 2;
    block.frames = block.maximumFrames = kPeriod;
    block.sampleRate = 48000;
    block.outputTimestampValid = block.outputTimestampHardware = true;
    for (uint32_t i = 0; i < 16; ++i) {
      block.outputFrame = i * kPeriod;
      block.outputHostTimeNs = 1000000000 + block.outputFrame * 1000000000 / 48000;
      input->push(input->pushContext, mono.data(), kPeriod, block.outputHostTimeNs,
                  block.outputHostTimeNs, AudioInputTimestampQuality::Hardware);
      CHECK(host->render(host->renderContext, block));
    }
    CHECK(left.back() > 0 && right.back() > 0);

    setRoute(AVAudioSessionPortBuiltInSpeaker, @"speaker");
    CHECK(service.configureOutput("ios-output:speaker").ok);
    CHECK(host->render(host->renderContext, block));
    CHECK(left.back() == 0 && right.back() == 0);
    CHECK(capture.users(VoiceCaptureUser::Monitor) == 1);
    [NSNotificationCenter.defaultCenter postNotificationName:AVAudioSessionRouteChangeNotification
                                                     object:AVAudioSession.sharedInstance];
  });
  dispatch_sync(SingzPlaybackControlQueue(), ^{
    // Check observer cleanup before status() can clean up on its own.
    CHECK(capture.users(VoiceCaptureUser::Monitor) == 0);
    CHECK(![lastEvent[@"running"] boolValue]);
    CHECK([lastEvent[@"reason"] isEqualToString:@"route-speaker"]);
    NSDictionary* stopped = status(monitor);
    CHECK(![stopped[@"running"] boolValue]);
    CHECK([stopped[@"reason"] isEqualToString:@"route-speaker"]);
    CHECK(SingzPlaybackMonitorLeaseHeld());
    setHeld(monitor, NO);
    [monitor invalidate];
  });
}

}  // namespace

std::shared_ptr<singz::IosAudioInputSessionPolicy> singz::iosAudioInputSessionPolicy() {
  static auto lease = std::make_shared<Lease>();
  return lease;
}

int main(int argc, char** argv) {
  @autoreleasepool {
    auto backend = std::make_unique<FakeOutput>();
    auto* output = backend.get();
    CHECK(sharedAudioService().configureProvider(std::move(backend), "policy-test", true).ok);
    sharedVoiceMonitorCapture(makeInput);
    const auto run = [&](const char* name, auto test) {
      if (argc == 1 || std::strcmp(argv[1], name) == 0) {
        test();
        std::printf("PASS %s\n", name);
      }
    };
    run("playback", testPlayback);
    run("monitor", testMonitor);
    run("lease", testLease);
    run("invalidate", testInvalidateLease);
    run("ports", testPortMapping);
    run("route", [&] { testRoute(*output); });
    sharedAudioService().shutdown();
  }
}
