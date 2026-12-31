import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  BoxActivityContext, BoxPlatformSnapshot, BoxResult, BoxRetainedPlaybackSnapshot, BoxUpdateAgentState, BoxUpdateNotice,
  BoxUpdateNoticeAction, BoxUpdateRollback
} from '../../shared/box-contract'
import { strictestSession, type BoxIdleTracker, type HostSession } from './idle'
import { parseCommand, type BoxPlatformService, type BoxReport, type InstallConfirm, type InstallGate } from './platform'
import { boundedText, exactKeys, record } from './platform-parse'

/** How often the host snapshot is read: once per second while an update screen, the notice or a trial needs it, otherwise every 30 s. */
export const POLL_FAST_MS = 1000
export const POLL_SLOW_MS = 30_000
/** A song session keeps its busy lease alive: ttl 15 min (the interface maximum), renewed every 5 min. */
export const LEASE_TTL_MS = 900_000
export const LEASE_RENEW_MS = 300_000
/** `ready` is retried until the updater accepts it: 2 s, doubling, never more than 30 s apart. */
export const READY_RETRY_MS = 2000
export const READY_RETRY_MAX_MS = 30_000
export const READY_AUDIO_TIMEOUT_MS = 5000
/** The audio host's view of playback is re-read this often, and is unknown once it is older than the stale limit. */
export const AUDIO_POLL_MS = 5000
/** A countdown opens only on an audio answer this young: a silent audio host must not get a notice out of an older one. */
export const AUDIO_OPEN_FRESH_MS = 1000
/**
 * The screen lock for an install or a rollback has no age bound while the updater keeps answering; it ends when no valid answer
 * has come for this long (the updater restarts within seconds, so a minute of silence means it is really gone).
 */
export const COMMITTED_SILENCE_MS = 60_000
export const AUDIO_STALE_MS = 15_000
/** A Later the host did not confirm keeps the version quiet this long (epoch time, persisted). */
export const POSTPONE_INHIBIT_MS = 24 * 3_600_000
export const POSTPONE_RETRY_MS = 30_000
export const POSTPONE_RETRY_MAX_MS = 10 * 60_000
/** A change to the postponement file that could not be written is tried again from 1 s up to this. */
export const STORAGE_RETRY_MS = 1000
export const STORAGE_RETRY_MAX_MS = 60_000
/** How long shutdown waits for the disk and for a Later on its way (the app's own quit guard is 5 s). */
export const DISPOSE_DRAIN_MS = 4000
/**
 * How long the screen has to say, at the end of a countdown, that nobody touched it. The connection to the updater is open
 * while it thinks, and the updater gives a client 300 ms from accept to deliver its request line: well inside that.
 */
export const QUIET_CHECK_MS = 150
const CALM_SYNC: readonly string[] = ['off', 'idle', 'retrying', 'blocked']
/** A host that only speaks level 1 may be upgraded under a running app: how often the ready loop looks again (no network involved). */
export const READY_LEVEL_RECHECK_MS = 5000
/** While an install attempt is in progress, background audio reads wait this long before looking again. */
const AUDIO_HOLD_RECHECK_MS = 500
export type SyncPhase = 'off' | 'idle' | 'pending' | 'syncing' | 'retrying' | 'blocked'

export type BoxUpdateAgentOptions = {
  platform: BoxPlatformService
  idle: BoxIdleTracker
  appVersion: string
  userDataDir: string
  /**
   * The audio host's snapshot. Absent without an audio host (`ready` is then never sent and playback is the screen's word
   * alone); with one, a failed or old answer means playback is unknown, which is never idle.
   */
  audioSnapshot?: () => Promise<BoxRetainedPlaybackSnapshot>
  /** The Drive sync scheduler's phase. `syncing` and `pending` hold an automatic install back. */
  syncPhase?: () => SyncPhase
  pairingPending: () => boolean
  push: (state: BoxUpdateAgentState) => void
  instance?: string
  /** Epoch milliseconds: display and persistence only. */
  now?: () => number
  /** Monotonic milliseconds: idle time, the notice deadline, lease renewal, polling ages. */
  mono?: () => number
  log?: (message: string) => void
  /** The file operations behind the postponement holds. */
  storage?: PostponeStorage
  /**
   * Asked between the last host read and the write of an automatic install: has the screen seen any input or change since
   * it showed this notice? `true` quiet, `false` touched. Without an answer in time nothing is installed.
   */
  confirmQuiet?: (notice: number) => Promise<boolean>
  /** Work this process is doing that the screen may not have reported yet (a cache removal). */
  localBusy?: () => boolean
}

type Good = { snapshot: BoxPlatformSnapshot; at: number }
type Read = { result: BoxResult<BoxPlatformSnapshot>; at: number }
type Token = { version: string; cancelled: boolean }

/** What the audio host's retained-playback snapshot means for the F.1 playback rows. */
export function hostSessionOf(snapshot: BoxRetainedPlaybackSnapshot): Exclude<HostSession, 'unknown'> {
  const playback = snapshot.playback
  if (!playback) return 'none'
  switch (playback.state) {
    case 'unloaded': case 'stopped': case 'terminal': case 'quarantined': return 'none'
    case 'preparing': case 'prepared': case 'output-open': return 'starting'
    default: break
  }
  switch (playback.transportState) {
    case 'playing': case 'pre-roll': return 'playing'
    case 'paused': return 'paused'
    default: return 'paused' // running with a stopped or completed transport: a loaded song nobody is singing
  }
}
/** A trial block older than this is no longer "the last response". */
const GOOD_MAX_AGE_MS = 60_000
/** After a refused or failed automatic install the same version waits this long. */
export const AUTO_RETRY_MS = 10 * 60_000

/** `a.b.c` and `a.b.c-testN` ordering of interface A.5; null when it is no such version. */
export function compareVersions(left: string, right: string): number | null {
  const parse = (value: string): [number, number, number, number] | null => {
    const match = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(?:-test([1-9][0-9]{0,3}))?$/.exec(value)
    return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])] : null
  }
  const a = parse(left), b = parse(right)
  if (!a || !b) return null
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  return 0
}

const rollbackKey = (rollback: BoxUpdateRollback): string => `${rollback.failedVersion}@${rollback.at}`

/**
 * The app's side of the updater conversation: reads the host snapshot, reports `ready`, `alive` and the busy lease,
 * decides idleness (F.1) and runs the automatic-install notice (F.3). The renderer only shows the result.
 *
 * Every age and deadline here is monotonic (`mono`); epoch time (`now`) is only for what the screen shows and what is
 * written to disk. An install is allowed in one place, `gate`, which the platform service runs against the reply of
 * its own last read and again at the moment it writes the request.
 */
/** The file operations behind the postponement holds, injectable so a slow, failing or hung disk can be staged. */
export interface PostponeStorage {
  read(path: string): Promise<string>
  mkdir(path: string): Promise<unknown>
  write(path: string, data: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  remove(path: string): Promise<void>
  /** The names in a directory. */
  list(dir: string): Promise<string[]>
}

const nodeStorage: PostponeStorage = {
  read: path => readFile(path, 'utf8'),
  mkdir: path => mkdir(path, { recursive: true }),
  write: (path, data) => writeFile(path, data, { mode: 0o600 }),
  rename: (from, to) => rename(from, to),
  remove: path => rm(path, { force: true }),
  list: dir => readdir(dir)
}

type Hold = { untilMono: number; untilEpoch: number; pending: boolean }
type SavedHold = { version: string; until: number; pending: boolean }

/** The name of an unfinished save: it can only be what a process left behind when it stopped in the middle of one. */
const isTemporary = (name: string): boolean => name.startsWith('update-postpone.json.') && name.endsWith('.tmp')

/**
 * Exactly the current shape (`{holds: [{version, until, pending?}]}`) or the legacy one (a single `{version, until}`) and
 * nothing else: any record that is not exactly valid throws, and the hold state is then unknown (no automatic install).
 * Versions pass the host parser's own validator, dates are non-negative safe integers, versions are unique.
 */
export function parseHolds(text: string): SavedHold[] {
  const parsed = JSON.parse(text) as unknown
  if (!record(parsed)) throw new Error('not a postponement file')
  const legacy = !Object.hasOwn(parsed, 'holds')
  if (!legacy && (!exactKeys(parsed, ['holds']) || !Array.isArray(parsed.holds))) throw new Error('not a postponement file')
  const list: unknown[] = legacy ? [parsed] : (parsed.holds as unknown[])
  const seen = new Set<string>()
  return list.map((item) => {
    if (!record(item) || !exactKeys(item, ['version', 'until'], legacy ? [] : ['pending']) || !boundedText(item.version, 128) ||
      typeof item.until !== 'number' || !Number.isSafeInteger(item.until) || item.until < 0 ||
      (item.pending !== undefined && typeof item.pending !== 'boolean') || seen.has(item.version)) {
      throw new Error('not a postponement hold')
    }
    seen.add(item.version)
    // A choice the host never confirmed has no deadline of its own, and every file written before the flag existed is read
    // that way: it stays until the host confirms it or another version is staged, whatever the wall clock says.
    return { version: item.version, until: item.until, pending: item.pending !== false }
  })
}

export class BoxUpdateAgent {
  private readonly now: () => number
  private readonly mono: () => number
  readonly instance: string
  /** The last good snapshot from any answer (read, report or command). Failures never replace it. */
  private good: Good | null = null
  /** The last socket answer, good or failed, behind the one rate gate. */
  private lastRead: Read | null = null
  private reading: Promise<BoxResult<BoxPlatformSnapshot>> | null = null
  /** Every socket conversation takes a number when it is started; a reply older than one already applied is dropped. */
  private ticket = 0
  /** The newest conversation whose reply (good or failed) has been seen: what a waiting caller must be handed. */
  private newest = 0
  private applied = 0
  /** The last answer was malformed: nothing actionable is offered until a valid one returns. */
  private retired = false
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private noticeTimer: ReturnType<typeof setTimeout> | undefined
  private audioTimer: ReturnType<typeof setTimeout> | undefined
  private watching = false
  private disposed = false
  private started = false
  private notice: BoxUpdateNotice | null = null
  private noticeEndsAtMono = 0
  /** Set when a countdown opens, cancelled by Later, any other key, losing the screen or any reason it closed without firing. */
  private token: Token | null = null
  private lastNoticeVersion: string | null = null
  /** Numbers the countdowns, so the screen's acknowledgement and its final word belong to exactly one. */
  private noticeId = 0
  private updatedNotice: BoxUpdateNotice | null = null
  private seenMarkerChecked = false
  private shownRollbacks = new Set<string>()
  private attempted = new Map<string, number>()
  private firing: string | null = null
  private gateRefusal: string | null = null
  private readyPending: 'catalog' | 'setup' | null = null
  private readyAccepted = false
  private readyLoop: Promise<void> | null = null
  private aliveSeq = 0
  private lease: { reason: 'session' | 'download'; at: number } | null = null
  private pushed = ''
  private leaseBusy = false
  private leaseAgain = false
  private audio: { session: HostSession; at: number; startedAt: number; ok: boolean } | null = null
  private audioReading: Promise<void> | null = null
  /** An install attempt only trusts an audio read that started after this: an older answer may have been overtaken by the host. */
  private audioFloor = -Infinity
  /** Install attempts in progress: background audio reads wait, so a read cannot start between the last check and the write. */
  private installHold = 0
  /** The host is installing or rolling back; kept apart from the last good answer so a malformed reply cannot lift the screen lock. */
  private committedPhase: 'installing' | 'rollback' | null = null
  private lockTimer: ReturnType<typeof setTimeout> | undefined
  /** Per version: the update.error the host showed when an install was accepted. A different one means the attempt failed before it stopped anything. */
  private readonly attemptError = new Map<string, number | null>()
  /** Unconfirmed (and confirmed-but-not-yet-seen) Later choices, one per version: another version's choice never touches this one. */
  private readonly postpones = new Map<string, Hold>()
  /** Versions whose Later the host has not confirmed; the most recent one is shown. */
  private readonly postponeErrors = new Set<string>()
  private postponeTimer: ReturnType<typeof setTimeout> | undefined
  private postponeDelay = POSTPONE_RETRY_MS
  private postponeLoaded: Promise<unknown> | null = null
  /** Only `known` says what is on disk. While it is not, nothing installs by itself and the file is not overwritten. */
  private loadState: 'loading' | 'known' | 'unreadable' = 'loading'
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private saveDelay = STORAGE_RETRY_MS
  /** A change to the holds counts up; it is on disk once `savedGen` has caught up. */
  private changeGen = 0
  private savedGen = 0
  /** Versions whose hold ended while the first read of the file was still outstanding: that read must not bring them back. */
  private readonly ended = new Set<string>()
  private readonly deliveries = new Set<Promise<unknown>>()
  /** The staged version the host last reported; only a change of it is a replacement. */
  private stagedSeen: string | null = null
  private seq = 0
  private readonly storage: PostponeStorage

  constructor(private readonly options: BoxUpdateAgentOptions) {
    this.now = options.now ?? Date.now
    this.mono = options.mono ?? (() => performance.now())
    this.instance = options.instance ?? randomUUID()
    this.storage = options.storage ?? nodeStorage
    ;(options.platform as { setInstallGate?: (gate: InstallGate | null) => void }).setInstallGate?.(this.gate)
    ;(options.platform as { setInstallConfirm?: (confirm: InstallConfirm) => void }).setInstallConfirm?.(this.confirm)
    // The renderer reads the first state itself; only a change is ever pushed.
    this.pushed = JSON.stringify({ ...this.state(), seq: 0 })
  }

  /** Starts polling. Without a configured platform socket nothing is ever polled or sent. */
  start(): void {
    if (this.started || this.disposed || !this.options.platform.configured()) return
    this.started = true
    this.postponeLoaded = this.loadPostpone()
    this.schedule(0)
    this.scheduleAudio(0)
  }

  /**
   * Stops everything and resolves once a queued change to the holds is on disk and a Later already on its way to the host
   * has been answered, or after `DISPOSE_DRAIN_MS`: a hung disk cannot hold the Box open.
   */
  dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      for (const timer of [this.pollTimer, this.noticeTimer, this.audioTimer, this.postponeTimer, this.saveTimer, this.lockTimer]) clearTimeout(timer)
      // Not "no gate": an install that is in flight must still be refused.
      ;(this.options.platform as { setInstallGate?: (gate: InstallGate | null) => void }).setInstallGate?.(
        () => ({ ok: false, error: 'The updater agent has stopped.', code: 'unavailable' }))
      if (this.changeGen !== this.savedGen) void this.persistPostpone()
    }
    const drained = Promise.all([this.fileChain, ...this.deliveries]).then(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, DISPOSE_DRAIN_MS); timer.unref?.() })
    return Promise.race([drained, bound]).finally(() => clearTimeout(timer))
  }

  state(): BoxUpdateAgentState {
    const update = this.update()
    const rollback = update?.rollback
    return {
      seq: this.seq,
      trial: this.heartbeatWanted(),
      notice: this.notice ?? this.updatedNotice,
      rollbackAttention: rollback && !rollback.acknowledged && !this.shownRollbacks.has(rollbackKey(rollback)) ? rollback : null,
      committed: this.committedPhase,
      viewRetired: this.retired,
      postponeError: this.postponeErrorState(),
      manualInstall: this.manualInstallIssue()
    }
  }

  /**
   * Once the updater has accepted `ready` the screen sends `alive` about every 9 s (nominally 10 s), in every phase: the updater counts it only in a
   * trial from this very instance and ignores it otherwise. Nothing here depends on learning that a trial has started.
   */
  private heartbeatWanted(): boolean {
    return this.readyAccepted && !this.disposed
  }

  // ---- reads --------------------------------------------------------------------------------------------------

  /** The last good `update` block, while it still describes the host. */
  private update(): BoxPlatformSnapshot['update'] | null {
    return this.good && this.mono() - this.good.at <= GOOD_MAX_AGE_MS ? this.good.snapshot.update : null
  }

  /** Served to the renderer. Every socket read goes through `read`: never more than one per second; background reads wait out the slow cadence. */
  async snapshot(background: boolean): Promise<BoxResult<BoxPlatformSnapshot>> {
    const { platform } = this.options
    if (!platform.configured()) return platform.snapshot()
    return this.read(background && !this.fast() ? POLL_SLOW_MS : POLL_FAST_MS)
  }

  /** A command is a person's action: it runs now. Only a successful answer carries a snapshot worth remembering. */
  async command(raw: unknown): Promise<BoxResult<BoxPlatformSnapshot>> {
    const type = (raw as { type?: unknown } | null)?.type
    // Later is one operation for the countdown and S23: applied here, before the host or any preflight is asked. The whole
    // command is checked first, so a malformed one has no side effect at all (the platform answers it with invalid-input).
    if (type === 'update-postpone') {
      const parsed = parseCommand(raw)
      // Refused here, before a ticket is taken or the read cache is touched: it never reached the host.
      if (parsed?.type !== 'update-postpone' || parsed.version === undefined) return { ok: false, error: 'Invalid Box platform command.', code: 'invalid-input' }
      return this.later(parsed.version, parsed.requestId)
    }
    if (type === 'update-install') return this.userInstall(raw)
    return this.send_command(raw)
  }

  private async send_command(raw: unknown): Promise<BoxResult<BoxPlatformSnapshot>> {
    const ticket = ++this.ticket
    const result = await this.options.platform.command(raw)
    if (this.disposed) return result
    // An accepted install or rollback takes a new number when it is received: a report or read started before the host took it
    // saw the host from before, and can neither lift the lock nor replace this answer. Other replies keep the start order.
    const type = (raw as { type?: unknown } | null)?.type
    this.apply(result, result.ok && (type === 'update-install' || type === 'rollback') ? ++this.ticket : ticket)
    return result
  }

  /** A manual install: playback is read again first and no background read can start until the request is written. */
  private async userInstall(raw: unknown): Promise<BoxResult<BoxPlatformSnapshot>> {
    this.installHold++
    try {
      this.audioFloor = this.mono()
      await this.freshAudio()
      return await this.send_command(raw)
    } finally {
      this.installHold--
    }
  }

  private async read(maxAgeMs: number): Promise<BoxResult<BoxPlatformSnapshot>> {
    const last = this.lastRead
    if (last) {
      const age = this.mono() - last.at
      // A failure is only ever reused inside the one-second gate; a good answer for as long as the caller allows.
      if (age >= 0 && age < (last.result.ok ? Math.max(maxAgeMs, POLL_FAST_MS) : POLL_FAST_MS)) return last.result
    }
    if (this.reading) return this.reading
    const ticket = ++this.ticket
    const pending = this.options.platform.snapshot().then((result) => {
      this.reading = null
      if (this.disposed) return result
      this.apply(result, ticket)
      // A newer reply was seen while this one was on its way: the caller gets that newer word, good or failed.
      return this.lastRead && this.newest > ticket ? this.lastRead.result : result
    })
    this.reading = pending
    return pending
  }

  /** One reply from the host, in the order the conversations were started. */
  private apply(result: BoxResult<BoxPlatformSnapshot>, ticket: number): void {
    if (ticket < this.applied) return
    const newer = ticket >= this.newest
    if (newer) this.newest = ticket
    if (result.ok) {
      this.applied = ticket
      this.accept(result.value, newer)
      return
    }
    // A level 2 refusal can carry the host's state as it stands: that is the newest word there is, so it counts like an answer.
    const attached = (result as { snapshot?: BoxPlatformSnapshot }).snapshot
    if (attached && result.code !== 'invalid-response') {
      this.applied = ticket
      this.accept(attached, newer)
      return
    }
    if (newer) this.lastRead = { result, at: this.mono() }
    if (result.code === 'invalid-response') {
      // A malformed answer is the newest word of the host: an older success still on its way must not bring the actions back.
      this.applied = Math.max(this.applied, ticket)
      this.retire()
    }
  }

  /** The lock ends when the updater has said nothing valid for `COMMITTED_SILENCE_MS`; every valid answer pushes that out again. */
  private armLockRelease(): void {
    clearTimeout(this.lockTimer)
    if (this.committedPhase === null || this.disposed) return
    const silent = this.good ? this.mono() - this.good.at : 0
    this.lockTimer = setTimeout(() => {
      if (this.committedPhase === null || this.disposed) return
      if ((this.good ? this.mono() - this.good.at : Infinity) < COMMITTED_SILENCE_MS) { this.armLockRelease(); return }
      this.committedPhase = null
      this.publish()
      void this.evaluate()
    }, Math.max(1, COMMITTED_SILENCE_MS - silent))
    this.lockTimer.unref?.()
  }

  private accept(snapshot: BoxPlatformSnapshot, newer = true): void {
    const wasFast = this.fast()
    this.good = { snapshot, at: this.mono() }
    if (newer) this.lastRead = { result: { ok: true, value: snapshot }, at: this.mono() }
    this.retired = false
    const { update } = snapshot
    // The screen is locked for the app that is being replaced. The app that IS the version being installed is already the new
    // one: the host finishing its switch (the answer to its own `ready`) is no reason to lock it.
    this.committedPhase = update.state === 'rollback' || (update.state === 'installing' && update.version !== this.options.appVersion) ? update.state : null
    this.armLockRelease()
    this.seeStaged(update)
    this.confirmPostpone(snapshot)
    this.releaseFailedAttempt(snapshot)
    // A newer word that contradicts the countdown, or the install being decided, withdraws the permission.
    if (this.token && this.eligible(snapshot)?.version !== this.token.version) this.closeNotice()
    // A reply that enters installing or a trial must not wait out a 30 s timer: the first heartbeat is due within 20 s.
    if (!wasFast && this.fast()) this.schedule(POLL_FAST_MS)
    // The screen learns a trial at once, before anything that reads a file.
    this.publish()
    void this.afterSnapshot()
  }

  /** Remembers the staged version. */
  private seeStaged(update: BoxPlatformSnapshot['update']): void {
    if (update.state !== 'staged' || !update.version || update.version === this.stagedSeen) return
    const before = this.stagedSeen
    this.stagedSeen = update.version
    // Seen replaced during this run: whatever an unreadable file holds was about the older one, so it may be written over.
    if (before !== null && this.loadState === 'unreadable') this.adoptOwnHolds()
  }

  /** An install the host accepted that then failed before anything stopped (staged again with a new `update.error`) may be asked for again. */
  private releaseFailedAttempt(snapshot: BoxPlatformSnapshot): void {
    const { update } = snapshot
    const version = update.version
    if (!version || !update.error || (update.error.version !== undefined && update.error.version !== version)) return
    if (!this.attemptError.has(version)) return
    if (this.attemptError.get(version) === (update.error.at ?? null)) return
    this.attemptError.delete(version)
    if (this.attempted.get(version) === Infinity) this.attempted.delete(version)
  }

  /** A malformed answer: whatever was offered on the old state is withdrawn (a committed lock stays on the screen). */
  private retire(): void {
    this.good = null
    this.retired = true
    this.closeNotice()
    this.schedule(POLL_FAST_MS)
    this.publish()
  }

  private fast(): boolean {
    const state = this.update()?.state
    return this.watching || this.notice?.kind === 'countdown' || this.update()?.trial !== undefined || this.retired ||
      state === 'installing' || state === 'rollback'
  }

  private schedule(delay: number): void {
    if (this.disposed || !this.started) return
    clearTimeout(this.pollTimer)
    this.pollTimer = setTimeout(() => { void this.poll() }, delay)
    this.pollTimer.unref?.()
  }

  private async poll(): Promise<void> {
    if (this.disposed) return
    await this.read(0)
    this.schedule(this.fast() ? POLL_FAST_MS : POLL_SLOW_MS)
  }

  /** The System/update page appeared or went away. */
  watch(active: boolean): void {
    this.watching = active
    if (!this.started) return
    const last = this.lastRead?.at ?? -Infinity
    this.schedule(Math.max(0, last + (this.fast() ? POLL_FAST_MS : POLL_SLOW_MS) - this.mono()))
  }

  /** The renderer went away (reload, crash, navigation): what it asked for dies with it, and no screen report counts any more. */
  rendererGone(): void {
    this.readyPending = null
    this.watch(false)
    this.options.idle.invalidate()
    this.closeNotice()
    void this.syncLease()
  }

  /** The machine slept: nothing that was counting down still means anything. A person has to come back. */
  resumed(): void {
    this.closeNotice()
    this.options.idle.input()
    this.lease = null
    void this.refreshAudio()
    void this.syncLease()
  }

  /** The Drive sync scheduler changed phase. */
  syncChanged(): void {
    void this.evaluate()
  }

  // ---- inputs and screen state ----------------------------------------------------------------------------------

  /**
   * A key, press or phone command reached the Box. `navigation`: it only moved between the notice's two buttons; the notice
   * stays (the choice must remain reachable) but it stops being a countdown, because somebody is at the TV.
   */
  input(navigation = false): void {
    this.options.idle.input()
    void this.syncLease()
    if (this.notice?.kind === 'countdown') {
      if (navigation) this.engage()
      else if (this.notice.engaged) { this.cancelToken(); this.closeNotice() } // ordinary input closes a prompt too (F.3)
      else void this.evaluate()
    }
  }

  /** The screen sent a malformed activity report: the calm one before it no longer counts, and no countdown rests on it. */
  invalidContext(): void {
    this.options.idle.invalidate()
    this.closeNotice()
    void this.syncLease()
  }

  private engage(): void {
    const notice = this.notice
    if (notice?.kind !== 'countdown') return
    this.cancelToken()
    this.notice = { ...notice, engaged: true, endsAt: this.now() + notice.countdownMs }
    this.noticeEndsAtMono = this.mono() + notice.countdownMs
    this.armNotice()
    this.publish()
  }

  context(context: BoxActivityContext): void {
    const before = this.options.idle.session()
    this.options.idle.setContext(context)
    void this.syncLease()
    // A song that just ended on the screen: the audio host confirms it (or not) without waiting for its next turn.
    if (before !== 'none' && context.session === 'none') void this.refreshAudio()
    // The screen reports every few seconds: that is also the clock that lets a quiet Box become idle (F.1).
    void this.evaluate()
  }

  // ---- the audio host's view of playback -------------------------------------------------------------------------

  private hostSession(): HostSession {
    if (!this.options.audioSnapshot) return 'none'
    if (!this.audio || !this.audio.ok || this.mono() - this.audio.at > AUDIO_STALE_MS) return 'unknown'
    return this.audio.session
  }

  /** Playback as the strictest of the screen and the audio host says; `unknown` when either has no fresh answer. */
  effectiveSession(): BoxActivityContext['session'] | 'unknown' {
    return strictestSession(this.options.idle.session(), this.hostSession())
  }

  private scheduleAudio(delay: number): void {
    if (!this.options.audioSnapshot || this.disposed || !this.started) return
    clearTimeout(this.audioTimer)
    this.audioTimer = setTimeout(() => {
      // Never begin a read while an install request is being decided or written: it would be overtaken by its own answer.
      if (this.installHold > 0) { this.scheduleAudio(AUDIO_HOLD_RECHECK_MS); return }
      void this.refreshAudio().then(() => this.scheduleAudio(AUDIO_POLL_MS))
    }, delay)
    this.audioTimer.unref?.()
  }

  /** One read of the audio host's playback. Only samples: it never evaluates, so an evaluation can wait for it without waiting on itself. */
  private sampleAudio(): Promise<void> {
    const read = this.options.audioSnapshot
    if (!read) return Promise.resolve()
    if (this.audioReading) return this.audioReading
    const startedAt = this.mono()
    const pending = (async (): Promise<void> => {
      let answer: { session: HostSession; ok: boolean }
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        // A host that does not answer in time is not answering; its late answer is dropped.
        const snapshot = await Promise.race([
          read(),
          new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('audio host timed out')), READY_AUDIO_TIMEOUT_MS); timeout.unref?.() })
        ])
        answer = { session: hostSessionOf(snapshot), ok: true }
      } catch {
        answer = { session: 'unknown', ok: false }
      } finally {
        clearTimeout(timeout)
      }
      if (this.disposed) return
      this.audio = { ...answer, at: this.mono(), startedAt }
    })().finally(() => { this.audioReading = null })
    this.audioReading = pending
    return pending
  }

  /** A read that begins now: one already in flight may have started before the caller needed the answer. */
  private async freshAudio(): Promise<void> {
    while (this.audioReading) await this.audioReading
    await this.sampleAudio()
  }

  /** Sample, then let the lease and the notice react to the new answer. */
  private async refreshAudio(): Promise<void> {
    if (!this.options.audioSnapshot) return
    await this.sampleAudio()
    if (this.disposed) return
    void this.syncLease()
    await this.evaluate()
  }

  /** At the write: the audio answer in hand is the one asked for after this attempt began, and nothing newer is still pending. */
  private audioDecided(): boolean {
    if (!this.options.audioSnapshot) return true
    return !this.audioReading && this.audio !== null && this.audio.ok && this.audio.startedAt >= this.audioFloor
  }

  // ---- reports --------------------------------------------------------------------------------------------------

  /**
   * The first interactive screen painted (second animation frame in the renderer). Sent once the audio host answers and
   * retried, with a growing pause, until the updater accepts it. Never sent without an audio host.
   */
  ready(surface: 'catalog' | 'setup'): BoxResult<{ accepted: boolean }> {
    if (!this.options.platform.configured() || !this.options.audioSnapshot) {
      return { ok: false, error: 'Readiness is reported only on a Box with an audio host and an updater.', code: 'unavailable' }
    }
    if (this.readyAccepted) return { ok: true, value: { accepted: true } }
    this.readyPending = surface
    if (!this.readyLoop) this.readyLoop = this.readyUntilAccepted().finally(() => { this.readyLoop = null })
    return { ok: true, value: { accepted: false } }
  }

  private async readyUntilAccepted(): Promise<void> {
    let delay = READY_RETRY_MS
    const pause = (ms: number): Promise<void> => new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.() })
    while (!this.disposed && !this.readyAccepted) {
      // A host that only speaks level 1 has no use for reports; it may be upgraded while the app runs.
      if (this.options.platform.level() === 1) { await pause(READY_LEVEL_RECHECK_MS); continue }
      // Only the audio answer: readiness never waits for an evaluation, an install or a file.
      await this.sampleAudio()
      if (this.disposed) return
      void this.syncLease()
      void this.evaluate()
      if (!this.audio?.ok || !this.readyPending) {
        // The audio host is still starting: look again soon, at the same pace.
        await pause(READY_RETRY_MS)
        continue
      }
      const reply = await this.send({ event: 'ready', surface: this.readyPending, audio: true })
      // Only a reply that itself speaks level 2 acknowledges a level 2 report; a level 1 answer to a report is no acknowledgement.
      if (reply.ok && reply.value.contract === 2) { this.readyAccepted = true; this.publish(); void this.evaluate(); void this.syncLease(); return }
      if (reply.ok) { this.options.log?.('ready was answered at level 1: waiting for a level 2 host'); await pause(READY_LEVEL_RECHECK_MS); continue }
      this.options.log?.(`ready was not accepted: ${reply.code ?? 'error'}`)
      // The updater refused (not up yet, internal error, ...): the pauses grow to the cap and the loop never ends.
      await pause(delay)
      delay = Math.min(delay * 2, READY_RETRY_MAX_MS)
    }
  }

  /** Heartbeat from the renderer's own timer, about every 9 s once `ready` was accepted. The updater ignores it outside a trial. */
  async alive(): Promise<BoxResult<null>> {
    if (!this.heartbeatWanted()) return { ok: false, error: 'The updater has not accepted this app as ready yet.', code: 'invalid-state' }
    const reply = await this.send({ event: 'alive', seq: ++this.aliveSeq })
    return reply.ok ? { ok: true, value: null } : reply
  }

  private async send(
    fields: { event: 'ready'; surface: 'catalog' | 'setup'; audio: true } | { event: 'alive'; seq: number } |
      { event: 'busy'; reason: 'session' | 'input' | 'download'; ttlMs: number } | { event: 'idle' }
  ): Promise<BoxResult<BoxPlatformSnapshot>> {
    const report = { ...fields, instance: this.instance, version: this.options.appVersion } as BoxReport
    const ticket = ++this.ticket
    const reply = await this.options.platform.report(report)
    if (!this.disposed) this.apply(reply, ticket)
    return reply
  }

  /** Busy lease while a song session is loaded (or a Drive download runs); cleared when both end. */
  private async syncLease(): Promise<void> {
    // One lease conversation at a time; a change that arrives meanwhile is applied right after.
    if (this.leaseBusy) { this.leaseAgain = true; return }
    this.leaseBusy = true
    try {
      do {
        this.leaseAgain = false
        await this.syncLeaseOnce()
      } while (this.leaseAgain && !this.disposed)
    } finally {
      this.leaseBusy = false
    }
  }

  private async syncLeaseOnce(): Promise<void> {
    if (!this.options.platform.configured() || (this.options.platform.level() ?? 0) < 2) return
    const { idle } = this.options
    const screen = idle.session()
    const host = this.hostSession()
    // A paused song that has sat untouched for the paused-idle time no longer holds the Box (F.1); a lease would
    // make the host refuse the very install the idle policy allows (interface F.4, "No live busy lease").
    const pausedIdleMs = this.update()?.policy?.pausedIdleMs
    const holds = (session: HostSession | 'unknown'): boolean => session === 'playing' || session === 'starting' ||
      (session === 'paused' && (pausedIdleMs === undefined || idle.idleMs() < pausedIdleMs))
    const heldBySession = holds(screen) || holds(host)
    // Not knowing is not a reason to let go: the lease only ends when both views say nothing is loaded.
    if (!heldBySession && (screen === 'unknown' || host === 'unknown')) return
    const wanted: 'session' | 'download' | null = heldBySession ? 'session' : idle.background() ? 'download' : null
    const now = this.mono()
    if (wanted && (!this.lease || this.lease.reason !== wanted || now - this.lease.at >= LEASE_RENEW_MS)) {
      const reason = wanted
      const reply = await this.send({ event: 'busy', reason, ttlMs: LEASE_TTL_MS })
      if (reply.ok) this.lease = { reason, at: now }
    } else if (!wanted && this.lease) {
      const reply = await this.send({ event: 'idle' })
      if (reply.ok) this.lease = null
    }
  }

  // ---- notice and automatic install ---------------------------------------------------------------------------------

  async noticeAction(action: BoxUpdateNoticeAction, shown?: string): Promise<BoxResult<null>> {
    const update = this.update()
    // A choice made on a notice for another version than the one now held or counting down says nothing about this one.
    if (shown !== undefined && (action === 'later' || action === 'install-now') &&
      ((this.notice?.kind === 'countdown' && this.notice.version !== shown) || (this.stagedSeen !== null && this.stagedSeen !== shown))) {
      this.options.idle.input()
      return { ok: true, value: null }
    }
    if (action === 'seen') {
      this.updatedNotice = null
      this.publish()
      return { ok: true, value: null }
    }
    if (action === 'rollback-shown') {
      const rollback = update?.rollback
      if (rollback) this.shownRollbacks.add(rollbackKey(rollback))
      this.publish()
      return { ok: true, value: null }
    }
    if (action === 'retry-later') {
      const shownError = this.postponeErrorState()
      if (!shownError) return { ok: true, value: null }
      const { version } = shownError
      // An unreadable file: nobody chose Later just now, so this only reads it again. A saved hold that the read brings in
      // applies and is delivered; without one nothing is put off; still unreadable and the notice stays (Later is offered there).
      if (shownError.unreadable) {
        // Only a hold this read brought in: one already in memory has its own delivery, possibly still on the way.
        if (!(await this.loadPostpone()).includes(version)) return { ok: true, value: null }
        const delivered = await this.deliverPostpone(version)
        return delivered.ok ? { ok: true, value: null } : delivered
      }
      // A Later the host did not confirm: whatever is stuck is tried now, the disk too.
      if (this.loadState === 'unreadable') void this.loadPostpone()
      else if (this.changeGen !== this.savedGen) void this.persistPostpone()
      const reply = this.postpones.has(version) ? await this.deliverPostpone(version) : await this.later(version)
      return reply.ok ? { ok: true, value: null } : reply
    }
    const notice = this.notice
    const version = shown ?? (notice?.kind === 'countdown' ? notice.version : this.token?.version ?? this.lastNoticeVersion)
    if (action === 'later') {
      const reply = await this.later(version ?? null)
      return reply.ok ? { ok: true, value: null } : reply
    }
    // Whatever else the person chose, the countdown is over: an install that is already in flight finds its token cancelled.
    this.cancelToken()
    this.closeNotice()
    if (action === 'dismiss' || action !== 'install-now' || notice?.kind !== 'countdown') return { ok: true, value: null }
    const reply = await this.command({ type: 'update-install', version: notice.version })
    if (!reply.ok) this.attempted.set(notice.version, this.mono() + AUTO_RETRY_MS)
    return reply.ok ? { ok: true, value: null } : reply
  }

  // ---- Later: delivered until the host confirms it -----------------------------------------------------------------

  private postponeFile(): string {
    return join(this.options.userDataDir, 'update-postpone.json')
  }

  /** What the screen's notice about Later says: an unconfirmed choice, or a file of choices that could not be read. */
  private postponeErrorState(): { version: string; unreadable?: true } | null {
    // A Later the owner chose and the host did not confirm.
    const chosen = this.latestPostponeError()
    if (chosen) return { version: chosen }
    // An unreadable file may hold a Later for what is staged: nobody chose anything now, and the screen says only that.
    return this.loadState === 'unreadable' && this.stagedSeen ? { version: this.stagedSeen, unreadable: true } : null
  }

  private latestPostponeError(): string | null {
    let last: string | null = null
    for (const version of this.postponeErrors) last = version
    return last
  }

  /**
   * One read of what a previous run left. Fail closed: anything but a file that is exactly valid, or no file at all next to
   * no leftover of a save, makes the holds unknown, and nothing is recovered from a temporary file. Unknown ends only when
   * the owner presses Try again and the read succeeds, a different version is staged, or the host confirms a postponement.
   */
  private async loadPostpone(): Promise<string[]> {
    const broughtIn: string[] = []
    let saved: SavedHold[]
    try {
      saved = parseHolds(await this.storage.read(this.postponeFile()))
    } catch (error) {
      // Only "there is no file" means there is nothing to hold back.
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') { this.unreadable(error); return broughtIn }
      saved = []
    }
    try {
      if ((await this.storage.list(this.options.userDataDir)).some(isTemporary)) { this.unreadable(new Error('an interrupted save left a temporary file')); return broughtIn }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') { this.unreadable(error); return broughtIn }
    }
    if (this.loadState === 'known') return broughtIn
    for (const hold of saved) {
      if (this.postpones.has(hold.version) || this.ended.has(hold.version)) continue
      if (this.stagedSeen !== null && hold.version !== this.stagedSeen) continue
      // The file holds epoch time; what is left of it becomes a monotonic deadline, so the wall clock cannot move it afterwards.
      const remaining = hold.until - this.now()
      if (!hold.pending && remaining <= 0) continue
      const left = hold.pending ? POSTPONE_INHIBIT_MS : Math.min(remaining, POSTPONE_INHIBIT_MS)
      this.postpones.set(hold.version, { untilMono: this.mono() + left, untilEpoch: hold.until, pending: hold.pending })
      // A Later that never reached the host survived a restart: keep delivering it.
      if (hold.pending) { this.postponeErrors.add(hold.version); broughtIn.push(hold.version) }
    }
    this.becomeKnown()
    if (this.postponeErrors.size > 0) this.schedulePostponeRetry()
    return broughtIn
  }

  private becomeKnown(): void {
    this.loadState = 'known'
    if (this.changeGen !== this.savedGen) void this.persistPostpone()
    void this.evaluate()
    this.publish()
  }

  private unreadable(error: unknown): void {
    if (this.disposed || this.loadState === 'known') return
    this.loadState = 'unreadable'
    this.options.log?.(`could not read the postponements: ${String(error)}`)
    this.publish()
  }

  /** What an unreadable file said no longer matters (the host confirmed a choice, or replaced the version): write ours over it. */
  private adoptOwnHolds(): void {
    this.changeGen++
    this.becomeKnown()
  }

  /**
   * Every change to the postponement file goes through this one chain: a save, or the removal that follows the last hold. Each
   * operation looks at the holds as they are when it runs, so a late removal can never delete what a later save wrote, and two
   * saves never share a temporary file.
   */
  private fileChain: Promise<void> = Promise.resolve()
  private writeSeq = 0

  private persistPostpone(): Promise<void> {
    const run = async (): Promise<void> => {
      // Holds saved by an earlier run are read first, so this write never drops them.
      await this.postponeLoaded
      if (this.loadState !== 'known' || this.savedGen === this.changeGen) return
      const generation = this.changeGen
      let temporary: string | null = null
      try {
        if (this.postpones.size === 0) await this.storage.remove(this.postponeFile())
        else {
          await this.storage.mkdir(this.options.userDataDir)
          temporary = `${this.postponeFile()}.${process.pid}.${++this.writeSeq}.tmp`
          const holds = [...this.postpones].map(([version, hold]) => ({ version, until: Math.floor(hold.untilEpoch), pending: hold.pending }))
          await this.storage.write(temporary, `${JSON.stringify({ holds })}\n`)
          await this.storage.rename(temporary, this.postponeFile())
        }
        this.savedGen = generation
        this.saveDelay = STORAGE_RETRY_MS
        clearTimeout(this.saveTimer)
        void this.evaluate()
        await this.removeStaleTemporaries()
      } catch (error) {
        this.options.log?.(`could not record the postponement: ${String(error)}`)
        if (temporary) await this.storage.remove(temporary).catch(() => undefined)
        this.scheduleSaveRetry()
      }
    }
    const next = this.fileChain.then(run, run)
    this.fileChain = next.catch(() => undefined)
    return next
  }

  /** A save has landed: what an earlier, interrupted one left behind is of no use to anybody (best effort). */
  private async removeStaleTemporaries(): Promise<void> {
    try {
      for (const name of await this.storage.list(this.options.userDataDir)) {
        if (isTemporary(name)) await this.storage.remove(join(this.options.userDataDir, name))
      }
    } catch { /* the next save tries again */ }
  }

  private scheduleSaveRetry(): void {
    if (this.disposed) return
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => { void this.persistPostpone() }, this.saveDelay)
    this.saveTimer.unref?.()
    this.saveDelay = Math.min(this.saveDelay * 2, STORAGE_RETRY_MAX_MS)
  }

  /** Resolves when the saved postponements have been read and every queued change to the file has been written or removed. */
  async postponeFileSettled(): Promise<void> {
    await this.postponeLoaded
    await this.fileChain
  }

  /** A change to the holds: counted, and queued for the disk without anybody waiting for it. */
  private holdsChanged(): void {
    this.changeGen++
    void this.persistPostpone()
  }

  private clearPostpone(version: string): void {
    this.postpones.delete(version)
    this.postponeErrors.delete(version)
    if (this.loadState !== 'known') this.ended.add(version)
    if (this.postponeErrors.size === 0) {
      this.postponeDelay = POSTPONE_RETRY_MS
      clearTimeout(this.postponeTimer)
    }
    this.holdsChanged()
    this.publish()
  }

  /**
   * Later, for one version, from the countdown or from S23. The hold is set (and a countdown for this version ended) before
   * the host is asked about anything; the host's confirmation only ends the delivery, and a refusal never lifts it.
   * Another version's countdown and hold are not touched.
   */
  private async later(version: string | null, requestId?: string): Promise<BoxResult<BoxPlatformSnapshot>> {
    // Choosing Later is a person acting: idle time restarts, so a refused postpone cannot reopen the countdown at once.
    this.options.idle.input()
    if (!version) { this.cancelToken(); this.closeNotice(); return { ok: true, value: this.good?.snapshot ?? staleSnapshot() } }
    if (this.token?.version === version) this.cancelToken()
    if (this.notice?.kind === 'countdown' && this.notice.version === version) this.closeNotice()
    this.ended.delete(version)
    this.postpones.set(version, { untilMono: this.mono() + POSTPONE_INHIBIT_MS, untilEpoch: this.now() + POSTPONE_INHIBIT_MS, pending: true })
    // Saved and delivered side by side: a slow or failing disk must not keep the choice from the host.
    this.holdsChanged()
    // A pending choice, for whatever version, ends any countdown.
    void this.evaluate()
    return this.deliverPostpone(version, requestId)
  }

  private deliverPostpone(version: string, requestId?: string): Promise<BoxResult<BoxPlatformSnapshot>> {
    const delivery = this.deliver(version, requestId)
    const settled = delivery.then(() => undefined, () => undefined)
    this.deliveries.add(settled)
    void settled.then(() => this.deliveries.delete(settled))
    return delivery
  }

  private async deliver(version: string, requestId?: string): Promise<BoxResult<BoxPlatformSnapshot>> {
    const hold = this.postpones.get(version)
    // The caller's own request id goes out on the first delivery; a retry is a new request.
    const reply = await this.send_command({ type: 'update-postpone', version, ...(requestId !== undefined ? { requestId } : {}) })
    if (this.disposed) return reply
    // The reply was ordered with every other one when it arrived (see `apply`): a stale snapshot can not clear or confirm a
    // hold from here. And a hold that was replaced or cleared meanwhile is not this delivery's to change.
    if (!hold || this.postpones.get(version) !== hold) return reply
    if (reply.ok) {
      // The host accepted it: from here the day is the host's, and its snapshot (deferred, postponed) ends the local hold.
      hold.pending = false
      hold.untilMono = this.mono() + POSTPONE_INHIBIT_MS
      hold.untilEpoch = this.now() + POSTPONE_INHIBIT_MS
      this.postponeErrors.delete(version)
      if (this.postponeErrors.size === 0) { clearTimeout(this.postponeTimer); this.postponeDelay = POSTPONE_RETRY_MS }
      if (this.loadState === 'unreadable') this.adoptOwnHolds()
      else this.holdsChanged()
      this.publish()
      return reply
    }
    // Nothing the host (or this app, on losing the capability for a while) answers in refusing proves the version is gone:
    // only a confirmed postponement or another staged version ends the hold. This version's refusal is this version's only.
    this.postponeErrors.delete(version)
    this.postponeErrors.add(version)
    this.schedulePostponeRetry()
    this.publish()
    return reply
  }

  private schedulePostponeRetry(): void {
    if (this.disposed) return
    clearTimeout(this.postponeTimer)
    const delay = this.postponeDelay
    this.postponeDelay = Math.min(delay * 2, POSTPONE_RETRY_MAX_MS)
    this.postponeTimer = setTimeout(() => {
      void (async () => {
        for (const version of [...this.postponeErrors]) await this.deliverPostpone(version)
      })()
    }, delay)
    this.postponeTimer.unref?.()
  }

  private confirmPostpone(snapshot: BoxPlatformSnapshot): void {
    const { update } = snapshot
    for (const version of [...this.postpones.keys()]) {
      if (update.deferred?.reason === 'postponed' && update.version === version) { this.clearPostpone(version); continue }
      // Only a different STAGED version replaces it. A version merely offered as available (even blocked) says nothing about
      // the image the host still holds staged for the one that was postponed (C.3e).
      if (update.state === 'staged' && update.version !== undefined && update.version !== version) this.clearPostpone(version)
    }
    // The host holds the postponement of what is staged: an unreadable file has nothing left to add to it.
    if (this.loadState === 'unreadable' && update.deferred?.reason === 'postponed' && update.version !== undefined &&
      update.version === this.stagedSeen) this.adoptOwnHolds()
  }

  private async afterSnapshot(): Promise<void> {
    if (this.disposed) return
    // The "updated to" line reads a file of its own: nothing else waits for it.
    void this.checkUpdatedMarker().then(() => this.publish())
    void this.syncLease()
    await this.evaluate()
    this.publish()
  }

  /** A phase the app does not know, or a provider that throws, is a Drive that may be busy. */
  private syncBusy(): boolean {
    if (!this.options.syncPhase) return false
    try {
      return !CALM_SYNC.includes(this.options.syncPhase())
    } catch {
      return true
    }
  }

  private pairingBusy(): boolean {
    try {
      return this.options.pairingPending() !== false
    } catch {
      return true
    }
  }

  private removing(): boolean {
    if (!this.options.localBusy) return false
    try {
      return this.options.localBusy() !== false
    } catch {
      return true
    }
  }

  private verdictFor(policy: NonNullable<BoxPlatformSnapshot['update']['policy']>) {
    return this.options.idle.verdict(policy, this.pairingBusy(), { host: this.hostSession(), syncing: this.syncBusy(), removing: this.removing() })
  }

  /**
   * Nothing installs by itself while the holds are not positively known: the file not yet read or unreadable, a change not
   * yet on disk, or any Later the host has not confirmed (whatever version it was for).
   */
  private autoBlocked(): boolean {
    return this.loadState !== 'known' || this.savedGen !== this.changeGen || [...this.postpones.values()].some(hold => hold.pending)
  }

  private eligible(snapshot: BoxPlatformSnapshot | null): { version: string; policy: NonNullable<BoxPlatformSnapshot['update']['policy']> } | null {
    if (!snapshot || this.autoBlocked()) return null
    const { update } = snapshot
    if (!snapshot.available || !snapshot.capabilities.updates || snapshot.contract === 1 || !update.policy) return null
    if (update.policy.install !== 'auto' || update.state !== 'staged' || update.deferred || update.blocked || !update.version) return null
    const retryAt = this.attempted.get(update.version)
    if (!this.readyAccepted || (retryAt !== undefined && this.mono() < retryAt)) return null
    // An install the host accepted can still fail before anything stops (disk, state copy, a missing kept image): the version
    // then comes back as `staged` with `error`. It is not tried again by itself until a newer successful check clears it.
    if (update.error && (update.error.version === undefined || update.error.version === update.version) &&
      !(update.lastCheck && update.lastCheck.at > (update.error.at ?? Infinity) && update.lastCheck.result !== 'error')) return null
    // A Later the host confirmed keeps its day.
    const hold = this.postpones.get(update.version)
    if (hold && this.mono() < hold.untilMono) return null
    return { version: update.version, policy: update.policy }
  }

  /**
   * The one decision: asked by the platform service on the reply of its last read and again as it writes the request.
   * Everything here reads live state synchronously; nothing awaits between the answer and the send.
   */
  private readonly gate: InstallGate = ({ source, version }, snapshot) => {
    const refuse = (error: string, code: string): { ok: false; error: string; code: string } => {
      this.gateRefusal = code
      return { ok: false, error, code }
    }
    if (this.disposed) return refuse('The updater agent has stopped.', 'unavailable')
    if (!this.readyAccepted) return refuse('The updater has not accepted this app as ready yet.', 'not-ready')
    // The audio answer must be one asked for after this attempt began, with no newer read still outstanding.
    if (!this.audioDecided()) return refuse('Playback is being read again.', 'playback-unknown')
    const session = this.effectiveSession()
    if (session === 'unknown') return refuse('Playback state is not known.', 'playback-unknown')
    if (session === 'playing' || session === 'starting') return refuse('Playback is active.', 'playback-active')
    if (source === 'user') {
      // A person asking is exempt from the idle time and the automatic policy, not from a song being loaded.
      if (session === 'paused') return refuse('A song is loaded; stop it first.', 'playback-active')
      return { ok: true, idleMs: this.options.idle.idleMs() }
    }
    // Both the reply just read and the newest word applied since (a report's answer, or the snapshot a refusal carried, can
    // overtake it) must still allow it, and the Box must be idle under the thresholds of both.
    const eligible = this.eligible(snapshot)
    const newest = this.eligible(this.freshSnapshot())
    if (!eligible || eligible.version !== version || !newest || newest.version !== version || this.retired) {
      return refuse('The staged version is no longer eligible for an automatic install.', 'not-eligible')
    }
    const token = this.token
    if (!token || token.cancelled || token.version !== version) return refuse('The countdown was cancelled.', 'cancelled')
    const verdict = this.verdictFor(eligible.policy)
    if (!verdict.idle) return refuse(`The Box is not idle (${verdict.blocker}).`, 'not-idle')
    const latest = this.verdictFor(newest.policy)
    if (!latest.idle) return refuse(`The Box is not idle (${latest.blocker}).`, 'not-idle')
    return { ok: true, idleMs: latest.idleMs }
  }

  /** What a manual Install would meet in main right now (the screen mirrors it): readiness, then playback. */
  private manualInstallIssue(): { ok: true } | { ok: false; code: string } {
    if (!this.options.platform.configured()) return { ok: false, code: 'unavailable' }
    if (!this.readyAccepted) return { ok: false, code: 'not-ready' }
    const session = this.effectiveSession()
    if (session === 'unknown') return { ok: false, code: 'playback-unknown' }
    if (session !== 'none') return { ok: false, code: 'playback-active' }
    return { ok: true }
  }

  /** The screen's word at the end of the countdown; `null` when it gave none in time. */
  private readonly confirm: InstallConfirm = async () => {
    const ask = this.options.confirmQuiet
    if (!ask) return null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const answer = await Promise.race([
        ask(this.noticeId),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), QUIET_CHECK_MS); timer.unref?.() })
      ])
      return typeof answer === 'boolean' ? answer : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /** The screen says the countdown notice is on it: only now does the time start to run. */
  noticeShown(id: number): void {
    const notice = this.notice
    if (notice?.kind !== 'countdown' || notice.engaged || notice.id !== id || Number.isFinite(this.noticeEndsAtMono)) return
    this.notice = { ...notice, endsAt: this.now() + notice.countdownMs }
    this.noticeEndsAtMono = this.mono() + notice.countdownMs
    this.armNotice()
    this.publish()
  }

  private cancelToken(): void {
    if (this.token) this.token.cancelled = true
    this.token = null
  }

  private async evaluate(): Promise<void> {
    if (this.disposed || this.firing) return
    const snapshot = this.freshSnapshot()
    const eligible = this.eligible(snapshot)
    const idle = eligible ? this.verdictFor(eligible.policy) : null
    const notice = this.notice
    if (notice?.kind === 'countdown' && notice.engaged) {
      // A person is deciding: it never installs by itself, only goes away when the version is gone or the prompt ran its course.
      if (!eligible || eligible.version !== notice.version || this.mono() >= this.noticeEndsAtMono) this.closeNotice()
    } else if (notice?.kind === 'countdown') {
      if (!eligible || eligible.version !== notice.version || !idle?.idle) this.closeNotice()
      else if (this.mono() >= this.noticeEndsAtMono) await this.fire(notice.version)
    } else if (eligible && idle?.idle && Number.isFinite(eligible.policy.countdownMs)) {
      // Playback is known right now, not as of the last poll: ask again first (a host that does not answer ends the matter).
      if (this.options.audioSnapshot && !(this.audio?.ok && this.mono() - this.audio.at <= AUDIO_OPEN_FRESH_MS)) {
        void this.refreshAudio()
        return
      }
      this.notice = { kind: 'countdown', id: ++this.noticeId, version: eligible.version, endsAt: this.now() + eligible.policy.countdownMs, countdownMs: eligible.policy.countdownMs }
      // Shown as a full countdown; it starts to run when the screen says the notice is up (`noticeShown`).
      this.noticeEndsAtMono = Infinity
      this.token = { version: eligible.version, cancelled: false }
      this.lastNoticeVersion = eligible.version
      this.armNotice()
      this.schedule(0)
    }
    this.publish()
  }

  private armNotice(): void {
    clearTimeout(this.noticeTimer)
    if (this.notice?.kind !== 'countdown' || !Number.isFinite(this.noticeEndsAtMono)) return
    this.noticeTimer = setTimeout(() => { void this.evaluate() }, Math.max(0, this.noticeEndsAtMono - this.mono()))
    this.noticeTimer.unref?.()
  }

  /** The countdown closes (and its token is cancelled) unless the caller is the install that owns the token. */
  private closeNotice(keepToken = false): void {
    clearTimeout(this.noticeTimer)
    if (!keepToken) this.cancelToken()
    this.notice = null
    this.publish()
  }

  /**
   * The countdown ran out with the Box still idle: ask once. The platform service does the last read and runs `gate`
   * against that very reply, so input, pairing, Later, sync and a newly deferred snapshot all count up to the write.
   */
  private async fire(version: string): Promise<void> {
    if (this.firing) return
    this.firing = version
    this.installHold++
    try {
      this.closeNotice(true)
      this.gateRefusal = null
      // Playback is read again now (and a background read cannot start until the request is written): the answer from before
      // the countdown, or a read still in flight, says nothing about the moment of the install.
      this.audioFloor = this.mono()
      await this.freshAudio()
      const reply = await this.options.platform.autoInstall(version, this.options.idle.idleMs())
      // A refusal can carry the host's state as it stands (`invalid-state`, `not-idle`): that is the newest word, learned at once.
      if (!reply.ok && (reply as { snapshot?: unknown }).snapshot && !this.disposed) this.apply(reply, ++this.ticket)
      if (reply.ok) {
        // Accepted: this process asks for the same version again only after an attempt that failed before it stopped anything.
        this.attempted.set(version, Infinity)
        this.attemptError.set(version, this.good?.snapshot.update.version === version ? this.good.snapshot.update.error?.at ?? null : null)
        if (!this.disposed) this.apply(reply, ++this.ticket)
      } else if (reply.code === 'not-quiet') {
        // Somebody touched the screen and the report of it has not arrived: that is input.
        this.options.idle.input()
        this.options.log?.(`automatic install of ${version} was withdrawn: the screen was touched`)
      } else if (this.gateRefusal === null) {
        // Refused by the host or lost on the way: wait before the next countdown instead of asking again at once.
        this.attempted.set(version, this.mono() + AUTO_RETRY_MS)
        this.options.log?.(`automatic install of ${version} was not accepted: ${reply.code ?? 'error'}`)
      } else {
        this.options.log?.(`automatic install of ${version} was withdrawn: ${this.gateRefusal}`)
      }
    } finally {
      this.installHold--
      this.cancelToken()
      this.firing = null
    }
  }

  private freshSnapshot(): BoxPlatformSnapshot | null {
    return this.update() ? this.good!.snapshot : null
  }

  // ---- "Updated to version X" ------------------------------------------------------------------------------------

  private seenFile(): string {
    return join(this.options.userDataDir, 'update-seen.json')
  }

  private async writeSeen(version: string): Promise<void> {
    try {
      await mkdir(this.options.userDataDir, { recursive: true })
      const temporary = `${this.seenFile()}.${process.pid}.tmp`
      await writeFile(temporary, `${JSON.stringify({ version })}\n`, { mode: 0o600 })
      await rename(temporary, this.seenFile())
    } catch (error) {
      this.options.log?.(`could not record the seen version: ${String(error)}`)
    }
  }

  private async checkUpdatedMarker(): Promise<void> {
    const snapshot = this.freshSnapshot()
    if (this.seenMarkerChecked || !snapshot || snapshot.update.state === 'trial' || snapshot.update.state === 'unavailable' ||
      (snapshot.update.rollback && !snapshot.update.rollback.acknowledged)) return
    this.seenMarkerChecked = true
    const current = snapshot.update.currentVersion
    let seen: string | null = null
    try {
      const parsed = JSON.parse(await readFile(this.seenFile(), 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string') seen = parsed.version
    } catch { /* first start or unreadable: record silently */ }
    if (seen === current) return
    const order = seen === null ? null : compareVersions(seen, current)
    // Recorded as soon as it is shown: a restart right after must not tell the singer twice.
    if (order !== null && order < 0) this.updatedNotice = { kind: 'updated', version: current }
    await this.writeSeen(current)
  }

  /** Every change is numbered, so the screen can tell an older answer from a newer push. */
  private publish(): void {
    const state = this.state()
    const text = JSON.stringify({ ...state, seq: 0 })
    if (text === this.pushed) return
    this.pushed = text
    this.seq++
    this.options.push({ ...state, seq: this.seq })
  }
}

/** The value a Later with nothing to postpone answers with (the caller only looks at `ok`). */
function staleSnapshot(): BoxPlatformSnapshot {
  return {
    available: false, capabilities: { wifi: false, updates: false, reboot: false, reset: false },
    connectivity: { interfaces: [], internet: 'unknown' }, network: { state: 'unavailable' }, update: { state: 'unavailable', currentVersion: '' }
  }
}
