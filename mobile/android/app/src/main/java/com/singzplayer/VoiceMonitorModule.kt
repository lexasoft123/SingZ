package com.singzplayer

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.Keep
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.common.LifecycleState
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.singzplayer.audio.AudioInputOwnership
import com.singzplayer.audio.AudioInputPolicy
import com.singzplayer.audio.VoiceMonitorRoutePolicy
import com.singzplayer.playback.NativePlaybackBridgeSchema
import com.singzplayer.split.SingzCore
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** The song's shared native output renders the monitor. This module owns only
 * route observations and exclusive access to a separate input stream. */
@Keep // The JNI entry points use this class's binary name.
class VoiceMonitorModule(private val ctx: ReactApplicationContext) :
  ReactContextBaseJavaModule(ctx), LifecycleEventListener {

  override fun getName() = "VoiceMonitor"

  private val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val ownership = AudioInputOwnership()
  private val control = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread(runnable, "singz-voice-monitor-control")
  }
  private val observerLock = Any()
  private var observersRegistered = false
  private var watching: ScheduledFuture<*>? = null
  private var stopReason = ""
  @Volatile private var invalidated = false
  @Volatile private var foreground = false
  @Volatile private var active: Active? = null

  private data class Route(
    val outputId: Int,
    val routeGeneration: Long,
    val inputId: Int,
    val port: VoiceMonitorRoutePolicy.PhoneMonitorPort
  ) {
    val refusal get() = port.refusal(inputId > 0)
    val inputUid get() = if (inputId > 0) AudioInputPolicy.portableUid(inputId) else ""
  }

  private class Active(
    val generation: Long,
    val route: Route,
    val lease: AudioInputOwnership.Active
  ) {
    val interrupted = AtomicReference<String?>(null)
  }

  private val deviceCallback = object : AudioDeviceCallback() {
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
      val attempt = active ?: return
      if (removed.any { it.id == attempt.route.outputId || it.id == attempt.route.inputId })
        interrupt(attempt, "device-lost")
    }
  }

  private val headsetReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action == AudioManager.ACTION_HEADSET_PLUG && !isInitialStickyBroadcast)
        active?.let { interrupt(it, "device-lost") }
    }
  }

  private fun ensureObservers(): Boolean = synchronized(observerLock) {
    if (invalidated) return@synchronized false
    if (observersRegistered) return@synchronized true
    try {
      ctx.addLifecycleEventListener(this)
      foreground = ctx.lifecycleState == LifecycleState.RESUMED
      audioManager.registerAudioDeviceCallback(deviceCallback, Handler(Looper.getMainLooper()))
      // ACTION_HEADSET_PLUG is a protected, dynamically delivered system broadcast.
      ContextCompat.registerReceiver(
        ctx, headsetReceiver, IntentFilter(AudioManager.ACTION_HEADSET_PLUG),
        ContextCompat.RECEIVER_EXPORTED
      )
      observersRegistered = true
      true
    } catch (failure: Exception) {
      unregisterObservers()
      throw failure
    }
  }

  private fun unregisterObservers() {
    ctx.removeLifecycleEventListener(this)
    runCatching { audioManager.unregisterAudioDeviceCallback(deviceCallback) }
    runCatching { ctx.unregisterReceiver(headsetReceiver) }
    observersRegistered = false
  }

  override fun onHostResume() {
    synchronized(observerLock) { foreground = true }
  }

  override fun onHostPause() {
    synchronized(observerLock) { foreground = false }
    active?.let { interrupt(it, "background") }
  }

  override fun onHostDestroy() = onHostPause()

  override fun invalidate() {
    synchronized(observerLock) {
      invalidated = true
      if (observersRegistered) unregisterObservers()
    }
    post { active?.let { finish(it, "", emit = false) } }
    control.shutdown()
    super.invalidate()
  }

  @ReactMethod
  fun routeFacts(promise: Promise) = request(promise) {
    check(ensureObservers())
    val route = readRoute()
    val refusal = if (route.outputId <= 0) {
      val sinkTypes = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        .filter { it.isSink }.map { it.type }
      VoiceMonitorRoutePolicy.idleRefusal(sinkTypes, route.inputId > 0)
    } else {
      route.refusal
    }
    Arguments.createMap().apply {
      putString("output", route.port.output)
      putString("inputUid", route.inputUid)
      putString("refusal", refusal)
    }
  }

  @Suppress("UNUSED_PARAMETER")
  @ReactMethod
  fun setMonitorLease(held: Boolean, promise: Promise) {
    promise.resolve(null)
  }

  @ReactMethod
  fun begin(gainDb: Double, generation: Double, promise: Promise) = request(promise) {
    val token = generationToken(generation)
    if (token == null || !gainDb.isFinite()) return@request beginResult(false, "error")
    if (!ensureObservers() || !foreground || invalidated) return@request beginResult(false, "background")
    if (active != null) return@request beginResult(false, "busy")
    val route = readRoute()
    if (route.refusal.isNotEmpty()) return@request beginResult(false, route.refusal)
    if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
      return@request beginResult(false, "permission")

    val lease = ownership.acquireMonitor(route.inputId)
      ?: return@request beginResult(false, "busy")
    val attempt = Active(token, route, lease)
    active = attempt
    var started = false
    try {
      val gain = gainDb.coerceIn(-36.0, 24.0).toFloat()
      val result = nativeBegin(gain, token, route.outputId, route.routeGeneration, route.inputId,
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
      if (result < 0) return@request beginResult(false, NativeReason.label(-result))
      started = true
      val reason = attempt.interrupted.get()
        ?: if (!foreground || invalidated) "background"
        else if (readRoute() != route) "device-lost"
        else ""
      if (reason.isNotEmpty()) return@request beginResult(false, reason)
      watching = control.scheduleWithFixedDelay({
        try {
          readStatus()
        } catch (_: Exception) {
          finish(attempt, "error")
        }
      }, 50, 50, TimeUnit.MILLISECONDS)
      stopReason = ""
      beginResult(true, "", result)
    } finally {
      if (watching == null) {
        try {
          if (started) nativeEnd(token, false)
        } finally {
          active = null
          ownership.release(lease.owner, lease.generation)
        }
      }
    }
  }

  @ReactMethod
  fun setGain(gainDb: Double, promise: Promise) = request(promise) {
    active != null && gainDb.isFinite() && nativeSetGain(gainDb.coerceIn(-36.0, 24.0).toFloat())
  }

  @ReactMethod
  fun status(promise: Promise) = request(promise) { readStatus().toMap() }

  @ReactMethod
  fun end(generation: Double, promise: Promise) = request(promise) {
    val token = generationToken(generation)
    val attempt = active
    val ok = token != null && (attempt == null ||
      (token == attempt.generation && finish(attempt, "", fade = true)))
    Arguments.createMap().apply { putBoolean("ok", ok) }
  }

  // Required by NativeEventEmitter.
  @ReactMethod fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {}
  @ReactMethod fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Double) {}

  private fun readRoute(): Route {
    val output = if (SingzCore.isLoaded()) nativeOutput() else longArrayOf(0, 0)
    val outputId = output[0].toInt()
    val sink = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
      .firstOrNull { it.id == outputId && it.isSink }
    val input = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS).asSequence()
      .filter { it.id > 0 && it.isSource && AudioInputPolicy.inputPreference(it.type) > 1 }
      .sortedWith(
        compareByDescending<AudioDeviceInfo> {
          sink != null && (it.id == sink.id ||
            (it.type == sink.type && sink.address.isNotBlank() && it.address == sink.address))
        }.thenByDescending { AudioInputPolicy.inputPreference(it.type) }.thenBy { it.id }
      ).firstOrNull()
    return Route(outputId, output[1], input?.id ?: 0, VoiceMonitorRoutePolicy.port(sink?.type))
  }

  private data class Status(
    val running: Boolean = false,
    val reason: String = "",
    val queueMs: Double = 0.0,
    val peak: Double = 0.0,
    val missingFrames: Double = 0.0,
    val droppedBlocks: Double = 0.0
  ) {
    fun toMap() = Arguments.createMap().apply {
      putBoolean("running", running)
      putString("reason", reason)
      putDouble("queueMs", queueMs)
      putDouble("peak", peak)
      putDouble("missingFrames", missingFrames)
      putDouble("droppedBlocks", droppedBlocks)
    }
  }

  // The periodic watcher and status() use the same path. Only the explicit
  // JS status request needs a bridge map.
  private fun readStatus(): Status {
    val attempt = active ?: return Status(reason = stopReason)
    val cancellation = attempt.interrupted.get()
    if (cancellation != null) {
      finish(attempt, cancellation)
      return Status(reason = stopReason)
    }
    val values = nativeStatus()
    if (values[0] == 0.0) return Status(true, "", values[1], values[2], values[3], values[4])
    finish(attempt, NativeReason.label(values[0]).ifEmpty { "error" })
    return Status(reason = stopReason)
  }

  private fun interrupt(attempt: Active, reason: String) {
    if (attempt.interrupted.compareAndSet(null, reason))
      post { if (active === attempt) finish(attempt, reason) }
  }

  private fun finish(attempt: Active, reason: String, fade: Boolean = false, emit: Boolean = true): Boolean {
    if (!nativeEnd(attempt.generation, fade)) return false
    watching?.cancel(false)
    watching = null
    active = null
    ownership.release(attempt.lease.owner, attempt.lease.generation)
    stopReason = reason
    if (emit && !invalidated && ctx.hasActiveReactInstance()) {
      val event = Arguments.createMap().apply {
        putBoolean("running", false)
        putString("reason", reason)
      }
      ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit("voiceMonitorState", event)
    }
    return true
  }

  private fun beginResult(ok: Boolean, reason: String, queueMs: Double = 0.0) =
    Arguments.createMap().apply {
      putBoolean("ok", ok)
      putString("reason", reason)
      putDouble("queueMs", queueMs)
    }

  private fun generationToken(value: Double): Long? = try {
    NativePlaybackBridgeSchema.generation(value)
  } catch (_: IllegalArgumentException) {
    null
  }

  private fun request(promise: Promise, work: () -> Any) {
    if (!post {
      try {
        promise.resolve(work())
      } catch (failure: Exception) {
        promise.reject("E_VOICE_MONITOR", "The native voice monitor request failed", failure)
      }
    }) promise.reject("E_VOICE_MONITOR", "The voice monitor is shutting down")
  }

  private fun post(work: () -> Unit): Boolean = try {
    control.execute(work)
    true
  } catch (_: RejectedExecutionException) {
    false
  }

  internal object NativeReason {
    fun label(value: Double): String = when (value) {
      1.0 -> ""
      2.0 -> "busy"
      4.0 -> "device-lost"
      5.0 -> "route-latency"
      6.0 -> "no-input"
      7.0 -> "route-bluetooth"
      8.0 -> "route-wireless"
      9.0 -> "permission"
      10.0 -> "route-unknown"
      else -> "error"
    }
  }

  private external fun nativeOutput(): LongArray
  private external fun nativeBegin(
    gainDb: Float, generation: Long, outputId: Int, routeGeneration: Long, inputId: Int,
    voicePerformanceSupported: Boolean
  ): Double
  private external fun nativeSetGain(gainDb: Float): Boolean
  private external fun nativeStatus(): DoubleArray
  private external fun nativeEnd(generation: Long, fade: Boolean): Boolean
  // JVM and host verification pin the JNI probe. A device test can sample it
  // without activating the monitor or changing the playback open request.
  @Suppress("unused")
  internal fun constructionCountsForTest(): LongArray = nativeConstructionCountsForTest()
  private external fun nativeConstructionCountsForTest(): LongArray
}
