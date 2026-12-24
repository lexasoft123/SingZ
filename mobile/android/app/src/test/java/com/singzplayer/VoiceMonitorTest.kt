package com.singzplayer

import com.singzplayer.audio.AudioInputOwnership
import com.singzplayer.audio.VoiceMonitorRoutePolicy
import com.singzplayer.audio.VoiceMonitorRoutePolicy.PhoneMonitorPort
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceMonitorTest {
  @Test
  fun `idle refusal prefers any monitor-capable sink over Bluetooth or speaker`() {
    val cases = listOf(
      Triple(listOf(2), true, "route-speaker"),
      Triple(listOf(2, 8), true, "route-bluetooth"),
      Triple(listOf(2, 4), true, ""),
      Triple(listOf(2, 4, 8), true, ""),
      Triple(listOf(4), false, "no-input")
    )
    for ((types, hasInput, refusal) in cases) {
      assertEquals("sinks $types, input $hasInput", refusal, VoiceMonitorRoutePolicy.idleRefusal(types, hasInput))
    }
  }

  @Test
  fun `begin checks the opened route independently of idle availability`() {
    val android = source("mobile/android/app/src/main/java/com/singzplayer/VoiceMonitorModule.kt")
    val begin = android.between("fun begin(", "fun setGain(")
    assertTrue(begin.contains("val route = readRoute()"))
    assertFalse(begin.contains("idleRefusal"))
  }

  @Test
  fun `monitor observers are activated once by a route query or begin`() {
    val android = source("mobile/android/app/src/main/java/com/singzplayer/VoiceMonitorModule.kt")
    assertFalse(android.contains("override fun initialize()"))
    assertEquals(3, Regex("""\bensureObservers\(\)""").findAll(android).count())
    assertTrue(android.between("fun routeFacts(", "fun setMonitorLease(").contains("ensureObservers()"))
    assertTrue(android.between("fun begin(", "fun setGain(").contains("ensureObservers()"))
    val registration = android.between("private fun ensureObservers(", "private fun unregisterObservers(")
    assertTrue(registration.contains("if (observersRegistered) return@synchronized true"))
    assertTrue(registration.contains("if (invalidated) return@synchronized false"))
    assertTrue(registration.contains("addLifecycleEventListener("))
    assertTrue(registration.contains("registerAudioDeviceCallback("))
    assertTrue(registration.contains("ContextCompat.registerReceiver("))
    assertTrue(android.between("override fun invalidate(", "fun routeFacts(")
      .contains("if (observersRegistered) unregisterObservers()"))
  }

  @Test
  fun `invalidate attempts native Training stop even when it has no lease to release`() {
    val input = source("mobile/android/app/src/main/java/com/singzplayer/AudioInputModule.kt")
    val invalidate = input.between("override fun invalidate(", "fun listInputs(")
    assertTrue(invalidate.contains("held?.let { ownership.releaseAfterTeardown(it) { bestEffortStopNative() } }"))
    assertTrue(invalidate.contains("if (released == null) bestEffortStopNative()"))
  }

  @Test
  fun `native route and permission refusals keep the bridge reason labels`() {
    val reason = VoiceMonitorModule.NativeReason
    assertEquals("route-bluetooth", reason.label(7.0))
    assertEquals("route-wireless", reason.label(8.0))
    assertEquals("permission", reason.label(9.0))
    assertEquals("route-unknown", reason.label(10.0))
  }

  @Test
  fun `all routed Android types map to the phone policy with and without a mic`() {
    // Numbers independently pin the Android SDK's inlined constants.
    val cases = listOf(
      Triple(1, PhoneMonitorPort.BuiltInReceiver, "route-speaker"),
      Triple(2, PhoneMonitorPort.BuiltInSpeaker, "route-speaker"),
      Triple(24, PhoneMonitorPort.BuiltInSpeaker, "route-speaker"),
      Triple(3, PhoneMonitorPort.WiredHeadset, ""),
      Triple(4, PhoneMonitorPort.WiredHeadphones, ""),
      Triple(5, PhoneMonitorPort.LineOut, ""),
      Triple(6, PhoneMonitorPort.LineOut, ""),
      Triple(7, PhoneMonitorPort.BluetoothHfp, "route-bluetooth"),
      Triple(8, PhoneMonitorPort.BluetoothA2dp, "route-bluetooth"),
      Triple(9, PhoneMonitorPort.Hdmi, "route-unknown"),
      Triple(10, PhoneMonitorPort.Hdmi, "route-unknown"),
      Triple(29, PhoneMonitorPort.Hdmi, "route-unknown"),
      Triple(11, PhoneMonitorPort.Usb, ""),
      Triple(12, PhoneMonitorPort.Usb, ""),
      Triple(22, PhoneMonitorPort.Usb, ""),
      Triple(21, PhoneMonitorPort.Car, "route-car"),
      Triple(23, PhoneMonitorPort.BluetoothLe, "route-bluetooth"),
      Triple(26, PhoneMonitorPort.BluetoothLe, "route-bluetooth"),
      Triple(27, PhoneMonitorPort.BluetoothLe, "route-bluetooth"),
      Triple(30, PhoneMonitorPort.BluetoothLe, "route-bluetooth"),
      Triple(999, PhoneMonitorPort.Unknown, "route-unknown"),
      Triple(null, PhoneMonitorPort.Unknown, "route-unknown")
    )
    for ((type, expectedPort, refusal) in cases) {
      val port = VoiceMonitorRoutePolicy.port(type)
      assertEquals("type $type", expectedPort, port)
      assertEquals("type $type with mic", refusal, port.refusal(hasInput = true))
      assertEquals("type $type without mic", refusal.ifEmpty { "no-input" }, port.refusal(hasInput = false))
    }
  }

  @Test
  fun `production monitor and Training owners exclude each other until release`() {
    // Separate module instances use the default process gate.
    val input = AudioInputOwnership()
    val monitor = AudioInputOwnership()
    try {
      val monitorLease = monitor.acquireMonitor(41)
      assertNotNull(monitorLease)
      assertEquals("monitor", monitorLease!!.owner)
      assertNull(input.acquire("training", 41))
      assertNull(input.acquire("training", 42))
      assertEquals(monitorLease, monitor.release(monitorLease.owner, monitorLease.generation))
      val trainingLease = input.acquire("training", 42)!!
      assertNull(monitor.acquireMonitor(41))
      assertNull(input.release(trainingLease.owner, trainingLease.generation + 1))
      assertNull(monitor.acquireMonitor(41))
      assertEquals(trainingLease, input.release(trainingLease.owner, trainingLease.generation))
      assertNotNull(monitor.acquireMonitor(41))
    } finally {
      input.clear()
      monitor.clear()
    }
  }

  @Test
  fun `monitor begin is busy until Training native teardown completes`() {
    // Unplug and runtime-error teardown take the same stop path without
    // invalidating the module. Invalidation first closes its lifecycle gate.
    for (invalidate in listOf(false, true)) {
      val gate = AudioInputOwnership.Gate()
      val training = AudioInputOwnership(gate)
      val monitor = AudioInputOwnership(gate)
      val lease = training.acquire("training", 41)!!
      val enteredStop = CountDownLatch(1)
      val completeStop = CountDownLatch(1)
      val executor = Executors.newSingleThreadExecutor()
      try {
        if (invalidate) {
          assertEquals(lease, training.invalidate())
          assertFalse(training.isCurrent(lease))
          assertNull("Monitor begin already returns busy before the stop barrier", monitor.acquireMonitor(42))
        }
        val stop = executor.submit<AudioInputOwnership.Active?> {
          training.releaseAfterTeardown(lease) {
            enteredStop.countDown()
            completeStop.await(5, TimeUnit.SECONDS)
          }
        }
        assertTrue(enteredStop.await(5, TimeUnit.SECONDS))
        assertFalse(training.isCurrent(lease))
        assertNull("Monitor begin returns busy while native stop is in flight", monitor.acquireMonitor(42))
        completeStop.countDown()
        assertEquals(lease, stop.get(5, TimeUnit.SECONDS))
        assertNotNull(monitor.acquireMonitor(42))
      } finally {
        completeStop.countDown()
        executor.shutdown()
        assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
      }
    }
  }

  @Test
  fun `an exceptional or unsuccessful Training teardown releases the monitor gate`() {
    val gate = AudioInputOwnership.Gate()
    val training = AudioInputOwnership(gate)
    val monitor = AudioInputOwnership(gate)
    val throwingLease = training.acquire("training", 41)!!
    assertThrows(IllegalStateException::class.java) {
      training.releaseAfterTeardown(throwingLease) { error("native stop failed") }
    }
    val succeedingLease = monitor.acquireMonitor(42)!!
    assertEquals(succeedingLease, monitor.release(succeedingLease.owner, succeedingLease.generation))

    val unsuccessfulLease = training.acquire("training", 41)!!
    assertEquals(unsuccessfulLease, training.releaseAfterTeardown(unsuccessfulLease) { false })
    assertNotNull(monitor.acquireMonitor(42))
  }

  @Test
  fun `Android exports the same VoiceMonitor promise methods and result keys as iOS`() {
    val android = source("mobile/android/app/src/main/java/com/singzplayer/VoiceMonitorModule.kt")
    val ios = source("mobile/ios/FolderAccess/VoiceMonitorBridge.mm")
    val kotlinMethods = Regex("""@ReactMethod\s+fun (\w+)\(([^)]*)\)""")
      .findAll(android)
      .filter { it.groupValues[1] !in setOf("addListener", "removeListeners") }
      .associate { match ->
        val types = match.groupValues[2].split(',').map { it.substringAfter(':').trim() }
        assertEquals("Promise", types.last())
        match.groupValues[1] to types.dropLast(1)
      }
    val objcMethods = Regex("""RCT_EXPORT_METHOD\((\w+):([\s\S]+?)\)\s*\{""")
      .findAll(ios).associate { match ->
        val signature = match.groupValues[2]
        assertTrue(signature.contains("(RCTPromiseResolveBlock)"))
        assertTrue(signature.contains("(RCTPromiseRejectBlock)"))
        val types = Regex("""\((NSNumber\*|BOOL)\)""").findAll(signature)
          .map { if (it.groupValues[1] == "BOOL") "Boolean" else "Double" }.toList()
        match.groupValues[1] to types
      }
    assertEquals(
      mapOf(
        "routeFacts" to emptyList(), "setMonitorLease" to listOf("Boolean"),
        "begin" to listOf("Double", "Double"), "setGain" to listOf("Double"),
        "status" to emptyList(), "end" to listOf("Double")
      ),
      kotlinMethods
    )
    assertEquals(objcMethods, kotlinMethods)
    assertTrue(Regex("""fun begin\(gainDb: Double, generation: Double,""").containsMatchIn(android))
    assertTrue(Regex("""RCT_EXPORT_METHOD\(begin:\(NSNumber\*\)gainDb\s+generation:""").containsMatchIn(ios))

    assertEquals(
      objcKeys(ios.between("RCT_EXPORT_METHOD(routeFacts:", "RCT_EXPORT_METHOD(setMonitorLease:")),
      kotlinKeys(android.between("fun routeFacts(", "fun setMonitorLease("))
    )
    assertEquals(
      objcKeys(ios.between("NSDictionary* beginResult", "NSDictionary* statusResult")),
      kotlinKeys(android.between("private fun beginResult", "private fun generationToken"))
    )
    assertEquals(
      objcKeys(ios.between("NSDictionary* statusResult", "template <typename Callable>")),
      kotlinKeys(android.between("private data class Status", "private fun readStatus"))
    )
    assertEquals(
      objcKeys(ios.substringAfter("RCT_EXPORT_METHOD(end:")),
      kotlinKeys(android.between("fun end(", "// Required by NativeEventEmitter."))
    )
    assertEquals(
      objcKeys(ios.between("- (void)publishRunning:", "- (void)finishMonitor:")),
      kotlinKeys(android.between("val event = Arguments.createMap()", ".emit(\"voiceMonitorState\", event)"))
    )
  }

  @Test
  fun `off entry points keep native monitor construction inside begin`() {
    val jni = source("mobile/native/bindings/android/voice_monitor_jni.cpp")
    val state = jni.between("// The JNI control lock", "jdoubleArray statusArray")
    // A native status probe must start with an empty process slot.
    assertTrue(state.contains("std::unique_ptr<MonitorSession> running;"))
    val output = jni.between("VoiceMonitorModule_nativeOutput", "VoiceMonitorModule_nativeBegin")
    assertTrue(output.contains("routedOutput(singz::sharedAudioService())"))
    assertTrue(!output.contains("->start(") && !output.contains("MonitorSession"))
    val status = jni.between("VoiceMonitorModule_nativeStatus", "VoiceMonitorModule_nativeEnd")
    assertTrue(status.contains("if (!running) return statusArray(env, NativeReason::Off);"))
    val probe = jni.substringAfter("VoiceMonitorModule_nativeConstructionCountsForTest")
    assertTrue(probe.contains("captureOwnersConstructed.load("))
    assertTrue(probe.contains("monitorClientsConstructed.load("))
  }

  private fun String.between(start: String, end: String): String {
    val first = indexOf(start)
    check(first >= 0) { "Missing start marker $start" }
    val last = indexOf(end, first + start.length)
    check(last >= 0) { "Missing end marker $end" }
    return substring(first, last)
  }

  private fun kotlinKeys(text: String): Set<String> =
    Regex("""put\w+\("(\w+)",\s*""").findAll(text).map { it.groupValues[1] }.toSet()

  private fun objcKeys(text: String): Set<String> =
    Regex("""@"(\w+)"\s*:""").findAll(text).map { it.groupValues[1] }.toSet()

  private fun source(path: String): String =
    generateSequence(File(System.getProperty("user.dir")).absoluteFile) { it.parentFile }
      .map { File(it, path) }.first { it.isFile }.readText()
}
