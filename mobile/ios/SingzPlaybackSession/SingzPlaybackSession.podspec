Pod::Spec.new do |s|
  s.name         = 'SingzPlaybackSession'
  s.version      = '0.1.0'
  s.summary      = 'SingZ dormant native WAV/FLAC playback composition'
  s.homepage     = 'https://github.com/lexasoft123/SingZ'
  s.license      = { :type => 'MIT' }
  s.author       = 'SingZ'
  s.platforms    = { :ios => '15.1' }
  s.source       = { :path => '.' }

  # Generated playback session and monitor sources, with routing supplied by
  # SingzCore and the playback callback definition supplied by SingzDspRuntime.
  s.source_files = 'native/playback/*.{h,cpp}'
  s.public_header_files = 'native/playback/native_playback_session.h',
                          'native/playback/native_playback_graph_document.h',
                          'native/playback/playback_cue_plan.h',
                          'native/playback/shared_audio_service.h',
                          'native/playback/output_callback_diagnostics.h',
                          'native/playback/training_pcm_mixer.h',
                          'native/playback/preview_click_mixer.h',
                          'native/playback/phone_monitor_policy.h',
                          'native/playback/voice_monitor_client.h',
                          'native/playback/voice_monitor_source.h'
  s.header_mappings_dir = 'native/playback'
  s.preserve_paths = 'signalsmith/**/*'
  s.resource_bundles = {
    'SingzSignalsmithNotices' => 'compliance/*'
  }
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++20',
    'HEADER_SEARCH_PATHS' => '"$(PODS_TARGET_SRCROOT)/native/playback" "$(PODS_TARGET_SRCROOT)/signalsmith" "$(PODS_ROOT)/../SingzCore/core/include" "$(PODS_ROOT)/../SingzDspRuntime/zdsp/include" "$(PODS_ROOT)/../SingzDspRuntime/zcore/include"'
  }
  s.dependency 'SingzCore'
  s.dependency 'SingzDspRuntime'
end
