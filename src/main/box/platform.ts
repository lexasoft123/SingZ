import { randomUUID } from 'node:crypto'
import { createConnection, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import boxLevels from '../../../resources/linux/box-levels.json'
import type {
  BoxPlatformCommand, BoxPlatformCommandType, BoxPlatformSnapshot, BoxResult, BoxSessionState, BoxUpdateInstallPolicy
} from '../../shared/box-contract'
import { boundedText, exactKeys, parsePlatformAnswer, record, type SnapshotContext } from './platform-parse'

const MAX_RESPONSE_BYTES = 64 * 1024
const COMMANDS: readonly BoxPlatformCommandType[] = [
  'wifi-start', 'wifi-cancel', 'update-check', 'update-stage', 'update-install', 'update-postpone', 'update-retry',
  'rollback', 'rollback-ack', 'set-install-policy', 'reboot', 'reset'
]
/** The host never does these (interface D.6): the answer would be `unsupported-command`, so nothing is sent. */
const NEVER: readonly BoxPlatformCommandType[] = ['reboot', 'reset']
const UPDATE_COMMANDS: readonly BoxPlatformCommandType[] = [
  'update-check', 'update-stage', 'update-install', 'update-postpone', 'update-retry', 'rollback', 'rollback-ack', 'set-install-policy'
]
/** Commands that end a song or restart the audio host. */
const NEEDS_NO_PLAYBACK: readonly BoxPlatformCommandType[] = ['update-install', 'rollback']
const failure = <T>(error: string, code: string): BoxResult<T> => ({ ok: false, error, code })

/** The app's own levels come from the one file the image labels and the manifest are built from. */
export const BOX_CONTRACT_MIN: number = boxLevels.contractMin
export const BOX_CONTRACT_MAX: number = boxLevels.contractMax

export type BoxReport =
  | { event: 'ready'; instance: string; version: string; surface: 'catalog' | 'setup'; audio: true }
  | { event: 'alive'; instance: string; version: string; seq: number }
  | { event: 'busy'; instance: string; version: string; reason: 'session' | 'input' | 'download'; ttlMs: number }
  | { event: 'idle'; instance: string; version: string }

export type BoxPlatformOptions = {
  socketPath?: string
  currentVersion: string
  timeoutMs?: number
  interfaceSnapshot?: typeof networkInterfaces
  now?: () => number
  contractMin?: number
  contractMax?: number
  /** Playback as the screen last reported it. Without it `update-install` and `rollback` are refused (fail closed). */
  session?: () => BoxSessionState | 'unknown'
  /** Milliseconds since the last input, for `update-install` with source `user`. */
  idleMs?: () => number
}

export type CommandIssue = { error: string; code: string }

/** `true`: the screen saw no input since it showed the notice. `false`: it did. `null`: it did not answer in time. */
export type InstallConfirm = () => Promise<boolean | null>

/**
 * The one place an install is allowed or refused, asked twice for every `update-install`: once on the reply of the last
 * serialized snapshot read, and again at the point of no return. For an automatic install that is the screen's answer to
 * the final question, asked only on the connected socket: the gate, the request and the write follow it in the same task
 * (promise continuations only, no timer, no file, no socket in between). The answer carries the idle time measured then.
 */
export type InstallGate = (
  request: { source: 'user' | 'auto'; version: string }, snapshot: BoxPlatformSnapshot
) => { ok: true; idleMs: number } | { ok: false; error: string; code: string }

/**
 * State, capability and playback guards for one command against a fresh snapshot (interface D.6, F.4).
 * `snapshot` is what the host just said, not what the screen last showed.
 */
export function commandIssue(
  command: BoxPlatformCommand, snapshot: BoxPlatformSnapshot, session: BoxSessionState | 'unknown', source: 'user' | 'auto' = 'user'
): CommandIssue | null {
  const { update } = snapshot
  if (update.state === 'installing' || update.state === 'rollback') {
    return { error: 'Installation or rollback is in progress; platform changes are locked.', code: 'update-committed' }
  }
  if (!snapshot.available) return { error: 'The Box platform service is currently unavailable.', code: 'unavailable' }
  // Never supported, whatever flags a host sends: the updater has no reboot, reset or Wi-Fi.
  if (NEVER.includes(command.type)) return { error: 'The Box host does not support that operation.', code: 'unsupported' }
  if (command.type.startsWith('wifi-')) {
    if ((snapshot.contract ?? 1) >= 2) return { error: 'Wi-Fi control is unavailable on this Box.', code: 'unsupported' }
    return snapshot.capabilities.wifi ? null : { error: 'Wi-Fi control is unavailable on this Box.', code: 'unsupported' }
  }
  if (!UPDATE_COMMANDS.includes(command.type)) return { error: 'The Box host does not support that operation.', code: 'unsupported' }
  if (snapshot.contract === 1) return { error: 'Updates need a newer app version.', code: 'unsupported' }
  if (!snapshot.capabilities.updates) return { error: 'Version updates are unavailable on this Box.', code: 'unsupported' }
  if (NEEDS_NO_PLAYBACK.includes(command.type)) {
    if (session === 'playing' || session === 'starting') return { error: 'Playback is active.', code: 'playback-active' }
    // A manual action is itself recent input, so a paused song still counts; the automatic path judges a paused song by F.1.
    if (session === 'paused' && source === 'user') return { error: 'A song is loaded; stop it first.', code: 'playback-active' }
    if (session === 'unknown') return { error: 'Playback state is not known.', code: 'playback-unknown' }
  }
  const invalidState = (): CommandIssue => ({ error: `The ${command.type} command is not allowed in state ${update.state}.`, code: 'invalid-state' })
  const mismatch = (): CommandIssue => ({ error: 'The version on screen is no longer the one the Box holds.', code: 'version-mismatch' })
  switch (command.type) {
    case 'update-check':
      return ['unavailable', 'checking', 'staging', 'trial'].includes(update.state) ? invalidState() : null
    case 'update-stage':
      return update.state !== 'available' || update.blocked ? invalidState() : update.version === command.version ? null : mismatch()
    case 'update-install':
      if (update.state !== 'staged' || update.blocked) return invalidState()
      return update.version === command.version ? null : mismatch()
    case 'update-postpone':
      return update.state !== 'staged' ? invalidState() : update.version === command.version ? null : mismatch()
    case 'update-retry':
      if (update.blocked?.reason !== 'failed-version') return invalidState()
      return update.blocked.version === command.version ? null : mismatch()
    case 'rollback':
      if (!['idle', 'available', 'staged', 'error'].includes(update.state) || !update.previous) return invalidState()
      return update.previous.version === command.version ? null : mismatch()
    case 'rollback-ack':
      if (!update.rollback) return invalidState()
      return update.rollback.failedVersion === command.failedVersion ? null : mismatch()
    default:
      return null
  }
}

export class BoxPlatformService {
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly range: { min: number; max: number }
  private operations: Promise<void> = Promise.resolve()
  private negotiated: number | null = null
  private last: { snapshot: BoxPlatformSnapshot; at: number } | null = null
  private gate: InstallGate | null = null
  private confirm: InstallConfirm | null = null
  /** Versions whose install the host accepted in this process: asked once, by whichever path got there first. */
  private readonly requested = new Map<string, number | null>()

  constructor(private readonly options: BoxPlatformOptions) {
    this.timeoutMs = Math.max(1000, Math.min(3000, options.timeoutMs ?? 2000))
    this.now = options.now ?? Date.now
    this.range = { min: options.contractMin ?? BOX_CONTRACT_MIN, max: options.contractMax ?? BOX_CONTRACT_MAX }
  }

  /** The update agent decides every install here; without a gate only the playback guard applies (tests, tools). */
  setInstallGate(gate: InstallGate | null): void {
    this.gate = gate
  }

  /** Asked, for an automatic install only, between the last read and the write. */
  setInstallConfirm(confirm: InstallConfirm | null): void {
    this.confirm = confirm
  }

  /** Contract level of the last good answer; null before one arrived. */
  level(): number | null {
    return this.negotiated
  }

  /** The last good snapshot and when it arrived (the service's own clock). */
  lastSnapshot(): { snapshot: BoxPlatformSnapshot; at: number } | null {
    return this.last
  }

  configured(): boolean {
    return Boolean(this.options.socketPath)
  }

  snapshot(): Promise<BoxResult<BoxPlatformSnapshot>> {
    return this.serial(() => this.requestSnapshot({ contract: this.range.max, type: 'snapshot' }))
  }

  /** The renderer's path: the host always sees `source: "user"` and the measured idle time. */
  command(raw: unknown): Promise<BoxResult<BoxPlatformSnapshot>> {
    return this.serial(async () => {
      const command = parseCommand(raw)
      if (!command) return failure('Invalid Box platform command.', 'invalid-input')
      return this.runCommand(command, 'user')
    })
  }

  /** The agent's path after the countdown: the idle time was measured by the main process just now. */
  autoInstall(version: string, idleMs = 0): Promise<BoxResult<BoxPlatformSnapshot>> {
    return this.serial(() => this.runCommand({ type: 'update-install', version }, 'auto', idleMs))
  }

  /**
   * One report (D.6). It never waits behind a command or snapshot and is never locked by `installing` or `rollback`:
   * the updater must keep hearing from a live app. A host that answered at level 1 is not sent reports.
   */
  async report(report: BoxReport): Promise<BoxResult<BoxPlatformSnapshot>> {
    if (!this.options.socketPath) return failure('No Box platform service is configured.', 'unavailable')
    if (this.negotiated !== null && this.negotiated < 2) return failure('The Box host does not accept reports.', 'unsupported')
    const { event, instance, version, ...rest } = report
    return this.requestSnapshot({ contract: this.range.max, type: 'report', report: { event, instance, version, ...rest } }, false)
  }

  private async runCommand(
    command: BoxPlatformCommand, source: 'user' | 'auto', measuredIdleMs?: number
  ): Promise<BoxResult<BoxPlatformSnapshot>> {
    if (NEVER.includes(command.type)) {
      return failure('This platform adapter does not support that operation.', 'unsupported')
    }
    if (!this.options.socketPath) return failure('No Box platform service is configured.', 'unavailable')
    const current = await this.requestSnapshot({ contract: this.range.max, type: 'snapshot' })
    if (!current.ok) return current
    const issue = commandIssue(command, current.value, this.options.session?.() ?? 'unknown', source)
    if (issue) return failure(issue.error, issue.code)
    const gated = command.type === 'update-install' && command.version !== undefined ? this.gate : null
    if (command.type === 'update-install' && command.version !== undefined && this.requested.has(command.version)) {
      return failure('This version was already handed to the installer.', 'already-requested')
    }
    const decide = (): { ok: true; idleMs: number } | { ok: false; error: string; code: string } => gated
      ? gated({ source, version: command.version as string }, current.value)
      : { ok: true, idleMs: measuredIdleMs ?? this.options.idleMs?.() ?? 0 }
    if (gated) {
      const first = decide()
      if (!first.ok) return failure(first.error, first.code)
    }
    const level = current.value.contract ?? this.range.max
    if (level < 2) {
      // Frozen level 1 request shape; only Wi-Fi gets here (commandIssue refuses the rest).
      return this.requestSnapshot({ type: 'command', command: { type: command.type, ...(command.requestId ? { requestId: command.requestId } : {}) } })
    }
    const requestId = command.requestId ?? randomUUID()
    const wire: Record<string, unknown> = { type: command.type, requestId }
    switch (command.type) {
      case 'update-install':
        wire.version = command.version
        wire.source = source
        break
      case 'rollback':
        wire.version = command.version
        wire.source = 'user'
        break
      case 'update-stage': case 'update-postpone': case 'update-retry':
        wire.version = command.version
        break
      case 'rollback-ack':
        wire.failedVersion = command.failedVersion
        break
      case 'set-install-policy':
        wire.policy = command.policy
        break
      default:
        break
    }
    // An automatic install asks the screen its last question on the connected socket (nothing is awaited after the answer).
    const finalQuestion = command.type === 'update-install' && source === 'auto' && command.version !== undefined && this.confirm ? this.confirm : null
    const reply = await this.requestSnapshot(() => {
      if (command.type !== 'update-install') return { contract: this.range.max, type: 'command', command: wire }
      // Built at write time: the idle time and every agent row are judged now, not when the preflight answered.
      const last = decide()
      if (!last.ok) return { error: last.error, code: last.code }
      if (!Number.isFinite(last.idleMs)) return { error: 'The idle time is not known.', code: 'not-idle' }
      return { contract: this.range.max, type: 'command', command: { ...wire, idleMs: Math.max(0, Math.floor(last.idleMs)) } }
    }, true, finalQuestion)
    if (reply.ok) this.afterCommand(command, reply.value)
    return reply
  }

  private afterCommand(command: BoxPlatformCommand, snapshot: BoxPlatformSnapshot): void {
    if (command.type === 'update-install' && command.version !== undefined) this.requested.set(command.version, failedAttemptAt(snapshot, command.version))
    // A retry or an acknowledged rollback makes the version a fresh candidate; so does any other version appearing.
    if (command.type === 'update-retry' || command.type === 'rollback-ack') this.requested.clear()
    const version = snapshot.update.version
    for (const held of [...this.requested.keys()]) {
      if (version !== undefined && version !== held && (snapshot.update.state === 'staged' || snapshot.update.state === 'available')) this.requested.delete(held)
    }
  }

  private serial<T>(operation: () => Promise<BoxResult<T>>): Promise<BoxResult<T>> {
    const result = this.operations.then(operation, operation)
    this.operations = result.then(() => undefined, () => undefined)
    return result
  }

  private unavailable(reason: string): BoxPlatformSnapshot {
    return {
      available: false,
      capabilities: { wifi: false, updates: false, reboot: false, reset: false },
      connectivity: { interfaces: this.privateInterfaces(), internet: 'unknown' },
      network: { state: 'unavailable' },
      update: { state: 'unavailable', currentVersion: this.options.currentVersion },
      reason
    }
  }

  private async requestSnapshot(
    request: Record<string, unknown> | (() => Record<string, unknown> | CommandIssue), remember = true, finalQuestion: InstallConfirm | null = null
  ): Promise<BoxResult<BoxPlatformSnapshot>> {
    if (!this.options.socketPath) return { ok: true, value: this.unavailable('No Box platform service is configured.') }
    const response = await this.socketRequest(request, finalQuestion)
    if (!response.ok) return response
    const context: SnapshotContext = {
      now: this.now(), privateInterfaces: () => this.privateInterfaces(), privateAddress
    }
    const answer = parsePlatformAnswer(response.value, this.range, context)
    if (!answer.ok) {
      if (answer.code !== 'invalid-response' && answer.snapshot) this.remember(answer.snapshot, answer.level, remember)
      const refused = failure<BoxPlatformSnapshot>(answer.error, answer.code === 'invalid-response' ? 'invalid-response' : answer.level >= 2 ? answer.code : 'platform-error')
      // A level 2 refusal can carry the host's state as it is now: the caller sees it, it is the newest word there is.
      return answer.code !== 'invalid-response' && answer.snapshot ? Object.assign(refused, { snapshot: answer.snapshot }) : refused
    }
    this.remember(answer.snapshot, answer.level, remember)
    return { ok: true, value: answer.snapshot }
  }

  private remember(snapshot: BoxPlatformSnapshot, level: number, store: boolean): void {
    this.negotiated = level
    // An accepted install that shows up again as staged with a NEW update.error failed before it stopped anything (C.3e):
    // the version is no longer "already handed over", so the owner can install it again.
    for (const [held, acceptedWith] of [...this.requested]) {
      const failedAt = failedAttemptAt(snapshot, held)
      if (failedAt !== null && failedAt !== acceptedWith) this.requested.delete(held)
    }
    if (store) this.last = { snapshot, at: this.now() }
  }

  private privateInterfaces(): { name: string; address: string }[] {
    const interfaces = (this.options.interfaceSnapshot ?? networkInterfaces)()
    const result: { name: string; address: string }[] = []
    for (const [name, addresses] of Object.entries(interfaces)) {
      for (const item of addresses ?? []) {
        if (item.family !== 'IPv4' || item.internal || !privateAddress(item.address)) continue
        if (result.length < 32 && boundedText(name, 128)) result.push({ name, address: item.address })
      }
    }
    return result
  }

  private socketRequest(
    build: Record<string, unknown> | (() => Record<string, unknown> | CommandIssue), finalQuestion: InstallConfirm | null = null
  ): Promise<BoxResult<unknown>> {
    const socketPath = this.options.socketPath
    if (!socketPath) return Promise.resolve(failure('No Box platform service is configured.', 'unavailable'))
    return new Promise((resolveResult) => {
      const socket = createConnection(socketPath)
      let buffer = ''
      let settled = false
      const finish = (result: BoxResult<unknown>): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolveResult(result)
      }
      const timer = setTimeout(() => finish(failure('Box platform service timed out.', 'platform-timeout')), this.timeoutMs)
      timer.unref()
      socket.setEncoding('utf8')
      const write = (): void => {
        if (settled) return
        const payload = typeof build === 'function' ? build() : build
        // A refusal at write time never reaches the wire.
        if ('code' in payload && 'error' in payload && typeof payload.code === 'string' && !('type' in payload)) {
          finish(failure(String(payload.error), payload.code))
          return
        }
        socket.write(`${JSON.stringify(payload)}\n`)
      }
      socket.on('connect', () => {
        if (!finalQuestion) { write(); return }
        // The point of no return: the screen's answer. Whatever the answer, `write` runs in the very task that received it, so
        // the gate and the request see the newest state; a closed or timed out socket is never written to.
        void finalQuestion().then((quiet) => {
          if (settled) return
          if (quiet !== true) finish(failure('The screen did not confirm that nobody is using the Box.', quiet === false ? 'not-quiet' : 'no-answer'))
          else write()
        }, () => finish(failure('The screen did not answer.', 'no-answer')))
      })
      socket.on('data', (chunk: string) => {
        if (Buffer.byteLength(buffer + chunk, 'utf8') > MAX_RESPONSE_BYTES) {
          finish(failure('Box platform response exceeded 64 KiB.', 'invalid-response'))
          return
        }
        buffer += chunk
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        const line = buffer.slice(0, newline)
        try {
          finish({ ok: true, value: JSON.parse(line) })
        } catch {
          finish(failure('Box platform response was not valid JSON.', 'invalid-response'))
        }
      })
      socket.on('error', (error) => finish(failure(`Box platform service failed: ${error.message}`, 'platform-error')))
      socket.on('close', () => finish(failure('Box platform service closed without a response.', 'platform-error')))
    })
  }
}

/** What the renderer may send. Arguments are checked per command; unknown keys are refused. */
export function parseCommand(raw: unknown): BoxPlatformCommand | null {
  if (!record(raw) || typeof raw.type !== 'string' || !(COMMANDS as readonly string[]).includes(raw.type)) return null
  const type = raw.type as BoxPlatformCommandType
  const argument = ((): string | null => {
    switch (type) {
      case 'update-stage': case 'update-install': case 'update-postpone': case 'update-retry': case 'rollback': return 'version'
      case 'rollback-ack': return 'failedVersion'
      case 'set-install-policy': return 'policy'
      default: return null
    }
  })()
  if (!exactKeys(raw, ['type'], argument ? ['requestId', argument] : ['requestId'])) return null
  if (raw.requestId !== undefined && !boundedText(raw.requestId, 128)) return null
  const command: BoxPlatformCommand = { type, ...(raw.requestId !== undefined ? { requestId: raw.requestId as string } : {}) }
  if (argument === null) return command
  if (argument === 'policy') {
    if (raw.policy !== 'auto' && raw.policy !== 'confirm') return null
    command.policy = raw.policy as BoxUpdateInstallPolicy
    return command
  }
  if (!boundedText(raw[argument], 128)) return null
  command[argument as 'version' | 'failedVersion'] = raw[argument] as string
  return command
}

export function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const parts = address.split('.').map(Number)
    return parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168)
  }
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase()
    return /^(fc|fd)/.test(normalized)
  }
  return false
}

/** The `at` of the update.error the snapshot shows for this version, or null. */
function failedAttemptAt(snapshot: BoxPlatformSnapshot, version: string): number | null {
  const { update } = snapshot
  if (update.version !== version || !update.error || (update.error.version !== undefined && update.error.version !== version)) return null
  return update.error.at ?? null
}
