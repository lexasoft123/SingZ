import { isIP } from 'node:net'
import type {
  BoxPlatformSnapshot, BoxUpdateInfo, BoxUpdateRollback, BoxUpdateState, BoxUpdateStep
} from '../../shared/box-contract'

/** Parsing of the host's answers at contract level 1 (frozen, strict) and level 2 (box-updates interface D.3-D.5). */

export const UPDATE_STATES: readonly BoxUpdateState[] = [
  'unavailable', 'idle', 'checking', 'available', 'staging', 'staged', 'installing', 'trial', 'rollback', 'error'
]
const LEVEL1_STATES: readonly BoxUpdateState[] = ['unavailable', 'idle', 'checking', 'available', 'staging', 'staged', 'installing', 'rollback', 'error']
const STEPS: readonly BoxUpdateStep[] = ['download', 'verify', 'load', 'stop', 'switch', 'start', 'health', 'restore']

export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export const exactKeys = (value: Record<string, unknown>, keys: string[], optional: string[] = []): boolean => {
  const actual = Object.keys(value)
  return actual.every((key) => keys.includes(key) || optional.includes(key)) &&
    keys.every((key) => Object.hasOwn(value, key))
}
export const boundedText = (value: unknown, maximum = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum && !CONTROL.test(value)
/** C0, DEL and C1 (U+0080-U+009F, which includes NEL, U+0085): none of them has any business in a name, a version or a reason. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const booleanRecord = (value: unknown, keys: string[]): value is Record<string, boolean> =>
  record(value) && exactKeys(value, keys) && keys.every((key) => typeof value[key] === 'boolean')
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const positive = (value: unknown): value is number => count(value) && value > 0
const oneOf = <T extends string>(value: unknown, values: readonly T[]): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value)
const NETWORK_STATES = ['unavailable', 'disconnected', 'connected', 'connecting', 'error'] as const
const CODE = /^[a-z][a-z0-9-]{0,63}$/

export type SnapshotContext = {
  now: number
  privateInterfaces: () => { name: string; address: string }[]
  privateAddress: (address: string) => boolean
}

export type ParsedAnswer =
  | { ok: true; level: number; snapshot: BoxPlatformSnapshot }
  | { ok: false; level: number; code: string; error: string; snapshot?: BoxPlatformSnapshot }

const invalid = (error = 'Box platform service returned an invalid response.'): ParsedAnswer =>
  ({ ok: false, level: 0, code: 'invalid-response', error })

/**
 * One host answer. A level 1 answer has no `contract` key; a level 2 answer carries it. The answer must be
 * within the app's own `contractMin`..`contractMax`, whatever the host says.
 */
export function parsePlatformAnswer(raw: unknown, range: { min: number; max: number }, context: SnapshotContext): ParsedAnswer {
  if (!record(raw)) return invalid()
  // The envelope tells the levels apart: a level 1 answer has no `contract` key at all, a level 2 answer has a number.
  // Nothing in between is tolerated (a level 1 body carrying `contract: 1` is neither shape).
  if (!Object.hasOwn(raw, 'contract')) {
    if (range.min > 1) return invalid(`Box platform answered at contract level 1; this app speaks ${range.min} to ${range.max}.`)
    return parseLevel1(raw, context)
  }
  const level = raw.contract
  if (typeof level !== 'number' || !Number.isSafeInteger(level) || level < 2) return invalid()
  if (level < range.min || level > range.max) {
    return invalid(`Box platform answered at contract level ${level}; this app speaks ${range.min} to ${range.max}.`)
  }
  return parseLevel2(raw, level, context)
}

/**
 * LEGACY LEVEL 1 ADAPTER. The frozen level 1 contract (Wi-Fi network control, the tests of the existing Wi-Fi screen)
 * still needs its own free-text `network.error` and `network.ssid`; nothing else of level 1 is trusted for words.
 */
function parseLevel1(raw: Record<string, unknown>, context: SnapshotContext): ParsedAnswer {
  if (raw.ok === false) {
    if (!exactKeys(raw, ['ok', 'error']) || !boundedText(raw.error)) return invalid()
    return { ok: false, level: 1, code: 'platform-error', error: raw.error }
  }
  if (raw.ok !== true || !exactKeys(raw, ['ok', 'snapshot']) || !record(raw.snapshot)) return invalid('Box platform service returned no valid snapshot.')
  const snapshot = parseSnapshot(raw.snapshot, 1, context)
  return snapshot ? { ok: true, level: 1, snapshot } : invalid('Box platform snapshot failed schema validation.')
}

function parseLevel2(raw: Record<string, unknown>, level: number, context: SnapshotContext): ParsedAnswer {
  if (raw.ok === true) {
    if (!exactKeys(raw, ['ok', 'contract', 'snapshot']) || !record(raw.snapshot)) return invalid('Box platform service returned no valid snapshot.')
    const snapshot = parseSnapshot(raw.snapshot, level, context)
    return snapshot ? { ok: true, level, snapshot } : invalid('Box platform snapshot failed schema validation.')
  }
  if (raw.ok !== false || !exactKeys(raw, ['ok', 'contract', 'code', 'error'], ['snapshot']) ||
    typeof raw.code !== 'string' || !CODE.test(raw.code) || !boundedText(raw.error)) return invalid()
  let snapshot: BoxPlatformSnapshot | undefined
  if (raw.snapshot !== undefined) {
    if (!record(raw.snapshot)) return invalid()
    const parsed = parseSnapshot(raw.snapshot, level, context)
    if (!parsed) return invalid('Box platform snapshot failed schema validation.')
    snapshot = parsed
  }
  return { ok: false, level, code: raw.code, error: raw.error, ...(snapshot ? { snapshot } : {}) }
}

function parseSnapshot(raw: Record<string, unknown>, level: number, context: SnapshotContext): BoxPlatformSnapshot | null {
  const rootKeys = ['available', 'capabilities', 'connectivity', 'network', 'update']
  if (!exactKeys(raw, rootKeys, ['reason']) || typeof raw.available !== 'boolean' ||
    !booleanRecord(raw.capabilities, ['wifi', 'updates', 'reboot', 'reset']) ||
    (raw.reason !== undefined && !boundedText(raw.reason))) return null
  // The updater never controls Wi-Fi, reboots or resets: at level 2 those flags are false whatever the host sends.
  if (level >= 2 && (raw.capabilities.wifi || raw.capabilities.reboot || raw.capabilities.reset)) return null
  if (!record(raw.connectivity) || !exactKeys(raw.connectivity, ['interfaces', 'internet']) ||
    raw.connectivity.internet !== 'unknown' || !Array.isArray(raw.connectivity.interfaces) ||
    raw.connectivity.interfaces.length > 32 || !raw.connectivity.interfaces.every((item) =>
      record(item) && exactKeys(item, ['name', 'address']) && boundedText(item.name, 128) &&
      boundedText(item.address, 128) && isIP(item.address) !== 0)) return null
  // At level 2 the updater owns no network: the one thing it may say is `unavailable`, with nothing attached.
  if (!record(raw.network) || !exactKeys(raw.network, ['state'], level === 1 ? ['ssid', 'error', 'handoff'] : []) ||
    !oneOf(raw.network.state, level === 1 ? NETWORK_STATES : (['unavailable'] as const))) return null
  if (raw.network.ssid !== undefined && !boundedText(raw.network.ssid, 128)) return null
  if (raw.network.error !== undefined && !boundedText(raw.network.error)) return null
  let handoff: BoxPlatformSnapshot['network']['handoff']
  if (raw.network.handoff !== undefined) {
    const candidate = validHandoff(raw.network.handoff, context)
    if (!candidate) return null
    handoff = candidate
  }
  const update = level === 1 ? parseUpdateLevel1(raw.update) : parseUpdateLevel2(raw.update)
  if (!update) return null
  return {
    contract: level,
    available: raw.available,
    capabilities: {
      wifi: raw.capabilities.wifi,
      updates: raw.capabilities.updates,
      reboot: false,
      reset: false
    },
    connectivity: { interfaces: context.privateInterfaces(), internet: 'unknown' },
    network: {
      state: raw.network.state as BoxPlatformSnapshot['network']['state'],
      ...(raw.network.ssid !== undefined ? { ssid: raw.network.ssid as string } : {}),
      ...(raw.network.error !== undefined ? { error: raw.network.error as string } : {}),
      ...(handoff ? { handoff } : {})
    },
    update,
    ...(raw.reason !== undefined ? { reason: raw.reason as string } : {})
  }
}

function parseUpdateLevel1(raw: unknown): BoxUpdateInfo | null {
  if (!record(raw) || !exactKeys(raw, ['state', 'currentVersion'], ['version', 'error']) ||
    !oneOf(raw.state, LEVEL1_STATES) || !boundedText(raw.currentVersion, 128) ||
    (raw.version !== undefined && !boundedText(raw.version, 128)) ||
    (raw.error !== undefined && !boundedText(raw.error))) return null
  return {
    state: raw.state,
    currentVersion: raw.currentVersion,
    ...(raw.version !== undefined ? { version: raw.version } : {}),
    // The host's free text is checked and then dropped: the screen words an update failure itself (S23 never shows it).
    ...(raw.error !== undefined ? { error: { code: 'unknown' } } : {})
  }
}

function parseUpdateLevel2(raw: unknown): BoxUpdateInfo | null {
  if (!record(raw) || !exactKeys(raw, ['state', 'currentVersion', 'channel', 'policy'],
    ['version', 'previous', 'progress', 'deferred', 'blocked', 'lastCheck', 'error', 'trial', 'rollback'])) return null
  if (!oneOf(raw.state, UPDATE_STATES) || !boundedText(raw.currentVersion, 128) ||
    (raw.channel !== 'stable' && raw.channel !== 'test')) return null
  const policy = raw.policy
  if (!record(policy) || !exactKeys(policy, ['install', 'idleMs', 'pausedIdleMs', 'countdownMs']) ||
    (policy.install !== 'auto' && policy.install !== 'confirm') ||
    !positive(policy.idleMs) || !positive(policy.pausedIdleMs) || !positive(policy.countdownMs)) return null
  const result: BoxUpdateInfo = {
    state: raw.state,
    currentVersion: raw.currentVersion,
    channel: raw.channel,
    policy: { install: policy.install, idleMs: policy.idleMs, pausedIdleMs: policy.pausedIdleMs, countdownMs: policy.countdownMs }
  }
  if (raw.version !== undefined) {
    if (!boundedText(raw.version, 128)) return null
    result.version = raw.version
  }
  if (raw.previous !== undefined) {
    const value = raw.previous
    if (!record(value) || !exactKeys(value, ['version', 'keepsState']) || !boundedText(value.version, 128) ||
      typeof value.keepsState !== 'boolean') return null
    result.previous = { version: value.version, keepsState: value.keepsState }
  }
  if (raw.progress !== undefined) {
    const value = raw.progress
    if (!record(value) || !exactKeys(value, ['step'], ['doneBytes', 'totalBytes']) || !oneOf(value.step, STEPS) ||
      (value.doneBytes !== undefined && !count(value.doneBytes)) ||
      (value.totalBytes !== undefined && !count(value.totalBytes))) return null
    result.progress = {
      step: value.step,
      ...(value.doneBytes !== undefined ? { doneBytes: value.doneBytes as number } : {}),
      ...(value.totalBytes !== undefined ? { totalBytes: value.totalBytes as number } : {})
    }
  }
  if (raw.deferred !== undefined) {
    const value = raw.deferred
    if (!record(value) || !exactKeys(value, ['reason'], ['until']) ||
      !oneOf(value.reason, ['postponed', 'confirm', 'busy', 'window'] as const) ||
      (value.until !== undefined && !count(value.until))) return null
    result.deferred = { reason: value.reason, ...(value.until !== undefined ? { until: value.until as number } : {}) }
  }
  if (raw.blocked !== undefined) {
    const value = raw.blocked
    if (!record(value) || !exactKeys(value, ['version', 'reason']) || !boundedText(value.version, 128) ||
      !oneOf(value.reason, ['failed-version', 'host-level', 'contract-level'] as const)) return null
    result.blocked = { version: value.version, reason: value.reason }
  }
  if (raw.lastCheck !== undefined) {
    const value = raw.lastCheck
    if (!record(value) || !exactKeys(value, ['at', 'result']) || !count(value.at) ||
      !oneOf(value.result, ['update', 'none', 'error'] as const)) return null
    result.lastCheck = { at: value.at, result: value.result }
  }
  if (raw.error !== undefined) {
    const value = raw.error
    if (!record(value) || !exactKeys(value, ['code', 'at'], ['version']) || typeof value.code !== 'string' ||
      !CODE.test(value.code) || !count(value.at) || (value.version !== undefined && !boundedText(value.version, 128))) return null
    result.error = { code: value.code, at: value.at, ...(value.version !== undefined ? { version: value.version as string } : {}) }
  }
  if (raw.trial !== undefined) {
    const value = raw.trial
    if (!record(value) || !exactKeys(value, ['version', 'readyBy', 'ready'], ['stableBy']) || !boundedText(value.version, 128) ||
      !count(value.readyBy) || typeof value.ready !== 'boolean' || (value.stableBy !== undefined && !count(value.stableBy))) return null
    result.trial = {
      version: value.version, readyBy: value.readyBy, ready: value.ready,
      ...(value.stableBy !== undefined ? { stableBy: value.stableBy as number } : {})
    }
  }
  if (raw.rollback !== undefined) {
    const value = raw.rollback
    if (!record(value) || !exactKeys(value, ['failedVersion', 'restoredVersion', 'reason', 'at', 'automatic', 'stateRestored', 'acknowledged']) ||
      !boundedText(value.failedVersion, 128) || !boundedText(value.restoredVersion, 128) ||
      typeof value.reason !== 'string' || !CODE.test(value.reason) || !count(value.at) ||
      typeof value.automatic !== 'boolean' || typeof value.stateRestored !== 'boolean' || typeof value.acknowledged !== 'boolean') return null
    const rollback: BoxUpdateRollback = {
      failedVersion: value.failedVersion, restoredVersion: value.restoredVersion, reason: value.reason, at: value.at,
      automatic: value.automatic, stateRestored: value.stateRestored, acknowledged: value.acknowledged
    }
    result.rollback = rollback
  }
  // `trial` is present exactly in state `trial` (D.5).
  if ((result.state === 'trial') !== (result.trial !== undefined)) return null
  return result
}

function validHandoff(raw: unknown, context: SnapshotContext): { url: string; code: string; expiresAt: number } | null {
  if (!record(raw) || !exactKeys(raw, ['url', 'code', 'expiresAt']) || !boundedText(raw.code, 64) ||
    typeof raw.expiresAt !== 'number' || !Number.isSafeInteger(raw.expiresAt) ||
    raw.expiresAt <= context.now || raw.expiresAt > context.now + 24 * 60 * 60 * 1000 ||
    !boundedText(raw.url, 2048)) return null
  try {
    const url = new URL(raw.url)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password ||
      url.search || url.hash || !context.privateAddress(url.hostname.replace(/^\[|\]$/g, ''))) return null
    return { url: url.toString(), code: raw.code, expiresAt: raw.expiresAt }
  } catch {
    return null
  }
}
