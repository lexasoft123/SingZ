import { Platform } from 'react-native'
import {
  acquireIosVoiceMonitorSession,
  retryIosAudioInputSessionRelease,
  type AcquireIosVoiceMonitorOptions
} from '../ios-audio-input-session'
import { log } from '../log'
import type { PlaybackBackend } from './backend'
import {
  clampVoiceMonitorGainDb,
  voiceMonitorPreference,
  type VoiceMonitorPreference,
  type VoiceMonitorPreferenceStore
} from './preferences'
import { voiceMonitorShown } from './voice-monitor-availability'
import {
  createVoiceMonitorNative,
  createVoiceMonitorSystem,
  type MicPermission,
  type VoiceMonitorNative,
  type VoiceMonitorStateEvent,
  type VoiceMonitorStatus,
  type VoiceMonitorSystem
} from './voice-monitor-native'
import type { VoiceMonitorReason, VoiceMonitorUi, VoiceMonitorView } from './voice-monitor-view'

/**
 * The engagement rule of ADR 0020 decision 6, in one controller.
 *
 * Monitoring is engaged only while the switch is on, the song plays on the native
 * engine, the output route passes the phone gate, the microphone is allowed and
 * the Player is in the foreground. Engaging and releasing change the iOS session
 * and its lease, which the song's output host cannot survive, so both ALWAYS run
 * inside the backend's `reopenAroundSessionChange`: the song's generation is
 * released first and prepared again after, also when rate and device are the
 * same. Everything the controller does is serialized on one queue.
 *
 * The controller is written to the pinned `VoiceMonitor` module contract and is
 * the same on both iOS mechanisms: the lease-only acquire's `start` is
 * `setMonitorLease(true)` then `begin`, its `stop` is `end` then
 * `setMonitorLease(false)`.
 *
 * Android has no session to change: the monitor's input is its own stream beside
 * the song's output (ADR 0017 holds there). Its controller is given the
 * session-less acquire and `changesSession: false`, so engaging and releasing
 * never pause the song, never go through `reopenAroundSessionChange` and never
 * reach the iOS coordinator; `begin` and `end` are all that happens.
 *
 * Android also has no output host before Play: the song opens it inside Play, and
 * a Play that reopens it ends a running monitor (ADR 0020, Android amendment). So
 * there the controller follows the song and engages on each playing edge, `begin`
 * is issued only while the song plays, and `beforePlay` does nothing.
 */

/** The voice level is published at most this often (20 Hz). */
export const VOICE_MONITOR_LEVEL_INTERVAL_MS = 50
/** The meter is read twice as often as it is published, so bridge jitter delays a
 * publication by a fraction of its period rather than skipping one, and the loudest
 * of the reads in between is what is shown. */
export const VOICE_MONITOR_STATUS_POLL_MS = 25
/** With no listener (the sheet is closed) nobody watches the meter: the poll that
 * still notices a monitor the module ended runs at about 1 Hz. */
export const VOICE_MONITOR_IDLE_POLL_MS = 1000
/** How long a session change waits for a status read already in flight. A read
 * that never comes back (a dropped bridge promise) must not wedge the queue, and
 * Play and the Training mic with it; no new read starts during the change. */
export const VOICE_MONITOR_INFLIGHT_WAIT_MS = 500

/** What the controller needs of the song it monitors beside. */
export interface VoiceMonitorSong {
  readonly backend: Pick<PlaybackBackend, 'kind' | 'playing' | 'pause' | 'subscribe' | 'reopenAroundSessionChange'>
  /** Plays again after the controller paused the song for a change. The screen
   * owns the outcome (a native song that fell back), so it does the playing. */
  resume(): void
}

/** What the Player calls around Play, the song's stops and the app state. */
export interface VoiceMonitorPlayerHooks {
  /** Binds the song; the returned function unbinds it and gives the session back. */
  attach(song: VoiceMonitorSong): () => void
  /** Engages or releases before Play starts the song. Never rejects. */
  beforePlay(): Promise<void>
  /** The song is no longer playing. Gives the session back when the monitor is
   * not running; leaves a healthy monitor alone. Never rejects. */
  afterStop(): Promise<void>
  /** False while the app is in the background or the screen is locked. The song may
   * go on playing; the monitor ends and keeps its lease until the song stops. */
  setForeground(active: boolean): void
  /** False while the Songs tab is hidden with the app in front (Catalog,
   * Settings, Training). The session is given back as soon as the song is not
   * playing; it is taken again at the next Play. */
  setTabShown(shown: boolean): void
}

export type VoiceMonitorForPlayer = VoiceMonitorUi & VoiceMonitorPlayerHooks

/** What the controller holds while the monitor is engaged: only the way back. */
export interface VoiceMonitorLease {
  release(): Promise<void>
}

export interface VoiceMonitorDeps {
  native: VoiceMonitorNative
  system: VoiceMonitorSystem
  preferences: Pick<VoiceMonitorPreferenceStore, 'load' | 'save'>
  /** The lease-only coordinator entry (iOS), or the session-less one (Android). */
  acquire(options: AcquireIosVoiceMonitorOptions): Promise<VoiceMonitorLease>
  /** False where engaging and releasing change no audio session (Android): the song
   * is never paused or reopened for them. Absent means true, as on iOS. */
  changesSession?: boolean
  /** Retries a coordinator restore that failed earlier. */
  retryRelease?(): Promise<void>
  now?(): number
  /** How often the voice level is read while engaged. */
  statusPollMs?: number
}

const REASONS: ReadonlySet<string> = new Set<VoiceMonitorReason>([
  'route-speaker', 'route-bluetooth', 'route-wireless', 'route-car', 'route-unknown',
  'no-input', 'permission', 'device-lost', 'route-latency', 'background',
  'legacy-song', 'busy', 'error'
])
const ROUTE_REFUSALS: ReadonlySet<string> = new Set([
  'route-speaker', 'route-bluetooth', 'route-wireless', 'route-car', 'route-unknown', 'no-input'
])

const toReason = (raw: string, fallback: VoiceMonitorReason): VoiceMonitorReason =>
  raw === '' ? fallback : REASONS.has(raw) ? (raw as VoiceMonitorReason) : 'error'
const refusalReason = (refusal: string): VoiceMonitorReason =>
  ROUTE_REFUSALS.has(refusal) ? (refusal as VoiceMonitorReason) : 'route-unknown'
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const normalizeQueue = (queueMs: number): number | null =>
  Number.isFinite(queueMs) && queueMs >= 0 ? queueMs : null
/** The coordinator's combined error: the session could not be restored. */
const restoreFailed = (error: unknown): boolean =>
  error instanceof Error && (error as Error & { cause?: unknown }).cause !== undefined

function classify(text: string): VoiceMonitorReason {
  if (/permission/i.test(text)) return 'permission'
  if (/already active|must be retried/i.test(text)) return 'busy'
  return 'error'
}

const sameView = (a: VoiceMonitorView, b: VoiceMonitorView): boolean =>
  a.enabled === b.enabled && a.engaged === b.engaged && a.available === b.available &&
  a.reason === b.reason && a.gainDb === b.gainDb && a.queueMs === b.queueMs && a.level === b.level

export class VoiceMonitorController implements VoiceMonitorUi, VoiceMonitorPlayerHooks {
  private pref: VoiceMonitorPreference = { formatVersion: 1, enabled: false, gainDb: 0 }
  private gainTouched = false
  private view: VoiceMonitorView
  private readonly listeners = new Set<() => void>()
  private tail: Promise<void> = Promise.resolve()
  private readonly ready: Promise<void>
  private readonly now: () => number
  private readonly pollMs: number

  private song: VoiceMonitorSong | null = null
  /** The app is in front (not backgrounded, not locked). */
  private foreground = true
  /** The Songs tab is the one showing; false behind Catalog, Settings, Training. */
  private shown = true
  private permission: MicPermission | null = null
  private routeRefusal = ''
  /** The last attempt's failure, kept until the next attempt starts. */
  private failure: VoiceMonitorReason = ''

  private lease: VoiceMonitorLease | null = null
  private engaged = false
  /** The monitor ended for the background; the lease is still ours. */
  private backgroundEnded = false
  private generationCounter = 0
  private activeGeneration = 0
  private endedGeneration = 0
  /** Bumped to cancel an acquisition in flight. */
  private attempt = 0
  private restoreRetryNeeded = false
  private queueMs: number | null = null
  private level: number | null = null
  private pendingPeak = 0
  private lastLevelAt = Number.NEGATIVE_INFINITY
  private liveGain = 0
  private lastGainPushAt = Number.NEGATIVE_INFINITY
  private gainTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private polling = false
  /** The status read in flight, awaited before a reopen so none is outstanding. */
  private pollInflight: Promise<void> | null = null
  /** Session changes under way: the host is closed, and nothing may read the monitor. */
  private reopening = 0
  private gainPendingAfterReopen = false
  private unsubscribeState: (() => void) | null = null

  constructor(private readonly deps: VoiceMonitorDeps) {
    this.now = deps.now ?? Date.now
    this.pollMs = deps.statusPollMs ?? VOICE_MONITOR_STATUS_POLL_MS
    this.view = this.computeView()
    this.ready = deps.preferences.load().then(
      pref => {
        this.pref = this.gainTouched ? { ...pref, gainDb: this.pref.gainDb } : pref
        this.liveGain = this.pref.gainDb
        this.publish()
      },
      error => log('voice-monitor', `preference unreadable · ${errorText(error)}`, 'warn')
    )
  }

  // --- VoiceMonitorUi -------------------------------------------------------

  snapshot(): VoiceMonitorView {
    return this.view
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    // The sheet opening is the moment the route line has to be current, and the
    // meter has a reader: the poll runs at full rate.
    if (this.listeners.size === 1) {
      this.retunePolling()
      if (this.deps.native.present) void this.enqueue(() => this.refreshRoute()).catch(() => undefined)
    }
    return () => {
      if (!this.listeners.delete(listener)) return
      if (this.listeners.size === 0) this.retunePolling()
    }
  }

  async setEnabled(on: boolean, fromUserTap: boolean): Promise<void> {
    if (!on) this.attempt++
    await this.ready
    return this.guarded('setEnabled', () =>
      this.enqueue(async () => {
        if (!on) {
          this.pref = { ...this.pref, enabled: false }
          this.publish()
          await this.persist()
          await this.applyWanted(false, { resume: true })
          return
        }
        const before = this.pref
        this.pref = { ...this.pref, enabled: true }
        const want = await this.evaluate(fromUserTap)
        if (this.permissionBlocked) {
          // Denied, or not asked yet: the saved choice is not changed.
          this.pref = before
          this.publish()
          return
        }
        this.publish()
        await this.persist()
        await this.applyWanted(want, { resume: true })
      })
    )
  }

  setGain(db: number, commit: boolean): void {
    if (!Number.isFinite(db)) return
    const next = clampVoiceMonitorGainDb(db)
    this.gainTouched = true
    this.liveGain = next
    if (commit && this.pref.gainDb !== next) {
      this.pref = { ...this.pref, gainDb: next }
      this.publish()
      void this.persist()
    }
    if (this.engaged) this.pushGain(commit)
  }

  openSettings(): void {
    this.deps.system.openSettings()
  }

  // --- VoiceMonitorPlayerHooks ---------------------------------------------

  attach(song: VoiceMonitorSong): () => void {
    this.song = song
    this.publish()
    if (this.deps.native.present)
      void this.enqueue(() => this.refreshRoute()).catch(() => undefined)
    const unfollow = this.androidFollowsSong ? this.followSong(song) : null
    return () => {
      unfollow?.()
      void this.detach(song)
    }
  }

  async beforePlay(): Promise<void> {
    await this.ready
    // Android has no host to monitor beside before Play opens it: the playing edge
    // engages (see `followSong`), so there is nothing to read or begin here.
    if (this.androidFollowsSong) return
    // Off and nothing held: not a single module call, nothing awaited further.
    if (!this.pref.enabled && this.lease === null) return
    if (!this.foreground) {
      // A Lock Screen Play. A lease kept for the background stays, so the song's
      // host still matches it; one the module ended is given back first, so no
      // song prepares while the module's lease flag is still up.
      if (this.lease === null || this.engaged || this.backgroundEnded) return
      await this.guarded('beforePlay', () =>
        this.enqueue(async () => {
          if (this.lease !== null && !this.engaged && !this.backgroundEnded) await this.releaseOnly()
        })
      )
      return
    }
    await this.guarded('beforePlay', () =>
      this.enqueue(async () => this.applyWanted(await this.evaluate(false), { resume: false }))
    )
  }

  async afterStop(): Promise<void> {
    await this.guarded('afterStop', () =>
      this.enqueue(async () => {
        if (this.lease === null || this.song?.backend.playing) return
        // A healthy monitor stays through a pause (decision 5), unless the Songs
        // tab is hidden; one that ended gives the session back. Either waits for
        // the app to be in front to do it.
        if (this.engaged && this.shown) return
        if (!this.foreground) return
        await this.releaseOnly()
      })
    )
  }

  setForeground(active: boolean): void {
    if (this.foreground === active) return
    this.foreground = active
    this.publish()
    void this.guarded('setForeground', () =>
      this.enqueue(() => (active ? this.onForeground() : this.onBackground()))
    )
  }

  setTabShown(shown: boolean): void {
    if (this.shown === shown) return
    this.shown = shown
    void this.guarded('setTabShown', () =>
      this.enqueue(async () => {
        // Hidden with the app in front and the song not playing: the session goes
        // back now. A song still playing releases it when it stops (afterStop); a
        // backgrounded app, when it returns. Shown again: nothing, the next Play.
        if (shown || !this.foreground || this.lease === null || this.song?.backend.playing) return
        await this.releaseOnly()
      })
    )
  }

  /** Training or Diagnostics wants the microphone: the monitor goes first. */
  async releaseForMic(): Promise<void> {
    this.attempt++
    await this.guarded('releaseForMic', () =>
      this.enqueue(async () => {
        if (this.lease !== null) await this.releaseOnly()
        else if (this.restoreRetryNeeded) {
          // An earlier restore failed and nothing is held: the coordinator still
          // refuses every acquire, Training's included, until it is retried.
          await this.deps.retryRelease?.()
          this.restoreRetryNeeded = false
        }
      })
    )
  }

  // --- queue and publication ------------------------------------------------

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async guarded(what: string, operation: () => Promise<void>): Promise<void> {
    try {
      await operation()
    } catch (error) {
      log('voice-monitor', `${what} failed · ${errorText(error)}`, 'error')
      this.publish()
    }
  }

  private get permissionBlocked(): boolean {
    return this.permission !== null && this.permission !== 'Granted'
  }

  private computeView(): VoiceMonitorView {
    const gainDb = this.pref.gainDb
    if (this.engaged)
      return { enabled: this.pref.enabled, engaged: true, available: true, reason: '', gainDb, queueMs: this.queueMs, level: this.level }
    let reason: VoiceMonitorReason = ''
    let available = true
    if (!this.deps.native.present) {
      reason = 'error'
      available = false
    } else if (this.song?.backend.kind === 'legacy') {
      reason = 'legacy-song'
      available = false
    } else if (this.routeRefusal !== '') {
      reason = refusalReason(this.routeRefusal)
      available = false
    } else if (this.permissionBlocked) {
      reason = 'permission'
    } else if (this.failure !== '') {
      reason = this.failure
      available = this.failure !== 'device-lost'
    } else if (this.pref.enabled && !this.foreground) {
      reason = 'background'
    }
    return {
      enabled: this.pref.enabled && reason !== 'permission',
      engaged: false,
      available,
      reason,
      gainDb,
      queueMs: null,
      level: null
    }
  }

  private publish(): void {
    const next = this.computeView()
    if (sameView(this.view, next)) return
    this.view = next
    for (const listener of [...this.listeners]) listener()
  }

  private async persist(): Promise<void> {
    try {
      await this.deps.preferences.save(this.pref)
    } catch (error) {
      log('voice-monitor', `preference not saved · ${errorText(error)}`, 'warn')
    }
  }

  // --- facts ----------------------------------------------------------------

  private async refreshRoute(): Promise<void> {
    try {
      this.routeRefusal = (await this.deps.native.routeFacts()).refusal
    } catch (error) {
      // An unreadable route is not a route to monitor on.
      log('voice-monitor', `route facts unavailable · ${errorText(error)}`, 'warn')
      this.routeRefusal = 'route-unknown'
    }
    // A route that is allowed again clears a lost-device line from before.
    if (this.routeRefusal === '' && this.failure === 'device-lost') this.failure = ''
    this.publish()
  }

  private async checkPermission(fromUserTap: boolean): Promise<MicPermission> {
    let permission: MicPermission
    try {
      permission = await this.deps.system.checkPermission()
      // The prompt is shown only from the switch's own tap, never otherwise.
      if (permission === 'Undetermined' && fromUserTap)
        permission = await this.deps.system.requestPermission()
    } catch (error) {
      log('voice-monitor', `permission unreadable · ${errorText(error)}`, 'warn')
      permission = 'Denied'
    }
    this.permission = permission
    return permission
  }

  /** Whether monitoring should be engaged right now. Reads facts, changes nothing. */
  private async evaluate(fromUserTap: boolean): Promise<boolean> {
    this.failure = ''
    const song = this.song
    if (!this.pref.enabled || !song || song.backend.kind === 'legacy' || !this.deps.native.present) {
      this.publish()
      return false
    }
    if (!this.foreground || !this.shown) {
      this.publish()
      return false
    }
    await this.refreshRoute()
    if (this.routeRefusal !== '') return false
    const permission = await this.checkPermission(fromUserTap)
    this.publish()
    return permission === 'Granted'
  }

  // --- session changes ------------------------------------------------------

  /**
   * Every session change the controller makes goes through here. A status read on
   * a monitor whose host is closed reopens that host under the capture session, so
   * the poll is stopped before the song's output is released and stays stopped
   * until the song is prepared again: no read is outstanding when the reopen
   * starts and none is made until it is over.
   */
  private async reopen(change: () => Promise<void>, song: VoiceMonitorSong | null = this.song): Promise<void> {
    const reopen = this.deps.changesSession === false ? undefined : song?.backend.reopenAroundSessionChange
    if (!reopen) return change()
    this.reopening++
    if (this.gainTimer !== null) this.gainPendingAfterReopen = true
    this.stopPolling()
    try {
      await this.settleInflightRead()
      await reopen.call(song!.backend, change)
    } finally {
      this.reopening--
      // The monitor is still engaged (the reopen was refused before it began, or
      // it kept it): read it again, at the gain the singer left it on.
      if (this.reopening === 0 && this.engaged) {
        if (this.pollTimer === null) this.startPolling()
        if (this.gainPendingAfterReopen) this.pushGain(true)
      }
      if (this.reopening === 0) this.gainPendingAfterReopen = false
    }
  }

  /** One reopen that leaves the old session and enters the wanted one. */
  private async applyWanted(want: boolean, options: { resume: boolean }): Promise<void> {
    const held = this.lease !== null
    if (!want && !held) return
    if (want && held && this.engaged) return
    // Android begins only while the song plays, the one time its output host is
    // open: a tap or a return to the front before Play saves the choice and waits
    // for the playing edge. Decided here, after the checks above, and not in
    // `evaluate`, so a tap still asks for the microphone.
    const begin = want && !(this.androidFollowsSong && !this.song?.backend.playing)
    if (!begin && !held) return
    // Back from the background with the lease still ours: begin again in place.
    if (begin && held && this.backgroundEnded && (await this.rebegin())) return
    const song = this.song
    // Android changes no session, so the song plays through the change.
    const wasPlaying = this.deps.changesSession !== false && song !== null && song.backend.playing
    // Paused before the reopen is queued, never inside it: the backend queue
    // would otherwise wait on itself.
    if (wasPlaying) song.backend.pause()
    let ran = false
    try {
      await this.reopen(async () => {
        ran = true
        if (this.lease !== null) await this.releaseLeaseNow()
        if (begin) await this.acquireNow()
      })
    } catch (error) {
      // The song is left stopped with its error by the reopen; the line says why.
      this.failure = ran ? 'error' : 'busy'
      log('voice-monitor', `session change failed · ${errorText(error)}`, 'error')
      this.publish()
      return
    }
    this.publish()
    if (wasPlaying && options.resume && this.song === song) song.resume()
  }

  /** Release only, in its own reopen. */
  private async releaseOnly(song: VoiceMonitorSong | null = this.song): Promise<void> {
    let ran = false
    try {
      await this.reopen(async () => {
        ran = true
        await this.releaseLeaseNow()
      }, song)
    } catch (error) {
      this.failure = ran ? 'error' : 'busy'
      log('voice-monitor', `release failed · ${errorText(error)}`, 'error')
    }
    this.publish()
  }

  /** Inside a reopen. Resolves with the session restored when the monitor could
   * not start; rejects only when the session could not be restored. */
  private async acquireNow(): Promise<void> {
    if (this.restoreRetryNeeded) {
      await this.deps.retryRelease?.()
      this.restoreRetryNeeded = false
    }
    const generation = ++this.generationCounter
    const token = ++this.attempt
    let beginReason: VoiceMonitorReason | null = null
    let queueMs: number | null = null
    let lease: VoiceMonitorLease
    try {
      lease = await this.deps.acquire({
        requestPermission: false,
        shouldContinue: () => token === this.attempt,
        start: async () => {
          await this.deps.native.setMonitorLease(true)
          try {
            const result = await this.deps.native.begin(this.liveGain, generation)
            if (!result.ok) {
              beginReason = toReason(result.reason, 'error')
              throw new Error(`The voice monitor did not start: ${result.reason || 'no reason given'}`)
            }
            queueMs = normalizeQueue(result.queueMs)
            return { ok: true }
          } catch (error) {
            await this.deps.native.setMonitorLease(false).catch(() => undefined)
            throw error
          }
        },
        stop: async () => {
          this.engaged = false
          this.stopPolling()
          await this.endMonitor(this.activeGeneration)
          await this.deps.native.setMonitorLease(false)
        }
      })
    } catch (error) {
      if (restoreFailed(error)) {
        this.restoreRetryNeeded = true
        throw error
      }
      if (token !== this.attempt) return // cancelled; the coordinator restored playback
      this.failure = beginReason ?? classify(errorText(error))
      log('voice-monitor', `not engaged · ${this.failure} · ${errorText(error)}`, 'warn')
      return
    }
    this.lease = lease
    this.activeGeneration = generation
    this.engaged = true
    this.backgroundEnded = false
    this.queueMs = queueMs
    this.level = 0
    this.pendingPeak = 0
    this.unsubscribeState = this.deps.native.subscribeState(event => this.onNativeState(event))
    this.startPolling()
  }

  /** Inside a reopen: end, give back the session, the playback set is back. */
  private async releaseLeaseNow(): Promise<void> {
    const lease = this.lease
    if (lease === null) return
    this.engaged = false
    this.stopPolling()
    try {
      await lease.release()
    } catch (error) {
      this.restoreRetryNeeded = true
      throw error
    }
    this.lease = null
    this.backgroundEnded = false
    this.queueMs = null
    this.level = null
    this.unsubscribeState?.()
    this.unsubscribeState = null
  }

  private async endMonitor(generation: number): Promise<void> {
    if (this.endedGeneration === generation) return
    const result = await this.deps.native.end(generation)
    if (!result.ok) log('voice-monitor', `end refused · generation ${generation}`, 'warn')
    this.endedGeneration = generation
  }

  /** Background `end` keeps the lease and does not reopen. */
  private async onBackground(): Promise<void> {
    if (!this.engaged) return
    const generation = this.activeGeneration
    this.engaged = false
    this.backgroundEnded = true
    this.stopPolling()
    this.queueMs = null
    this.level = null
    this.publish()
    try {
      await this.endMonitor(generation)
    } catch (error) {
      log('voice-monitor', `end in the background failed · ${errorText(error)}`, 'warn')
    }
  }

  private async onForeground(): Promise<void> {
    // Consumed on every return, also one that ends early: a stale flag would let a
    // later return re-engage a monitor the module ended while the song played.
    const skipped = this.edgeSkippedBehindHome
    this.edgeSkippedBehindHome = false
    if (this.permissionBlocked) {
      // Back from Settings: look again, without asking.
      await this.checkPermission(false)
      this.publish()
    }
    if (!this.pref.enabled) {
      if (this.listeners.size > 0) await this.refreshRoute()
      return
    }
    // Android returns to a paused song without a begin: the playing edge does it.
    const rebegin = this.lease !== null && this.backgroundEnded && this.shown && !this.androidWaitsForPlay
    if (rebegin) await this.rebegin()
    if (this.lease !== null && (!this.engaged || !this.shown) && !this.song?.backend.playing)
      await this.releaseOnly()
    // Android: a song that started playing behind the home screen (a Play from the
    // notification) had its edge skipped, and nothing is engaged or held to begin in
    // place: take the edge now. Only that edge: a monitor the module ended while the
    // song played stays ended until the next Play (decision 6).
    const song = this.song
    if (skipped && song && !rebegin && !this.engaged && song.backend.playing)
      await this.onPlayingEdge(song)
  }

  /** `begin` again under the lease already held: no session change, no reopen. */
  private async rebegin(): Promise<boolean> {
    await this.refreshRoute()
    if (this.routeRefusal !== '') return false
    if ((await this.checkPermission(false)) !== 'Granted') return false
    const generation = ++this.generationCounter
    try {
      const result = await this.deps.native.begin(this.liveGain, generation)
      if (!result.ok) {
        this.failure = toReason(result.reason, 'error')
        this.publish()
        return false
      }
      this.activeGeneration = generation
      this.engaged = true
      this.backgroundEnded = false
      this.failure = ''
      this.queueMs = normalizeQueue(result.queueMs)
      this.level = 0
      this.pendingPeak = 0
      this.startPolling()
      this.publish()
      return true
    } catch (error) {
      this.failure = 'error'
      log('voice-monitor', `begin in place failed · ${errorText(error)}`, 'warn')
      this.publish()
      return false
    }
  }

  private async detach(song: VoiceMonitorSong): Promise<void> {
    if (this.song !== song) return
    this.attempt++
    this.song = null
    this.publish()
    // The song is being closed: give the session back through its own backend,
    // which just changes it when the song is already gone.
    await this.guarded('detach', () =>
      this.enqueue(async () => {
        if (this.lease !== null) await this.releaseOnly(song)
      })
    )
  }

  // --- monitor state, level and gain -----------------------------------------

  private onNativeState(event: VoiceMonitorStateEvent): void {
    if (event.running) return
    // Events carry no generation: a late one from an earlier session must not
    // end this one, so the module is asked before anything is believed.
    void this.guarded('state event', () =>
      this.enqueue(async () => {
        if (!this.engaged) return
        const status = await this.deps.native.status().catch(() => null)
        if (status?.running) return
        this.markEnded(status?.reason || event.reason)
      })
    )
  }

  /** The module stopped the monitor (route veto, interruption, device lost). The
   * lease stays ours until the song stops; nothing is re-admitted. */
  private markEnded(reason: string): void {
    this.engaged = false
    this.stopPolling()
    this.queueMs = null
    this.level = null
    // Android's module ends itself with the activity (`onHostPause`) and says so,
    // which can land before the Player's own `setForeground(false)`: that is the
    // background end, whichever arrives first, so coming back begins again in place.
    if (this.androidFollowsSong && reason === 'background') this.backgroundEnded = true
    else if (this.androidWaitsForPlay) {
      // Ended while the song is not playing (a Play that reopened the output host):
      // no line, the route line says what is true and the playing edge begins again.
      void this.enqueue(() => this.refreshRoute()).catch(() => undefined)
    } else this.failure = toReason(reason, 'device-lost')
    this.publish()
  }

  /** The end of a monitor the module no longer runs, with nothing to report. */
  private endQuietly(): void {
    this.engaged = false
    this.stopPolling()
    this.queueMs = null
    this.level = null
    this.publish()
  }

  // --- Android: engage on the playing edge -----------------------------------

  /** Android's controller (no session to change) follows the song's playing edge. */
  private get androidFollowsSong(): boolean {
    return this.deps.changesSession === false
  }

  /** A playing edge came while the app was behind the home screen and was left for
   * the return. */
  private edgeSkippedBehindHome = false

  /** Android with the song not playing: no output host to monitor beside. */
  private get androidWaitsForPlay(): boolean {
    return this.androidFollowsSong && !this.song?.backend.playing
  }

  /** Subscribes to the song and queues one step for each time it starts playing,
   * and one now in case it already is. The returned function unsubscribes. */
  private followSong(song: VoiceMonitorSong): () => void {
    let wasPlaying = false
    const onChange = (): void => {
      const playing = song.backend.playing
      const edge = playing && !wasPlaying
      wasPlaying = playing
      if (edge) void this.guarded('playing edge', () => this.enqueue(() => this.onPlayingEdge(song)))
    }
    const unsubscribe = song.backend.subscribe(onChange)
    onChange()
    return unsubscribe
  }

  /** The song has started playing, so its output host is open now. A running
   * monitor is asked first: a Play that reopened the host ended it, and the
   * module's answer is the truth whichever of its event and this edge came first.
   * One it ended is dropped without a line, then evaluate and begin as at any Play. */
  private async onPlayingEdge(song: VoiceMonitorSong): Promise<void> {
    await this.ready
    // Off and nothing held: not a single module call.
    if (!this.pref.enabled && this.lease === null) return
    if (this.song !== song || !song.backend.playing) return
    // Behind the home screen the lease the background kept stays for the return,
    // and the edge is taken when the app is back in front (`onForeground`).
    if (!this.foreground) {
      this.edgeSkippedBehindHome = true
      return
    }
    if (this.engaged) {
      const generation = this.activeGeneration
      let status: VoiceMonitorStatus | null
      try {
        status = await this.deps.native.status()
      } catch (error) {
        // The module's answer is the only truth about a monitor a reopen may have
        // ended, and it did not come: the state is unknown, so make sure nothing is
        // left running (`end` is idempotent: no monitor, ok) and begin again below.
        log('voice-monitor', `status unreadable at the playing edge · ${errorText(error)}`, 'warn')
        status = null
      }
      if (this.song !== song || !song.backend.playing) return
      if (this.engaged && (status === null || !status.running)) {
        if (status === null) await this.endMonitor(generation).catch(() => undefined)
        if (this.song !== song || !song.backend.playing) return
        if (this.engaged) this.endQuietly()
      }
    }
    await this.applyWanted(await this.evaluate(false), { resume: false })
  }

  private pollPeriod(): number {
    return this.listeners.size > 0 ? this.pollMs : VOICE_MONITOR_IDLE_POLL_MS
  }

  private startPolling(): void {
    this.stopPolling()
    this.lastLevelAt = Number.NEGATIVE_INFINITY
    this.pollTimer = setInterval(() => void this.pollOnce(), this.pollPeriod())
  }

  /** A listener came or went: the running poll changes its rate. */
  private retunePolling(): void {
    if (this.pollTimer === null) return
    clearInterval(this.pollTimer)
    this.pollTimer = setInterval(() => void this.pollOnce(), this.pollPeriod())
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) clearInterval(this.pollTimer)
    this.pollTimer = null
    if (this.gainTimer !== null) clearTimeout(this.gainTimer)
    this.gainTimer = null
  }

  /** Waits for a read in flight, at most VOICE_MONITOR_INFLIGHT_WAIT_MS. One that
   * never settles is abandoned: its late answer is dropped by the generation check,
   * and the meter is free to read again. */
  private async settleInflightRead(): Promise<void> {
    const inflight = this.pollInflight
    if (inflight === null) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const settled = await Promise.race([
      inflight.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), VOICE_MONITOR_INFLIGHT_WAIT_MS)
      }),
    ])
    if (timer !== null) clearTimeout(timer)
    if (!settled && this.pollInflight === inflight) {
      log('voice-monitor', 'status read did not settle; going on without it', 'warn')
      this.pollInflight = null
      this.polling = false
    }
  }

  private pollOnce(): Promise<void> {
    // Not while a session change is under way: the song's host is closed then.
    if (!this.engaged || this.polling || this.reopening > 0) return Promise.resolve()
    this.polling = true
    const generation = this.activeGeneration
    const run = (async (): Promise<void> => {
      try {
        const status = await this.deps.native.status()
        if (!this.engaged || generation !== this.activeGeneration) return
        if (!status.running) this.markEnded(status.reason)
        else this.ingest(status)
      } catch (error) {
        log('voice-monitor', `status unreadable · ${errorText(error)}`, 'warn')
      } finally {
        this.polling = false
      }
    })()
    this.pollInflight = run
    return run
  }

  /** The meter's rate is the publication rate: samples between two publications
   * are folded into their peak, never published one by one. */
  private ingest(status: VoiceMonitorStatus): void {
    this.pendingPeak = Math.max(this.pendingPeak, status.peak)
    const at = this.now()
    if (at - this.lastLevelAt < VOICE_MONITOR_LEVEL_INTERVAL_MS) return
    this.lastLevelAt = at
    const level = this.pendingPeak
    this.pendingPeak = 0
    this.level = level
    this.queueMs = normalizeQueue(status.queueMs)
    this.publish()
  }

  private pushGain(immediately: boolean): void {
    if (this.reopening > 0) {
      // Held back while the host is closed; sent when the reopen is over.
      this.gainPendingAfterReopen = true
      return
    }
    const send = (): void => {
      this.gainTimer = null
      this.lastGainPushAt = this.now()
      void this.deps.native.setGain(this.liveGain).catch(error =>
        log('voice-monitor', `gain not applied · ${errorText(error)}`, 'warn')
      )
    }
    if (immediately || this.now() - this.lastGainPushAt >= VOICE_MONITOR_LEVEL_INTERVAL_MS) {
      if (this.gainTimer !== null) clearTimeout(this.gainTimer)
      send()
    } else if (this.gainTimer === null) {
      this.gainTimer = setTimeout(send, VOICE_MONITOR_LEVEL_INTERVAL_MS)
    }
  }
}

/**
 * The session-less acquire (Android): no coordinator, no lease to take and no
 * session to restore. `start` runs once, `stop` runs on release and again after a
 * failed one. A failed `start` is the caller's to clean up, as in the iOS entry.
 */
export async function acquireWithoutSession(
  options: AcquireIosVoiceMonitorOptions
): Promise<VoiceMonitorLease> {
  if (options.shouldContinue?.() === false) throw new Error('The voice monitor acquisition was cancelled')
  const started = await options.start('')
  if (!started.ok) throw new Error(started.error ?? 'The voice monitor did not start')
  let released = false
  return {
    release: async () => {
      if (released) return
      await options.stop()
      released = true
    }
  }
}

let shared: VoiceMonitorController | null = null

/**
 * The one controller, built only when the release flag shows the switch on this
 * platform: with the flag off nothing is constructed, no module is read and the
 * Player's Play is the path it always was.
 */
export function sharedVoiceMonitor(platform: string = Platform.OS): VoiceMonitorForPlayer | null {
  if (!voiceMonitorShown(platform)) return null
  if (shared === null)
    shared = new VoiceMonitorController({
      native: createVoiceMonitorNative(platform),
      system: createVoiceMonitorSystem(platform),
      preferences: voiceMonitorPreference,
      ...(platform === 'android'
        ? { acquire: acquireWithoutSession, changesSession: false }
        : { acquire: acquireIosVoiceMonitorSession, retryRelease: retryIosAudioInputSessionRelease })
    })
  return shared
}

/** Training takes the microphone: the monitor is released before it acquires.
 * Nothing to do (and nothing awaited) when no controller was ever built. */
export function releaseVoiceMonitorForMic(): Promise<void> {
  return shared === null ? Promise.resolve() : shared.releaseForMic()
}
