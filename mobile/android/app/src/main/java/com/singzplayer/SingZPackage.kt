package com.singzplayer

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class SingZPackage : ReactPackage {
  override fun createNativeModules(ctx: ReactApplicationContext): List<NativeModule> =
    listOf(
      FolderAccessModule(ctx),
      AudioRouteInfoModule(ctx),
      AudioInputModule(ctx),
      VoiceMonitorModule(ctx),
      NativeAudioRuntimeModule(ctx),
      NowPlayingModule(ctx),
      TorrentModule(ctx),
      SplitModule(ctx)
    )

  override fun createViewManagers(ctx: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
