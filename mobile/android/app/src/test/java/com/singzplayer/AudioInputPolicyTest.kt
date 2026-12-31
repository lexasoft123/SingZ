package com.singzplayer

import com.singzplayer.audio.AudioInputOwnership
import com.singzplayer.audio.AudioInputPolicy
import com.singzplayer.audio.AudioInputStopController
import com.singzplayer.audio.AudioRoutePolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioInputPolicyTest {
  @Test
  fun `USB multichannel inventory keeps every advertised lane`() {
    assertEquals(
      16,
      AudioInputPolicy.channelCount(
        intArrayOf(1, 2, 8, 16),
        intArrayOf(),
        intArrayOf()
      )
    )
    assertEquals("android:41", AudioInputPolicy.portableUid(41))
  }

  /* Which endpoint a song plays out of.
   *
   * These are the three routes a real handset published — measured, not
   * invented: a TELEPHONY endpoint at 16 kHz, the earpiece, and the speaker.
   * Nothing marked a default, so the app took the first by UID STRING, and
   * "android:10" sorts before "android:3": six lanes were prepared at 16 kHz
   * for the telephony path and Oboe refused to open it. */
  @Test
  fun `a song plays out of the speaker, never the earpiece or the telephony path`() {
    val uids = arrayOf("android:10", "android:2", "android:3")
    val telephonyEarpieceSpeaker = intArrayOf(18, 1, 2)
    val allSinks = booleanArrayOf(true, true, true)
    assertEquals(
      "android:3",
      AudioInputPolicy.mediaOutputUid(uids, telephonyEarpieceSpeaker, allSinks)
    )

    // Headphones outrank the speaker; a voice-call SCO profile outranks nothing.
    assertEquals(
      "android:9",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:2", "android:9", "android:7"),
        intArrayOf(2, 4, 7), // speaker, wired headphones, Bluetooth SCO
        booleanArrayOf(true, true, true)
      )
    )
    // A2DP is the Bluetooth profile music goes through, and beats the speaker.
    assertEquals(
      "android:8",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:2", "android:8"),
        intArrayOf(2, 8),
        booleanArrayOf(true, true)
      )
    )

    // A microphone is not an output however high its type would rank.
    assertEquals(
      "",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:15"),
        intArrayOf(15),
        booleanArrayOf(false)
      )
    )
    // A car's head unit publishes EVERY output context as TYPE_BUS, call
    // buses included, and the platform declines to say what an IP or BUS sink
    // is on the other end of. Ranking either playable would let the device id
    // pick a call bus — the class this function exists to keep out — so both
    // score zero and no default is published at all.
    assertEquals(
      "",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:20", "android:21"),
        intArrayOf(20, 21),
        booleanArrayOf(true, true)
      )
    )
    // A speaker still wins over them rather than being crowded out.
    assertEquals(
      "android:5",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:21", "android:5"),
        intArrayOf(21, 2),
        booleanArrayOf(true, true)
      )
    )
    // Nothing worth listening through: say so, rather than name a route the
    // caller would then prepare a whole graph against. Native playback
    // declines on such a device; it does not fall back to the first output.
    assertEquals(
      "",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:1", "android:18"),
        intArrayOf(1, 18),
        booleanArrayOf(true, true)
      )
    )
    assertEquals("", AudioInputPolicy.mediaOutputUid(arrayOf(), intArrayOf(), booleanArrayOf()))

    // SPEAKER_SAFE is the same speaker with a volume ceiling, so it must lose
    // to its twin from EITHER side of the device-id order. Ranking them equal
    // would hand the choice back to the id, which is the whole accident this
    // function exists to end.
    assertEquals(
      "android:2",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:2", "android:24"),
        intArrayOf(2, 24),
        booleanArrayOf(true, true)
      )
    )
    assertEquals(
      "android:9",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:4", "android:9"), // SPEAKER_SAFE numbered lower
        intArrayOf(24, 2),
        booleanArrayOf(true, true)
      )
    )
    // Genuine ties still keep the caller's order (by device id), so a phone
    // with two equal endpoints does not flip between them between refreshes.
    assertEquals(
      "android:3",
      AudioInputPolicy.mediaOutputUid(
        arrayOf("android:3", "android:9"),
        intArrayOf(4, 3), // wired headphones and wired headset both rank 60
        booleanArrayOf(true, true)
      )
    )
  }

  @Test
  fun `empty or corrupt vendor metadata never invents hidden channels`() {
    assertEquals(1, AudioInputPolicy.channelCount(intArrayOf(), intArrayOf(), intArrayOf()))
    assertEquals(
      2,
      AudioInputPolicy.channelCount(
        intArrayOf(-4, 999),
        intArrayOf(0b11),
        intArrayOf()
      )
    )
  }

  @Test
  fun `sample-rate policy prefers the native low-latency family`() {
    assertEquals(48_000.0, AudioInputPolicy.sampleRate(intArrayOf(44_100, 48_000)), 0.0)
    assertEquals(96_000.0, AudioInputPolicy.sampleRate(intArrayOf(44_100, 96_000)), 0.0)
    assertEquals(48_000.0, AudioInputPolicy.sampleRate(intArrayOf()), 0.0)
  }

  @Test
  fun `host inventory preserves every advertised rate and unknown`() {
    assertTrue(AudioInputPolicy.hostSampleRates(intArrayOf()).isEmpty())
    assertEquals(
      listOf(44_100, 48_000, 96_000),
      AudioInputPolicy.hostSampleRates(
        intArrayOf(96_000, -1, 48_000, 44_100, 48_000)
      ).toList()
    )
  }

  @Test
  fun `dormant host publish failure cannot break capture registry`() {
    var capture = 0
    var host = 0
    AudioInputPolicy.publishCaptureThenBestEffortHost(
      publishCapture = { capture++ },
      publishHost = { host++; error("host JNI failed") }
    )
    assertEquals(1, capture)
    assertEquals(1, host)
  }

  @Test(expected = IllegalStateException::class)
  fun `capture publish failure does not proceed to dormant host`() {
    var host = 0
    try {
      AudioInputPolicy.publishCaptureThenBestEffortHost(
        publishCapture = { error("capture failed") },
        publishHost = { host++ }
      )
    } finally {
      assertEquals(0, host)
    }
  }

  @Test
  fun `Bluetooth inputs are honest high-latency routes`() {
    assertTrue(AudioInputPolicy.highLatency(7)) // TYPE_BLUETOOTH_SCO
    assertTrue(AudioInputPolicy.highLatency(26)) // TYPE_BLE_HEADSET
    assertTrue(AudioInputPolicy.highLatency(23)) // TYPE_HEARING_AID
    assertTrue(AudioInputPolicy.highLatency(21)) // TYPE_BUS / automotive
    assertFalse(AudioInputPolicy.highLatency(11)) // TYPE_USB_DEVICE
  }

  @Test
  fun `dormant host inventory classifies delayed sinks conservatively`() {
    assertEquals("bluetooth", AudioInputPolicy.hostTransport(8))
    assertEquals("bluetooth-low-energy", AudioInputPolicy.hostTransport(23))
    assertEquals("bluetooth-low-energy", AudioInputPolicy.hostTransport(26))
    assertEquals("vehicle", AudioInputPolicy.hostTransport(21))
    assertEquals("usb", AudioInputPolicy.hostTransport(11))
    assertEquals("hdmi", AudioInputPolicy.hostTransport(29))
    assertEquals("unknown", AudioInputPolicy.hostTransport(0))
    assertEquals("low-latency", AudioInputPolicy.hostMonitoringSuitability(2))
    assertEquals("low-latency", AudioInputPolicy.hostMonitoringSuitability(3))
    assertEquals("low-latency", AudioInputPolicy.hostMonitoringSuitability(11))
    assertEquals("high-latency", AudioInputPolicy.hostMonitoringSuitability(8))
    assertEquals("high-latency", AudioInputPolicy.hostMonitoringSuitability(21))
    assertEquals("unknown", AudioInputPolicy.hostMonitoringSuitability(29))
    assertEquals("unknown", AudioInputPolicy.hostMonitoringSuitability(0))
  }

  @Test
  fun `app fallback prefers wired inputs without claiming an OS default`() {
    assertTrue(AudioInputPolicy.inputPreference(11) > AudioInputPolicy.inputPreference(3))
    assertTrue(AudioInputPolicy.inputPreference(3) > AudioInputPolicy.inputPreference(15))
  }

  @Test
  fun `bluetooth never outranks the built-in microphone`() {
    // The module establishes no SCO/communication route, so a Bluetooth
    // capture endpoint carries nothing. Connected earbuds must not take the
    // capture away from the microphone that is always live.
    for (bluetooth in intArrayOf(7, 8, 23, 26, 27, 30))
      assertTrue(AudioInputPolicy.inputPreference(15) > AudioInputPolicy.inputPreference(bluetooth))
  }

  @Test
  fun `teardown releases only the current owner and generation`() {
    val ownership = AudioInputOwnership(AudioInputOwnership.Gate())
    val first = ownership.acquire("training", 41)!!
    assertNull(ownership.acquire("settings", 41))
    assertNull(ownership.release("training", first.generation + 1))
    assertEquals(first, ownership.releaseAfterTeardown(first) { true })
    val second = ownership.acquire("settings", 8)!!
    assertTrue(second.generation > first.generation)
    assertNull(ownership.release("training", first.generation))
    assertNull(ownership.releaseAfterTeardown(first) { error("stale teardown stopped a new owner") })
    assertEquals(second, ownership.release("settings", second.generation))
  }

  @Test
  fun `start racing invalidation cannot commit or reacquire`() {
    val ownership = AudioInputOwnership(AudioInputOwnership.Gate())
    val starting = ownership.acquire("training", 41)!!
    assertEquals(starting, ownership.invalidate())
    assertFalse(ownership.isCurrent(starting))
    assertNull(ownership.acquire("late", 41))
  }

  @Test
  fun `callback after shutdown is rejected deterministically`() {
    val ownership = AudioInputOwnership(AudioInputOwnership.Gate())
    val held = ownership.acquire("training", 41)!!
    assertTrue(ownership.isCurrent(held))
    ownership.invalidate()
    assertFalse(ownership.isCurrent(held))
    assertTrue(ownership.isInvalidated())
  }

  @Test
  fun `production stop seam retains token until native confirms and supports retry`() {
    val ownership = AudioInputOwnership(AudioInputOwnership.Gate())
    val held = ownership.acquire("training", 41)!!
    var attempts = 0
    val controller = AudioInputStopController(ownership) {
      ++attempts > 1
    }

    assertNull(controller.stop(held.owner, held.generation))
    assertEquals(held, ownership.current())
    assertNull(ownership.acquire("late", 41))

    assertEquals(held, controller.stop(held.owner, held.generation))
    assertNull(ownership.current())
    assertEquals(2, attempts)
  }

  @Test
  fun `production stop seam retains token when native throws`() {
    val ownership = AudioInputOwnership(AudioInputOwnership.Gate())
    val held = ownership.acquire("training", 41)!!
    val controller = AudioInputStopController(ownership) {
      throw IllegalStateException("native stop failed")
    }

    try {
      controller.stop(held.owner, held.generation)
    } catch (_: IllegalStateException) {}
    assertEquals(held, ownership.current())
  }

  @Test
  fun `playing output route classifications cover delayed Android transports`() {
    assertEquals("BluetoothA2DPOutput", AudioRoutePolicy.classify(8).portType)
    assertEquals("BluetoothHFP", AudioRoutePolicy.classify(7).portType)
    assertEquals("BluetoothLE", AudioRoutePolicy.classify(26).portType)
    assertEquals("HearingAid", AudioRoutePolicy.classify(23).portType)
    assertEquals("CarAudio", AudioRoutePolicy.classify(21).portType)
    assertEquals("USB Audio", AudioRoutePolicy.classify(11).portType)
    assertEquals("USB Audio", AudioRoutePolicy.classify(12).portType)
    assertEquals("UnknownOutput", AudioRoutePolicy.classify(0).portType)
  }

  @Test
  fun `input transports distinguish USB BLE hearing aid and automotive routes`() {
    assertEquals("usb", AudioInputPolicy.transport(12))
    assertEquals("hearing-aid", AudioInputPolicy.transport(23))
    assertEquals("bluetooth-le", AudioInputPolicy.transport(26))
    assertEquals("bluetooth-le", AudioInputPolicy.transport(27))
    assertEquals("bluetooth-le", AudioInputPolicy.transport(30))
    assertEquals("automotive", AudioInputPolicy.transport(21))
    assertTrue(AudioInputPolicy.warning(21)!!.startsWith("Automotive"))
    assertTrue(AudioInputPolicy.warning(23)!!.startsWith("Hearing-aid"))
  }

  @Test
  fun `actual routed device type is authoritative and null stays unknown`() {
    assertEquals("USB Audio", AudioRoutePolicy.classifyRouted(12).portType)
    assertEquals("UnknownOutput", AudioRoutePolicy.classifyRouted(null).portType)
  }

  @Test
  fun `measured presentation queue is not added to the property buffer twice`() {
    val measured = AudioRoutePolicy.latency(0.137, 256.0 / 48_000.0)
    assertEquals(0.137, measured.outputLatency, 0.0)
    assertEquals(0.0, measured.ioBufferDuration, 0.0)

    val fallback = AudioRoutePolicy.latency(0.0, 256.0 / 48_000.0)
    assertEquals(0.0, fallback.outputLatency, 0.0)
    assertEquals(256.0 / 48_000.0, fallback.ioBufferDuration, 0.0)
  }
}
