'use strict'

// Product component packaging has one explicit iOS manifest. The checker
// compares shared component membership with zCore's pinned source manifest
// before either iOS copy is materialized, so source ownership drift fails
// instead of silently producing different callback/runtime products.
const zdspRuntimeFiles = [
  'src/api/contracts.cpp',
  'src/runtime/realtime_arena.cpp',
  'src/runtime/builtin_nodes.cpp',
  'src/runtime/decoded_buffer_source.cpp',
  'src/runtime/streaming_window_source.cpp',
  'src/runtime/scheduled_cue_source.cpp',
  'src/runtime/scheduled_gain.cpp',
  'src/runtime/graph_compiler.cpp',
  'src/runtime/graph_runner.cpp',
  'include/zdsp/types.h',
  'include/zdsp/events.h',
  'include/zdsp/clock.h',
  'include/zdsp/audio_bus.h',
  'include/zdsp/process_context.h',
  'include/zdsp/processor.h',
  'include/zdsp/latency.h',
  'include/zdsp/realtime_arena.h',
  'include/zdsp/queues.h',
  'include/zdsp/builtin_nodes.h',
  'include/zdsp/decoded_buffer_source.h',
  'include/zdsp/streaming_window_source.h',
  'include/zdsp/scheduled_cue_source.h',
  'include/zdsp/scheduled_gain.h',
  'include/zdsp/graph.h',
  'include/zdsp/graph_runner.h',
  'src/runtime/graph_internal.h',
]

const zdspHostAdapterFiles = [
  'src/runtime/audio_host_graph_adapter.cpp',
  'include/zdsp/audio_host_graph_adapter.h',
]

const zdspSupportZcoreFiles = [
  'include/zcore/device/audio_host_render.h',
]

const nativePlaybackCallbackFiles = [
  'playback/native_playback_callback.cpp',
  'playback/native_playback_callback.h',
  'playback/presentation_history.cpp',
  'playback/presentation_history.h',
]

const nativePlaybackSessionFiles = [
  'playback/shared_audio_service.cpp',
  'playback/shared_audio_service.h',
  'playback/training_pcm_mixer.h',
  'playback/preview_click_mixer.h',
  'playback/record_placement.cpp',
  'playback/record_placement.h',
  'playback/native_playback_graph_document.cpp',
  'playback/native_playback_graph_document.h',
  'playback/playback_cue_plan.cpp',
  'playback/playback_cue_plan.h',
  'playback/native_playback_session.cpp',
  'playback/native_playback_session.h',
  'playback/streaming_lane_feeder.cpp',
  'playback/streaming_lane_feeder.h',
  'playback/lane_measure.cpp',
  'playback/lane_measure.h',
]

const nativePlaybackMonitorFiles = [
  'playback/phone_monitor_policy.h',
  'playback/voice_monitor_client.cpp',
  'playback/voice_monitor_client.h',
  'playback/voice_monitor_source.cpp',
  'playback/voice_monitor_source.h',
]

const signalsmithTimePitchFiles = [
  'playback/signalsmith_time_pitch.cpp',
  'playback/signalsmith_time_pitch.h',
]

const signalsmithVendorFiles = [
  'signalsmith-stretch.h',
  'signalsmith-linear/fft.h',
  'signalsmith-linear/linear.h',
  'signalsmith-linear/stft.h',
  'VENDORED.txt',
  'LICENSE-stretch.txt',
  'LICENSE-linear.txt',
]

const nativePlaybackSessionSupportFiles = [
  'playback/native_playback_callback.h',
  'playback/output_callback_diagnostics.h',
]

const zcoreDeviceCallbackFiles = [
  'src/audio/audio_input_convert.cpp',
  'src/audio/audio_input_timestamp.cpp',
  'src/audio/audio_input_transport_callback.cpp',
  'src/device/audio_input_callback.cpp',
  'src/device/audio_input_callback_gate.cpp',
  'src/device/audio_host_callback.cpp',
  'src/device/audio_host_fifo_hot.cpp',
  'include/zcore/audio/audio_input_convert.h',
  'include/zcore/audio/audio_input_producer.h',
  'include/zcore/audio/audio_input_timestamp.h',
  'include/zcore/device/audio_input_callback_gate.h',
  'include/zcore/device/audio_host_callback.h',
  'include/zcore/device/audio_host_render.h',
  'src/audio/audio_input_transport_internal.h',
  'src/device/audio_input_callback.h',
]

const iosAudioHostCallbackFiles = [
  'platform/ios/audio_host_ios_callback.cpp',
  'platform/ios/audio_host_ios_callback.h',
  'platform/ios/audio_host_ios_session_signals.h',
]

// Required quoted/transitive headers which are not currently target_sources
// members in CMake. They remain explicit packaging inputs and are forbidden
// from growing without review.
const zcoreDeviceCallbackSupportFiles = [
  'include/zcore/audio/capture_block.h',
  'src/device/audio_host_fifo.h',
]

module.exports = {
  iosAudioHostCallbackFiles,
  nativePlaybackCallbackFiles,
  nativePlaybackMonitorFiles,
  nativePlaybackSessionFiles,
  nativePlaybackSessionSupportFiles,
  signalsmithTimePitchFiles,
  signalsmithVendorFiles,
  zcoreDeviceCallbackFiles,
  zcoreDeviceCallbackSupportFiles,
  zdspHostAdapterFiles,
  zdspRuntimeFiles,
  zdspSupportZcoreFiles,
}
