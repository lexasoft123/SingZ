#import <AVFAudio/AVFAudio.h>
#import <React/RCTEventEmitter.h>

#import "NativePlaybackAudioSession.h"
#import "NativePlaybackBridgeBoundary.h"
#import "NativePlaybackBridgeSchema.h"
#import "VoiceMonitorRoute.h"

#include <SingzPlaybackSession/voice_monitor_client.h>
#include <zcore/device/audio_input_ios_session.h>

#include <algorithm>
#include <cmath>
#include <memory>

namespace {

NSString* const kMonitorStateEvent = @"voiceMonitorState";

bool refuseMonitorRoute(void*) noexcept {
  @autoreleasepool {
    bool refused = true;
    const auto failure = SingzPlaybackBridgeBoundary([&] {
      refused = *SingzReadVoiceMonitorRoute(true).refusal() != '\0';
    });
    return failure != SingzPlaybackBridgeBoundaryFailure::None || refused;
  }
}

NSString* monitorReason(const std::string& reason) {
  if (reason == "route") {
    const char* refusal = SingzReadVoiceMonitorRoute(true).refusal();
    return *refusal ? @(refusal) : @"route-unknown";
  }
  if (reason == "route-feedback") return @"route-unknown";
  if (reason == "route-bluetooth" || reason == "route-wireless" ||
      reason == "no-input" || reason == "permission" ||
      reason == "device-lost" || reason == "route-latency") {
    return @(reason.c_str());
  }
  return @"error";
}

bool monitorGain(NSNumber* gain, float& db) {
  if (![gain isKindOfClass:NSNumber.class]) return false;
  const double value = gain.doubleValue;
  if (!std::isfinite(value)) return false;
  db = static_cast<float>(std::clamp(value, -36.0, 24.0));
  return true;
}

NSDictionary* beginResult(bool ok, NSString* reason, double queueMs = 0) {
  return @{@"ok": @(ok), @"reason": reason, @"queueMs": @(queueMs)};
}

NSDictionary* statusResult(const singz::VoiceMonitorStatus& status,
                           const singz::VoiceMonitorSourceStats& stats,
                           NSString* reason) {
  return @{
    @"running": @(status.running),
    @"reason": reason,
    @"queueMs": @(status.latency.roundTripMs),
    @"peak": @(std::clamp(status.peak, 0.0f, 1.0f)),
    @"missingFrames": @(stats.missingFrames),
    @"droppedBlocks": @(stats.droppedBlocks),
  };
}

template <typename Callable>
void monitorRequest(RCTPromiseRejectBlock reject, Callable&& callable) {
  if (SingzPlaybackBridgeBoundary(std::forward<Callable>(callable)) !=
      SingzPlaybackBridgeBoundaryFailure::None) {
    reject(@"E_VOICE_MONITOR", @"The native voice monitor request failed", nil);
  }
}

}  // namespace

@interface VoiceMonitor : RCTEventEmitter <RCTBridgeModule>
@end

@implementation VoiceMonitor {
  // React Native calls this module on the playback control queue. Platform
  // notifications are forwarded there before touching the common client.
  std::unique_ptr<singz::CommonVoiceMonitor> _monitor;
  NSString* _stopReason;
  BOOL _ownsLease;
  BOOL _observing;
}

RCT_EXPORT_MODULE(VoiceMonitor)

+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return SingzPlaybackControlQueue(); }

- (instancetype)init {
  if ((self = [super init])) {
    NSNotificationCenter* center = NSNotificationCenter.defaultCenter;
    for (NSNotificationName name in @[
      AVAudioSessionRouteChangeNotification,
      AVAudioSessionInterruptionNotification,
      AVAudioSessionMediaServicesWereResetNotification,
    ]) {
      [center addObserver:self selector:@selector(audioSessionChanged:) name:name object:nil];
    }
  }
  return self;
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
}

- (void)invalidate {
  [NSNotificationCenter.defaultCenter removeObserver:self];
  _monitor.reset();
  if (_ownsLease) {
    SingzSetPlaybackMonitorLease(false);
    _ownsLease = NO;
  }
  [super invalidate];
}

- (NSArray<NSString*>*)supportedEvents { return @[kMonitorStateEvent]; }
- (void)startObserving { _observing = YES; }
- (void)stopObserving { _observing = NO; }

- (void)publishRunning:(BOOL)running reason:(NSString*)reason {
  if (_observing) {
    [self sendEventWithName:kMonitorStateEvent body:@{@"running": @(running), @"reason": reason}];
  }
}

- (void)finishMonitor:(NSString*)reason {
  _monitor.reset();
  _stopReason = reason;
  [self publishRunning:NO reason:reason];
}

- (void)audioSessionChanged:(NSNotification*)notification {
  const bool interrupted =
      [notification.name isEqualToString:AVAudioSessionInterruptionNotification] &&
      [notification.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue] ==
          AVAudioSessionInterruptionTypeBegan;
  const bool reset = [notification.name isEqualToString:AVAudioSessionMediaServicesWereResetNotification];
  dispatch_async(SingzPlaybackControlQueue(), ^{
    if (!self->_monitor) return;
    auto& monitor = *self->_monitor;
    const auto failure = SingzPlaybackBridgeBoundary([&] {
      const char* veto = SingzReadVoiceMonitorRoute(true).refusal();
      if (*veto || interrupted || reset) {
        // Close before routeChanged can try to resume a stopped host.
        NSString* reason = *veto ? @(veto) : @"device-lost";
        monitor.refuse(reason.UTF8String);
        monitor.routeChanged();
        [self finishMonitor:reason];
      } else {
        singz::sharedAudioService().refreshInventory();
        monitor.routeChanged();
        const auto status = monitor.status();
        if (!status.running) [self finishMonitor:monitorReason(status.reason)];
      }
    });
    if (failure != SingzPlaybackBridgeBoundaryFailure::None && self->_monitor) {
      self->_monitor->close();
      (void)SingzPlaybackBridgeBoundary([&] { [self finishMonitor:@"error"]; });
    }
  });
}

RCT_EXPORT_METHOD(routeFacts:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  monitorRequest(reject, [&] {
    const auto facts = SingzReadVoiceMonitorRoute(SingzPlaybackMonitorLeaseHeld());
    resolve(@{@"output": facts.output, @"inputUid": facts.inputUid, @"refusal": @(facts.refusal())});
  });
}

RCT_EXPORT_METHOD(setMonitorLease:(BOOL)held
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  monitorRequest(reject, [&] {
    if (held && !_ownsLease && SingzPlaybackMonitorLeaseHeld()) {
      reject(@"E_VOICE_MONITOR", @"The voice monitor lease is already active", nil);
      return;
    }
    if (held || _ownsLease) {
      if (!held && _monitor) [self finishMonitor:@""];
      SingzSetPlaybackMonitorLease(held);
      _ownsLease = held;
    }
    resolve(nil);
  });
}

RCT_EXPORT_METHOD(begin:(NSNumber*)gainDb
                  generation:(NSNumber*)generationValue
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  monitorRequest(reject, [&] {
    uint64_t generation = 0;
    float db = 0;
    if (!SingzParsePlaybackGeneration(generationValue, &generation) || !monitorGain(gainDb, db)) {
      resolve(beginResult(false, @"error"));
      return;
    }
    const auto facts = SingzReadVoiceMonitorRoute(_ownsLease);
    const char* refusal = facts.refusal();
    if (*refusal) {
      resolve(beginResult(false, @(refusal)));
      return;
    }
    if (!_ownsLease || _monitor) {
      resolve(beginResult(false, @"busy"));
      return;
    }
    const auto lease = singz::iosAudioInputSessionPolicy()->snapshot();
    if (lease.permission != singz::IosAudioInputPermission::Granted) {
      resolve(beginResult(false, @"permission"));
      return;
    }
    if (!lease.leaseActive) {
      resolve(beginResult(false, @"busy"));
      return;
    }
    const std::string inputUid = facts.inputUid.UTF8String;
    if (inputUid != lease.leaseDeviceUid ||
        lease.routeGeneration != lease.leaseRouteGeneration) {
      resolve(beginResult(false, @"device-lost"));
      return;
    }
    auto& service = singz::sharedAudioService();
    service.refreshInventory();
    auto monitor = std::make_unique<singz::CommonVoiceMonitor>(service, singz::sharedVoiceMonitorCapture());
    monitor->setRouteVeto(refuseMonitorRoute, nullptr);
    const auto result = monitor->begin(inputUid, 0, true, db, generation);
    if (!result.ok) {
      resolve(beginResult(false, monitorReason(result.reason)));
      return;
    }
    NSDictionary* reply = beginResult(true, @"", result.latency.roundTripMs);
    _monitor = std::move(monitor);
    _stopReason = nil;
    resolve(reply);
  });
}

RCT_EXPORT_METHOD(setGain:(NSNumber*)gainDb
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  monitorRequest(reject, [&] {
    float db = 0;
    resolve(@(_monitor && monitorGain(gainDb, db) && _monitor->setGain(db)));
  });
}

RCT_EXPORT_METHOD(status:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  monitorRequest(reject, [&] {
    if (_monitor) {
      const auto status = _monitor->status();
      if (status.running) {
        const auto stats = singz::sharedVoiceMonitorCapture().source().stats();
        resolve(statusResult(status, stats, @""));
        return;
      }
      [self finishMonitor:monitorReason(status.reason)];
    }
    resolve(statusResult({}, {}, _stopReason ?: @""));
  });
}

RCT_EXPORT_METHOD(end:(NSNumber*)generationValue
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  monitorRequest(reject, [&] {
    uint64_t generation = 0;
    if (!SingzParsePlaybackGeneration(generationValue, &generation) ||
        (_monitor && !_monitor->end(generation).ok)) {
      resolve(@{@"ok": @NO});
      return;
    }
    if (_monitor) [self finishMonitor:@""];
    resolve(@{@"ok": @YES});
  });
}

@end
