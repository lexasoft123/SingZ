// Stratify the outer draws so the default run cannot accidentally miss a fault family.
// The seed also selects the offset within each race, the operation timings and the order of ties.
export const knobs = {
  read: ['late', 'hung'],
  invalid: ['truncated', 'type', 'control', 'duplicate', 'negative', 'fraction', 'legacy', 'legacy-invalid', 'empty', 'wrong-flag'],
  orphan: ['partial', 'complete', 'over-old'],
  mutation: ['mkdir', 'write', 'rename', 'unlink'],
  io: ['read', 'mkdir', 'write', 'rename', 'unlink'],
  loss: ['read', 'mkdir', 'write', 'rename', 'unlink', 'preflight', 'delivery', 'connect', 'audio', 'witness'],
  quit: ['read', 'mkdir', 'write', 'rename', 'unlink', 'preflight', 'delivery', 'connect', 'audio', 'witness'],
  newer: ['policy', 'threshold', 'version', 'postponed', 'failed', 'error', 'window', 'refusal', 'bare-refusal', 'unchanged'],
  poll: ['corrupt', 'refused', 'silent', 'slow', 'reorder'],
  reply: ['corrupt', 'refused', 'silent', 'slow', 'reorder'],
  view: ['late', 'null', 'hung', 'reject', 'stale-push'],
  paint: ['late', 'silent', 'slow-ack'],
  reload: ['notice', 'connect', 'installing', 'trial'],
  input: ['early', 'edge', 'connect', 'answer', 'after', 'phone'],
  activity: ['playing', 'starting', 'paused', 'screen', 'background', 'audio'],
  stale: ['later', 'install-now'],
  beacon: ['ready-null', 'ready-hung', 'ready-refused', 'alive-null', 'alive-hung', 'alive-refused'],
  wire: ['nan', 'infinity', 'negative-infinity'],
  live: ['sync', 'unknown', 'pair', 'cache', 'sync-throws', 'pair-throws', 'cache-throws', 'pair-invalid'],
  multi: ['staggered', 'concurrent', 'mismatch'],
  progress: ['install-now', 'retry', 'replacement', 'auto', 'retry-later'],
  discovery: ['corrupt', 'silent', 'refused', 'slow']
} as const

export type Kind = keyof typeof knobs
export type Fault = { kind: Kind; value: string }
export const families = Object.keys(knobs) as Kind[]

function random(seed: number) {
  // Mulberry32, independent streams per schedule (including for single-seed replay).
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x)
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

export function generate(seed: number, double: boolean) {
  const draw = random(seed ^ (double ? 0x6df5a14 : 0x713aa91))
  const int = (min: number, max: number) => min + Math.floor(draw() * (max - min + 1))
  const index = seed % families.length
  const round = Math.floor(seed / families.length)
  // Positive-only controls are not second faults.
  const kind = double && families[index] === 'progress' ? 'reply' : families[index]
  const values = knobs[kind].filter(value => !double || (value !== 'legacy' && value !== 'unchanged'))
  const primary = values[round % values.length]
  const faults: Fault[] = [{ kind, value: primary }]
  const health = ['poll', 'reply', 'view', 'beacon', 'discovery'].includes(kind) ||
    (kind === 'reload' && ['installing', 'trial'].includes(primary)) || (kind === 'read' && round % 4 < 2)
  // Compose independent knobs whose injection points are reachable in the same workload.
  if (double) {
    const pool: Kind[] = health ? ['read', 'beacon', 'view', 'poll', 'reply'] : ['read', 'beacon', 'view']
    const compatible = pool.filter(k => k !== kind && !(k === 'poll' && kind === 'discovery') &&
      !(k === 'read' && !health) && !(k === 'beacon' && kind === 'loss'))
    const other = compatible[int(0, compatible.length - 1)]
    const choices = knobs[other]
    faults.push({ kind: other, value: choices[int(0, other === 'beacon' && !health ? 2 : choices.length - 1)] })
  }
  const get = (k: Kind) => faults.find(f => f.kind === k)?.value
  const countdown = int(1300, 4800)
  return {
    seed, double, faults, get, int, kind, primary, health, round,
    idle: int(600_200, 604_000), countdown,
    paintAt: get('poll') ? int(925, 1030) : int(12, 1250),
    audioMs: int(1, 25), readyDelay: int(5, 85), connectMs: int(15, 110), quietMs: int(1, 15),
    replyMs: int(1, 12), switchMs: int(150, 2800), ioMs: int(2, 40),
    persistent: Math.floor(round / knobs.io.length) % 2 === 1,
    errno: Math.floor(round / (2 * knobs.io.length)) % 2 ? 'EIO' : 'ENOSPC'
  }
}
export type Plan = ReturnType<typeof generate>
