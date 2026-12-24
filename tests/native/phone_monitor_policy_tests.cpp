#include "native/playback/phone_monitor_policy.h"

#include <cstdio>
#include <initializer_list>
#include <string_view>

int main() {
  using Port = singz::PhoneMonitorPort;
  struct Case {
    Port output;
    std::string_view withInput;
    std::string_view withoutInput;
  };
  const Case cases[] = {
      {Port::BuiltInSpeaker, "route-speaker", "route-speaker"},
      {Port::BuiltInReceiver, "route-speaker", "route-speaker"},
      {Port::WiredHeadphones, "", "no-input"},
      {Port::WiredHeadset, "", "no-input"},
      {Port::LineOut, "", "no-input"},
      {Port::Usb, "", "no-input"},
      {Port::BluetoothA2dp, "route-bluetooth", "route-bluetooth"},
      {Port::BluetoothHfp, "route-bluetooth", "route-bluetooth"},
      {Port::BluetoothLe, "route-bluetooth", "route-bluetooth"},
      {Port::AirPlay, "route-wireless", "route-wireless"},
      {Port::Car, "route-car", "route-car"},
      {Port::Hdmi, "route-unknown", "route-unknown"},
      {Port::Unknown, "route-unknown", "route-unknown"},
      {static_cast<Port>(255), "route-unknown", "route-unknown"},
  };
  for (const auto& test : cases) {
    for (const bool inputAvailable : {false, true}) {
      const auto expected = inputAvailable ? test.withInput : test.withoutInput;
      const auto* actual = singz::phoneMonitorRefusal({test.output, inputAvailable});
      if (expected != actual) {
        std::fprintf(stderr, "port %u, input %d: expected '%.*s', got '%s'\n",
                     static_cast<unsigned>(test.output), inputAvailable,
                     static_cast<int>(expected.size()), expected.data(), actual);
        return 1;
      }
    }
  }
}
