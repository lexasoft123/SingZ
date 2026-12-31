#!/usr/bin/env bash
set -euo pipefail

mobile_root=$(cd "$(dirname "$0")/.." && pwd)
repo_root=$(cd "$mobile_root/.." && pwd)
if [[ $# -eq 1 ]]; then
  mkdir -p "$1"
  test_root=$(cd "$1" && pwd)
else
  test_root=$(mktemp -d)
  trap 'rm -rf "$test_root"' EXIT
fi

mkdir -p "$test_root/include/"{AVFAudio,React,SingzPlaybackSession} "$test_root/source"
for header in "$repo_root"/native/playback/*.h; do
  ln -sf "$header" "$test_root/include/SingzPlaybackSession/$(basename "$header")"
done
for source in NativePlaybackAudioSession.mm NativePlaybackAudioSessionPolicy.mm \
    VoiceMonitorRoute.mm VoiceMonitorBridge.mm; do
  cp "$mobile_root/ios/FolderAccess/$source" "$test_root/source/$source"
done

cat > "$test_root/include/AVFAudio/AVFAudio.h" <<'HEADER'
#import <Foundation/Foundation.h>
// The host's audio frameworks may themselves load Apple's Objective-C classes
// at runtime, even though these iOS interfaces are unavailable on macOS.
#define AVAudioSession SingzFakeAudioSession
#define AVAudioSessionPortDescription SingzFakeAudioSessionPort
#define AVAudioSessionRouteDescription SingzFakeAudioSessionRoute
typedef NSString* AVAudioSessionPort;
typedef NSUInteger AVAudioSessionCategoryOptions;
enum : AVAudioSessionCategoryOptions {
  AVAudioSessionCategoryOptionAllowBluetoothHFP = 1u << 2,
  AVAudioSessionCategoryOptionDefaultToSpeaker = 1u << 3,
  AVAudioSessionCategoryOptionAllowBluetoothA2DP = 1u << 5,
  AVAudioSessionCategoryOptionAllowAirPlay = 1u << 6,
};
enum { AVAudioSessionInterruptionTypeBegan = 1 };
#define AVAudioSessionCategoryPlayback @"AVAudioSessionCategoryPlayback"
#define AVAudioSessionCategoryPlayAndRecord @"AVAudioSessionCategoryPlayAndRecord"
#define AVAudioSessionModeDefault @"AVAudioSessionModeDefault"
#define AVAudioSessionModeMeasurement @"AVAudioSessionModeMeasurement"
#define AVAudioSessionPortBuiltInSpeaker @"Speaker"
#define AVAudioSessionPortBuiltInReceiver @"Receiver"
#define AVAudioSessionPortHeadphones @"Headphones"
#define AVAudioSessionPortHeadsetMic @"MicrophoneWired"
#define AVAudioSessionPortLineOut @"LineOut"
#define AVAudioSessionPortUSBAudio @"USBAudio"
#define AVAudioSessionPortBluetoothA2DP @"BluetoothA2DP"
#define AVAudioSessionPortBluetoothHFP @"BluetoothHFP"
#define AVAudioSessionPortBluetoothLE @"BluetoothLE"
#define AVAudioSessionPortAirPlay @"AirPlay"
#define AVAudioSessionPortCarAudio @"CarAudio"
#define AVAudioSessionPortHDMI @"HDMI"
#define AVAudioSessionRouteChangeNotification @"AVAudioSessionRouteChangeNotification"
#define AVAudioSessionInterruptionNotification @"AVAudioSessionInterruptionNotification"
#define AVAudioSessionMediaServicesWereResetNotification @"AVAudioSessionMediaServicesWereResetNotification"
#define AVAudioSessionInterruptionTypeKey @"AVAudioSessionInterruptionTypeKey"
@interface AVAudioSessionPortDescription : NSObject
@property(copy) NSString* UID;
@property(copy) NSString* portType;
@end
@interface AVAudioSessionRouteDescription : NSObject
@property(copy) NSArray<AVAudioSessionPortDescription*>* inputs;
@property(copy) NSArray<AVAudioSessionPortDescription*>* outputs;
@end
@interface AVAudioSession : NSObject
@property(class, readonly) AVAudioSession* sharedInstance;
@property(copy) NSString* category;
@property(copy) NSString* mode;
@property AVAudioSessionCategoryOptions categoryOptions;
@property(strong) AVAudioSessionRouteDescription* currentRoute;
@property NSInteger outputNumberOfChannels;
@property NSInteger inputNumberOfChannels;
@property double sampleRate;
@property double IOBufferDuration;
@property BOOL inputAvailable;
- (BOOL)setCategory:(NSString*)category mode:(NSString*)mode
            options:(AVAudioSessionCategoryOptions)options error:(NSError**)error;
- (BOOL)setActive:(BOOL)active error:(NSError**)error;
@end
HEADER

cat > "$test_root/include/React/RCTEventEmitter.h" <<'HEADER'
#import <Foundation/Foundation.h>
typedef void (^RCTPromiseResolveBlock)(id);
typedef void (^RCTPromiseRejectBlock)(NSString*, NSString*, NSError*);
@protocol RCTBridgeModule
@end
@interface RCTEventEmitter : NSObject
- (void)sendEventWithName:(NSString*)name body:(id)body;
- (void)invalidate;
@end
#define RCT_EXPORT_MODULE(...)
#define RCT_EXPORT_METHOD(method) - (void)method
HEADER

cat > "$test_root/source/CMakeLists.txt" <<'CMAKE'
cmake_minimum_required(VERSION 3.16)
project(SingzVoiceMonitorSessionTest LANGUAGES C CXX OBJCXX)
set(SINGZ_CORE_TESTS OFF CACHE BOOL "" FORCE)
set(SINGZ_BUILD_HOST_TOOLS OFF CACHE BOOL "" FORCE)
add_subdirectory("${SINGZ_REPO}" singz)
set(ios "${SINGZ_REPO}/mobile/ios")
set(bridge "${ios}/FolderAccess")
add_executable(voice_monitor_session_policy_tests
  NativePlaybackAudioSession.mm NativePlaybackAudioSessionPolicy.mm
  VoiceMonitorRoute.mm VoiceMonitorBridge.mm
  "${ios}/schema-tests/voice_monitor_session_policy_tests.mm"
  "${bridge}/NativePlaybackBridgeSchema.mm"
  "${bridge}/NativePlaybackAuthorizedPath.mm"
  "${SINGZ_REPO}/third_party/zcore/zcore/src/media/owned_file_descriptor.cpp"
  "${SINGZ_REPO}/native/playback/shared_audio_service.cpp")
set_target_properties(voice_monitor_session_policy_tests PROPERTIES
  CXX_STANDARD 20 CXX_STANDARD_REQUIRED YES
  OBJCXX_STANDARD 20 OBJCXX_STANDARD_REQUIRED YES)
target_compile_options(voice_monitor_session_policy_tests PRIVATE
  "$<$<COMPILE_LANGUAGE:OBJCXX>:-fobjc-arc>")
target_include_directories(voice_monitor_session_policy_tests PRIVATE
  "${CMAKE_CURRENT_SOURCE_DIR}/../include" "${bridge}")
target_link_libraries(voice_monitor_session_policy_tests PRIVATE singz_voice_monitor_client "-framework Foundation")
CMAKE

node "$mobile_root/scripts/verify-audio-engine-pin.js"
cmake -S "$test_root/source" -B "$test_root/build" -DSINGZ_REPO="$repo_root" -DCMAKE_BUILD_TYPE=Release
cmake --build "$test_root/build" --parallel 2 --target voice_monitor_session_policy_tests
"$test_root/build/voice_monitor_session_policy_tests"
