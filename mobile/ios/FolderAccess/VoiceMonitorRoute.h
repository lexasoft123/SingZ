#pragma once

#import <Foundation/Foundation.h>

#include <SingzPlaybackSession/phone_monitor_policy.h>

struct SingzVoiceMonitorRouteFacts {
  singz::PhoneMonitorRoute route;
  NSString* output;
  NSString* inputUid;

  const char* refusal() const noexcept { return singz::phoneMonitorRefusal(route); }
};

// Before a lease, hardware availability is enough for the UI. Admission needs
// the active leased route's input UID and negotiated channel.
SingzVoiceMonitorRouteFacts SingzReadVoiceMonitorRoute(bool requireActiveInput);
