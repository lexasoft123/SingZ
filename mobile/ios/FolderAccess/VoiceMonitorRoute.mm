#import "VoiceMonitorRoute.h"

#import <AVFAudio/AVFAudio.h>

namespace {

singz::PhoneMonitorPort monitorPort(AVAudioSessionPort port) {
  using Port = singz::PhoneMonitorPort;
  if ([port isEqualToString:AVAudioSessionPortBuiltInSpeaker]) return Port::BuiltInSpeaker;
  if ([port isEqualToString:AVAudioSessionPortBuiltInReceiver]) return Port::BuiltInReceiver;
  if ([port isEqualToString:AVAudioSessionPortHeadphones]) return Port::WiredHeadphones;
  if ([port isEqualToString:AVAudioSessionPortHeadsetMic]) return Port::WiredHeadset;
  if ([port isEqualToString:AVAudioSessionPortLineOut]) return Port::LineOut;
  if ([port isEqualToString:AVAudioSessionPortUSBAudio]) return Port::Usb;
  if ([port isEqualToString:AVAudioSessionPortBluetoothA2DP]) return Port::BluetoothA2dp;
  if ([port isEqualToString:AVAudioSessionPortBluetoothHFP]) return Port::BluetoothHfp;
  if ([port isEqualToString:AVAudioSessionPortBluetoothLE]) return Port::BluetoothLe;
  if ([port isEqualToString:AVAudioSessionPortAirPlay]) return Port::AirPlay;
  if ([port isEqualToString:AVAudioSessionPortCarAudio]) return Port::Car;
  if ([port isEqualToString:AVAudioSessionPortHDMI]) return Port::Hdmi;
  return Port::Unknown;
}

}  // namespace

SingzVoiceMonitorRouteFacts SingzReadVoiceMonitorRoute(bool requireActiveInput) {
  AVAudioSession* session = AVAudioSession.sharedInstance;
  AVAudioSessionRouteDescription* currentRoute = session.currentRoute;
  AVAudioSessionPortDescription* output =
      currentRoute.outputs.count == 1 ? currentRoute.outputs.firstObject : nil;
  AVAudioSessionPortDescription* input =
      currentRoute.inputs.count == 1 ? currentRoute.inputs.firstObject : nil;
  NSString* uid = input.UID;
  const bool activeInput = uid.length != 0 && session.inputNumberOfChannels > 0;
  return {{monitorPort(output.portType),
           activeInput || (!requireActiveInput && session.inputAvailable)},
          output.portType ?: @"unknown",
          activeInput ? [@"ios:" stringByAppendingString:uid] : @""};
}
