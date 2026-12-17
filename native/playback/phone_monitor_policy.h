#pragma once

#include <cstdint>

namespace singz {

enum class PhoneMonitorPort : uint8_t {
  BuiltInSpeaker,
  BuiltInReceiver,
  WiredHeadphones,
  WiredHeadset,
  LineOut,
  Usb,
  BluetoothA2dp,
  BluetoothHfp,
  BluetoothLe,
  AirPlay,
  Car,
  Hdmi,
  Unknown,
};

struct PhoneMonitorRoute {
  PhoneMonitorPort output;
  bool inputAvailable;
};

inline const char* phoneMonitorRefusal(const PhoneMonitorRoute& route) noexcept {
  switch (route.output) {
    case PhoneMonitorPort::BuiltInSpeaker:
    case PhoneMonitorPort::BuiltInReceiver:
      return "route-speaker";
    case PhoneMonitorPort::WiredHeadphones:
    case PhoneMonitorPort::WiredHeadset:
    case PhoneMonitorPort::LineOut:
    case PhoneMonitorPort::Usb:
      return route.inputAvailable ? "" : "no-input";
    case PhoneMonitorPort::BluetoothA2dp:
    case PhoneMonitorPort::BluetoothHfp:
    case PhoneMonitorPort::BluetoothLe:
      return "route-bluetooth";
    case PhoneMonitorPort::AirPlay:
      return "route-wireless";
    case PhoneMonitorPort::Car:
      return "route-car";
    case PhoneMonitorPort::Hdmi:
    case PhoneMonitorPort::Unknown:
      return "route-unknown";
  }
  return "route-unknown";
}

} // namespace singz
