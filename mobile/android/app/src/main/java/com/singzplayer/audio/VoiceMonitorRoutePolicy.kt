package com.singzplayer.audio

import android.media.AudioDeviceInfo

/** Classification for the verified song output. A connected sink alone says
 * nothing about where the song is playing. */
internal object VoiceMonitorRoutePolicy {
  // PhoneMonitorPort names mirror native/playback/phone_monitor_policy.h.
  enum class PhoneMonitorPort(val output: String, private val routeRefusal: String = "") {
    BuiltInSpeaker("Speaker", "route-speaker"),
    BuiltInReceiver("Receiver", "route-speaker"),
    WiredHeadphones("Headphones"),
    WiredHeadset("Headphones"),
    LineOut("LineOut"),
    Usb("USBAudio"),
    BluetoothA2dp("BluetoothA2DPOutput", "route-bluetooth"),
    BluetoothHfp("BluetoothHFP", "route-bluetooth"),
    BluetoothLe("BluetoothLE", "route-bluetooth"),
    Car("CarAudio", "route-car"),
    Hdmi("HDMIOutput", "route-unknown"),
    Unknown("unknown", "route-unknown");

    fun refusal(hasInput: Boolean): String =
      routeRefusal.ifEmpty { if (hasInput) "" else "no-input" }
  }

  /** Connected sinks tell the idle UI which monitor routes are possible. */
  fun idleRefusal(connectedSinkTypes: Iterable<Int>, hasInput: Boolean): String {
    var bluetoothConnected = false
    for (type in connectedSinkTypes) {
      when (port(type).refusal(true)) {
        "" -> return if (hasInput) "" else "no-input"
        "route-bluetooth" -> bluetoothConnected = true
      }
    }
    return if (bluetoothConnected) "route-bluetooth" else "route-speaker"
  }

  fun port(routedType: Int?): PhoneMonitorPort = when (routedType) {
    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> PhoneMonitorPort.BuiltInReceiver
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE ->
      PhoneMonitorPort.BuiltInSpeaker
    AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> PhoneMonitorPort.WiredHeadphones
    AudioDeviceInfo.TYPE_WIRED_HEADSET -> PhoneMonitorPort.WiredHeadset
    AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_LINE_DIGITAL -> PhoneMonitorPort.LineOut
    AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_ACCESSORY ->
      PhoneMonitorPort.Usb
    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> PhoneMonitorPort.BluetoothA2dp
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> PhoneMonitorPort.BluetoothHfp
    AudioDeviceInfo.TYPE_HEARING_AID, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER,
    AudioDeviceInfo.TYPE_BLE_BROADCAST -> PhoneMonitorPort.BluetoothLe
    AudioDeviceInfo.TYPE_BUS -> PhoneMonitorPort.Car
    AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_HDMI_EARC ->
      PhoneMonitorPort.Hdmi
    else -> PhoneMonitorPort.Unknown
  }
}
