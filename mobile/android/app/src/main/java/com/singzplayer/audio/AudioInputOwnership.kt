package com.singzplayer.audio

/** Process-wide capture lease with per-module lifecycle and stale-event guards. */
class AudioInputOwnership internal constructor(private val gate: Gate) {
  constructor() : this(processGate)

  data class Active(val owner: String, val generation: Long, val deviceId: Int)

  /** The Training and VoiceMonitor modules have independent executors. The
   * process gate arbitrates their acquire operations and assigns tokens. */
  internal class Gate {
    private var held: Active? = null
    private var nextGeneration = 1L

    @Synchronized
    fun acquire(owner: String, deviceId: Int): Active? {
      if (held != null) return null
      return Active(owner, nextGeneration++, deviceId).also { held = it }
    }

    @Synchronized
    fun release(lease: Active) {
      if (held === lease) held = null
    }
  }

  private var active: Active? = null
  private var invalidated = false
  private var tearingDown = false

  @Synchronized
  fun acquire(owner: String, deviceId: Int): Active? {
    if (invalidated || owner.isBlank() || active != null) return null
    return gate.acquire(owner, deviceId).also { active = it }
  }

  internal fun acquireMonitor(deviceId: Int): Active? = acquire(MONITOR, deviceId)

  @Synchronized
  fun release(owner: String, generation: Long): Active? {
    val held = active ?: return null
    if (held.owner != owner || held.generation != generation) return null
    return clear()
  }

  /** Called on the owner's serialized control executor. Keep the process
   * token through native stop and release it even when forced stop fails. */
  internal fun releaseAfterTeardown(lease: Active, stopNative: () -> Boolean): Active? {
    synchronized(this) {
      if (active !== lease || tearingDown) return null
      tearingDown = true
    }
    try {
      stopNative()
    } finally {
      release(lease.owner, lease.generation)
    }
    return lease
  }

  @Synchronized
  fun clear(): Active? {
    val lease = active ?: return null
    active = null
    tearingDown = false
    gate.release(lease)
    return lease
  }

  @Synchronized
  fun current(): Active? = active

  @Synchronized
  fun isCurrent(candidate: Active): Boolean = !invalidated && !tearingDown && active == candidate

  /** Reject new work and callbacks immediately, retaining any capture until
   * the executor's stop barrier runs. */
  @Synchronized
  fun invalidate(): Active? {
    if (invalidated) return null
    invalidated = true
    return active
  }

  @Synchronized
  fun isInvalidated(): Boolean = invalidated

  companion object {
    internal const val MONITOR = "monitor"
    private val processGate = Gate()
  }
}
